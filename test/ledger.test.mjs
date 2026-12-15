// 任务账本：状态由事实推出、证据绑定代码指纹、bot verify、两轮熔断。用临时的 BOTS_HOME 和临时 git 仓库，不碰 hc。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-ledger-"));
process.env.BOTS_HOME = home;
const ledger = await import("../src/ledger.mjs");
const { inboxItems } = await import("../src/store.mjs");

const mk = (n, cfg = {}) => {
  fs.mkdirSync(path.join(home, n, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(home, n, "bot.json"), JSON.stringify(cfg));
};
const mkRepo = () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ledger-repo-")));
  const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return repo;
};
const bot = (args, env = {}) => spawnSync(process.execPath, [path.resolve("bin/bot"), ...args], { env: { ...process.env, BOTS_HOME: home, ...env }, encoding: "utf8" });
mk("led");

test("fold / statusOf：RUNNING → REPORTED → EVIDENCE → VERIFIED；新证据要重验；同名再派是新记录", () => {
  const ev = [{ ts: 1, kind: "dispatch", task: "t", repo: "/r" }];
  const st = (extra, head) => ledger.statusOf(ledger.fold([...ev, ...extra]).get("t"), head);
  assert.equal(st([]), "RUNNING");
  assert.equal(st([{ ts: 2, kind: "report", task: "t", text: "READY x" }]), "REPORTED");
  const e = { ts: 3, kind: "evidence", task: "t", cmd: "npm test", exit: 0, head: "aaaaaaaaaa" };
  assert.equal(st([e]), "EVIDENCE");
  const v = { ts: 4, kind: "verify", task: "t", cmd: "npm test", exit: 0, head: "aaaaaaaaaa" };
  assert.equal(st([e, v]), "VERIFIED:aaaaaaa");
  assert.equal(st([e, v], "bbbbbbbbbb"), "STALE", "验过之后工作副本变了");
  assert.equal(st([e, { ...v, head: "cccccccccc" }]), "STALE", "验的不是回报的那份");
  assert.equal(st([e, v, { ...e, ts: 5, head: "dddddddddd" }]), "EVIDENCE", "验过之后又交了新证据");
  assert.equal(st([e, { ...v, exit: 1 }, { ...v, ts: 5, exit: 1 }]), "FAILED×2");
  assert.equal(ledger.fold([...ev, { ...v, exit: 1 }, { ts: 9, kind: "dispatch", task: "t" }]).get("t").fails, 0);
  assert.equal(ledger.fold([{ ts: 2, kind: "verify", task: "ghost", exit: 0 }]).size, 0, "没派过的任务不凭空出现");
});

test("fingerprint：提交号 + 内容哈希；内容变了指纹就变；不是 git 仓库返回 null", () => {
  const repo = mkRepo();
  const clean = ledger.fingerprint(repo);
  assert.match(clean, /^[0-9a-f]{12}\+[0-9a-f]{12}$/);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  const dirty = ledger.fingerprint(repo);
  assert.match(dirty, /^[0-9a-f]{12}\+[0-9a-f]{12}$/);
  fs.writeFileSync(path.join(repo, "new.txt"), "x");
  const withNew = ledger.fingerprint(repo);
  assert.notEqual(withNew, dirty);
  fs.writeFileSync(path.join(repo, "new.txt"), "y");
  assert.notEqual(ledger.fingerprint(repo), withNew, "没被跟踪的新文件内容也算");
  assert.equal(ledger.fingerprint(os.tmpdir()), null);
});

test("坏行不让整本账读不出来", () => {
  mk("ledbad");
  ledger.append("ledbad", { kind: "dispatch", task: "t" });
  fs.appendFileSync(path.join(home, "ledbad", ".bot", "ledger.jsonl"), '{"kind":"repo\n');
  ledger.append("ledbad", { kind: "report", task: "t", text: "READY" });
  assert.equal(ledger.statusOf(ledger.tasksOf("ledbad").get("t")), "REPORTED");
});

test("A5 回报带证据 → 事件里有证据一行、账本记下指纹；bot verify 回一行 GREEN；tasks 显示 VERIFIED", () => {
  const repo = mkRepo();
  ledger.append("led", { kind: "dispatch", task: "ok", repo });
  const r = bot(["report", "led", "ok", "READY", "runs/x/handover-ok.md", "--cmd", "test -f a.txt", "--exit", "0"]);
  assert.equal(r.status, 0, r.stderr);
  const event = fs.readFileSync(path.join(home, "led", "inbox", inboxItems("led").at(-1)), "utf8");
  assert.match(event, /READY runs\/x\/handover-ok\.md/);
  assert.match(event, /证据：`test -f a\.txt` → exit 0，代码指纹 [0-9a-f]{7}/);
  const v = bot(["verify", "led", "ok"]);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout.trim(), /^GREEN ok @[0-9a-f]{7}\+[0-9a-f]{7} · test -f a\.txt · exit 0$/);
  assert.match(bot(["tasks", "led"]).stdout, /^ok VERIFIED:[0-9a-f]{7}\+[0-9a-f]{7} \[ledger-repo-/m);
});

test("A6 回报之后代码又变了：tasks 显示 STALE，再验时说明代码和回报时不一样", () => {
  const repo = mkRepo();
  ledger.append("led", { kind: "dispatch", task: "moved", repo });
  bot(["report", "led", "moved", "READY", "--cmd", "true", "--exit", "0"]);
  assert.equal(bot(["verify", "led", "moved"]).status, 0);
  fs.writeFileSync(path.join(repo, "a.txt"), "changed after verify\n");
  assert.match(bot(["tasks", "led"]).stdout, /^moved STALE /m);
  const again = bot(["verify", "led", "moved"]);
  assert.match(again.stdout, /^GREEN moved @/);
  assert.match(again.stdout, /回报之后代码变过/);
});

test("A7 两轮熔断：第二次 RED 写明两轮没过；熔断后不带 --decision 就拒，带了就记一笔、计数清零", () => {
  const repo = mkRepo();
  ledger.append("led", { kind: "dispatch", task: "bad", repo });
  bot(["report", "led", "bad", "READY", "--cmd", "false", "--exit", "0"]);
  const r1 = bot(["verify", "led", "bad"]);
  assert.equal(r1.status, 1);
  assert.match(r1.stdout, /^RED bad @.* exit 1/);
  assert.match(r1.stdout, /第 1 轮没过/);
  assert.doesNotThrow(() => ledger.breakerCheck("led", "bad"), "一轮没过还能返工");
  const r2 = bot(["verify", "led", "bad"]);
  assert.match(r2.stdout, /已经连续 2 轮没过/);
  assert.match(bot(["tasks", "led"]).stdout, /^bad FAILED×2 /m);
  assert.throws(() => ledger.breakerCheck("led", "bad"), /连续 2 轮验收没过/);
  assert.throws(() => ledger.breakerCheck("led", "bad", "   "), /连续 2 轮/, "空的裁决不算");
  ledger.breakerCheck("led", "bad", "验收标准改成只跑单测")(); // 话发出去之后才记裁决
  const t = ledger.tasksOf("led").get("bad");
  assert.equal(t.fails, 0);
  assert.ok(ledger.read("led").some((e) => e.kind === "decision" && e.text === "验收标准改成只跑单测"));
  assert.doesNotThrow(() => ledger.breakerCheck("led", "bad"));
  assert.doesNotThrow(() => ledger.breakerCheck("led", "never-dispatched"), "账本里没有的任务不拦");
});

test("A8 RED 不把大段输出塞给大脑：输出不超过 2KB，完整日志在文件里", () => {
  const repo = mkRepo();
  ledger.append("led", { kind: "dispatch", task: "loud", repo });
  const r = bot(["verify", "led", "loud", "--cmd", "for i in $(seq 1 500); do echo line-$i-xxxxxxxxxxxxxxxxxxxxxxxx; done; exit 3"]);
  assert.equal(r.status, 1);
  assert.ok(Buffer.byteLength(r.stdout) <= 2048, `输出 ${Buffer.byteLength(r.stdout)} 字节`);
  assert.match(r.stdout, /exit 3/);
  assert.match(r.stdout, /line-500-/);
  assert.ok(!r.stdout.includes("line-1-x"), "开头的行不在回给大脑的输出里");
  const log = r.stdout.match(/完整输出：(.+)$/m)[1];
  const full = fs.readFileSync(log, "utf8");
  assert.ok(full.includes("line-1-x") && full.includes("line-500-"));
});

test("verify 的拒绝：没这个任务、没带 --repo、没有命令、回报带 --cmd 不带 --exit", () => {
  assert.match(bot(["verify", "led", "nope"]).stderr, /账本里没有任务 nope/);
  ledger.append("led", { kind: "dispatch", task: "norepo", repo: null });
  assert.match(bot(["verify", "led", "norepo", "--cmd", "true"]).stderr, /没带 --repo/);
  ledger.append("led", { kind: "dispatch", task: "nocmd", repo: mkRepo() });
  assert.match(bot(["verify", "led", "nocmd"]).stderr, /没有验收命令/);
  const before = inboxItems("led").length;
  const r = bot(["report", "led", "nocmd", "READY", "--cmd", "true"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--exit/);
  assert.equal(inboxItems("led").length, before, "参数不对就不进收件箱");
});

test("受限模式：验收命令要在 bot.json 的 verify.commands 里点过名", () => {
  mk("ledlock", { permissions: { mode: "locked" }, verify: { commands: ["true"] } });
  ledger.append("ledlock", { kind: "dispatch", task: "t", repo: mkRepo() });
  assert.match(bot(["verify", "ledlock", "t", "--cmd", "echo pwned"]).stderr, /verify\.commands/);
  assert.equal(bot(["verify", "ledlock", "t", "--cmd", "true"]).status, 0);
});

test("没带证据的回报照旧：事件里没有证据行，状态 REPORTED", () => {
  ledger.append("led", { kind: "dispatch", task: "plain", repo: null });
  const r = bot(["report", "led", "plain", "BLOCKED", "缺素材"]);
  assert.equal(r.status, 0, r.stderr);
  const event = fs.readFileSync(path.join(home, "led", "inbox", inboxItems("led").at(-1)), "utf8");
  assert.match(event, /BLOCKED 缺素材/);
  assert.ok(!event.includes("证据"));
  assert.match(bot(["tasks", "led"]).stdout, /^plain REPORTED /m);
});
