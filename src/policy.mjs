// 对账的决策：bot.json 是期望状态，hc 里的终端是实际状态，decide() 算出这一轮要补哪些差距。
// 这个文件只算不做：不碰文件、不碰时钟、不调 hc，所以好测。执行在 supervisor.mjs。
import { CLI } from "./paths.mjs";
import { localDate } from "./time.mjs";
import { dueEvents } from "./schedule.mjs";
import { tr } from "./i18n.mjs";

export const MIN = 60000;
export const IDLE = new Set(["idle", "done"]);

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
/** 这个收件箱事件是不是用户本人写的（留言、批复、反馈）。叫醒的优先级和简报里【用户】/【数据】的标记都认这一条。 */
export const isUserEvent = (file) => URGENT.test(file);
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

/**
 * 决定这一轮要做什么。
 * in: cfg, rt(上一轮的运行状态), brain(hc ls 记录或 null), brainInfo(hc get 记录或 null),
 *     workers(这个 bot 的 worker，hc ls 记录), inbox(待处理事件文件名), now
 * out: { actions, rt }
 * activityMtime：不是守护进程写的动静（outbox、inbox/done、memory/ 最新的修改时间）；守护进程自己天天往 STATE.md 追加，不能拿它判断“有没有事”
 * workerCtx：{ worker 终端名: 上下文 token }，量不到的不写
 * workerSids：{ worker 终端名: 会话 id }，“让它交接过”按会话记，同名的新 worker 重新算
 * workerActiveMs：{ worker 终端名: 会话记录最后写入的时间 }，只量状态为空的 worker
 */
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
  const urgent = inbox.some(isUserEvent);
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
