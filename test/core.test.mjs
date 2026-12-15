import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWhen, lastOccurrence, dueEvents } from "../src/schedule.mjs";
import { decide, CRASH_LIMIT, BOOT_GRACE_MS, WAKE_REMIND_MS } from "../src/policy.mjs";
import { brainSettings, workerSettings, claudeArgv, mcpConfig, skillOverrides, BRAIN_UNUSED_TOOLS } from "../src/settings.mjs";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const at = (s) => new Date(s).getTime();
const MIN = 60000;

test("日程写法", () => {
  assert.deepEqual(parseWhen("daily 10:30"), { kind: "daily", h: 10, min: 30 });
  assert.deepEqual(parseWhen("weekly mon 09:30"), { kind: "weekly", dow: 1, h: 9, min: 30 });
  assert.deepEqual(parseWhen("every 6h"), { kind: "every", ms: 6 * 3600000 });
  assert.throws(() => parseWhen("周一早上"));
});

test("最近一次应触发时间", () => {
  // 2026-11-30 是周一
  assert.equal(lastOccurrence(parseWhen("weekly mon 09:30"), at("2026-11-30T09:29:00")), at("2026-11-23T09:30:00"));
  assert.equal(lastOccurrence(parseWhen("weekly mon 09:30"), at("2026-11-30T09:30:00")), at("2026-11-30T09:30:00"));
  assert.equal(lastOccurrence(parseWhen("daily 10:30"), at("2026-11-30T08:00:00")), at("2026-11-29T10:30:00"));
});

test("第一次见到只记基线；到点触发一次；睡过头补一次", () => {
  const sched = [{ id: "w", when: "weekly mon 09:30" }];
  const t0 = at("2026-11-29T12:00:00");
  let r = dueEvents(sched, {}, t0);
  assert.equal(r.due.length, 0);
  assert.equal(r.fired.w, t0);
  r = dueEvents(sched, r.fired, at("2026-11-30T09:31:00"));
  assert.equal(r.due.length, 1);
  r = dueEvents(sched, r.fired, at("2026-11-30T09:45:00"));
  assert.equal(r.due.length, 0, "同一次不重复触发");
  // 睡了两周，醒来只补一次
  r = dueEvents(sched, { w: at("2026-11-30T09:31:00") }, at("2026-12-15T08:00:00"));
  assert.equal(r.due.length, 1);
});

const cfg = { name: "yt", title: "YT", enabled: true, schedule: [], brain: { model: "opus", rotateHours: 24, sleepMinutes: 0 }, workers: { max: 2, model: "sonnet", reapIdleMinutes: 120 } };
const types = (r) => r.actions.map((a) => a.type);
const now = at("2026-11-30T12:00:00");

test("brain 不在就拉起，记下启动时间和已告知的事件", () => {
  const r = decide({ cfg, rt: {}, brain: null, inbox: ["a.md"], now });
  assert.deepEqual(types(r), ["start"]);
  assert.equal(r.rt.brainStartedMs, now);
  assert.deepEqual(r.rt.announced, ["a.md"]);
});

test("反复崩溃就退避并通知，退避期间不拉起", () => {
  const rt = { starts: Array.from({ length: CRASH_LIMIT }, (_, i) => now - i * MIN) };
  const r = decide({ cfg, rt, brain: null, now });
  assert.deepEqual(types(r), ["notify"]);
  assert.ok(r.rt.backoffUntil > now);
  const r2 = decide({ cfg, rt: r.rt, brain: null, now: now + MIN });
  assert.deepEqual(types(r2), []);
});

test("停用时结束 brain，日程只推进基线不触发", () => {
  const c = { ...cfg, enabled: false, schedule: [{ id: "d", when: "daily 10:00" }] };
  const r = decide({ cfg: c, rt: { lastFired: { d: now - 3 * 86400000 } }, brain: { address: "t9", status: "idle" }, now });
  assert.deepEqual(types(r), ["kill-brain"]);
  assert.equal(r.rt.lastFired.d, now);
});

test("有新事件、brain 闲着才叫醒；忙的时候不打扰；刚启动不打扰", () => {
  const rt = { brainStartedMs: now - 10 * MIN, announced: ["a.md"], lastWakeMs: now - MIN };
  assert.deepEqual(types(decide({ cfg, rt, brain: { address: "t9", status: "idle" }, inbox: ["a.md", "b.md"], now })), ["wake"]);
  assert.deepEqual(types(decide({ cfg, rt, brain: { address: "t9", status: "working" }, inbox: ["a.md", "b.md"], now })), []);
  assert.deepEqual(types(decide({ cfg, rt: { ...rt, brainStartedMs: now - BOOT_GRACE_MS / 2 }, brain: { address: "t9", status: "idle" }, inbox: ["a.md", "b.md"], now })), []);
  // 旧事件没处理：30 分钟后再提醒一次
  assert.deepEqual(types(decide({ cfg, rt, brain: { address: "t9", status: "done" }, inbox: ["a.md"], now })), []);
  assert.deepEqual(types(decide({ cfg, rt: { ...rt, lastWakeMs: now - WAKE_REMIND_MS - 1 }, brain: { address: "t9", status: "done" }, inbox: ["a.md"], now })), ["wake"]);
});

test("卡在批准框只通知一次，不重复", () => {
  const rt = { brainStartedMs: now - 10 * MIN };
  const brain = { address: "t9", name: "bot-yt", status: "blocked", turn: 3 };
  const r = decide({ cfg, rt, brain, now });
  assert.deepEqual(types(r), ["notify"]);
  assert.deepEqual(types(decide({ cfg, rt: r.rt, brain, now: now + MIN })), []);
});

test("worker 闲置超时被收掉，退出的也收掉", () => {
  const rt = { brainStartedMs: now - 10 * MIN, workerIdleSince: { "yt-a": now - 121 * MIN } };
  const workers = [
    { name: "yt-a", address: "t10", status: "idle", state: "live" },
    { name: "yt-b", address: "t11", status: "working", state: "live" },
    { name: "yt-c", address: "t12", state: "finished" },
  ];
  const r = decide({ cfg, rt, brain: { address: "t9", status: "working" }, workers, now });
  assert.deepEqual(r.actions.filter((a) => a.type === "reap").map((a) => a.worker.name).sort(), ["yt-a", "yt-c"]);
});

test("会话跑满 rotateHours 且闲着、没事件、没 worker 在忙：换新会话", () => {
  const rt = { brainStartedMs: now - 25 * 3600000, brainIdleSince: now - 6 * MIN };
  const r = decide({ cfg, rt, brain: { address: "t9", status: "idle" }, now });
  assert.deepEqual(types(r), ["kill-brain"]);
  assert.equal(r.rt.rotating, true);
  assert.deepEqual(types(decide({ cfg, rt, brain: { address: "t9", status: "idle" }, workers: [{ name: "yt-a", status: "working", state: "live" }], now })), []);
  const next = decide({ cfg, rt: r.rt, brain: null, now: now + MIN });
  assert.equal(next.actions[0].reason, "定期换新会话");
});

test("Herdr 换掉的空间 id 跟着记", () => {
  const r = decide({ cfg, rt: { spaceId: "spMine", spaceNamed: "YT" }, brain: { address: "t9", status: "working" }, brainInfo: { labels: { "herdr.space": "spHerdr", "herdr.tab": "tbX" } }, now });
  assert.equal(r.rt.spaceId, "spHerdr");
  assert.equal(r.rt.spaceNamed, null);
  assert.equal(r.rt.tabId, "tbX");
});

test("权限：dontAsk；brain 不能上网、不能 commit、不能改自己的规矩；worker 不能再派 worker", () => {
  const c = { ...cfg, permissions: { brainWritable: ["~/x/pool.md", "~/x/reviews"], workerBash: ["python3 ~/s.py *"] } };
  const b = brainSettings(c).permissions;
  assert.equal(b.defaultMode, "dontAsk");
  assert.ok(b.deny.includes("WebSearch") && b.deny.includes("Bash(git commit*)") && b.deny.includes("Agent"));
  assert.ok(b.deny.some((d) => d.endsWith("/yt/bot.json)")));
  assert.ok(b.allow.some((a) => a.endsWith("/x/pool.md)")), "带扩展名的只放行这一个文件");
  assert.ok(b.allow.some((a) => a.endsWith("/x/reviews/**)")));
  // 单个 / 开头在 Claude Code 里是“相对设置文件”：文件规则一律 ~/ 或 // 开头
  for (const r of [...b.allow, ...b.deny]) if (/^(Edit|Write)\(\//.test(r)) assert.ok(r.startsWith("Edit(//") || r.startsWith("Write(//"), r);
  assert.ok(b.allow.includes("Edit(~/x/pool.md)"));
  const w = workerSettings(c).permissions;
  assert.ok(w.allow.includes("WebSearch"));
  assert.ok(w.allow.includes("Bash(python3 ~/s.py *)") && w.allow.some((a) => /Bash\(python3 \/.+\/s\.py \*\)/.test(a)), "~ 和绝对路径两种都放行");
});

test("权限收紧（独立审查 2026-11-29）：bot 命令钉死子命令和名字；不许 hc、find、rg；不许写会被自动加载的指令文件", () => {
  const c = { ...cfg, permissions: { brainWritable: ["~/x/pool.md", "~/x/reviews"], workerWritable: ["~/x/reviews"] } };
  const b = brainSettings(c).permissions;
  const w = workerSettings(c).permissions;
  const botRules = (list) => list.filter((a) => a.includes("/bin/bot"));
  // brain：只有 worker/workers/reap/tell/peek/done/notify，且第二个词必须是自己的名字
  for (const r of botRules(b.allow)) assert.match(r, /\/bin\/bot (worker|workers|reap|tell|peek|done|notify|usage|peers|note|brief|tasks|verify) yt( \*)?\)$/, r);
  assert.ok(!botRules(b.allow).some((r) => / (approve|reject|send|feedback|new|start|stop|install|report|serve) /.test(r)));
  // worker：只能 report 给自己的 bot
  assert.deepEqual(botRules(w.allow), [w.allow.find((a) => a.includes("/bin/bot report yt *"))]);
  for (const s of [b, w]) {
    assert.ok(s.deny.includes("Bash(hc *)"));
    assert.ok(!s.allow.some((a) => /^Bash\((find|rg|hc|mv|yt-dlp) /.test(a)), "能执行命令或越界写文件的不放");
    for (const f of ["CLAUDE.md", "CLAUDE.local.md", "**/CLAUDE.md", ".claude/**"]) {
      assert.ok(s.deny.some((d) => d.endsWith(`/yt/${f})`) && d.startsWith("Edit(")), `家目录 ${f}`);
      assert.ok(s.deny.includes(`Edit(~/x/reviews/${f})`), `可写目录 ${f}`);
    }
  }
});

test("钩子 = 护栏（默认开）+ bot.json 的 hooks；关掉护栏就只剩自己的；默认不许读密钥和登录凭据", () => {
  const plain = brainSettings({ ...cfg, permissions: {} });
  assert.ok(plain.hooks.PreToolUse[0].hooks[0].command.endsWith(`guard pre ${cfg.name}`));
  assert.match(plain.hooks.PreToolUse[0].hooks[0].command, /BOTS_HOME=/, "护栏钩子也带上 BOTS_HOME");
  assert.ok(plain.hooks.PostToolUse[0].hooks[0].command.endsWith(`guard post ${cfg.name}`));
  for (const f of ["~/.ssh/**", "~/.aws/**", "**/.env*", "~/.claude.json"]) assert.ok(plain.permissions.deny.includes(`Read(${f})`), f);
  const own = { matcher: "Bash", hooks: [{ type: "command", command: "x" }] };
  const c = { ...cfg, hooks: { PreToolUse: [own] }, permissions: { extraDeny: ["Edit(~/notes/**)"] } };
  for (const s of [brainSettings(c), workerSettings(c)]) {
    assert.equal(s.hooks.PreToolUse.length, 2, "护栏 + 自己的");
    assert.deepEqual(s.hooks.PreToolUse[1], own);
  }
  const off = { ...c, guardrails: { enabled: false } };
  assert.deepEqual(brainSettings(off).hooks, { PreToolUse: [own] });
  assert.equal(brainSettings({ ...cfg, guardrails: { enabled: false } }).hooks, undefined);
  const open = brainSettings({ ...cfg, permissions: { mode: "open" } });
  assert.ok(open.hooks.PreToolUse, "全开模式也挂护栏");
  assert.ok(brainSettings(c).permissions.deny.includes("Edit(~/notes/**)") && workerSettings(c).permissions.deny.includes("Edit(~/notes/**)"));
});

test("停用时连 worker 一起收（worker 不随 brain 结束）", () => {
  const c = { ...cfg, enabled: false };
  const r = decide({ cfg: c, rt: {}, brain: { address: "t9", status: "idle" }, workers: [{ name: "yt-a", address: "t10", status: "working", state: "live" }], now });
  assert.deepEqual(types(r).sort(), ["kill-brain", "reap"]);
});

test("写错的日程只跳过这一项并通知一次，bot 照常运转", () => {
  const c = { ...cfg, schedule: [{ id: "bad", when: "周一早上" }, { id: "ok", when: "daily 10:00" }] };
  const r = decide({ cfg: c, rt: { brainStartedMs: now - MIN }, brain: { address: "t9", status: "working" }, now });
  assert.deepEqual(types(r), ["notify"]);
  assert.equal(r.rt.lastFired.ok, now);
  assert.deepEqual(types(decide({ cfg: c, rt: r.rt, brain: { address: "t9", status: "working" }, now: now + MIN })), []);
});

test("runtime.json 丢了：会话时长退回 hc 的创建时间，照样能换新会话", () => {
  const r0 = decide({ cfg, rt: {}, brain: { address: "t9", status: "idle" }, brainInfo: { created_ms: now - 30 * 3600000, labels: {} }, now });
  assert.deepEqual(types(r0), [], "刚看到它闲下来：先等几分钟，免得你正在终端里跟它说话");
  const r = decide({ cfg, rt: r0.rt, brain: { address: "t9", status: "idle" }, brainInfo: { created_ms: now - 30 * 3600000, labels: {} }, now: now + 6 * MIN });
  assert.deepEqual(types(r), ["kill-brain"]);
});

test("worker 名字只认自己 bot 的前缀，不把 brain 当 worker", async () => {
  const { isWorkerOf, BOT_RE } = await import("../src/paths.mjs");
  assert.ok(isWorkerOf("yt", "yt-review"));
  assert.ok(!isWorkerOf("yt", "ytshorts-review"));
  assert.ok(!isWorkerOf("bot", "bot-youtube"));
  assert.ok(!BOT_RE.test("yt-shorts") && BOT_RE.test("youtube"));
});

test("启动参数：--add-dir 后面紧跟 -n，提示词在最后", () => {
  const c = { ...cfg, permissions: { brainWritable: ["~/x/pool.md", "~/x/reviews"] } };
  const argv = claudeArgv(c, "brain", { model: "opus", title: "bot yt", prompt: "hi" });
  const i = argv.indexOf("--add-dir");
  assert.ok(i > 0);
  assert.equal(argv[argv.length - 1], "hi");
  assert.equal(argv[argv.length - 3], "-n");
  assert.equal(new Set(argv.slice(i + 1, argv.length - 3)).size, argv.length - 4 - i, "目录去重");
  assert.ok(argv.includes("--strict-mcp-config") && argv.includes("dontAsk"));
});

test("禁令不写 Write(...)（Edit 禁令已经拦 Write）", () => {
  for (const s of [brainSettings(cfg), workerSettings(cfg)]) assert.ok(!s.permissions.deny.some((d) => d.startsWith("Write(")));
});

test("Remote Control：只在 brain.remote 打开时给大脑加，worker 永远不加", () => {
  const off = claudeArgv(cfg, "brain", { model: "opus", title: "t", prompt: "p" });
  assert.ok(!off.includes("--remote-control"));
  const c = { ...cfg, title: "测试", avatar: "🤖", brain: { ...cfg.brain, remote: true }, permissions: { brainWritable: ["~/x/d"] } };
  const on = claudeArgv(c, "brain", { model: "opus", title: "t", prompt: "p" });
  const i = on.indexOf("--remote-control");
  assert.ok(i > 0 && on[i + 1] === "🤖 测试 · bot");
  assert.ok(i < on.indexOf("--add-dir"), "名字不能被 --add-dir 吞掉");
  assert.ok(!claudeArgv(c, "worker", { model: "sonnet", title: "t", prompt: "p" }).includes("--remote-control"));
});

test("effort：写了就带 --effort，写错的忽略", () => {
  const a = claudeArgv(cfg, "brain", { model: "opus", effort: "medium", title: "t", prompt: "p" });
  assert.equal(a[a.indexOf("--model") + 1], "opus");
  assert.equal(a[a.indexOf("--effort") + 1], "medium");
  assert.ok(!claudeArgv(cfg, "brain", { model: "opus", effort: "mid", title: "t", prompt: "p" }).includes("--effort"));
  assert.ok(!claudeArgv(cfg, "brain", { model: "opus", title: "t", prompt: "p" }).includes("--effort"));
});

test("bot restart：手动重启不算崩溃，退避中也照样起", () => {
  const now = 10_000_000;
  const rt = { starts: [now - 1000, now - 2000, now - 3000], backoffUntil: now + 60_000, brainStartedMs: now - 5000, restartReason: "用户改了配置，要求重启" };
  const { actions, rt: out } = decide({ cfg, rt, brain: null, now });
  const start = actions.find((a) => a.type === "start");
  assert.ok(start && start.reason === "用户改了配置，要求重启");
  assert.equal(out.starts.length, 3, "没多记一次启动");
  assert.equal(out.restartReason, null);
  assert.equal(out.backoffUntil, null);
});

test("open 模式：加载用户设置、跳过确认、不限 MCP；只留自己写的 extraDeny；默认仍是锁死的", () => {
  const c = { ...cfg, permissions: { mode: "open", extraDeny: ["Edit(~/x.md)"] }, settings: { enabledPlugins: { "telegram@claude-plugins-official": false } } };
  assert.deepEqual(workerSettings(c).permissions.deny, ["Edit(~/x.md)"]);
  assert.deepEqual(brainSettings(c).permissions.deny, ["Edit(~/x.md)", ...BRAIN_UNUSED_TOOLS], "大脑另外禁掉用不上的工具，见下面的专门测试");
  for (const s of [brainSettings(c), workerSettings(c)]) {
    assert.equal(s.permissions.defaultMode, "bypassPermissions");
    assert.equal(s.permissions.allow, undefined);
    assert.equal(s.enabledPlugins["telegram@claude-plugins-official"], false);
  }
  for (const role of ["brain", "worker"]) {
    const a = claudeArgv(c, role, { model: "opus", title: "t", prompt: "p" });
    assert.equal(a[a.indexOf("--setting-sources") + 1], "user,project,local");
    assert.equal(a[a.indexOf("--permission-mode") + 1], "bypassPermissions");
    assert.ok(!a.includes("--strict-mcp-config"));
  }
  const locked = claudeArgv(cfg, "worker", { model: "sonnet", title: "t", prompt: "p" });
  assert.ok(locked.includes("dontAsk") && locked.includes("--strict-mcp-config") && locked.includes("project,local"));
  assert.equal(brainSettings(cfg).permissions.defaultMode, "dontAsk");
});

test("启动命令带上 BOTS_HOME（PATH 的两种情况见 claude-argv.test.mjs）", () => {
  const a = claudeArgv(cfg, "worker", { model: "sonnet", title: "t", prompt: "p" });
  assert.equal(a[0], "/usr/bin/env");
  assert.ok(a.some((x) => x.startsWith("BOTS_HOME=")), "会话里带上 BOTS_HOME");
});

test("首次启动的确认框：认得出、知道选中的是不是“是”", async () => {
  const { pickDialog } = await import("../src/supervisor.mjs");
  assert.equal(pickDialog("✻ Wrangling…"), null);
  assert.deepEqual(pickDialog(" ❯ No, exit\n   Yes, I trust this folder"), { yes: "Yes, I trust this folder", selected: false });
  assert.deepEqual(pickDialog("   No, disable external imports\n  ❯ Yes, allow external imports"), { yes: "Yes, allow external imports", selected: true });
});

test("bot 之间发消息：受限模式两边都要点名，全开模式不用", async () => {
  const { messageBlocked } = await import("../src/settings.mjs");
  const locked = (name, p = {}) => ({ name, permissions: p });
  const open = (name) => ({ name, permissions: { mode: "open" } });
  assert.match(messageBlocked(open("a"), open("a")), /自己/);
  assert.equal(messageBlocked(open("a"), open("b")), null);
  assert.match(messageBlocked(locked("a"), open("b")), /talksTo/);
  assert.equal(messageBlocked(locked("a", { talksTo: ["b"] }), open("b")), null);
  assert.match(messageBlocked(open("a"), locked("b")), /acceptsFrom/);
  assert.equal(messageBlocked(locked("a", { talksTo: ["b"] }), locked("b", { acceptsFrom: ["a"] })), null);
  // 受限的大脑只能以自己的名义、发给点名的 bot
  const allow = brainSettings({ ...cfg, permissions: { talksTo: ["b"] } }).permissions.allow;
  assert.ok(allow.some((r) => r.endsWith(` msg ${cfg.name} b *)`)));
  assert.ok(!allow.some((r) => / msg /.test(r) && !r.endsWith(` msg ${cfg.name} b *)`)));
  assert.ok(!brainSettings(cfg).permissions.allow.some((r) => / msg /.test(r)), "没点名就没有 msg");
});

test("PROTOCOL.md 从框架模板渲染，变量都替换掉", async () => {
  const { renderProtocol } = await import("../src/provision.mjs");
  const t = renderProtocol("yt");
  assert.ok(!t.includes("{{"), "还有没替换的变量");
  assert.ok(t.includes(" msg yt ") && t.includes("和别的 bot 协作"));
  assert.ok(t.includes("你只做三件事：拆解、编排、验收"));
});

test("协议分两份：核心每次都读要短，细则遇到才读；两份都渲染、大脑都改不了", async () => {
  const { renderProtocol } = await import("../src/provision.mjs");
  const { gateCheck } = await import("../src/guard.mjs");
  const { botDir } = await import("../src/paths.mjs");
  for (const lang of ["zh", "en"]) {
    const core = renderProtocol("yt", lang);
    const more = renderProtocol("yt", lang, "/w/space", undefined, "PROTOCOL-more.md");
    assert.ok(core.includes(`${botDir("yt")}/PROTOCOL-more.md`), "核心里用完整路径指向细则（不在家目录启动的 bot 也找得到）");
    assert.ok(!more.includes("{{") && !more.includes("/w/space"), "细则变量替换掉，启动目录说明只加在核心");
    assert.ok(more.includes(lang === "en" ? "## User feedback" : "## 用户反馈") && more.includes(" usage yt"));
    // 核心每次调用都要重读：给个预算，免得又慢慢长回去（渲染后，含命令完整路径；拆之前约 18KB / 20KB）
    assert.ok(Buffer.byteLength(core) < (lang === "en" ? 12000 : 11500), `${lang} 核心协议 ${Buffer.byteLength(core)} 字节，超预算`);
  }
  const deny = brainSettings({ ...cfg, permissions: {} }).permissions.deny;
  assert.ok(deny.some((d) => d.endsWith("/PROTOCOL-more.md)")));
  assert.ok(gateCheck("Edit", { file_path: "/Users/x/bots/yt/PROTOCOL-more.md" }), "护栏也拦（全开模式靠它）");
});

test("bot.json 默认：权限全开、worker 上限 3、夜里整理记忆；写了 locked 就受限", async () => {
  const { withDefaults } = await import("../src/store.mjs");
  const d = withDefaults("x", {});
  assert.equal(d.permissions.mode, "open");
  assert.equal(d.workers.max, 3);
  assert.deepEqual([d.memoryTidy.enabled, d.memoryTidy.at], [true, "03:00"]);
  assert.equal(withDefaults("x", { permissions: { mode: "locked", workerWeb: false } }).permissions.mode, "locked");
  assert.equal(withDefaults("x", { workers: { max: 5 } }).workers.max, 5);
  const a = claudeArgv(d, "brain", { model: "opus", title: "t", prompt: "p" });
  assert.equal(a[a.indexOf("--permission-mode") + 1], "bypassPermissions");
});

test("整理记忆的会话永远受限：只能改 memory/ 和 outbox/，不能跑命令、不能联网", async () => {
  const { tidySettings } = await import("../src/settings.mjs");
  const open = { ...cfg, permissions: { mode: "open" } };
  const s = tidySettings(open).permissions;
  assert.equal(s.defaultMode, "dontAsk");
  for (const d of ["Bash", "WebSearch", "WebFetch", "Agent"]) assert.ok(s.deny.includes(d), d);
  assert.ok(s.allow.every((r) => !/^(Edit|Write)\(/.test(r) || /\/(memory|outbox)\/\*\*\)$/.test(r)), "只许写 memory/ outbox/");
  const a = claudeArgv(open, "tidy", { model: "sonnet", title: "t", prompt: "p" });
  assert.equal(a[a.indexOf("--permission-mode") + 1], "dontAsk");
  assert.ok(a.includes("--strict-mcp-config") && a[a.indexOf("--setting-sources") + 1] === "project,local");
  assert.ok(a.some((x) => x.endsWith("tidy-settings.json")));
});

test("夜里整理记忆：过了时间、今天没整理过、上次之后有动静才跑；整理完闲下来半分钟就收", async () => {
  const { tidyDue } = await import("../src/policy.mjs");
  const c = { ...cfg, memoryTidy: { enabled: true, at: "03:00" } };
  const night = at("2026-11-30T03:30:00");
  assert.equal(tidyDue(c, {}, night - 3600000, at("2026-11-30T02:59:00")), false, "没到点");
  assert.equal(tidyDue(c, {}, night - 3600000, night), true);
  assert.equal(tidyDue(c, { lastTidyDate: "2026-11-30" }, night, night), false, "今天整理过");
  assert.equal(tidyDue(c, { lastTidyMs: night - 1000 }, night - 2000, night), false, "上次之后没动静");
  assert.equal(tidyDue({ ...c, memoryTidy: { enabled: false } }, {}, night, night), false);
  const brain = { name: "bot-yt", status: "idle", state: "live" };
  const first = decide({ cfg: c, rt: { brainStartedMs: night - 3600000 }, brain, brainInfo: { created_ms: night - 3600000 }, now: night, stateMtime: night - 60000 });
  assert.ok(!types(first).includes("tidy"), "第一次见到只记基线");
  const r = decide({ cfg: c, rt: { brainStartedMs: night - 3600000, lastTidyMs: night - 86400000, lastTidyDate: "2026-11-29" }, brain, brainInfo: { created_ms: night - 3600000 }, now: night, stateMtime: night - 60000 });
  assert.ok(types(r).includes("tidy"));
  assert.equal(r.rt.lastTidyDate, "2026-11-30");
  const tidy = { name: "yt-memory-tidy", status: "done", state: "live" };
  const r2 = decide({ cfg: c, rt: { ...r.rt, workerIdleSince: { "yt-memory-tidy": night - 40000 } }, brain, brainInfo: { created_ms: night - 3600000 }, workers: [tidy], now: night, stateMtime: night - 60000 });
  assert.ok(r2.actions.some((x) => x.type === "reap" && x.worker.name === "yt-memory-tidy"));
  assert.ok(!types(r2).includes("tidy"), "已经在整理就不再起");
});

test("doctor：登录快过期、卡在确认框、崩溃退避、事件没人处理都报出来", async () => {
  const { authCheck, botChecks } = await import("../src/doctor.mjs");
  const t = at("2026-12-01T12:00:00");
  assert.equal(authCheck({ loggedIn: false }, t).level, "fail");
  assert.equal(authCheck({ loggedIn: true, loginExpiresAt: "2026-12-10T00:00:00Z" }, t).level, "ok");
  assert.equal(authCheck({ loggedIn: true, loginExpiresAt: "2026-12-03T00:00:00Z" }, t).level, "warn");
  assert.equal(authCheck({ loggedIn: true, loginExpiresAt: "2026-12-01T20:00:00Z" }, t).level, "fail");
  const ids = (args) => botChecks({ name: "yt", cfg, now: t, ...args }).map((x) => `${x.key}:${x.level}`);
  assert.ok(ids({ brain: null }).includes("yt:brain:fail"));
  assert.ok(ids({ brain: null, rt: { asleep: true } }).includes("yt:brain:ok"), "睡着不算挂了");
  assert.ok(ids({ brain: { status: null }, screen: "❯ No, exit\n  Yes, I trust this folder" }).includes("yt:dialog:fail"));
  assert.ok(ids({ brain: null, rt: { backoffUntil: t + 60000 } }).includes("yt:backoff:fail"));
  assert.ok(ids({ brain: { status: "idle" }, inbox: [{ f: "a.md", mtimeMs: t - 3600000 }] }).includes("yt:inbox:warn"));
  assert.ok(ids({ brain: { status: "idle" }, approvals: [{ id: "x", status: "pending", createdMs: t - 3 * 86400000 }] }).includes("yt:approvals:warn"));
  assert.deepEqual(ids({ brain: { status: "done" } }), ["yt:brain:ok"]);
  assert.deepEqual(ids({ cfg: { ...cfg, enabled: false } }), ["yt:enabled:ok"]);
});

test("叫醒通知把收件箱文件名翻成人话", async () => {
  const { describeEvent } = await import("../src/brief.mjs");
  assert.equal(describeEvent("20261129-1933-worker-xr-script.md"), "worker xr-script 的回报（20261129-1933-worker-xr-script.md）");
  assert.match(describeEvent("20261129-1848-bot-message-history.md"), /^bot history 发来的消息/);
  assert.match(describeEvent("20261129-1249-user-message-2.md"), /^用户留言/);
  assert.match(describeEvent("20261129-2118-worker-s-50678901.md"), /^worker s-50678901 的回报/);
  assert.match(describeEvent("20261130-0900-schedule-daily-check.md"), /^定时任务 daily-check 到点/);
  assert.match(describeEvent("20261129-1321-approved.md"), /^用户批了一条待批/);
});

test("lang: en 的 bot：启动原因、叫醒通知、协议都是英文；默认中文", async () => {
  const { renderProtocol } = await import("../src/provision.mjs");
  const { describeEvent } = await import("../src/brief.mjs");
  const { tr } = await import("../src/i18n.mjs");
  const en = { ...cfg, lang: "en" };
  const r = decide({ cfg: en, rt: {}, brain: null, now });
  assert.equal(r.actions.find((a) => a.type === "start").reason, "first start");
  assert.equal(decide({ cfg, rt: {}, brain: null, now }).actions.find((a) => a.type === "start").reason, "首次启动");
  assert.equal(describeEvent("20261129-2118-worker-s-50678901.md", "en"), "a report from worker s-50678901 (20261129-2118-worker-s-50678901.md)");
  assert.match(tr("en").boot("HN", "first start"), /^\[bot-supervisor\] ⚙️ Not from the user/);
  const p = renderProtocol("yt", "en");
  assert.ok(p.includes("You do three things: decompose, orchestrate, verify") && !p.includes("{{"));
  assert.ok(renderProtocol("yt").includes("你只做三件事"));
});

test("cwd：从别的目录启动时，家目录用 --add-dir 加进来并让它的 CLAUDE.md 加载；不写 cwd 一切照旧；整理记忆不受影响", async () => {
  const { workDir, startsAway } = await import("../src/settings.mjs");
  const { botDir } = await import("../src/paths.mjs");
  const { renderProtocol } = await import("../src/provision.mjs");
  const os = await import("node:os");
  const c = { ...cfg, cwd: "~/workspace", permissions: { mode: "open" } };
  assert.equal(workDir(c), path.join(os.homedir(), "workspace"));
  assert.equal(workDir(cfg), botDir(cfg.name));
  assert.ok(startsAway(c) && !startsAway(cfg) && !startsAway({ ...cfg, cwd: botDir(cfg.name) }));
  const ENV = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1";
  for (const role of ["brain", "worker"]) {
    const a = claudeArgv(c, role, { model: "opus", title: "t", prompt: "p", session: { id: "sid" } });
    assert.ok(a.indexOf(ENV) > 0 && a.indexOf(ENV) < a.indexOf("--model"), "环境变量放在 claude 前面");
    assert.equal(a[a.indexOf("--add-dir") + 1], botDir(c.name));
    assert.equal(a[a.indexOf("--session-id") + 1], "sid");
    assert.deepEqual(a.slice(-3), ["-n", "t", "p"]);
  }
  const plain = claudeArgv({ ...cfg, permissions: { mode: "open" } }, "brain", { model: "opus", title: "t", prompt: "p" });
  assert.ok(!plain.includes(ENV) && !plain.includes("--add-dir"));
  const tidy = claudeArgv(c, "tidy", { model: "sonnet", title: "t", prompt: "p" });
  assert.ok(!tidy.includes(ENV) && !tidy.includes("--add-dir"));
  const p = renderProtocol("yt", "zh", "/w/space");
  assert.ok(p.includes("从 `/w/space` 启动") && p.includes(`${botDir("yt")}/NOW.md`) && !p.includes("{{"));
  assert.ok(p.indexOf("/w/space") < p.indexOf("你只做三件事"), "说明在开头");
  assert.ok(renderProtocol("yt", "en", "/w/space").includes("starts in `/w/space`"));
  assert.ok(!renderProtocol("yt").includes("/w/space"));
  const { botChecks } = await import("../src/doctor.mjs");
  const cwdCheck = (dir) => botChecks({ name: "yt", cfg: { ...cfg, cwd: dir } }).find((x) => x["key"] === "yt:cwd");
  assert.equal(cwdCheck("/no/such/dir-xyz")?.level, "fail");
  assert.equal(cwdCheck(os.tmpdir()), undefined);
});

// ---- 省缓存读取（2026-12-02）----

const handoffs = (r) => r.actions.filter((a) => a.type === "handoff").map((a) => a.worker.name);
const busyBrain = { address: "t9", status: "working" };
const hWorkers = [
  { name: "yt-big", address: "t10", status: "working", state: "live" },
  { name: "yt-small", address: "t11", status: "working", state: "live" },
  { name: "yt-done", address: "t12", status: "idle", state: "live" },
];
const hCtx = { "yt-big": 250000, "yt-small": 90000, "yt-done": 300000 };

test("worker 上下文超过上限且在干活：让它交接，只说一次；同名新 worker 重新算", () => {
  const r = decide({ cfg, rt: { brainStartedMs: now - 10 * MIN }, brain: busyBrain, workers: hWorkers, workerCtx: hCtx, now });
  assert.deepEqual(handoffs(r), ["yt-big"], "闲着的、没超的不管");
  assert.equal(r.actions.find((a) => a.type === "handoff").limit, 200000);
  assert.deepEqual(handoffs(decide({ cfg, rt: r.rt, brain: busyBrain, workers: hWorkers, workerCtx: hCtx, now: now + MIN })), []);
  assert.deepEqual(decide({ cfg, rt: r.rt, brain: busyBrain, workers: [], now: now + 2 * MIN }).rt.handoffAsked, []);
});

test("workers.handoffTokens 调上限，0 = 关", () => {
  const rt = { brainStartedMs: now - 10 * MIN };
  const withLimit = (n) => ({ ...cfg, workers: { ...cfg.workers, handoffTokens: n } });
  assert.deepEqual(handoffs(decide({ cfg: withLimit(0), rt, brain: busyBrain, workers: hWorkers, workerCtx: hCtx, now })), []);
  assert.deepEqual(handoffs(decide({ cfg: withLimit(80000), rt, brain: busyBrain, workers: hWorkers, workerCtx: hCtx, now })), ["yt-big", "yt-small"]);
});

test("大脑上下文太长：worker 在忙也换新会话；只是跑久了才等 worker", () => {
  const sid = "s1";
  const rt = { brainStartedMs: now - 2 * 3600000, sessionStartedMs: now - 2 * 3600000, brainIdleSince: now - 6 * MIN, sessionId: sid, baseCtxFor: sid, baseCtx: 60000 };
  const busy = [{ name: "yt-a", status: "working", state: "live" }];
  assert.deepEqual(types(decide({ cfg, rt, brain: { address: "t9", status: "idle" }, workers: busy, ctx: 300000, now })), ["kill-brain"]);
  const old = { ...rt, sessionStartedMs: now - 25 * 3600000 };
  assert.deepEqual(types(decide({ cfg, rt: old, brain: { address: "t9", status: "idle" }, workers: busy, ctx: 70000, now })), []);
});

test("worker 设置排除大脑协议，大脑不排除；保留 bot 自己写的排除项", () => {
  const open = { ...cfg, permissions: { mode: "open" } };
  for (const c of [open, cfg]) {
    assert.ok(workerSettings(c).claudeMdExcludes.some((p) => p.endsWith(path.join("yt", "PROTOCOL.md"))));
    assert.equal(brainSettings(c).claudeMdExcludes, undefined);
  }
  assert.ok(workerSettings({ ...open, settings: { claudeMdExcludes: ["/x"] } }).claudeMdExcludes.includes("/x"));
});

test("workers.mcp：worker 只连点名的 MCP，大脑不受影响", () => {
  const open = { ...cfg, permissions: { mode: "open" } };
  const argv = (c, role) => claudeArgv(c, role, { model: "sonnet", title: "t", prompt: "p" });
  assert.ok(!argv(open, "worker").includes("--strict-mcp-config"), "不写 mcp：照常");
  const some = { ...open, workers: { ...open.workers, mcp: [] } };
  const a = argv(some, "worker");
  assert.ok(a.includes("--strict-mcp-config") && a[a.indexOf("--mcp-config") + 1].endsWith("worker-mcp.json"));
  assert.ok(!argv(some, "brain").includes("--strict-mcp-config"), "大脑不受影响");
  // brain.mcp：大脑单独限制，不影响 worker
  const lean = { ...open, brain: { ...open.brain, mcp: [] } };
  const b = argv(lean, "brain");
  assert.ok(b.includes("--strict-mcp-config") && b[b.indexOf("--mcp-config") + 1].endsWith("brain-mcp.json"));
  assert.ok(!argv(lean, "worker").includes("--strict-mcp-config"), "worker 不受 brain.mcp 影响");
  assert.ok(!argv({ ...cfg, brain: { ...cfg.brain, mcp: ["context7"] } }, "brain").includes("--mcp-config"), "受限模式不抄密钥");
  assert.equal(argv(cfg, "worker").filter((x) => x === "--strict-mcp-config").length, 1, "受限模式不重复加");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
  try {
    const f = path.join(tmp, "claude.json");
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { context7: { command: "c7" }, octocode: { command: "o" } } }));
    assert.deepEqual(mcpConfig({ workers: { mcp: ["context7", "nope"] } }, "worker", f), { mcpServers: { context7: { command: "c7" } } }, "只抄点名的，找不到的跳过");
    assert.deepEqual(mcpConfig({ brain: { mcp: ["octocode"] }, workers: { mcp: ["context7"] } }, "brain", f), { mcpServers: { octocode: { command: "o" } } });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("大脑禁掉用不上的工具（两种模式都禁）；brain.keepTools 点名的留下；worker 不受影响", () => {
  const open = { ...cfg, permissions: { mode: "open" } };
  for (const c of [open, cfg]) {
    const deny = brainSettings(c).permissions.deny;
    for (const t of ["Agent", "Workflow", "EnterPlanMode", "CronCreate"]) assert.ok(deny.includes(t), t);
    assert.equal(new Set(deny).size, deny.length, "受限模式本来就禁 Agent、NotebookEdit：不重复");
  }
  for (const t of ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Skill", "WebSearch", "WebFetch"]) assert.ok(!BRAIN_UNUSED_TOOLS.includes(t), `${t} 是大脑干活要用的，不能进这张表`);
  const keep = brainSettings({ ...open, brain: { ...open.brain, keepTools: ["Agent", "没有这个工具"] } }).permissions.deny;
  assert.ok(!keep.includes("Agent") && keep.includes("Workflow"), "只放回点名的；写错的名字不出错");
  for (const bad of [5, true, {}, "Agent"]) assert.ok(brainSettings({ ...open, brain: { ...open.brain, keepTools: bad } }).permissions.deny.includes("Agent"), "keepTools 写错当没写，不抛");
  for (const c of [open, cfg]) assert.ok(!workerSettings(c).permissions.deny.includes("Workflow"), "worker 照旧（两种模式）");
});

test("brain.skills：大脑的技能清单只留点名的，其余逐个关掉；不写 = 不动；worker 不受影响", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skills-"));
  try {
    const roots = [tmp, path.join(tmp, "synced", "abc"), path.join(tmp, "proj")]; // 用户的、claude.ai 同步的、项目目录的
    for (const n of ["my-skill", "video-topic", "synced/abc/docx", "proj/local-skill"]) {
      fs.mkdirSync(path.join(tmp, n), { recursive: true });
      fs.writeFileSync(path.join(tmp, n, "SKILL.md"), "x");
    }
    fs.mkdirSync(path.join(tmp, "scripts")); // 不是技能（没有 SKILL.md）
    const withSkills = (skills) => ({ ...cfg, brain: { ...cfg.brain, skills } });
    assert.equal(skillOverrides(cfg, roots), null, "不写：不生成");
    assert.equal(skillOverrides(withSkills("my-skill"), roots), null, "写成字符串当没写，不能把技能全关了");
    const none = skillOverrides(withSkills([]), roots);
    for (const n of ["my-skill", "video-topic", "docx", "local-skill", "simplify", "dataviz"]) assert.equal(none[n], "off", n);
    assert.ok(!("scripts" in none) && !("synced" in none) && !("proj" in none));
    const some = skillOverrides(withSkills(["my-skill", "simplify"]), roots);
    assert.ok(!("my-skill" in some) && !("simplify" in some), "点名的不关（用户目录里的、Claude Code 自带的都算）");
    assert.equal(some["video-topic"], "off");
    assert.deepEqual(skillOverrides(withSkills([]), [path.join(tmp, "不存在")]).simplify, "off", "技能目录不存在也不出错");
    assert.ok(!("docx" in skillOverrides(withSkills(["anthropic-skills:docx"]), roots)), "照着清单里带前缀的名字写也认");
    // 不传 roots：真的去扫启动目录（cwd）的 .claude/skills
    fs.mkdirSync(path.join(tmp, "proj", ".claude", "skills", "cwd-skill"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "proj", ".claude", "skills", "cwd-skill", "SKILL.md"), "x");
    assert.equal(brainSettings({ ...withSkills([]), cwd: path.join(tmp, "proj") }).skillOverrides["cwd-skill"], "off");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const open = { ...cfg, permissions: { mode: "open" } };
  assert.equal(brainSettings(open).skillOverrides, undefined, "不写 brain.skills：设置里没有这一项");
  const lean = { ...open, brain: { ...open.brain, skills: [] }, settings: { skillOverrides: { simplify: "on" } } };
  const so = brainSettings(lean).skillOverrides;
  assert.equal(so.simplify, "on", "bot.json 的 settings.skillOverrides 优先");
  assert.equal(so.dataviz, "off");
  assert.deepEqual(workerSettings(lean).skillOverrides, { simplify: "on" }, "worker 只有 bot.json 自己写的，不被收窄");
  assert.equal(brainSettings({ ...cfg, brain: { ...cfg.brain, skills: [] } }).skillOverrides.dataviz, "off", "受限模式的大脑也收窄");
  assert.equal(workerSettings({ ...cfg, brain: { ...cfg.brain, skills: [] } }).skillOverrides, undefined, "受限模式的 worker 也不被收窄");
});

test("同名 worker 在两轮之间被重新派出（会话换了）：照样会被要求交接", () => {
  const w = [{ name: "yt-big", address: "t10", status: "working", state: "live" }];
  const r = decide({ cfg, rt: { brainStartedMs: now - 10 * MIN }, brain: busyBrain, workers: w, workerCtx: { "yt-big": 250000 }, workerSids: { "yt-big": "s-old" }, now });
  assert.deepEqual(handoffs(r), ["yt-big"]);
  const r2 = decide({ cfg, rt: r.rt, brain: busyBrain, workers: w, workerCtx: { "yt-big": 250000 }, workerSids: { "yt-big": "s-new" }, now: now + MIN });
  assert.deepEqual(handoffs(r2), ["yt-big"]);
});

test("workers.mcp 只管全开模式；worker-mcp.json 算密钥文件", async () => {
  const { gateCheck } = await import("../src/guard.mjs");
  const argv = (c) => claudeArgv(c, "worker", { model: "sonnet", title: "t", prompt: "p" });
  assert.ok(!argv({ ...cfg, workers: { ...cfg.workers, mcp: ["context7"] } }).includes("--mcp-config"), "受限模式不抄密钥");
  const deny = workerSettings({ ...cfg, permissions: {} }).permissions.deny;
  assert.ok(deny.some((d) => d.includes("worker-mcp.json")));
  assert.ok(gateCheck("Read", { file_path: "/Users/x/bots/yt/.bot/worker-mcp.json" }), "护栏也拦（全开模式靠它）");
  assert.ok(deny.some((d) => d.includes("brain-mcp.json")));
  assert.ok(gateCheck("Read", { file_path: "/Users/x/bots/yt/.bot/brain-mcp.json" }));
});
