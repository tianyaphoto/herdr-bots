// 守护进程真的把事件原文和简报发给大脑：hc 换成一个只记参数的假脚本。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bots-wake-"));
const home = path.join(tmp, "bots");
const log = path.join(tmp, "hc.log");
const fake = path.join(tmp, "hc");
fs.writeFileSync(fake, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> "${log}"; done\nprintf '\\036' >> "${log}"\necho '{"address":"t9"}'\n`, { mode: 0o755 });
process.env.BOTS_HOME = home;
process.env.HC_BIN = fake;
const { apply } = await import("../src/supervisor.mjs");
const store = await import("../src/store.mjs");
const ledger = await import("../src/ledger.mjs");

const dir = (...rest) => path.join(home, "wk", ...rest);
for (const d of ["inbox", "approvals"]) fs.mkdirSync(dir(d), { recursive: true });
fs.writeFileSync(dir("bot.json"), JSON.stringify({ title: "叫醒测试" }));
fs.writeFileSync(dir("NOW.md"), "等回报\n");
fs.writeFileSync(dir("STATE.md"), "- 2026-12-15 09:00 派出 worker build\n");
const event = (file, kind, from, body) => fs.writeFileSync(dir("inbox", file), `---\nkind: ${kind}\nfrom: ${from}\n---\n\n${body}\n`);
event("20261215-1000-worker-build.md", "worker-build", "worker", "worker「build」回报：READY runs/x/handover-build.md");
event("20261215-1001-user-message.md", "user-message", "user", "用户说：先别发版");
const calls = () => fs.readFileSync(log, "utf8").split("\x1e").filter(Boolean).map((l) => l.split("\0").filter(Boolean)); // 提示词里有换行，调用之间用 \x1e 隔开
const cfg = store.loadConfig("wk");

test("A1 叫醒：发给大脑的那段话里有新事件的正文，旧事件只列文件名", () => {
  const files = store.inboxItems("wk");
  apply(cfg, {}, [{ type: "wake", files, fresh: [files[1]], prev: {} }], { brain: { address: "t1" } });
  const call = calls().at(-1);
  const text = call.at(-1);
  assert.deepEqual([call[0], call.at(-2)], ["send", "t1"]);
  assert.match(text, /^\[bot-supervisor\] .*收件箱有 2 件事待处理（新的 1 件）/);
  assert.match(text, /【用户】 用户留言（20261215-1001-user-message\.md）：用户说：先别发版/);
  assert.ok(text.includes("worker build 的回报（20261215-1000-worker-build.md）"), "不是新的也列着名字");
  assert.ok(!text.includes("READY runs/x"), "提醒过的事件不再重复正文");
});

test("叫醒：只是提醒（没有新事件）时不带原文段", () => {
  const files = store.inboxItems("wk");
  apply(cfg, {}, [{ type: "wake", files, fresh: [], prev: {} }], { brain: { address: "t1" } });
  assert.ok(!calls().at(-1).at(-1).includes("新事件的原文"));
});

test("A2 开新会话：启动提示词后面跟着简报（事件正文、worker、任务、流水账）", () => {
  ledger.append("wk", { kind: "dispatch", task: "build", repo: null });
  const rt = {};
  apply(cfg, rt, [{ type: "start", reason: "首次启动" }], { brain: null, workers: [{ name: "wk-build", status: "working", state: "live" }] });
  const run = calls().find((c) => c[0] === "run");
  const prompt = run.at(-1);
  assert.match(prompt, /^\[bot-supervisor\] .*这不是用户的话.*原因：首次启动/);
  assert.match(prompt, /—— 简报/);
  assert.match(prompt, /READY runs\/x\/handover-build\.md/);
  assert.match(prompt, /【用户】 用户留言.*先别发版/);
  assert.match(prompt, /在跑的 worker 1 个：\n- wk-build working/);
  assert.match(prompt, /- build RUNNING/);
  assert.match(prompt, /流水账最后 \d 行：/);
  assert.equal(rt.brainAddress, "t9");
});

test("睡醒接着原会话：带事件原文，不带整页简报", () => {
  const files = store.inboxItems("wk");
  fs.rmSync(log);
  apply(cfg, {}, [{ type: "start", reason: "睡着时来了新事件", resume: "11111111-1111-1111-1111-111111111111", files }], { brain: null });
  const prompt = calls().find((c) => c[0] === "run").at(-1);
  assert.match(prompt, /接着这个会话醒来/);
  assert.match(prompt, /用户说：先别发版/);
  assert.ok(!prompt.includes("—— 简报"));
});

test("自动收掉 worker 时账本记一笔", () => {
  apply(cfg, {}, [{ type: "reap", worker: { name: "wk-build", address: "t3", state: "finished" }, reason: "已退出" }], {});
  assert.equal(ledger.tasksOf("wk").get("build").reaped, true);
});
