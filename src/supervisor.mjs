// 守护进程的一轮“对账”：bot.json 是期望状态，hc 里的终端是实际状态，把差距补上。
// decide() 是纯函数（好测），apply() 去真的执行。每轮幂等，崩了下一轮接着来。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as hc from "./hc.mjs";
import { BOTS_HOME, HOME, REPO, botDir, internal, brainName, isWorkerOf, taskOf, SUPERVISOR_FILE, NODE, CLI, PROTOCOL_FILES } from "./paths.mjs";
import * as store from "./store.mjs";
import { dueEvents } from "./schedule.mjs";
import { brainSettings, workerSettings, writeMcpConfig, claudeArgv, isOpen, isFull, workDir, startsAway, messageBlocked } from "./settings.mjs";
import { startTidy, TIDY_TASK } from "./memory.mjs";
import { tr } from "./i18n.mjs";
import * as usage from "./usage.mjs";

const MIN = 60000;
const IDLE = new Set(["idle", "done"]);

export const WAKE_REMIND_MS = 30 * MIN; // 有事件一直没处理，隔多久再提醒一次
export const BOOT_GRACE_MS = 30000; // 刚启动的 brain 先别打扰
export const CRASH_WINDOW_MS = 10 * MIN;
export const CRASH_LIMIT = 3;
export const BACKOFF_MS = 15 * MIN;
export const ROTATE_IDLE_MS = 5 * MIN; // 闲下来至少这么久才换会话 / 睡：你可能正在终端里跟它说话
export const RETRO_ID = "retro";
// 这些事件是用户本人的话：安静时段、超预算时也照样叫醒
// 锚定整个文件名：worker 任务名、bot 名也可能叫 feedback，不能被当成用户的话
const URGENT = /^\d{8}-\d{4}-(user-message|approved|rejected|feedback)(-\d+)?\.md$/;
export const ROTATE_HARD_IDLE_MS = MIN; // 超过强制线：这一轮做完闲下来这么久就换，不等 5 分钟、不等收件箱清空

/** 闲多久就睡（毫秒）。0 = 不睡。手机可见（remote）的 bot 默认不睡：睡着时手机上找不到它。 */
export const sleepMs = (cfg) => Math.max(0, Number(cfg.brain?.sleepMinutes ?? (cfg.brain?.remote ? 0 : 30)) || 0) * MIN;
/** 上下文超过这么多 token 就换新会话（闲下来时）。 */
export const rotateTokens = (cfg) => Number(cfg.brain?.rotateTokens) || 120000;
/** 强制线是普通线的几倍（默认值；涨幅门槛也按它放大）。 */
const HARD_FACTOR = 1.5;
/** 强制线：上下文超过这么多 token，收件箱有事也换（事件留给新会话）。忙的 bot 等不到“闲 5 分钟且收件箱空”。默认 rotateTokens 的 1.5 倍；0 = 不强制。 */
export const rotateHardTokens = (cfg) => Math.max(0, Number(cfg.brain?.rotateHardTokens ?? Math.round(rotateTokens(cfg) * HARD_FACTOR)) || 0);
/**
 * 比会话起步时至少涨了这么多才按大小换。新会话一开机就有固定的一截（系统提示、人设、技能清单、启动时读的交接），
 * 换了也甩不掉；起步离 rotateTokens 太近时，只按 rotateTokens 换会十几分钟换一次，每次重写一遍缓存，换完每轮也没少读多少。
 */
export const rotateGrowthTokens = (cfg) => Math.max(0, Number(cfg.brain?.rotateGrowthTokens ?? 60000) || 0);
/** 这个会话第一次量到的上下文（起步量）；还没量过按 0 算。 */
const sessionBase = (rt) => (rt.sessionId && rt.baseCtxFor === rt.sessionId ? rt.baseCtx ?? 0 : 0);
/** 实际换会话的线：超过 limit，而且比起步涨了至少 growth。状态栏显示的也是这条。 */
export const rotateLine = (cfg, rt, limit = rotateTokens(cfg), growth = rotateGrowthTokens(cfg)) => Math.max(limit, sessionBase(rt) + growth);
export const tooLong = (cfg, rt, ctx, limit, growth) => ctx > rotateLine(cfg, rt, limit, growth);
/** 状态一直为空的 worker 安静多少小时就收（会话不向 hc 报状态时的兜底）。workers.reapSilentHours: 0 = 不收。 */
export const reapSilentHours = (cfg) => Math.max(0, Number(cfg.workers?.reapSilentHours ?? 3) || 0);
/** worker 上下文超过这么多 token 就让它写交接收工，大脑派新 worker 接着做。workers.handoffTokens: 0 = 不管。 */
export const handoffTokens = (cfg) => Math.max(0, Number(cfg.workers?.handoffTokens ?? 200000) || 0);

/** "23:00-07:00" 这种安静时段，now 在不在里面（可以跨午夜）。写错或没写返回 false。 */
export function inQuiet(spec, now) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(spec ?? "").trim());
  if (!m) return false;
  const d = new Date(now);
  const t = d.getHours() * 60 + d.getMinutes();
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  return a <= b ? t >= a && t < b : t >= a || t < b;
}

/** 睡醒时能不能接着原来的会话：会话还短、没跑太久。 */
export function canResume(cfg, rt, ctx, now) {
  if (!rt.sessionId || !ctx) return false;
  return !tooLong(cfg, rt, ctx) && now - (rt.sessionStartedMs ?? 0) < (cfg.brain?.rotateHours ?? 24) * 60 * MIN;
}

/**
 * 决定这一轮要做什么。
 * in: cfg, rt(上一轮的运行状态), brain(hc ls 记录或 null), brainInfo(hc get 记录或 null),
 *     workers(这个 bot 的 worker，hc ls 记录), inbox(待处理事件文件名), now
 * out: { actions, rt }
 */
const localDate = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 该不该整理记忆：过了每天的整理时间、今天还没整理过、上次整理之后 STATE.md 有新动静（没事的日子不花钱）。 */
export function tidyDue(cfg, rt, stateMtime, now) {
  const t = cfg.memoryTidy;
  if (!t || t.enabled === false || !stateMtime) return false;
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.at ?? "03:00");
  if (!m) return false;
  const d = new Date(now);
  if (d.getHours() * 60 + d.getMinutes() < Number(m[1]) * 60 + Number(m[2])) return false;
  if (rt.lastTidyDate === localDate(now)) return false;
  return stateMtime > (rt.lastTidyMs ?? 0);
}

// activityMtime：不是守护进程写的动静（outbox、inbox/done、memory/ 最新的修改时间）；守护进程自己天天往 STATE.md 追加，不能拿它判断“有没有事”
// workerCtx：{ worker 终端名: 上下文 token }，量不到的不写
// workerSids：{ worker 终端名: 会话 id }，“让它交接过”按会话记，同名的新 worker 重新算
// workerActiveMs：{ worker 终端名: 会话记录最后写入的时间 }，只量状态为空的 worker
export function decide({ cfg, rt: prev = {}, brain, brainInfo, workers = [], inbox = [], now, stateMtime = 0, activityMtime = stateMtime, ctx = 0, workerCtx = {}, workerSids = {}, workerActiveMs = {}, usageToday = 0 }) {
  const L = tr(cfg.lang);
  const rt = { lastFired: {}, announced: [], notified: {}, workerIdleSince: {}, workerSilentSince: {}, handoffAsked: [], starts: [], ...structuredClone(prev) };
  const actions = [];
  const title = cfg.title || cfg.name;

  // Herdr 会把不认识的空间 id 换成自己的；跟着它记下来，下次重启回到同一个空间。
  const labels = brainInfo?.labels ?? {};
  if (labels["herdr.space"] && labels["herdr.space"] !== rt.spaceId) {
    rt.spaceId = labels["herdr.space"];
    rt.spaceNamed = null;
  }
  if (labels["herdr.tab"]) rt.tabId = labels["herdr.tab"];

  // 日程：停用时只推进基线，不攒一堆事件等恢复时一起炸。
  // 每周复盘是框架自带的日程；那一周什么都没发生（STATE.md 没动过）就跳过，不白花钱。
  const retroOn = cfg.retro?.enabled !== false && Boolean(cfg.retro?.when);
  const sched = [...(cfg.schedule ?? []), ...(retroOn ? [{ id: RETRO_ID, when: cfg.retro.when, task: L.retroTask(CLI, cfg.name) }] : [])];
  let { due, fired, invalid } = dueEvents(sched, rt.lastFired, now);
  rt.lastFired = fired;
  if (due.some((d) => d.id === RETRO_ID)) {
    if (activityMtime > (rt.lastRetroMs ?? 0)) rt.lastRetroMs = now;
    else due = due.filter((d) => d.id !== RETRO_ID);
  }
  if (cfg.enabled && due.length) actions.push({ type: "fire", items: due });
  for (const bad of invalid) {
    const key = `badschedule:${bad.id}:${bad.when}`;
    if (!rt.notified[key]) {
      rt.notified[key] = now;
      actions.push({ type: "notify", key, title: `${title}：日程写错了`, body: `bot.json 里的「${bad.id}」：${bad.error}。这一项先跳过。` });
    }
  }

  if (!cfg.enabled) {
    rt.asleep = false;
    if (brain) actions.push({ type: "kill-brain", reason: L.killDisabled });
    for (const w of workers) actions.push({ type: "reap", worker: w, reason: L.reapDisabled }); // worker 不随 brain 结束（outlive-parent）
    return { actions, rt };
  }

  // ---- 安静时段、超预算：先不叫醒（用户本人的话除外），事件留在收件箱里等着 ----
  const budget = Number(cfg.budget?.dailyUSD) || 0;
  const overBudget = budget > 0 && usageToday >= budget;
  if (overBudget) {
    const key = `budget:${new Date(now).toDateString()}`;
    if (!rt.notified[key]) {
      rt.notified[key] = now;
      actions.push({ type: "notify", key, title: L.budgetTitle(title), body: L.budgetBody(usageToday, budget) });
    }
  }
  const urgent = inbox.some((f) => URGENT.test(f));
  const quiet = inQuiet(cfg.brain?.quietHours, now);
  const held = (overBudget || quiet) && !urgent;

  // ---- brain 不在：拉起来（反复崩溃就退避，并通知用户）----
  if (!brain) {
    const manual = rt.restartReason; // bot restart：用户要的，不算崩溃，也不受退避限制
    if (!manual && rt.asleep) {
      // 睡着：有事才醒。会话还短就接着原来的会话（--resume），太长或太久就开新会话。
      if (!inbox.length || held) return { actions, rt };
      const resume = canResume(cfg, rt, ctx, now) ? rt.sessionId : null;
      rt.asleep = false;
      rt.brainStartedMs = now;
      rt.brainIdleSince = null;
      rt.announced = [...inbox];
      rt.lastWakeMs = now;
      actions.push({ type: "start", reason: L.reasonWake, resume, files: [...inbox] });
      return { actions, rt };
    }
    // 安静时段：大脑不在就当它睡着了，用户的话才叫醒（上面那支处理）；超预算：有事件压着先不拉起，免得新会话按「启动时」把压着的事件处理掉
    if (!manual && held && (quiet || inbox.length)) {
      rt.asleep = quiet;
      return { actions, rt };
    }
    rt.asleep = false;
    if (!manual) {
      if (rt.backoffUntil && now < rt.backoffUntil) return { actions, rt };
      rt.starts = rt.starts.filter((t) => now - t < CRASH_WINDOW_MS);
      if (rt.starts.length >= CRASH_LIMIT) {
        rt.backoffUntil = now + BACKOFF_MS;
        rt.starts = [];
        actions.push({ type: "notify", key: `crash:${now}`, title: `${title} 反复退出`, body: `10 分钟内启动了 ${CRASH_LIMIT} 次都没撑住，暂停 15 分钟。看 .bot/supervisor.log 和终端屏幕。` });
        return { actions, rt };
      }
      rt.starts.push(now);
    }
    const reason = manual || (rt.rotating ? L.reasonRotate : rt.brainStartedMs ? L.reasonExited : L.reasonFirst);
    rt.rotating = false;
    rt.restartReason = null;
    rt.backoffUntil = manual ? null : rt.backoffUntil;
    rt.brainStartedMs = now;
    rt.brainIdleSince = null;
    rt.announced = [...inbox];
    rt.lastWakeMs = now;
    actions.push({ type: "start", reason });
    return { actions, rt };
  }

  rt.asleep = false; // 大脑在就不是睡着（睡觉时关进程失败的话，别留着这个标记）
  const status = brain.status ?? null;
  // runtime.json 丢了也能算出会话跑了多久：退回 hc 记的创建时间
  rt.brainStartedMs ??= brainInfo?.created_ms ?? now;
  const age = now - rt.brainStartedMs;

  // ---- 卡住了要人：只通知，不替人点 ----
  for (const t of [brain, ...workers]) {
    if (t.status === "blocked" || t.status === "error") {
      const key = `${t.status}:${t.address}:${t.turn ?? 0}`;
      if (!rt.notified[key]) {
        rt.notified[key] = now;
        actions.push({ type: "notify", key, title: `${title}：${t.name ?? t.address} ${t.status === "blocked" ? "在等你" : "出错了"}`, body: `去 Herdr 里看 ${t.name ?? t.address} 的屏幕（hc read ${t.address}）。` });
      }
    }
  }
  for (const [k, at] of Object.entries(rt.notified)) if (now - at > 7 * 24 * 60 * MIN) delete rt.notified[k];

  // 记下这个会话的起步量：开机那一轮（读交接、记忆、收件箱）做完、第一次闲下来时量；比起点涨够了才算“太长”。
  // 开机那一轮中途就量会偏小（第一条回复时还没读交接），换会话的线跟着偏低
  if (rt.sessionId && ctx && rt.baseCtxFor !== rt.sessionId && IDLE.has(status)) {
    rt.baseCtx = ctx;
    rt.baseCtxFor = rt.sessionId;
  }
  const tooBig = tooLong(cfg, rt, ctx);
  const hard = rotateHardTokens(cfg);
  // 超过强制线：不再往这个会话里塞新事件，等它这一轮做完就换，事件留给新会话。涨幅门槛同样放大 1.5 倍
  const overHard = hard > 0 && tooLong(cfg, rt, ctx, hard, rotateGrowthTokens(cfg) * HARD_FACTOR);

  // ---- 有新事件、brain 闲着：叫醒 ----
  const fresh = inbox.filter((f) => !rt.announced.includes(f));
  if (inbox.length && !held && !overHard && IDLE.has(status) && age > BOOT_GRACE_MS && (fresh.length || now - (rt.lastWakeMs ?? 0) > WAKE_REMIND_MS)) {
    actions.push({ type: "wake", files: inbox, fresh, prev: { announced: rt.announced, lastWakeMs: rt.lastWakeMs } });
    rt.announced = [...inbox];
    rt.lastWakeMs = now;
  }
  rt.announced = rt.announced.filter((f) => inbox.includes(f));

  // ---- 夜里整理记忆（不叫醒大脑，单独起一个只能改 memory/ 的会话）----
  const tidyName = `${cfg.name}-memory-tidy`;
  if (rt.lastTidyMs == null) {
    // 第一次见到这个 bot（新建的，或刚升级）：只记基线，从下一个夜里开始整理
    rt.lastTidyMs = now;
    rt.lastTidyDate = localDate(now);
  } else if (tidyDue(cfg, rt, activityMtime, now) &&!workers.some((w) => w.name === tidyName && w.state !== "finished")) {
    rt.lastTidyDate = localDate(now);
    rt.lastTidyMs = now;
    actions.push({ type: "tidy" });
  }

  // ---- 闲了太久的 worker：收掉（整理记忆的会话写完报告闲下来半分钟就收）----
  const seen = new Set();
  for (const w of workers) {
    seen.add(w.name);
    if (w.state === "finished") {
      actions.push({ type: "reap", worker: w, reason: L.reapExited });
      continue;
    }
    if (IDLE.has(w.status)) {
      rt.workerIdleSince[w.name] ??= now;
      const limit = w.name === tidyName ? 0.5 * MIN : cfg.workers.reapIdleMinutes * MIN;
      if (now - rt.workerIdleSince[w.name] > limit) {
        actions.push({ type: "reap", worker: w, reason: w.name === tidyName ? L.reapTidy : L.reapIdle(cfg.workers.reapIdleMinutes) });
        delete rt.workerIdleSince[w.name]; // 计时按名字记：不清的话，同名的新 worker 一起来就会被当成闲了很久
        continue;
      }
    } else delete rt.workerIdleSince[w.name];
    // 兜底：状态一直是空的（会话不向 hc 报状态，比如旧版 claude），上面那条永远不触发。
    // 拿会话记录最后写入的时间当动静（量不到就从第一次看到它算起），安静超过 reapSilentHours 也收
    if (w.status) delete rt.workerSilentSince[w.name];
    else {
      rt.workerSilentSince[w.name] ??= now;
      const hours = reapSilentHours(cfg);
      if (hours && now - Math.max(rt.workerSilentSince[w.name], workerActiveMs[w.name] ?? 0) > hours * 60 * MIN) {
        actions.push({ type: "reap", worker: w, reason: L.reapSilent(hours) });
        delete rt.workerSilentSince[w.name]; // 同上：别让同名的新 worker 继承这个计时
        continue; // 收掉了就不用再让它交接
      }
    }
    // 上下文太长：每轮都要重读一遍，越跑越贵。只说一次，让它写交接收工，大脑派新 worker 接着做
    const limit = handoffTokens(cfg);
    const wctx = workerCtx[w.name] ?? 0;
    const key = workerSids[w.name] ?? w.name;
    if (limit && wctx > limit && !IDLE.has(w.status) && !rt.handoffAsked.includes(key)) {
      rt.handoffAsked.push(key);
      actions.push({ type: "handoff", worker: w, ctx: wctx, limit });
    }
  }
  for (const m of [rt.workerIdleSince, rt.workerSilentSince]) for (const k of Object.keys(m)) if (!seen.has(k)) delete m[k];
  const liveKeys = new Set(workers.map((w) => workerSids[w.name] ?? w.name));
  rt.handoffAsked = rt.handoffAsked.filter((k) => liveKeys.has(k));

  // ---- 会话太长或跑太久：闲下来时换新会话；闲久了就睡（状态都在文件里，换了、睡了都不丢）----
  if (IDLE.has(status)) rt.brainIdleSince ??= now;
  else rt.brainIdleSince = null;
  const idleFor = rt.brainIdleSince ? now - rt.brainIdleSince : 0;
  const waking = actions.some((a) => a.type === "wake");
  const sessionAge = now - (rt.sessionStartedMs ?? rt.brainStartedMs);
  const rotateMs = (cfg.brain.rotateHours ?? 24) * 60 * MIN;
  const busyWorkers = workers.some((w) => w.state !== "finished" && !IDLE.has(w.status));
  const settled = (ms) => IDLE.has(status) && !waking && age > BOOT_GRACE_MS && idleFor >= ms;
  const calm = settled(ROTATE_IDLE_MS);
  const canSleep = !inbox.length || held;
  const sMs = sleepMs(cfg);
  // 太长就换，不等 worker：worker 不随大脑结束，回报进收件箱，新会话按「启动时」接上。
  // 只是跑久了（不长）才等 worker 都停下，没必要打断。
  const force = overHard && settled(ROTATE_HARD_IDLE_MS);
  if (force || (calm && !inbox.length && (tooBig || (!busyWorkers && sessionAge > rotateMs)))) {
    const why = tooBig || force ? L.killTooBig(Math.round(ctx / 1000)) : L.killRotate(Math.round(sessionAge / 3600000));
    if ((sMs > 0 || quiet) && canSleep) {
      // 会睡的 bot（或安静时段）：直接睡，下次有事开新会话（不接这个太长的会话）
      rt.asleep = true;
      rt.sessionId = null;
      actions.push({ type: "sleep", reason: why });
    } else {
      rt.rotating = true;
      actions.push({ type: "kill-brain", reason: why });
    }
  } else if (calm && canSleep && (quiet || (sMs > 0 && idleFor >= sMs))) {
    // 闲够了就睡；安静时段闲下来就睡，不管 sleepMinutes / remote（在跑的 worker 不受影响，回报压到时段结束）
    rt.asleep = true; // 留着 sessionId：醒来时会话还短就接着用
    actions.push({ type: "sleep", reason: quiet ? L.sleepQuiet(cfg.brain.quietHours) : L.sleepIdle(Math.round(idleFor / MIN)) });
  }
  return { actions, rt };
}

// ---------------- 执行 ----------------

/** 弹系统通知。quietHours（bot 的安静时段）里不弹，返回 false。所有通知都从这里出去，规则只在这一处。 */
export function notifyMac(title, body, quietHours) {
  if (inQuiet(quietHours, Date.now())) return false;
  try {
    const q = (s) => JSON.stringify(String(s));
    execFileSync("/usr/bin/osascript", ["-e", `display notification ${q(body)} with title ${q(title)} sound name "Glass"`], { timeout: 5000 });
  } catch {}
  return true;
}

function ensureSkills(cfg) {
  const dir = path.join(botDir(cfg.name), ".claude", "skills");
  fs.mkdirSync(dir, { recursive: true });
  if (isOpen(cfg)) {
    // open 模式加载用户设置，~/.claude/skills 本来就全在；去掉以前链进来的，免得同名技能出现两份
    for (const s of fs.readdirSync(dir)) {
      const dst = path.join(dir, s);
      try {
        if (fs.lstatSync(dst).isSymbolicLink() && fs.readlinkSync(dst) === path.join(HOME, ".claude", "skills", s)) fs.unlinkSync(dst);
      } catch {}
    }
    return;
  }
  for (const s of cfg.skills ?? []) {
    const src = path.join(HOME, ".claude", "skills", s);
    const dst = path.join(dir, s);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst);
  }
}

// PROTOCOL.md 归框架管：每次写设置（大脑启动）时从 templates/common 刷新，框架改了协议，已有的 bot 也跟着更新。
// 协议分两份：PROTOCOL.md 由人设 @ 导入、每次调用都重读，只放每轮用得上的；PROTOCOL-more.md 是遇到才读的细则（交接拆分、待批格式、复盘……）。
// away：这个 bot 不在家目录启动时的启动目录。协议里的相对路径都是相对家目录写的，开头加一段说明。
// 同事名册：这个 bot 现在能发消息的其他 bot（停用的不列，messageBlocked 也排除了自己），每个一行“名字 + 头像 + 职责”。
// 职责取 bot.json 的 role，没写就用 title。启动时写进 PROTOCOL.md，大脑也能随时 bot peers 查最新的。
export function roster(me) {
  const lines = store
    .listBots()
    .map(store.tryLoadConfig)
    .filter((cfg) => cfg && cfg.enabled !== false && !messageBlocked(me, cfg))
    .map((cfg) => ["-", `\`${cfg.name}\``, cfg.avatar, cfg.role || cfg.title].filter(Boolean).join(" "));
  return lines.length ? lines.join("\n") : tr(me.lang).rosterEmpty;
}

export function renderProtocol(name, lang, away = null, cfg = store.withDefaults(name, { lang }), file = PROTOCOL_FILES[0]) {
  // 名册要扫一遍所有 bot，模板里有 {{ROSTER}} 才算
  const vars = { NAME: name, CLI, REPO, BOT_DIR: botDir(name), HOME, ROSTER: () => roster(cfg), OUTWARD_RULE: tr(lang).outwardRule(cfg.workers.allowOutward, isFull(cfg)), AUTONOMY: tr(lang).autonomyRule(isFull(cfg)) };
  let text = fs.readFileSync(path.join(REPO, "templates", lang === "en" ? "common-en" : "common", file), "utf8");
  if (away && file === PROTOCOL_FILES[0]) text = text.replace("\n", `\n\n${tr(lang).awayNote(away)}\n`);
  for (const [k, v] of Object.entries(vars)) if (text.includes(`{{${k}}}`)) text = text.replaceAll(`{{${k}}}`, typeof v === "function" ? v() : v);
  return text;
}

export function writeSettings(cfg) {
  for (const f of PROTOCOL_FILES) store.writeText(path.join(botDir(cfg.name), f), renderProtocol(cfg.name, cfg.lang, startsAway(cfg) ? workDir(cfg) : null, cfg, f));
  store.writeJson(internal(cfg.name, "brain-settings.json"), brainSettings(cfg));
  store.writeJson(internal(cfg.name, "worker-settings.json"), workerSettings(cfg));
  writeMcpConfig(cfg, "brain");
  ensureSkills(cfg);
}

const randomId = (p) => p + crypto.randomBytes(16).toString("hex");

/** 收件箱文件名（YYYYMMDD-HHMM-<kind>.md）→ 一句人话，文件名放括号里方便大脑去读。 */
export function describeEvent(file, lang) {
  const L = tr(lang);
  // 同一分钟同名事件会加 -2、-3 后缀；只去掉一位数的，免得把任务名里的数字（s-50678901）也去掉
  const kind = file.replace(/\.md$/, "").replace(/^\d{8}-\d{4}-/, "").replace(/-\d$/, "");
  const m = (re) => kind.match(re)?.[1];
  const what =
    kind === "user-message" ? L.evUser
    : kind === "approved" ? L.evApproved
    : kind === "rejected" ? L.evRejected
    : kind === "feedback" ? L.evFeedback
    : m(/^worker-(.+)$/) ? L.evWorker(m(/^worker-(.+)$/))
    : m(/^bot-message-(.+)$/) ? L.evBot(m(/^bot-message-(.+)$/))
    : m(/^schedule-(.+)$/) ? L.evSchedule(m(/^schedule-(.+)$/))
    : kind;
  return lang === "en" ? `${what} (${file})` : `${what}（${file}）`;
}

const eventList = (cfg, files) =>
  files.slice(0, 6).map((f) => describeEvent(f, cfg.lang)).join(cfg.lang === "en" ? "; " : "、") + (files.length > 6 ? tr(cfg.lang).wakeMore(files.length) : "");

// 守护进程只能以“用户输入”的身份把话发进 Claude Code，手机上会显示成用户的气泡。
// 所以开头写明是谁发的、为什么发，原因要写准（不是用户做的事别写成用户），短到一眼看完。
function bootPrompt(cfg, reason) {
  return tr(cfg.lang).boot(cfg.title || cfg.name, reason);
}

function startBrain(cfg, rt, reason, { resume = null, files = [] } = {}) {
  writeSettings(cfg);
  const name = brainName(cfg.name);
  const L = tr(cfg.lang);
  // 每个新会话自己定会话 id，守护进程才找得到它的记录（算上下文多长、睡醒接着用）
  const sid = resume || crypto.randomUUID();
  const prompt = resume ? L.wakeResume(files.length, eventList(cfg, files)) : bootPrompt(cfg, reason);
  const argv = claudeArgv(cfg, "brain", { model: cfg.brain.model, effort: cfg.brain.effort, title: `bot ${cfg.name}`, prompt, session: resume ? { resume: sid } : { id: sid } });
  if (!resume) {
    rt.sessionId = sid;
    rt.sessionStartedMs = Date.now();
    usage.noteSession(cfg.name, sid, workDir(cfg));
  }
  const r = hc.run(argv, {
    name,
    cwd: workDir(cfg),
    parent: false,
    labels: { "bot.name": cfg.name, "bot.role": "brain", "herdr.space": rt.spaceId || randomId("sp"), "herdr.tab": rt.tabId || randomId("tb") },
  });
  rt.brainAddress = r?.address ?? r?.terminal?.address ?? null;
  store.appendState(cfg.name, resume ? L.stResume(rt.brainAddress) : L.stStart(reason, rt.brainAddress));
  return rt.brainAddress;
}

function renameSpace(cfg, rt) {
  const title = cfg.title || cfg.name;
  if (!rt.spaceId) return;
  // 改名命令报成功不等于真改了（空间 id 被 Herdr 换掉时会落空）：每 5 分钟对一次 Herdr 里的真实名字
  if (rt.spaceNamed === title && Date.now() - (rt.spaceCheckedMs ?? 0) < 5 * MIN) return;
  try {
    const app = [path.join(HOME, ".local/bin/herdr-app"), "/opt/homebrew/bin/herdr-app"].find((p) => fs.existsSync(p)) || "herdr-app";
    const spaces = JSON.parse(execFileSync(app, ["ls"], { timeout: 5000, encoding: "utf8" })).spaces ?? [];
    const current = spaces.find((sp) => sp.id === rt.spaceId)?.name;
    if (current !== undefined && current !== title) execFileSync(app, ["do", "space.rename", "--id", rt.spaceId, "--name", title], { timeout: 5000, stdio: "ignore" });
    rt.spaceNamed = title;
    rt.spaceCheckedMs = Date.now();
  } catch {} // Herdr 窗口没开就下次再试
}

export function apply(cfg, rt, actions, { brain } = {}) {
  const name = cfg.name;
  const L = tr(cfg.lang);
  for (const a of actions) {
    try {
      switch (a.type) {
        case "fire":
          for (const item of a.items) store.addEvent(name, `schedule-${item.id}`, L.fire(item.id, item.when, item.task));
          store.log(name, `fire ${a.items.map((i) => i.id).join(",")}`);
          break;
        case "start":
          startBrain(cfg, rt, a.reason, { resume: a.resume, files: a.files });
          store.log(name, `start brain (${a.resume ? `resume ${a.resume}` : a.reason}) -> ${rt.brainAddress}`);
          break;
        case "sleep":
          if (brain) hc.killAndRemove(brain.address);
          store.appendState(name, L.stSleep(a.reason));
          store.log(name, `sleep: ${a.reason}`);
          break;
        case "kill-brain":
          if (brain) hc.killAndRemove(brain.address);
          store.appendState(name, L.stKill(a.reason));
          store.log(name, `kill brain: ${a.reason}`);
          break;
        case "wake": {
          hc.send(brain.address, L.wake(a.files.length, a.fresh.length, eventList(cfg, a.files)));
          store.log(name, `wake ${a.files.length} (${a.fresh.length} new)`);
          break;
        }
        case "notify": {
          const shown = notifyMac(a.title, a.body, cfg.brain?.quietHours);
          rt.alerts = [{ at: Date.now(), title: a.title, body: a.body }, ...(rt.alerts ?? [])].slice(0, 5); // 安静时段没弹也记着，早上 bot status 看得到
          store.log(name, `notify ${a.title}${shown ? "" : " (quiet, not shown)"}`);
          break;
        }
        case "tidy":
          startTidy(cfg);
          break;
        case "handoff": {
          hc.send(a.worker.address, L.handoff(a.ctx, a.limit, CLI, name, taskOf(name, a.worker.name)));
          store.appendState(name, L.stHandoff(a.worker.name, a.ctx));
          store.log(name, `handoff ${a.worker.name}: ctx ${a.ctx}`);
          break;
        }
        case "reap": {
          // 动手前再确认一次标签：只收自己 bot 的 worker
          const info = a.worker.state === "finished" ? a.worker : hc.get(a.worker.address);
          if (info && info.labels && info.labels["bot.name"] !== name) {
            store.log(name, `reap skipped ${a.worker.name}: label bot.name=${info.labels["bot.name"]}`);
            break;
          }
          hc.killAndRemove(a.worker.address);
          store.appendState(name, L.stReapAuto(a.worker.name, a.reason));
          store.log(name, `reap ${a.worker.name}: ${a.reason}`);
          break;
        }
      }
    } catch (e) {
      store.log(name, `action ${a.type} failed: ${e.message}`);
      if (a.type === "start") {
        rt.brainAddress = null;
        if (a.resume) rt.sessionId = null; // 接不上原来的会话：下一轮开新会话
      }
      if (a.type === "wake") Object.assign(rt, a.prev); // 没叫醒：下一轮重试，而不是等 30 分钟
    }
  }
  renameSpace(cfg, rt);
}

/** 给左栏插件看的快照。 */
export function writeUiState(cfg, rt, { brain, workers, inbox, ctx = 0, spend = null }) {
  const name = cfg.name;
  const pending = store.approvals(name).filter((a) => a.status === "pending");
  const out = store.outbox(name);
  const state = {
    name,
    title: cfg.title || name,
    avatar: cfg.avatar || "🤖",
    enabled: cfg.enabled,
    brain: brain ? { address: brain.address, status: brain.status ?? null, startedMs: rt.brainStartedMs ?? null } : null,
    space: rt.spaceId ?? null,
    workers: workers.filter((w) => w.state !== "finished").map((w) => ({ name: w.name, address: w.address, status: w.status ?? null })),
    inbox: inbox.length,
    approvals: pending.map((a) => ({ id: a.id, title: a.title })),
    outbox: out.slice(0, 10).map((o) => ({ id: o.id, title: o.title, seen: o.seen })),
    unread: out.filter((o) => !o.seen).length,
    now: store.nowLine(name),
    sleeping: !brain && Boolean(rt.asleep),
    resumable: Boolean(rt.asleep && rt.sessionId),
    ctxTokens: brain || rt.asleep ? ctx : 0,
    rotateTokens: rotateLine(cfg, rt),
    spend,
    backoffUntil: rt.backoffUntil && rt.backoffUntil > Date.now() ? rt.backoffUntil : null,
    alerts: rt.alerts ?? [],
    updatedMs: Date.now(),
  };
  store.writeJson(internal(name, "state.json"), state);
  return state;
}

// ---------------- 一轮 ----------------

function lock() {
  const dir = path.join(BOTS_HOME, ".tick.lock");
  try {
    fs.mkdirSync(dir);
  } catch {
    let age = Infinity;
    try {
      age = Date.now() - fs.statSync(dir).mtimeMs;
    } catch {}
    if (age < 5 * MIN) return null;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  const release = () => fs.rmSync(dir, { recursive: true, force: true });
  release.touch = () => {
    try {
      const t = new Date();
      fs.utimesSync(dir, t, t);
    } catch {}
  };
  return release;
}

// 首次进新文件夹时 Claude Code 会问两件事：信任这个文件夹、允许 CLAUDE.md 导入外部文件。
// 全开模式的 bot 由守护进程替用户点“是”（用户选了全开，就是不想被这些框拦住）；受限模式照旧等用户自己点。
export const FIRST_RUN_DIALOGS = ["Yes, I trust this folder", "Yes, allow external imports"];
export function pickDialog(screen) {
  const yes = FIRST_RUN_DIALOGS.find((y) => screen.includes(y));
  if (!yes) return null;
  return { yes, selected: screen.includes(`❯ ${yes}`) };
}
function answerFirstRunDialogs(cfg, address) {
  let screen = hc.read(address, 40);
  const d = pickDialog(screen);
  if (!d) return;
  if (!d.selected) {
    hc.keys(address, "down");
    screen = hc.read(address, 40);
  }
  if (pickDialog(screen)?.selected) {
    hc.keys(address, "enter");
    store.log(cfg.name, `auto-answered first-run dialog: ${d.yes}`);
  }
}

/**
 * 这个 bot 最近一次“真有事”的时间：处理完的事件（inbox/done）和发给用户的报告（outbox）里最新的修改时间。
 * 不算守护进程自己写的 STATE.md、记忆整理和周复盘自己的报告、复盘事件本身，免得它们互相触发、每天每周都跑。
 */
export function lastActivity(name) {
  const SELF = /记忆整理|memory-tidy|周复盘|weekly-retro|schedule-retro/;
  let latest = 0;
  for (const dir of [path.join(botDir(name), "outbox"), path.join(botDir(name), "inbox", "done")]) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !SELF.test(f));
    } catch {}
    for (const f of files) {
      try {
        latest = Math.max(latest, fs.statSync(path.join(dir, f)).mtimeMs);
      } catch {}
    }
  }
  return latest;
}

export function tickBot(name, terminals, now = Date.now()) {
  const cfg = store.loadConfig(name);
  const live = terminals.filter((t) => t.state === "live");
  const brain = live.find((t) => t.name === brainName(name)) ?? null;
  for (const t of terminals) if (t.state === "finished" && t.name === brainName(name)) hc.killAndRemove(t.address); // 旧 brain 的记录
  const workers = terminals.filter((t) => isWorkerOf(name, t.name));
  const brainInfo = brain ? hc.get(brain.address) : null;
  const inbox = store.inboxItems(name);
  const prev = store.loadRuntime(name);
  let stateMtime = 0;
  try {
    stateMtime = fs.statSync(path.join(botDir(name), "STATE.md")).mtimeMs;
  } catch {}
  const activityMtime = lastActivity(name);
  const dirs = [...usage.projectDirs(name), ...new Set(usage.notedSessions(name).map((s) => s.dir))];
  const ctxOf = (sid) => (sid ? usage.contextTokens(usage.transcriptOf(sid, usage.PROJECTS, dirs)) : 0);
  const ctx = ctxOf(prev.sessionId);
  // 只量可能要交接的 worker（在干活、还没让它交接过）：每量一个要读 512KB 记录尾巴
  const asked = prev.handoffAsked ?? [];
  const workerSids = workers.length ? usage.workerSessions(name) : {};
  const candidates = !handoffTokens(cfg) ? [] : workers.filter((w) => w.state === "live" && !IDLE.has(w.status) && workerSids[w.name] && !asked.includes(workerSids[w.name]));
  const workerCtx = Object.fromEntries(candidates.map((w) => [w.name, ctxOf(workerSids[w.name])]));
  // 状态为空、已经安静够久的 worker：再看会话记录最后写入的时间，确认它是真的不动了（没到时候不去找记录，免得每轮扫目录）
  const silentLimit = reapSilentHours(cfg) * 60 * MIN;
  const workerActiveMs = {};
  for (const w of workers) {
    const since = prev.workerSilentSince?.[w.name];
    if (w.state !== "live" || w.status || !silentLimit || since == null || now - since <= silentLimit || !workerSids[w.name]) continue;
    try {
      workerActiveMs[w.name] = fs.statSync(usage.transcriptOf(workerSids[w.name], usage.PROJECTS, dirs)).mtimeMs;
    } catch {}
  }
  let spend = null;
  try {
    const ledger = usage.scan(name, { now });
    const t = usage.today(ledger, now);
    const w = usage.total(ledger, usage.lastDays(7, now));
    spend = { todayUsd: t.usd, todayTokens: t.tokens, weekUsd: w.usd, weekTokens: w.tokens };
  } catch (e) {
    store.log(name, `usage scan failed: ${e.message}`);
  }
  const { actions, rt } = decide({ cfg, rt: prev, brain, brainInfo, workers, inbox, now, stateMtime, activityMtime, ctx, workerCtx, workerSids, workerActiveMs, usageToday: spend?.todayUsd ?? 0 });
  apply(cfg, rt, actions, { brain });
  // 记忆整理会话也在 bot 家目录里起，同样会被首次运行的框拦住：没人点就一直挂着，夜里的整理也不会再起
  if (isOpen(cfg)) {
    for (const t of [brain, workers.find((w) => w.state === "live" && w.name === `${name}-${TIDY_TASK}`)]) {
      if (!t || t.status) continue;
      try {
        answerFirstRunDialogs(cfg, t.address);
      } catch {}
    }
  }
  // 新起的 brain 这一轮还不在 terminals 里：给界面一个占位
  const shownBrain = brain ?? (rt.brainAddress && actions.some((a) => a.type === "start") ? { address: rt.brainAddress, status: "starting" } : null);
  store.saveRuntime(name, rt);
  writeUiState(cfg, rt, { brain: actions.some((a) => a.type === "kill-brain" || a.type === "sleep") ? null : shownBrain, workers, inbox: store.inboxItems(name), ctx, spend });
  return actions;
}

// bot memory-tidy：现在就整理一次，并记成“今天整理过”，夜里不再重复跑。
export function tidyNow(name) {
  const unlock = lock();
  if (!unlock) throw new Error("守护进程正在对账，过几秒再试");
  try {
    const cfg = store.loadConfig(name);
    const rt = store.loadRuntime(name);
    rt.lastTidyMs = Date.now();
    rt.lastTidyDate = localDate(rt.lastTidyMs);
    store.saveRuntime(name, rt);
    return startTidy(cfg);
  } finally {
    unlock();
  }
}

// 改了 bot.json / CLAUDE.md / 技能后用：只换大脑（worker 不随大脑结束），新大脑读新配置。
export function restartBrain(name, { force = false, reason } = {}) {
  const unlock = lock();
  if (!unlock) throw new Error("守护进程正在对账，过几秒再试");
  try {
    const brain = hc.ls({ all: true }).find((t) => t.state === "live" && t.name === brainName(name));
    if (brain) {
      if (brain.status === "working" && !force) throw new Error(`大脑 ${brain.address} 正在干活。等它停下再重启，或者加 --force（这一轮会断掉，worker 不受影响）`);
      const rt = store.loadRuntime(name);
      rt.restartReason = reason || tr(store.loadConfig(name).lang).reasonRestart;
      store.saveRuntime(name, rt);
      hc.killAndRemove(brain.address);
    } else {
      // 睡着的 bot 也能重启：直接开新会话
      const rt = store.loadRuntime(name);
      if (rt.asleep) {
        rt.restartReason = reason || tr(store.loadConfig(name).lang).reasonRestart;
        store.saveRuntime(name, rt);
      }
    }
    return tickBot(name, hc.ls({ all: true })).map((a) => a.type);
  } finally {
    unlock();
  }
}

export function tick(only) {
  const unlock = lock();
  if (!unlock) return { skipped: "另一轮还在跑" };
  try {
    const terminals = hc.ls({ all: true });
    const result = {};
    for (const name of only ? [only] : store.listBots()) {
      unlock.touch(); // 一个 bot 可能要几十秒（起终端、发消息），别让别的进程以为锁过期
      try {
        result[name] = tickBot(name, terminals).map((a) => a.type);
      } catch (e) {
        result[name] = { error: e.message };
        try {
          store.log(name, `tick failed: ${e.stack || e.message}`);
        } catch {}
      }
    }
    return result;
  } finally {
    unlock();
  }
}

export function heartbeat() {
  store.writeJson(SUPERVISOR_FILE, { pid: process.pid, ts: Date.now(), cli: [NODE, CLI] });
}
