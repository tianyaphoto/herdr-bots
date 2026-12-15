// 守护进程的一轮“对账”：policy.mjs 的 decide() 算出要做什么，这里的 apply() 去真的执行。每轮幂等，崩了下一轮接着来。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as hc from "./hc.mjs";
import { BOTS_HOME, botDir, internal, brainName, isWorkerOf, taskOf, SUPERVISOR_FILE, SERVE_FILE, SERVE_TERMINAL, NODE, CLI, HERDR_APP } from "./paths.mjs";
import * as store from "./store.mjs";
import { decide, inQuiet, rotateLine, handoffTokens, reapSilentHours, MIN, IDLE } from "./policy.mjs";
import { writeSettings } from "./provision.mjs";
import { claudeArgv, isOpen, workDir, FIRST_RUN_DIALOGS } from "./settings.mjs";
import { startTidy, TIDY_TASK } from "./memory.mjs";
import { tr } from "./i18n.mjs";
import * as usage from "./usage.mjs";
import { fail } from "./fail.mjs";
import { describeEvent, inlineEvents, renderBrief } from "./brief.mjs";
import { reap } from "./worker.mjs";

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

const randomId = (p) => p + crypto.randomBytes(16).toString("hex");

const eventList = (cfg, files) =>
  files.slice(0, 6).map((f) => describeEvent(f, cfg.lang)).join(cfg.lang === "en" ? "; " : "、") + (files.length > 6 ? tr(cfg.lang).wakeMore(files.length) : "");

// 守护进程只能以“用户输入”的身份把话发进 Claude Code，手机上会显示成用户的气泡。
// 所以开头写明是谁发的、为什么发，原因要写准（不是用户做的事别写成用户），短到一眼看完。
function bootPrompt(cfg, reason) {
  return tr(cfg.lang).boot(cfg.title || cfg.name, reason);
}

function startBrain(cfg, rt, reason, { resume = null, files = [], workers = [] } = {}) {
  writeSettings(cfg);
  const name = brainName(cfg.name);
  const L = tr(cfg.lang);
  // 每个新会话自己定会话 id，守护进程才找得到它的记录（算上下文多长、睡醒接着用）
  const sid = resume || crypto.randomUUID();
  const prompt = resume ? `${L.wakeResume(files.length, eventList(cfg, files))}\n${inlineEvents(cfg.name, files, cfg.lang)}` : `${bootPrompt(cfg, reason)}\n\n${renderBrief(cfg.name, { lang: cfg.lang, workers })}`; // 简报：大脑不用再一样样去查收件箱、worker、任务、待批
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
    const spaces = JSON.parse(execFileSync(HERDR_APP, ["ls"], { timeout: 5000, encoding: "utf8" })).spaces ?? [];
    const current = spaces.find((sp) => sp.id === rt.spaceId)?.name;
    if (current !== undefined && current !== title) execFileSync(HERDR_APP, ["do", "space.rename", "--id", rt.spaceId, "--name", title], { timeout: 5000, stdio: "ignore" });
    rt.spaceNamed = title;
    rt.spaceCheckedMs = Date.now();
  } catch {} // Herdr 窗口没开就下次再试
}

const nap = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms) => Atomics.wait(nap, 0, 0, ms);
const QUIT_WAIT_MS = 10000;

/**
 * 结束大脑：闲着的先敲 /exit 让 Claude Code 自己退出（直接 kill 常来不及注销 Remote Control，
 * 手机上留下连不上的旧会话），等不到再杀。用 keys 不用 send：send 会把文字包成消息，不当斜杠命令。
 */
export function endBrain(address) {
  try {
    const info = hc.get(address);
    if (info?.state === "live" && IDLE.has(info.status?.state)) {
      hc.keys(address, "ctrl+u", "/", "e", "x", "i", "t"); // ctrl+u 先清掉输入框里没发的草稿
      pause(300); // 等斜杠命令菜单出来，回车才选中 /exit
      hc.keys(address, "enter");
      const end = Date.now() + QUIT_WAIT_MS;
      while (hc.get(address)?.state === "live" && Date.now() < end) pause(250);
    }
  } catch {} // 敲不进去、查不到：照旧杀
  hc.killAndRemove(address);
}

export function apply(cfg, rt, actions, { brain, workers = [] } = {}) {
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
          startBrain(cfg, rt, a.reason, { resume: a.resume, files: a.files, workers });
          store.log(name, `start brain (${a.resume ? `resume ${a.resume}` : a.reason}) -> ${rt.brainAddress}`);
          break;
        case "sleep":
          if (brain) endBrain(brain.address);
          store.appendState(name, L.stSleep(a.reason));
          store.log(name, `sleep: ${a.reason}`);
          break;
        case "kill-brain":
          if (brain) endBrain(brain.address);
          store.appendState(name, L.stKill(a.reason));
          store.log(name, `kill brain: ${a.reason}`);
          break;
        case "wake": {
          // 新事件的原文跟在通知后面：大脑不用为了看一句 READY 再花一轮去读文件
          hc.send(brain.address, [L.wake(a.files.length, a.fresh.length, eventList(cfg, a.files)), inlineEvents(name, a.fresh, cfg.lang)].filter(Boolean).join("\n"));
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
          reap(name, a.worker, L.stReapAuto(a.worker.name, a.reason));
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
  const pending = store.pendingApprovals(name);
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

// 同一时间只有一轮对账在跑（守护进程的定时轮、bot start / restart / tick 手动触发的轮）。
const lock = () => store.dirLock(path.join(BOTS_HOME, ".tick.lock"), 5 * MIN);
/** 拿着对账锁做一件事；锁被占着就抛错。 */
function locked(fn) {
  const unlock = lock();
  if (!unlock) throw new Error("守护进程正在对账，过几秒再试");
  try {
    return fn();
  } finally {
    unlock();
  }
}

// 首次进新文件夹的确认框（FIRST_RUN_DIALOGS）：全开模式的 bot 由守护进程替用户点“是”
// （用户选了全开，就是不想被这些框拦住）；受限模式照旧等用户自己点。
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
  apply(cfg, rt, actions, { brain, workers });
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
  return locked(() => {
    const cfg = store.loadConfig(name);
    const rt = store.loadRuntime(name);
    rt.lastTidyMs = Date.now();
    rt.lastTidyDate = store.localDate(rt.lastTidyMs);
    store.saveRuntime(name, rt);
    return startTidy(cfg);
  });
}

// 改了 bot.json / CLAUDE.md / 技能后用：只换大脑（worker 不随大脑结束），新大脑读新配置。
export function restartBrain(name, { force = false, reason } = {}) {
  return locked(() => {
    const brain = hc.ls({ all: true }).find((t) => t.state === "live" && t.name === brainName(name));
    if (brain?.status === "working" && !force) throw new Error(`大脑 ${brain.address} 正在干活。等它停下再重启，或者加 --force（这一轮会断掉，worker 不受影响）`);
    const rt = store.loadRuntime(name);
    // 睡着的 bot 也能重启：直接开新会话。既没在跑也没睡着的（崩了、停用了）不记原因，照常走崩溃退避
    if (brain || rt.asleep) {
      rt.restartReason = reason || tr(store.loadConfig(name).lang).reasonRestart;
      store.saveRuntime(name, rt);
    }
    if (brain) endBrain(brain.address);
    return tickBot(name, hc.ls({ all: true })).map((a) => a.type);
  });
}

// beat：守护进程传 heartbeat，每个 bot 前都报一次活（一轮里几个大脑一起结束，可能要几十秒）
export function tick(only, beat = () => {}) {
  const unlock = lock();
  if (!unlock) return { skipped: "另一轮还在跑" };
  try {
    const terminals = hc.ls({ all: true });
    if (!only) ensureServe(terminals);
    const result = {};
    for (const name of only ? [only] : store.listBots()) {
      unlock.touch(); // 一个 bot 可能要几十秒（起终端、发消息），别让别的进程以为锁过期
      try {
        beat();
      } catch {}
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

// 手机网页（bot serve on 开的）：和大脑一样放在 hc 终端里，没了就拉起来。
let serveStartedMs = 0;
function ensureServe(terminals, now = Date.now()) {
  try {
    const cfg = store.readJson(SERVE_FILE, null);
    if (!cfg?.enabled || terminals.some((t) => t.state === "live" && t.name === SERVE_TERMINAL)) return;
    if (now - serveStartedMs < 5 * MIN) return; // 一起来就退（比如端口被占）：别每 20 秒拉一次
    serveStartedMs = now;
    for (const t of terminals) if (t.name === SERVE_TERMINAL) hc.killAndRemove(t.address); // 退出了的旧记录占着名字
    hc.run(["/usr/bin/env", `BOTS_HOME=${BOTS_HOME}`, NODE, CLI, "serve"], { name: SERVE_TERMINAL, cwd: BOTS_HOME, parent: false, notify: false });
  } catch (e) {
    console.error("bot serve 没拉起来：", e.message);
  }
}

export function heartbeat() {
  store.writeJson(SUPERVISOR_FILE, { pid: process.pid, ts: Date.now(), cli: [NODE, CLI] });
}

/** 守护进程本体：每 intervalSec 秒对账一轮，每 30 分钟体检一次。 */
export async function supervise(intervalSec) {
  const { doctorAlerts } = await import("./doctor.mjs"); // 体检要用 settings、guard 等，别的命令用不上
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const sup = store.readJson(SUPERVISOR_FILE, null);
  if (sup && sup.pid !== process.pid && Date.now() - sup.ts < 90000 && alive(sup.pid)) fail(`守护进程已经在跑（pid ${sup.pid}）`);
  console.log(`bots 守护进程启动，每 ${intervalSec} 秒对账一次。Ctrl+C 停。`);
  let lastDoctor = 0;
  for (;;) {
    // 每 30 分钟体检一次，新问题弹通知（同一个问题一天只提醒一次）；所有启用的 bot 都在安静时段就推迟，不弹
    const allQuiet = () => store.listBots().map(store.tryLoadConfig).filter((c) => c && c.enabled !== false).every((c) => inQuiet(c.brain?.quietHours, Date.now()));
    if (Date.now() - lastDoctor > 30 * 60000 && !allQuiet()) {
      lastDoctor = Date.now();
      try {
        const bad = doctorAlerts(notifyMac).filter((r) => r.level !== "ok");
        if (bad.length) console.log(new Date().toLocaleTimeString(), "体检：", bad.map((r) => r.msg).join("；"));
      } catch (e) {
        console.error("体检失败：", e.message);
      }
    }
    let r = {};
    try {
      r = tick(undefined, heartbeat);
    } catch (e) {
      console.error(new Date().toLocaleTimeString(), "tick 失败：", e.message); // hc 偶尔超时：下一轮再来，别让进程退出
    }
    try {
      heartbeat();
    } catch {}
    const acted = Object.entries(r).filter(([, v]) => Array.isArray(v) ? v.length : true);
    if (acted.length) console.log(new Date().toLocaleTimeString(), JSON.stringify(Object.fromEntries(acted)));
    await new Promise((res) => setTimeout(res, intervalSec * 1000));
  }
}
