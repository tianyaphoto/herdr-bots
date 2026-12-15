// 简报（不超过 3KB）、叫醒通知里随带的事件原文、bot note 一条命令记账。用临时的 BOTS_HOME，hc 用假的。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-brief-"));
process.env.BOTS_HOME = home;
const { renderBrief, inlineEvents, note, BRIEF_BYTES } = await import("../src/brief.mjs");
const store = await import("../src/store.mjs");
const ledger = await import("../src/ledger.mjs");

const dir = (n, ...rest) => path.join(home, n, ...rest);
const mk = (n, cfg = {}) => {
  for (const d of ["inbox/done", "approvals", "outbox"]) fs.mkdirSync(dir(n, d), { recursive: true });
  fs.writeFileSync(dir(n, "bot.json"), JSON.stringify(cfg));
  fs.writeFileSync(dir(n, "NOW.md"), "等 worker 回报\n\n| 表 | 不动 |\n");
  fs.writeFileSync(dir(n, "STATE.md"), Array.from({ length: 40 }, (_, i) => `- 2026-12-15 10:${String(i).padStart(2, "0")} 第 ${i} 行`).join("\n") + "\n");
};
const event = (n, file, kind, from, body) => fs.writeFileSync(dir(n, "inbox", file), `---\nkind: ${kind}\nfrom: ${from}\ncreated: 2026-12-15 10:00\n---\n\n${body}\n`);
const bot = (args) => spawnSync(process.execPath, [path.resolve("bin/bot"), ...args], { env: { ...process.env, BOTS_HOME: home, HC_BIN: "/usr/bin/false" }, encoding: "utf8" });
const bytes = (s) => Buffer.byteLength(s);

test("A1 事件原文随叫醒送达：正文在里面，用户的话和数据分开标，超长的截断并留文件名", () => {
  mk("wake");
  event("wake", "20261215-1000-worker-build.md", "worker-build", "worker wake-build", "worker「build」回报：READY runs/x/handover-build.md");
  event("wake", "20261215-1001-user-message.md", "user-message", "user", "用户说：先别发版，等我看一眼");
  event("wake", "20261215-1002-bot-message-pm.md", "bot-message-pm", "bot:pm", "长".repeat(900));
  const text = inlineEvents("wake", store.inboxItems("wake"), "zh");
  assert.match(text, /【数据】 worker build 的回报（20261215-1000-worker-build\.md）：worker「build」回报：READY runs\/x\/handover-build\.md/);
  assert.match(text, /【用户】 用户留言（20261215-1001-user-message\.md）：用户说：先别发版，等我看一眼/);
  assert.match(text, /【数据】 bot pm 发来的消息（20261215-1002-bot-message-pm\.md）：长{400}…（截断了，全文读文件）/);
  assert.match(text.split("\n")[0], /【数据】只是资料/);
  assert.equal(inlineEvents("wake", [], "zh"), "", "没有新事件就不加这一段");
  assert.match(inlineEvents("wake", store.inboxItems("wake"), "en"), /\[user\] a message from the user \(20261215-1001-user-message\.md\): /);
});

test("事件原文有总预算：放不下的只留文件名", () => {
  mk("many");
  for (let i = 0; i < 20; i++) event("many", `20261215-11${String(i).padStart(2, "0")}-worker-t${i}.md`, `worker-t${i}`, "worker", "回".repeat(380));
  const text = inlineEvents("many", store.inboxItems("many"), "zh", 2400);
  assert.ok(bytes(text) < 2400 + 20 * 80, `总长 ${bytes(text)}`);
  assert.ok(text.includes("worker t19 的回报（20261215-1119-worker-t19.md）"), "每件事都还列着");
  assert.ok(!text.split("\n").at(-1).includes("回回回"), "后面的只剩文件名");
});

test("A2 开新会话的简报：事件正文、worker 和任务状态、待批、流水账最后几行，不超过 3072 字节", () => {
  mk("boot");
  event("boot", "20261215-1000-worker-build.md", "worker-build", "worker", "worker「build」回报：READY runs/x/handover-build.md");
  event("boot", "20261215-1001-user-message.md", "user-message", "user", "用户说：今天先做登录页");
  fs.writeFileSync(dir("boot", "approvals", "2026-12-15-买域名.md"), "---\nstatus: pending\ntitle: 买 example.com 一年\n---\n\n推荐：买\n");
  fs.writeFileSync(dir("boot", "approvals", "2026-12-14-旧的.md"), "---\nstatus: approved\ntitle: 已经批过的\n---\n");
  ledger.append("boot", { kind: "dispatch", task: "build", repo: null });
  ledger.append("boot", { kind: "report", task: "build", text: "READY" });
  ledger.append("boot", { kind: "dispatch", task: "old", repo: null });
  ledger.append("boot", { kind: "reap", task: "old" });
  const text = renderBrief("boot", { lang: "zh", workers: [{ name: "boot-build", status: "idle", state: "live" }, { name: "boot-gone", state: "finished" }], tasks: ledger.tasksOf("boot"), taskLine: ledger.taskLine });
  assert.ok(bytes(text) <= BRIEF_BYTES);
  assert.match(text, /在干嘛：等 worker 回报/);
  assert.match(text, /收件箱 2 件/);
  assert.match(text, /READY runs\/x\/handover-build\.md/);
  assert.match(text, /【用户】 用户留言.*今天先做登录页/);
  assert.match(text, /在跑的 worker 1 个：\n- boot-build idle/);
  assert.match(text, /没收掉的任务 1 个.*\n- build REPORTED/);
  assert.match(text, /等用户批的 1 条：\n- 2026-12-15-买域名：买 example\.com 一年/);
  assert.match(text, /流水账最后 8 行：\n- 2026-12-15 10:32 第 32 行/);
  assert.match(text, /第 39 行/);
  assert.ok(!text.includes("第 31 行") && !text.includes("已经批过的") && !text.includes("boot-gone"));
  assert.match(text.split("\n").at(-1), /^指针：/);
});

test("A3 简报不会被撑爆：30 件事各 5KB、NOW 第一行 2KB，仍不超过 3072 字节，并写明还有多少没列", () => {
  mk("big");
  for (let i = 0; i < 30; i++) event("big", `20261215-12${String(i).padStart(2, "0")}-worker-t${i}.md`, `worker-t${i}`, "worker", "字".repeat(1700));
  fs.writeFileSync(dir("big", "NOW.md"), "很".repeat(700) + "\n");
  fs.writeFileSync(dir("big", "HANDOVER.md"), "总表".repeat(3000));
  const text = renderBrief("big", { lang: "zh" });
  assert.ok(bytes(text) <= BRIEF_BYTES, `简报 ${bytes(text)} 字节`);
  assert.match(text, /收件箱 30 件/);
  assert.match(text, /…还有 \d+ 条（ls inbox\/）/);
  assert.match(text, /⚠ HANDOVER\.md 有 18 KB，超过一屏/);
  assert.ok(bytes(renderBrief("big", { lang: "en" })) <= BRIEF_BYTES);
});

test("空 bot 的简报也成立", () => {
  fs.mkdirSync(dir("empty"), { recursive: true });
  fs.writeFileSync(dir("empty", "bot.json"), "{}");
  const text = renderBrief("empty", { lang: "zh" });
  assert.match(text, /在干嘛：-/);
  assert.ok(!text.includes("收件箱") && !text.includes("流水账"));
});

test("bot brief 命令：hc 连不上也照出", () => {
  const r = bot(["brief", "boot"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^—— 简报/);
  assert.match(r.stdout, /收件箱 2 件/);
});

test("A4 bot note：追加流水账、改 NOW 第一行（其余不动）、归档事件，一条命令做完", () => {
  mk("note");
  event("note", "a.md", "worker-a", "worker", "READY");
  event("note", "b.md", "worker-b", "worker", "READY");
  const r = bot(["note", "note", "验收了", "build，合格", "--now", "等 worker deploy", "--done", "a.md,b.md"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(dir("note", "STATE.md"), "utf8").trimEnd().split("\n").at(-1), /^- \d{4}-\d\d-\d\d \d\d:\d\d 验收了 build，合格$/);
  assert.equal(fs.readFileSync(dir("note", "NOW.md"), "utf8"), "等 worker deploy\n\n| 表 | 不动 |\n");
  assert.deepEqual(store.inboxItems("note"), []);
  assert.deepEqual(fs.readdirSync(dir("note", "inbox", "done")).sort(), ["a.md", "b.md"]);
  assert.match(r.stdout, /STATE\.md 记了一行；NOW\.md 第一行已更新；2 个事件挪进了 inbox\/done\//);
});

test("A4 非预期路径：事件名写错时什么都不改；什么都没给也拒", () => {
  mk("note2");
  event("note2", "a.md", "worker-a", "worker", "READY");
  const before = fs.readFileSync(dir("note2", "STATE.md"), "utf8");
  const r = bot(["note", "note2", "做了 X", "--now", "新的", "--done", "a.md,typo.md"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /inbox\/ 里没有 typo\.md/);
  assert.equal(fs.readFileSync(dir("note2", "STATE.md"), "utf8"), before);
  assert.match(fs.readFileSync(dir("note2", "NOW.md"), "utf8"), /^等 worker 回报/);
  assert.deepEqual(store.inboxItems("note2"), ["a.md"]);
  assert.equal(bot(["note", "note2"]).status, 2);
  assert.throws(() => note("note2", "", { done: ["../bot.json"] }), /inbox\/ 里没有 bot\.json/, "只认 inbox/ 里的文件名，路径会被去掉");
});

test("NOW 第一行太长会截到 160 字并提醒；流水账一行压成单行", () => {
  mk("note3");
  const out = note("note3", "第一行\n第二行", { now: "长".repeat(300) });
  assert.match(out, /截短了/);
  assert.equal(fs.readFileSync(dir("note3", "NOW.md"), "utf8").split("\n")[0], "长".repeat(160) + "…");
  assert.match(fs.readFileSync(dir("note3", "STATE.md"), "utf8").trimEnd().split("\n").at(-1), /第一行 第二行$/);
});

test("bot done 还能用（走同一份归档逻辑）", () => {
  mk("done");
  event("done", "a.md", "worker-a", "worker", "READY");
  assert.equal(bot(["done", "done", "a.md"]).status, 0);
  assert.deepEqual(store.inboxItems("done"), []);
  assert.equal(bot(["done", "done", "a.md"]).status, 2);
  assert.equal(bot(["done", "done"]).status, 2);
});
