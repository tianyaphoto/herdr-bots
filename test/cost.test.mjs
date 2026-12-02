// 休眠、按上下文换会话、安静时段、每日上限、每周复盘、用量账本
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bots-cost-"));
process.env.BOTS_HOME = path.join(tmp, "bots");
process.env.CLAUDE_PROJECTS_DIR = path.join(tmp, "projects");

const { decide, inQuiet, canResume, sleepMs, ROTATE_IDLE_MS, ROTATE_HARD_IDLE_MS, RETRO_ID } = await import("../src/supervisor.mjs");
const usage = await import("../src/usage.mjs");
const { claudeArgv } = await import("../src/settings.mjs");

const MIN = 60000;
const at = (s) => new Date(s).getTime();
const now = at("2026-11-30T12:00:00");
const types = (r) => r.actions.map((a) => a.type);
const base = { name: "yt", title: "YT", enabled: true, schedule: [], brain: { model: "opus", rotateHours: 24, sleepMinutes: 20 }, workers: { max: 2, model: "sonnet", reapIdleMinutes: 120 } };
const idle = { address: "t9", status: "idle" };
const awake = (extra = {}) => ({ brainStartedMs: now - 60 * MIN, sessionStartedMs: now - 60 * MIN, sessionId: "s1", ...extra });

test("默认：手机可见的 bot 不睡，其余闲 30 分钟睡；写了 sleepMinutes 以它为准", () => {
  assert.equal(sleepMs({ brain: {} }), 30 * MIN);
  assert.equal(sleepMs({ brain: { remote: true } }), 0);
  assert.equal(sleepMs({ brain: { remote: true, sleepMinutes: 15 } }), 15 * MIN);
  assert.equal(sleepMs({ brain: { sleepMinutes: 0 } }), 0);
});

test("闲够 sleepMinutes、没事件：睡，留着会话 id", () => {
  const r = decide({ cfg: base, rt: awake({ brainIdleSince: now - 21 * MIN }), brain: idle, now, ctx: 70000 });
  assert.deepEqual(types(r), ["sleep"]);
  assert.equal(r.rt.asleep, true);
  assert.equal(r.rt.sessionId, "s1");
  // 没闲够不睡；在干活不睡；有事件先叫醒不睡
  assert.deepEqual(types(decide({ cfg: base, rt: awake({ brainIdleSince: now - 10 * MIN }), brain: idle, now })), []);
  assert.deepEqual(types(decide({ cfg: base, rt: awake({ brainIdleSince: now - 30 * MIN }), brain: { address: "t9", status: "working" }, now })), []);
  assert.deepEqual(types(decide({ cfg: base, rt: awake({ brainIdleSince: now - 30 * MIN, lastWakeMs: now - 40 * MIN }), brain: idle, inbox: ["20261130-1150-user-message.md"], now })), ["wake"]);
});

test("worker 在忙也能睡：worker 不随大脑结束，回报会把它叫醒", () => {
  const workers = [{ name: "yt-a", address: "t3", status: "working", state: "live" }];
  assert.deepEqual(types(decide({ cfg: base, rt: awake({ brainIdleSince: now - 21 * MIN }), brain: idle, workers, now })), ["sleep"]);
});

test("睡着：没事件就一直睡；来了事件，会话还短就接着原来的会话", () => {
  const rt = awake({ asleep: true });
  assert.deepEqual(types(decide({ cfg: base, rt, brain: null, now })), []);
  const r = decide({ cfg: base, rt, brain: null, inbox: ["20261130-1200-worker-a.md"], now, ctx: 80000 });
  assert.deepEqual(types(r), ["start"]);
  assert.equal(r.actions[0].resume, "s1");
  assert.deepEqual(r.actions[0].files, ["20261130-1200-worker-a.md"]);
  assert.equal(r.rt.asleep, false);
  assert.deepEqual(r.rt.starts ?? [], [], "睡醒不算崩溃");
});

test("睡着醒来：会话太长或跑太久就开新会话", () => {
  const inbox = ["20261130-1200-worker-a.md"];
  assert.equal(decide({ cfg: base, rt: awake({ asleep: true }), brain: null, inbox, now, ctx: 130000 }).actions[0].resume, null);
  assert.equal(decide({ cfg: base, rt: awake({ asleep: true, sessionStartedMs: now - 25 * 3600000 }), brain: null, inbox, now, ctx: 60000 }).actions[0].resume, null);
  assert.equal(decide({ cfg: base, rt: awake({ asleep: true }), brain: null, inbox, now, ctx: 0 }).actions[0].resume, null, "找不到会话记录就不接");
  assert.equal(canResume({ brain: { rotateTokens: 200000 } }, { sessionId: "s", sessionStartedMs: now }, 150000, now), true);
});

test("上下文超过门槛、闲了几分钟：会睡的直接睡并丢掉会话 id，不睡的换新会话", () => {
  const rt = awake({ brainIdleSince: now - ROTATE_IDLE_MS - 1, baseCtx: 60000, baseCtxFor: "s1" });
  const r = decide({ cfg: base, rt, brain: idle, now, ctx: 125000 });
  assert.deepEqual(types(r), ["sleep"]);
  assert.equal(r.rt.sessionId, null);
  const noSleep = { ...base, brain: { ...base.brain, sleepMinutes: 0 } };
  const r2 = decide({ cfg: noSleep, rt, brain: idle, now, ctx: 125000 });
  assert.deepEqual(types(r2), ["kill-brain"]);
  assert.match(r2.actions[0].reason, /125k/);
  // 刚闲下来不换：你可能正在终端里跟它说话
  assert.deepEqual(types(decide({ cfg: noSleep, rt: awake({ brainIdleSince: now - MIN }), brain: idle, now, ctx: 125000 })), []);
  // 门槛可调
  assert.deepEqual(types(decide({ cfg: { ...noSleep, brain: { ...noSleep.brain, rotateTokens: 200000 } }, rt, brain: idle, now, ctx: 125000 })), []);
});

test("安静时段：不叫醒、不从睡眠里拉起；用户本人的话照样叫醒", () => {
  assert.ok(inQuiet("23:00-07:00", at("2026-11-30T02:00:00")));
  assert.ok(inQuiet("23:00-07:00", at("2026-11-30T23:30:00")));
  assert.ok(!inQuiet("23:00-07:00", at("2026-11-30T07:00:00")));
  assert.ok(inQuiet("12:00-13:00", at("2026-11-30T12:30:00")));
  assert.ok(!inQuiet("瞎写", now) && !inQuiet(undefined, now));
  const cfg = { ...base, brain: { ...base.brain, quietHours: "11:00-13:00" } };
  const rt = awake({ lastWakeMs: now - 60 * MIN });
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-worker-a.md"], now })), []);
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-user-message.md"], now })), ["wake"]);
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-feedback.md"], now })), ["wake"]);
  assert.deepEqual(types(decide({ cfg, rt: awake({ asleep: true }), brain: null, inbox: ["20261130-1150-schedule-x.md"], now })), []);
  // 安静时段里有事件压着，闲够了照样睡
  assert.deepEqual(types(decide({ cfg, rt: awake({ brainIdleSince: now - 25 * MIN }), brain: idle, inbox: ["20261130-1150-worker-a.md"], now })), ["sleep"]);
});

test("每日上限：到了就通知一次、不再自动叫醒；用户的话照样叫醒", () => {
  const cfg = { ...base, budget: { dailyUSD: 10 } };
  const rt = awake({ lastWakeMs: now - 60 * MIN });
  const r = decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-worker-a.md"], now, usageToday: 12 });
  assert.deepEqual(types(r), ["notify"]);
  assert.deepEqual(types(decide({ cfg, rt: r.rt, brain: idle, inbox: ["20261130-1150-worker-a.md"], now: now + MIN, usageToday: 12 })), [], "只通知一次");
  assert.deepEqual(types(decide({ cfg, rt: r.rt, brain: idle, inbox: ["20261130-1150-approved.md"], now: now + MIN, usageToday: 12 })), ["wake"]);
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-worker-a.md"], now, usageToday: 9 })), ["wake"]);
});

test("每周复盘：到点触发；那一周 STATE.md 没动过就跳过", () => {
  const cfg = { ...base, retro: { enabled: true, when: "weekly mon 09:30" } };
  const rt = awake({ lastFired: { [RETRO_ID]: at("2026-11-23T09:31:00") }, lastRetroMs: at("2026-11-23T09:31:00") });
  const r = decide({ cfg, rt, brain: { address: "t9", status: "working" }, now, stateMtime: at("2026-11-29T10:00:00") });
  assert.deepEqual(types(r), ["fire"]);
  assert.equal(r.actions[0].items[0].id, RETRO_ID);
  assert.match(r.actions[0].items[0].task, /PROTOCOL/);
  const quiet = decide({ cfg, rt, brain: { address: "t9", status: "working" }, now, stateMtime: at("2026-11-20T10:00:00") });
  assert.deepEqual(types(quiet), []);
  assert.ok(quiet.rt.lastFired[RETRO_ID] > rt.lastFired[RETRO_ID], "跳过也推进基线，不会下一轮又来");
  assert.deepEqual(types(decide({ cfg: { ...cfg, retro: { enabled: false, when: "weekly mon 09:30" } }, rt, brain: { address: "t9", status: "working" }, now, stateMtime: now })), []);
});

test("停用时清掉睡眠标记", () => {
  const r = decide({ cfg: { ...base, enabled: false }, rt: awake({ asleep: true }), brain: null, now });
  assert.equal(r.rt.asleep, false);
});

test("启动参数：新会话带 --session-id，睡醒带 --resume", () => {
  const a = claudeArgv(base, "brain", { model: "opus", title: "t", prompt: "p", session: { id: "abc" } });
  assert.deepEqual(a.slice(a.indexOf("--session-id"), a.indexOf("--session-id") + 2), ["--session-id", "abc"]);
  const b = claudeArgv(base, "brain", { model: "opus", title: "t", prompt: "p", session: { resume: "abc" } });
  assert.ok(b.includes("--resume") && !b.includes("--session-id"));
  assert.equal(b.at(-1), "p");
});

test("审查修正：worker 任务叫 feedback 不算用户的话", () => {
  const cfg = { ...base, brain: { ...base.brain, quietHours: "11:00-13:00" } };
  const rt = awake({ lastWakeMs: now - 60 * MIN });
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-worker-feedback.md"], now })), []);
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-bot-message-approved.md"], now })), []);
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, inbox: ["20261130-1150-feedback-2.md"], now })), ["wake"]);
});

test("审查修正：关进程失败、大脑还在，就清掉睡眠标记；之后它自己退出会被拉起", () => {
  const r = decide({ cfg: base, rt: awake({ asleep: true }), brain: { address: "t9", status: "working" }, now });
  assert.equal(r.rt.asleep, false);
  assert.deepEqual(types(decide({ cfg: base, rt: r.rt, brain: null, now: now + MIN })), ["start"]);
});

test("安静时段里大脑不在：有事件压着、没事件都不拉起（当它睡着）；用户的话才拉起", () => {
  const cfg = { ...base, brain: { ...base.brain, quietHours: "11:00-13:00" } };
  assert.deepEqual(types(decide({ cfg, rt: awake(), brain: null, inbox: ["20261130-1150-worker-a.md"], now })), []);
  const r = decide({ cfg, rt: awake(), brain: null, now });
  assert.deepEqual(types(r), []);
  assert.equal(r.rt.asleep, true);
  assert.deepEqual(types(decide({ cfg, rt: awake(), brain: null, inbox: ["20261130-1150-user-message.md"], now })), ["start"]);
});

test("门槛设得比新会话起步还低，也要比起步涨够 rotateGrowthTokens（默认 6 万）才换", () => {
  const cfg = { ...base, brain: { ...base.brain, sleepMinutes: 0, rotateTokens: 50000 } };
  const rt = awake({ brainIdleSince: now - 10 * MIN });
  const r1 = decide({ cfg, rt, brain: idle, now, ctx: 62000 });
  assert.deepEqual(types(r1), [], "新会话起步 6.2 万，第一次量到的当起点");
  assert.equal(r1.rt.baseCtx, 62000);
  assert.deepEqual(types(decide({ cfg, rt: r1.rt, brain: idle, now: now + MIN, ctx: 110000 })), []);
  assert.deepEqual(types(decide({ cfg, rt: r1.rt, brain: idle, now: now + MIN, ctx: 123000 })), ["kill-brain"]);
  // 涨幅门槛可调
  const small = { ...cfg, brain: { ...cfg.brain, rotateGrowthTokens: 20000 } };
  assert.deepEqual(types(decide({ cfg: small, rt: r1.rt, brain: idle, now: now + MIN, ctx: 83000 })), ["kill-brain"]);
});

test("起步量在开机那一轮做完、第一次闲下来时才量（中途量会偏小）", () => {
  const cfg = { ...base, brain: { ...base.brain, sleepMinutes: 0 } };
  const r1 = decide({ cfg, rt: awake(), brain: { address: "t9", status: "working" }, now, ctx: 65000 });
  assert.equal(r1.rt.baseCtx, undefined, "还在干开机那一轮：不量");
  const r2 = decide({ cfg, rt: r1.rt, brain: idle, now: now + MIN, ctx: 88000 });
  assert.equal(r2.rt.baseCtx, 88000);
});

test("起步就有 8.8 万的大脑：到 12 万不换（十几分钟换一次的老毛病），比起步涨够 6 万才换", () => {
  const cfg = { ...base, brain: { ...base.brain, sleepMinutes: 0 } };
  const rt = awake({ baseCtx: 88000, baseCtxFor: "s1", brainIdleSince: now - 10 * MIN });
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, now, ctx: 125000 })), []);
  assert.deepEqual(types(decide({ cfg, rt, brain: idle, now, ctx: 149000 })), ["kill-brain"]);
  assert.equal(canResume(cfg, rt, 125000, now), true, "睡醒时同一把尺子：还没到线就接着用");
  assert.equal(canResume(cfg, rt, 149000, now), false);
  // 起步小的大脑照旧按 rotateTokens 换
  const slim = awake({ baseCtx: 40000, baseCtxFor: "s1", brainIdleSince: now - 10 * MIN });
  assert.deepEqual(types(decide({ cfg, rt: slim, brain: idle, now, ctx: 121000 })), ["kill-brain"]);
});

test("强制线：上下文超过 rotateTokens 的 1.5 倍，收件箱有事也换，不再往旧会话里叫醒", () => {
  const cfg = { ...base, brain: { ...base.brain, sleepMinutes: 0 } };
  const inbox = ["20261130-1150-worker-a.md"];
  const seed = { baseCtx: 60000, baseCtxFor: "s1" };
  // 没到强制线（12 万 < 16 万 < 18 万）：照旧叫醒，不换
  assert.deepEqual(types(decide({ cfg, rt: awake({ ...seed, brainIdleSince: now - 2 * MIN }), brain: idle, inbox, now, ctx: 160000 })), ["wake"]);
  // 过了强制线、刚闲下来：先不叫醒也不换，等它闲满 1 分钟
  const r0 = decide({ cfg, rt: awake(seed), brain: idle, inbox, now, ctx: 185000 });
  assert.deepEqual(types(r0), []);
  assert.deepEqual(r0.rt.announced, [], "事件没通知过，留给新会话");
  // 闲满 1 分钟：换新会话，事件还在收件箱
  const r1 = decide({ cfg, rt: r0.rt, brain: idle, inbox, now: now + ROTATE_HARD_IDLE_MS, ctx: 185000 });
  assert.deepEqual(types(r1), ["kill-brain"]);
  assert.equal(r1.rt.rotating, true);
  assert.match(r1.actions[0].reason, /185k/);
  // 下一轮大脑不在了：开新会话，按“定期换新会话”接上
  const r2 = decide({ cfg, rt: r1.rt, brain: null, inbox, now: now + 2 * MIN, ctx: 0 });
  assert.deepEqual(types(r2), ["start"]);
  assert.deepEqual(r2.rt.announced, inbox);
  // 还在干活（没闲下来）不打断
  assert.deepEqual(types(decide({ cfg, rt: awake(seed), brain: { address: "t9", status: "working" }, inbox, now, ctx: 185000 })), []);
  // 强制线可调、可关（关了就回到老规矩：照旧叫醒）
  const rtIdle = awake({ ...seed, brainIdleSince: now - 2 * MIN });
  assert.deepEqual(types(decide({ cfg: { ...cfg, brain: { ...cfg.brain, rotateHardTokens: 150000 } }, rt: rtIdle, brain: idle, inbox, now, ctx: 160000 })), ["kill-brain"]);
  assert.deepEqual(types(decide({ cfg: { ...cfg, brain: { ...cfg.brain, rotateHardTokens: 0 } }, rt: rtIdle, brain: idle, inbox, now, ctx: 185000 })), ["wake"]);
  // 强制线设得比普通线还低：原因照样写上下文太长
  const low = decide({ cfg: { ...cfg, brain: { ...cfg.brain, rotateTokens: 200000, rotateHardTokens: 100000 } }, rt: rtIdle, brain: idle, inbox, now, ctx: 160000 });
  assert.match(low.actions[0].reason, /160k/);
  // 强制线的涨幅门槛是 1.5 倍（9 万）：起步 6 万、到 14 万还不强制
  assert.deepEqual(types(decide({ cfg: { ...cfg, brain: { ...cfg.brain, rotateHardTokens: 100000 } }, rt: rtIdle, brain: idle, inbox, now, ctx: 140000 })), ["wake"]);
});

test("强制线：会睡的 bot 收件箱空就睡并丢掉会话，有事就直接换；安静时段压着的事件不触发新会话", () => {
  const seed = { baseCtx: 60000, baseCtxFor: "s1", brainIdleSince: now - 2 * MIN };
  const r = decide({ cfg: base, rt: awake(seed), brain: idle, now, ctx: 185000 });
  assert.deepEqual(types(r), ["sleep"]);
  assert.equal(r.rt.sessionId, null);
  assert.deepEqual(types(decide({ cfg: base, rt: awake(seed), brain: idle, inbox: ["20261130-1150-worker-a.md"], now, ctx: 185000 })), ["kill-brain"]);
  const quietCfg = { ...base, brain: { ...base.brain, sleepMinutes: 0, quietHours: "11:00-13:00" } };
  const rq = decide({ cfg: quietCfg, rt: awake(seed), brain: idle, inbox: ["20261130-1150-worker-a.md"], now, ctx: 185000 });
  assert.deepEqual(types(rq), ["sleep"]);
  assert.equal(rq.rt.sessionId, null);
});

test("审查修正：复盘看的是 outbox / inbox/done 的动静，不看守护进程写的 STATE.md", () => {
  const cfg = { ...base, retro: { enabled: true, when: "weekly mon 09:30" } };
  const rt = awake({ lastFired: { [RETRO_ID]: at("2026-11-23T09:31:00") }, lastRetroMs: at("2026-11-23T09:31:00") });
  const r = decide({ cfg, rt, brain: { address: "t9", status: "working" }, now, stateMtime: now - MIN, activityMtime: at("2026-11-20T10:00:00") });
  assert.deepEqual(types(r), [], "STATE.md 刚被守护进程写过也不算");
});

test("lastActivity 不算记忆整理、周复盘自己的报告和复盘事件", async () => {
  const { lastActivity } = await import("../src/supervisor.mjs");
  const dir = path.join(process.env.BOTS_HOME, "act");
  fs.mkdirSync(path.join(dir, "outbox"), { recursive: true });
  fs.mkdirSync(path.join(dir, "inbox", "done"), { recursive: true });
  const put = (f, ms) => {
    fs.writeFileSync(f, "x");
    fs.utimesSync(f, ms / 1000, ms / 1000);
  };
  put(path.join(dir, "outbox", "2026-11-20-简报.md"), at("2026-11-20T10:00:00"));
  put(path.join(dir, "outbox", "2026-11-29-记忆整理-0300.md"), at("2026-11-29T03:05:00"));
  put(path.join(dir, "outbox", "2026-11-29-周复盘.md"), at("2026-11-29T20:10:00"));
  put(path.join(dir, "inbox", "done", "20261129-2000-schedule-retro.md"), at("2026-11-29T20:20:00"));
  assert.equal(lastActivity("act"), at("2026-11-20T10:00:00"));
  put(path.join(dir, "inbox", "done", "20261128-0900-user-message.md"), at("2026-11-28T09:00:00"));
  assert.equal(lastActivity("act"), at("2026-11-28T09:00:00"));
});

// ---- 用量账本 ----
const line = (o) => JSON.stringify(o) + "\n";
const asst = (id, model, u, ts = "2026-11-30T03:00:00Z") => line({ type: "assistant", timestamp: ts, message: { id, model, usage: u } });

test("账本：同一次调用的多个内容块只算一次；按模型族分；增量读、半行留到下次", () => {
  const dir = path.join(process.env.CLAUDE_PROJECTS_DIR, usage.encodeDir(path.join(process.env.BOTS_HOME, "yt")));
  const sub = `${dir}-runs`;
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(process.env.CLAUDE_PROJECTS_DIR, usage.encodeDir(path.join(process.env.BOTS_HOME, "ytx"))), { recursive: true });
  const u = { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 50000, output_tokens: 200 };
  const f = path.join(dir, "s1.jsonl");
  fs.writeFileSync(f, line({ type: "user", message: { content: "hi" } }) + asst("m1", "claude-opus-5-5", u) + asst("m1", "claude-opus-5-5", u) + asst("m2", "claude-opus-5-5", u));
  fs.writeFileSync(path.join(sub, "w.jsonl"), asst("m9", "claude-sonnet-5-5", u));
  fs.writeFileSync(path.join(process.env.CLAUDE_PROJECTS_DIR, usage.encodeDir(path.join(process.env.BOTS_HOME, "ytx")), "x.jsonl"), asst("m7", "claude-opus-5-5", u));
  const day = usage.lastDays(1, Date.parse("2026-11-30T03:00:00Z"))[0];
  let L = usage.scan("yt", { now: Date.parse("2026-11-30T03:00:00Z") });
  assert.equal(L.days[day].opus.calls, 2, "m1 的两行只算一次");
  assert.equal(L.days[day].sonnet.calls, 1, "子目录（worker）也算");
  assert.equal(Object.keys(L.files).length, 2, "别的 bot（ytx）不算");
  // 追加一行半：只记完整的那行
  const half = asst("m3", "claude-haiku-5-5", u);
  fs.appendFileSync(f, asst("m2", "claude-opus-5-5", u) + half.slice(0, 20));
  L = usage.scan("yt", { now: Date.parse("2026-11-30T03:00:00Z") });
  assert.equal(L.days[day].opus.calls, 2, "紧接着的同一个 m2 不重复算");
  assert.equal(L.days[day].haiku, undefined);
  fs.appendFileSync(f, half.slice(20));
  L = usage.scan("yt", { now: Date.parse("2026-11-30T03:00:00Z") });
  assert.equal(L.days[day].haiku.calls, 1);
  const t = usage.total(L, [day]);
  // opus 2 次：(10*4 + 200*20 + 1000*5 + 50000*0.2)/1e6 = 0.01904 一次
  assert.ok(Math.abs(t.byFamily.opus.usd - 2 * 0.01904) < 1e-9);
  assert.equal(usage.contextTokens(f), 51010, "上下文 = 最后一次调用读进去的 token");
  assert.equal(usage.transcriptOf("s1", process.env.CLAUDE_PROJECTS_DIR), f);
  // 子代理的记录在 <会话id>/subagents/ 下，也算
  fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
  fs.writeFileSync(path.join(dir, "s1", "subagents", "agent-1.jsonl"), asst("m20", "claude-haiku-5-5", u));
  L = usage.scan("yt", { now: Date.parse("2026-11-30T03:00:00Z") });
  assert.equal(L.days[day].haiku.calls, 2);
});

test("用量账本：从别的目录启动的 bot 只算登记过的会话，那个目录里用户自己的会话不算", () => {
  const u = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 };
  const work = path.join(tmp, "work space");
  const dir = path.join(process.env.CLAUDE_PROJECTS_DIR, usage.encodeDir(work));
  fs.mkdirSync(path.join(dir, "brain1", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(dir, "mine", "subagents"), { recursive: true });
  fs.writeFileSync(path.join(dir, "brain1.jsonl"), asst("a1", "claude-opus-5-5", u));
  fs.writeFileSync(path.join(dir, "worker1.jsonl"), asst("a2", "claude-sonnet-5-5", u));
  fs.writeFileSync(path.join(dir, "brain1", "subagents", "agent-1.jsonl"), asst("a3", "claude-haiku-5-5", u));
  fs.writeFileSync(path.join(dir, "mine.jsonl"), asst("a4", "claude-opus-5-5", u)); // 用户自己在这个目录开的会话
  fs.writeFileSync(path.join(dir, "mine", "subagents", "agent-1.jsonl"), asst("a5", "claude-opus-5-5", u));
  const t = Date.parse("2026-11-30T03:00:00Z");
  const day = usage.lastDays(1, t)[0];
  assert.equal(usage.scan("eng", { now: t }).days[day], undefined, "没登记就什么都不算");
  usage.noteSession("eng", "brain1", work);
  usage.noteSession("eng", "worker1", work, "eng-fix");
  const L = usage.scan("eng", { now: t });
  assert.deepEqual([L.days[day].opus.calls, L.days[day].sonnet.calls, L.days[day].haiku.calls], [1, 1, 1]);
  assert.equal(Object.keys(L.files).length, 3);
  assert.equal(usage.transcriptOf("brain1"), path.join(dir, "brain1.jsonl"), "找上下文长度用的记录也找得到");
  assert.deepEqual(usage.workerSessions("eng"), { "eng-fix": "worker1" }, "worker 的会话按终端名查得到");
});

test("安静时段：不休眠的 bot（sleepMinutes 0 / remote）闲下来也去睡；在干活的不打断", () => {
  const cfg = { ...base, brain: { ...base.brain, sleepMinutes: 0, remote: true, quietHours: "11:00-13:00" } };
  const r = decide({ cfg, rt: awake({ brainIdleSince: now - 10 * MIN }), brain: idle, now });
  assert.deepEqual(types(r), ["sleep"]);
  assert.equal(r.rt.asleep, true);
  assert.deepEqual(types(decide({ cfg, rt: awake({ brainIdleSince: null }), brain: { address: "t9", status: "working" }, now })), []);
  assert.deepEqual(types(decide({ cfg: { ...cfg, brain: { ...cfg.brain, quietHours: undefined } }, rt: awake({ brainIdleSince: now - 10 * MIN }), brain: idle, now })), [], "不在安静时段就照旧不睡");
});
