import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { once } from "node:events";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-eng-"));
const env = { ...process.env, BOTS_HOME: home };
const run = (...args) => spawnSync(process.execPath, ["bin/bot", ...args], { env, encoding: "utf8", timeout: 45000 });
function pilot(t, locked = true) {
  const bot = "p" + Math.random().toString(36).slice(2, 10);
  const dir = path.join(home, bot);
  const root = path.join(dir, ".bot", "engineering");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bot.json"), JSON.stringify({ permissions: { mode: locked ? "locked" : "open" } }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (...args) => run("engineering", bot, ...args);
  const ok = (...args) => {
    const r = cli(...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const decide = (id, yes = true) => {
    const r = run(yes ? "approve" : "reject", bot, id);
    assert.equal(r.status, 0, r.stderr);
  };
  const git = (...args) => execFileSync("git", ["-C", path.join(root, "target.git"), ...args], {encoding:"utf8"}).trim();
  const start = () => {
    ok("init");
    const claim = ok("claim", "alice");
    decide(claim.pending);
    return ok("start", "1");
  };
  return { bot, dir, root, cli, ok, decide, git, start };
}

test("engineering opt-in rejects open mode and unregistered commands", (t) => {
  const p = pilot(t, false);
  assert.match(p.cli("init").stderr, /locked/);
  assert.equal(fs.existsSync(p.root), false);
});

test("shared Issue claim is exclusive and the design approval cannot be forged by editing markdown", async (t) => {
  const p = pilot(t);
  assert.equal(p.ok("init").phase, "idle");
  const exits = await Promise.all(["alice", "bot1", "bot2"].map((name) =>
    once(spawn(process.execPath, ["bin/bot", "engineering", p.bot, "claim", name], { env }), "exit")));
  assert.deepEqual(exits.map(([code]) => code).sort(), [0, 1, 1]);
  const s = p.ok("status");
  assert.equal(s.phase, "design");
  assert.equal(s.epoch, 1);
  const approval = path.join(p.dir, "approvals", s.pending + ".md");
  fs.writeFileSync(approval, fs.readFileSync(approval, "utf8").replace("status: pending", "status: approved"));
  assert.notEqual(p.cli("start", "1").status, 0);
  assert.equal(p.ok("cancel", "1").phase, "cancelled");
  assert.equal(p.ok("claim", "bob").epoch, 2);
  assert.notEqual(p.cli("cancel", "1").status, 0);
});

test("design decision and engineering status surface through existing UI, reject stops work", (t) => {
  const p = pilot(t);
  p.ok("init");
  const s = p.ok("claim", "human");
  assert.match(run("brief", p.bot).stdout, /#42.*human/);
  p.decide(s.pending, false);
  assert.equal(p.ok("status").phase, "rejected");
  assert.notEqual(p.cli("start", "1").status, 0);
  assert.equal(p.ok("disable", "1").phase, "disabled");
  assert.notEqual(p.cli("claim", "bot").status, 0);
});

test("lease expiry fences stale reports and protects both old and new workspaces", (t) => {
  const p = pilot(t);
  const s = p.start();
  const old = path.join(p.dir, "runs", s.workspace, "export.cjs");
  fs.appendFileSync(old, "\n// preserved");
  assert.notEqual(p.cli("takeover", "bob", "1").status, 0);
  edit(p, (state) => { state.until = 1; });
  assert.notEqual(p.cli("check", "1").status, 0);
  const next = p.ok("takeover", "bob", "1");
  p.decide(next.pending);
  const w = p.ok("start", "2");
  assert.notEqual(w.workspace, s.workspace);
  assert.match(fs.readFileSync(old, "utf8"), /preserved/);
  assert.notEqual(p.cli("check", "1").status, 0);
  assert.equal(p.ok("renew", "2").owner, "bob");
});

function edit(p, change) {
  const file = path.join(p.root, "state.json");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  change(s);
  fs.writeFileSync(file, JSON.stringify(s));
}

test("two failed attempts pause the Issue even after cancellation, damaged state fails closed", (t) => {
  const p = pilot(t);
  const s = p.start();
  const src = path.join(p.dir, "runs", s.workspace, "export.cjs");
  fs.writeFileSync(src, "throw Error('EMPTY_ROWS');");
  for (let i = 0; i < 2; i++) assert.notEqual(p.cli("check", "1").status, 0);
  assert.equal(p.ok("status").phase, "paused");
  p.ok("cancel", "1");
  p.decide(p.ok("claim", "human").pending);
  assert.equal(p.ok("start", "2").phase, "paused");
  assert.notEqual(p.cli("resume", "2").status, 0);
  assert.equal(p.ok("resume", "2", "修复导出逻辑，保留原验收断言").phase, "developing");
  fs.writeFileSync(path.join(p.root, "state.json"), "{bad");
  assert.notEqual(p.cli("init").status, 0);
  assert.notEqual(p.cli("claim", "bot").status, 0);
  assert.equal(p.git("rev-parse", "main"), s.start);
});

test("locked brain only gets pilot execution actions after init, never decisions or init", async (t) => {
  const p = pilot(t);
  const code = `import {brainSettings} from "./src/settings.mjs"; import {loadConfig} from "./src/store.mjs";
    console.log(JSON.stringify(brainSettings(loadConfig("${p.bot}")).permissions.allow));`;
  const allow = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" })).filter((x) => x.includes(" engineering "));
  assert.deepEqual(allow(), []);
  p.ok("init");
  assert.ok(allow().some((x) => x.includes(" check ")));
  assert.ok(!allow().some((x) => / (init|decision|approve|disable)\b/.test(x)));
  p.ok("disable", "0");
  assert.deepEqual(allow(), []);
});

function candidate(p) {
  const s = p.start();
  assert.equal(s.pending, undefined);
  const file = path.join(p.dir, "runs", s.workspace, "export.cjs");
  const original = fs.readFileSync(file, "utf8");
  const fix = original.split("\n").filter((l) => !l.includes("EMPTY_ROWS")).join("\n");
  assert.notEqual(original, fix);
  fs.writeFileSync(file, fix);
  const verified = p.ok("check", "1");
  assert.equal(verified.phase, "merge");
  assert.ok(verified.pending);
  assert.deepEqual(Object.keys(verified.evidence), ["qa", "review", "integration"]);
  assert.notEqual(p.cli("land", "1", verified.pending).status, 0);
  p.decide(verified.pending);
  return { file, fix, ...p.ok("status") };
}

test("a real #42 delivery merges the tested object once, immutable approvals and checks go stale", (t) => {
  const p = pilot(t);
  const s = candidate(p);
  assert.equal(s.phase, "ready");
  assert.notEqual(p.cli("land", "1", s.design).status, 0);
  fs.appendFileSync(s.file, "\n// changed");
  assert.notEqual(p.cli("land", "1", s.op).status, 0);
  assert.equal(p.ok("status").phase, "developing");
  assert.equal(p.git("rev-parse", "main"), s.B);
  fs.writeFileSync(s.file, s.fix);
  const op = p.ok("check", "1").pending;
  p.decide(op);
  assert.notEqual(p.cli("land", "1", s.op).status, 0);
  const landed = p.ok("land", "1", op);
  assert.equal(landed.phase, "landed");
  assert.equal(p.git("rev-parse", "main"), landed.M);
  assert.equal(p.git("show", "main:export.cjs"), s.fix.trim());
  assert.equal(p.ok("land", "1", op).M, landed.M);
  assert.notEqual(p.cli("cancel", "1").status, 0);
});

test("moving main after approval invalidates all evidence, even for the same tree", (t) => {
  const p = pilot(t);
  const s = candidate(p);
  const next = p.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", "main^{tree}", "-p", s.B, "-m", "advance");
  p.git("update-ref", "refs/heads/main", next, s.B);
  assert.notEqual(p.cli("land", "1", s.op).status, 0);
  const after = p.ok("status");
  assert.equal(after.evidence, undefined);
  assert.equal(after.op, undefined);
  const checked = p.ok("check", "1");
  assert.equal(checked.B, next);
  assert.notEqual(checked.pending, s.op);
  assert.notEqual(checked.M, s.M);
  assert.equal(p.git("rev-parse", "main"), next);
});

test("cancelled or incomplete evidence cannot write main", (t) => {
  const p = pilot(t);
  const s = candidate(p);
  edit(p, (state) => { delete state.evidence.review; });
  assert.match(p.cli("land", "1", s.op).stderr, /证据/);
  p.ok("cancel", "1");
  assert.notEqual(p.cli("land", "1", s.op).status, 0);
  assert.equal(p.git("rev-parse", "main"), s.B);
});

for (const scenario of ["retry", "already landed", "cancel"]) {
  test("durable intent after interruption: " + scenario, (t) => {
    const p = pilot(t);
    const s = candidate(p);
    const lock = path.join(p.root, "target.git", "refs", "heads", "main.lock");
    fs.writeFileSync(lock, "", { flag: "wx" });
    assert.notEqual(p.cli("land", "1", s.op).status, 0);
    fs.unlinkSync(lock);
    if (scenario === "already landed") p.git("update-ref", "refs/heads/main", s.M, s.B);
    if (scenario === "cancel") {
      assert.equal(p.ok("cancel", "1").phase, "cancelled");
      assert.notEqual(p.cli("recover", "1", s.op).status, 0);
      assert.equal(p.git("rev-parse", "main"), s.B);
      return;
    }
    const recovered = p.ok("recover", "1", s.op);
    assert.equal(recovered.phase, "landed");
    assert.equal(recovered.execution, scenario === "retry" ? 2 : 1);
    assert.equal(p.git("rev-parse", "main"), s.M);
  });
}

test("real CLI dispatch uses a snapshot only, and takeover waits for stopped Herdr worker", (t) => {
  const p = pilot(t);
  const s = p.start();
  fs.writeFileSync(path.join(p.dir, "bot.json"), JSON.stringify({
    cwd: "/tmp/external-engineering", permissions: {
      mode: "locked", workerBash: ["node *"], workerWritable: ["/tmp/external-engineering"], workerWeb: true,
    }, settings: { allowedTools: ["WebSearch"] },
  }));
  const hc = path.join(p.dir, "hc");
  fs.writeFileSync(hc, `#!/bin/sh
case "$1" in
ls) if test -f "$0.live"; then cat "$0.live"; else echo '[]'; fi ;;
run) printf '%s\\n' "$@" > "$0.args"; echo '{"address":"test"}' ;;
*) exit 2 ;;
esac
`, { mode: 0o700 });
  const send = (...args) => spawnSync(process.execPath, ["bin/bot", "engineering", p.bot, ...args], {
    encoding: "utf8", env: { ...env, HC_BIN: hc, HC_TERMINAL_ID: "brain-test" },
  });
  const r = send("dispatch", "1");
  assert.equal(r.status, 0, r.stderr);
  const job = JSON.parse(r.stdout);
  const args = fs.readFileSync(hc + ".args", "utf8");
  assert.match(args, new RegExp(s.workspace));
  assert.doesNotMatch(args, /bot\.repo=|target\.git|staging\.git|external-engineering|--add-dir|--mcp-config|bypassPermissions/);
  const argv = args.split("\n");
  const value = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(value("--cwd"), path.join(p.dir, "runs", s.workspace));
  assert.equal(value("--setting-sources"), "");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.equal(value("--tools"), "Read,Edit,Bash");
  const settings = JSON.parse(value("--settings"));
  assert.equal(settings.permissions.defaultMode, "dontAsk");
  assert.ok(settings.permissions.allow.every((item) => item.includes(s.workspace) || item.endsWith(" " + job.worker + " READY)")));
  assert.doesNotMatch(JSON.stringify(settings.permissions.allow), /WebSearch|WebFetch|node |external-engineering|\*/);
  fs.writeFileSync(hc + ".live", JSON.stringify([{name:p.bot + "-" + job.worker,state:"running"}]));
  assert.match(send("check", "1").stderr, /尚未停止/);
  edit(p, (state) => { state.until = 1; });
  assert.match(send("takeover", "bob", "1").stderr, /尚未停止/);
  fs.unlinkSync(hc + ".live");
  assert.equal(send("takeover", "bob", "1").status, 0);
});

test("simultaneous cancellation and write cannot both succeed", async (t) => {
  const p = pilot(t);
  const s = candidate(p);
  const compete = (...args) => once(spawn(process.execPath, ["bin/bot", "engineering", p.bot, ...args], { env }), "exit");
  const [[cancel], [write]] = await Promise.all([compete("cancel", "1"), compete("land", "1", s.op)]);
  assert.deepEqual([cancel, write].sort(), [0, 1]);
  assert.equal(p.git("rev-parse", "main"), cancel === 0 ? s.B : s.M);
  assert.equal(p.ok("status").phase, cancel === 0 ? "cancelled" : "landed");
});

test("late operation cannot claim another interrupted delivery, even if the ref already moved", (t) => {
  const p = pilot(t);
  const s = candidate(p);
  p.ok("land", "1", s.op);
  edit(p, (state) => { state.phase = "landing"; });
  assert.notEqual(p.cli("recover", "1", s.design).status, 0);
  assert.equal(p.ok("recover", "1", s.op).phase, "landed");
});

test("expiry after saving the intent must still prevent the final ref update", (t) => {
  const p = pilot(t);
  const s = candidate(p);
  const lock = fs.openSync(path.join(p.dir, ".bot", "engineering.lock"), "a");
  t.after(() => fs.closeSync(lock));
  // 跳过等待半小时，模拟存好意图后系统睡眠，Git 导入仍实际执行。
  const code = `
    import fs from 'node:fs';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to.endsWith('/state.json') && JSON.parse(fs.readFileSync(to)).phase === 'landing') {
        Date.now = () => ${s.until + 1};
      }
    };
    process.argv = ['node','engineering', '${p.bot}', 'land', '1', '${s.op}'];
    await import('./src/engineering.mjs');`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding:"utf8", env, stdio:["ignore","pipe","pipe",lock],
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /过期/);
  assert.equal(p.git("rev-parse", "main"), s.B);
});
