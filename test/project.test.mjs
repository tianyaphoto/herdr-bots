import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn, spawnSync } from "node:child_process";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-project-"));
const env = { ...process.env, BOTS_HOME: home };
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const cmd = (...args) => spawnSync(process.execPath, ["bin/bot", ...args], { env, encoding: "utf8", timeout: 45000 });
function ok(...args) {
  const r = cmd(...args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const issue = (id, name, dependsOn = []) => ({
  id, title: "Fix " + name, files: [name], dependsOn,
  checks: [{ name: "result", script: `console.log(require('./${name}')())`, before: "old\n", expected: "new\n" }],
});
let serial = 0;
function setup() {
  const bot = "eng" + (++serial);
  const dir = path.join(home, bot);
  const repo = path.join(home, "source-" + serial);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "bot.json"), '{"permissions":{"mode":"locked"}}');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(repo, "lib"));
  for (const name of ["lib/a.cjs","b.cjs","c.cjs"]) fs.writeFileSync(path.join(repo,name), "module.exports = () => 'old';\n");
  fs.symlinkSync("c.cjs", path.join(repo, "link.cjs"));
  git("add", ".");
  git("commit", "-qm", "init");
  const file = path.join(home, bot + ".json");
  const run = (...args) => JSON.parse(ok("project", bot, ...args));
  const reject = (...args) => {
    const r = cmd("project", bot, ...args);
    assert.notEqual(r.status, 0, r.stdout);
    return r.stderr;
  };
  const plan = (tasks) => { fs.writeFileSync(file, JSON.stringify({ repo, tasks })); return run("plan", file); };
  const approve = (id) => ok("approve", bot, id);
  const change = (task, name, value = "new") => fs.writeFileSync(path.join(task.workspace, name), "module.exports = () => '" + value + "';\n");
  return { bot, dir, repo, file, git, run, reject, plan, approve, change };
}

test("real project preview: declared tracked files, dependencies, parallel checks, queue invalidation and cumulative patch", () => {
  const p = setup();
  const head = p.git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(p.repo, "b.cjs"), "// user changes");
  const dirty = p.git("status", "--porcelain");
  const plan = p.plan([issue(1, "lib/a.cjs"), issue(2,"b.cjs"), issue(3,"c.cjs",[1])]);
  p.reject("claim","1","alice");
  p.approve(plan.pending);
  assert.match(p.reject("claim","3","alice"), /依赖/);
  const a = p.run("claim","1","alice");
  p.reject("claim","1","bob");
  const b = p.run("claim","2","bob");
  assert.notEqual(a.workspace, b.workspace);
  assert.deepEqual(fs.readdirSync(a.workspace), ["brief.md","lib"]);
  assert.equal(fs.readFileSync(path.join(b.workspace,"b.cjs"), "utf8"), "module.exports = () => 'old';\n");
  p.change(a, "lib/a.cjs");
  p.change(b, "b.cjs");
  const first = p.run("check","1",a.ticket);
  const second = p.run("check","2",b.ticket);
  assert.ok(first.pending && second.pending);
  p.approve(first.pending);
  assert.notEqual(cmd("approve", p.bot, second.pending).status, 0);
  const fresh = p.run("check","2",b.ticket);
  assert.notEqual(fresh.pending, second.pending);
  p.approve(fresh.pending);
  const c = p.run("claim","3","alice");
  p.change(c, "c.cjs");
  p.approve(p.run("check","3",c.ticket).pending);
  const report = p.run("status");
  assert.deepEqual(report.tasks.map(x => x.phase), ["accepted","accepted","accepted"]);
  const diff = fs.readFileSync(report.patch, "utf8");
  assert.match(diff, /a\/lib\/a.cjs/);
  assert.match(diff, /a\/b.cjs/);
  assert.match(diff, /a\/c.cjs/);
  p.git("apply","--check","--cached",report.patch);
  assert.equal(p.git("rev-parse","HEAD"),head);
  assert.equal(p.git("status","--porcelain"),dirty);
  assert.equal(fs.readFileSync(path.join(p.repo,"b.cjs"),"utf8"), "// user changes");
  assert.equal(p.git("worktree","list","--porcelain").split("worktree ").length,2);
});

test("plan blocks untrusted paths, cycles, unknown dependencies, links and duplicate repository ownership", () => {
  const p = setup();
  for (const tasks of [
    [issue(1,"lib/a.cjs",[2]),issue(2,"b.cjs",[1])], [issue(1,"b.cjs",[99])],
    [issue(1,"../c.cjs")], [issue(1,".env")], [issue(1,"link.cjs")], [issue(1,"absent.cjs")],
    [issue(1,"b.cjs"),issue(1,"lib/a.cjs")], [{ ...issue(1,"b.cjs"), checks: [] }],
  ]) assert.throws(() => p.plan(tasks));
  const first = p.plan([issue(1, "b.cjs")]);
  const q = setup();
  assert.match(q.reject("plan", p.file), /占用/);
  ok("reject",p.bot,first.pending);
  assert.ok(q.run("plan",p.file).pending);
});

test("stale approvals, tampering, breaker and scope violations fail closed", () => {
  const p = setup();
  const plan = p.plan([issue(7,"b.cjs")]);
  p.approve(plan.pending);
  const a = p.run("claim","7","alice");
  p.change(a,"b.cjs","wrong");
  for (let n = 0; n < 2; n++) p.reject("check","7",a.ticket);
  p.change(a,"b.cjs");
  p.reject("check","7",a.ticket);
  p.run("resume","7",a.ticket,"wrong output corrected");
  fs.writeFileSync(path.join(a.workspace,"extra.cjs"),"unexpected");
  p.reject("check","7",a.ticket);
  fs.unlinkSync(path.join(a.workspace,"extra.cjs"));
  const reviewed = p.run("check","7",a.ticket);
  p.change(a,"b.cjs","tampered");
  assert.notEqual(cmd("approve", p.bot, reviewed.pending).status,0);
  assert.notEqual(p.run("status").tasks[0].phase,"accepted");
  p.change(a,"b.cjs");
  const pending = p.run("check","7",a.ticket).pending;
  p.git("commit","--allow-empty","-qm","move HEAD");
  assert.notEqual(cmd("approve",p.bot,pending).status,0);
  assert.equal(p.run("status").stale,false);
  fs.writeFileSync(path.join(p.repo,"b.cjs"),"// someone else's change\n");
  p.git("commit","-qam","change a planned file");
  assert.equal(p.run("status").stale,true);
  p.run("close",plan.id);
  p.reject("check","7",a.ticket);
  assert.equal(fs.existsSync(a.workspace),true);
});

test("restricted project dispatch uses separate developer and reviewer scopes, brief and phone show queue only", () => {
  const p = setup();
  fs.writeFileSync(path.join(p.dir,"bot.json"), JSON.stringify({ permissions: { mode:"locked", workerWritable:["/tmp/not-project"], workerBash:["node *"] } }));
  const plan = p.plan([{...issue(12,"lib/a.cjs"),context:["b.cjs"]}]);
  p.approve(plan.pending);
  const task = p.run("claim","12","dev");
  const helper = path.join(home, "mock-hc");
  fs.writeFileSync(helper, `#!/bin/sh
case "$1" in
ls) echo '[]' ;;
run) printf '%s\\n' "$@" > "$0.args"; echo '{"address":"temp"}' ;;
*) exit 2 ;;
esac
`, {mode:0o700});
  function send(role) {
    const res = spawnSync(process.execPath, ["bin/bot","project",p.bot,"dispatch","12",task.ticket,role],
      {env:{...env,HC_BIN:helper,HC_TERMINAL_ID:"temp"},encoding:"utf8"});
    assert.equal(res.status,0,res.stderr);
    const argv = fs.readFileSync(helper+".args","utf8").split("\n");
    assert.ok(!argv.includes("--add-dir") && !argv.includes("--mcp-config"));
    const rules = JSON.parse(argv[argv.indexOf("--settings")+1]).permissions.allow;
    assert.ok(!rules.some(r => r.includes("not-project") || r.includes("*")));
    return {dir:argv[argv.indexOf("--cwd")+1],edits:rules.filter(x=>x.startsWith("Edit("))};
  }
  const dev = send("developer");
  assert.equal(dev.dir, task.workspace);
  assert.equal(dev.edits.length,1);
  assert.match(dev.edits[0], /lib\/a.cjs\)$/);
  p.change(task,"lib/a.cjs");
  const review = send("reviewer");
  assert.notEqual(review.dir,dev.dir);
  assert.equal(review.edits.length,1);
  assert.match(review.edits[0], /findings.md\)$/);
  assert.match(fs.readFileSync(path.join(review.dir,"original/lib/a.cjs"),"utf8"),/old/);
  assert.match(fs.readFileSync(path.join(review.dir,"lib/a.cjs"),"utf8"),/new/);
  assert.match(ok("brief",p.bot),/project .*status/);
  const script = `
    import {brainSettings} from "./src/settings.mjs";
    import {loadConfig} from "./src/store.mjs";
    import {handle} from "./src/serve.mjs";
    const allow=brainSettings(loadConfig("${p.bot}")).permissions.allow.filter(x=>x.includes(" project "));
    const s=handle({method:"GET",url:"/api/state",headers:{authorization:"Bearer fake"}},{token:"fake"});
    console.log(JSON.stringify({allow,project:JSON.parse(s.body).bots.find(b=>b.name==="${p.bot}").project}));`;
  const {allow,project}=JSON.parse(execFileSync(process.execPath, ["--input-type=module","-e",script], {env,encoding:"utf8"}));
  assert.ok(allow.some(x=>x.includes(" dispatch ")));
  assert.ok(!allow.some(x=>/ (plan|decision|close)\b/.test(x)));
  assert.equal(project.tasks[0].phase,"developing");
  assert.doesNotMatch(JSON.stringify(project), /ticket|script|workspace|require\(/);
});

test("earlier checks remain mandatory for later deliveries, even after changing another file", () => {
  const p = setup();
  const first = issue(1,"lib/a.cjs");
  first.checks.push({name:"compat",script:"console.log(require('./b.cjs')())",expected:"old\n"});
  p.approve(p.plan([first,issue(2,"b.cjs",[1])]).pending);
  const a=p.run("claim","1","dev");
  p.change(a,"lib/a.cjs");
  p.approve(p.run("check","1",a.ticket).pending);
  const b=p.run("claim","2","dev");
  p.change(b,"b.cjs");
  assert.match(p.reject("check","2",b.ticket),/验收未通过/);
  assert.equal(p.run("status").tasks[1].last.evidence.find(e=>e.name==="compat").ok,false);
});

test("project refuses overlapping bot roots and redirected output paths before the first write", () => {
  const p = setup();
  const file = path.join(home, "overlap.json");
  fs.writeFileSync(file, JSON.stringify({repo:p.repo,tasks:[issue(1,"b.cjs")]}));
  const nested = path.join(p.repo, "bots");
  fs.mkdirSync(path.join(nested,"lab"),{recursive:true});
  fs.writeFileSync(path.join(nested,"lab","bot.json"),'{"permissions":{"mode":"locked"}}');
  const before = fs.readdirSync(p.repo, {recursive:true}).sort();
  const r = spawnSync(process.execPath,["bin/bot","project","lab","plan",file],{env:{...env,BOTS_HOME:nested},encoding:"utf8"});
  assert.notEqual(r.status,0);
  assert.deepEqual(fs.readdirSync(p.repo,{recursive:true}).sort(),before);
  p.approve(p.plan([issue(1,"b.cjs")]).pending);
  fs.symlinkSync(p.repo,path.join(p.dir,"runs"));
  p.reject("claim","1","alice");
  assert.deepEqual(fs.readdirSync(p.repo,{recursive:true}).sort(),before);
});

test("candidate cannot claim success by printing expected output then exiting before the case completes", () => {
  const p = setup();
  p.approve(p.plan([issue(1,"b.cjs")]).pending);
  const ticket = p.run("claim","1","alice");
  fs.writeFileSync(path.join(ticket.workspace,"b.cjs"),"console.log('new'); process.exit(0);\n");
  assert.match(p.reject("check","1",ticket.ticket),/验收未通过/);
  const item=p.run("status").tasks[0];
  assert.equal(item.pending,undefined);
  assert.equal(item.last.evidence.at(-1).completed,false);
});

// ---- 2026-12-30 测试报告里的 9 个问题 ----

const stateFile = (p) => path.join(p.dir, ".bot", "project.json");
function edit(p, change) {
  const state = JSON.parse(fs.readFileSync(stateFile(p), "utf8"));
  change(state);
  fs.writeFileSync(stateFile(p), JSON.stringify(state));
}
const expireLease = (p, i = 0) => edit(p, (s) => { s.tasks[i].until = Date.now() - 1; });
const events = (p) => fs.readdirSync(path.join(p.dir, "inbox")).filter((f) => f.endsWith("-project.md") || /-project-\d+\.md$/.test(f))
  .map((f) => fs.readFileSync(path.join(p.dir, "inbox", f), "utf8"));
const approvalFile = (p, id) => path.join(p.dir, "approvals", id + ".md");
/** 假 hc：记下每次派工，ls 照着列出来；finish() 之后都算停了。 */
function mockHc(p) {
  const helper = path.join(home, p.bot + "-hc.cjs"), db = helper + ".json";
  fs.writeFileSync(db, "[]");
  fs.writeFileSync(helper, `#!${process.execPath}
const fs = require("node:fs"), db = ${JSON.stringify(db)}, a = process.argv.slice(2), list = JSON.parse(fs.readFileSync(db));
if (a[0] === "ls") console.log(JSON.stringify(list.filter((w) => w.state === "live")));
else if (a[0] === "run") { list.push({ name: a[a.indexOf("--name") + 1], cwd: a[a.indexOf("--cwd") + 1], state: "live", argv: a }); fs.writeFileSync(db, JSON.stringify(list)); console.log('{"address":"t"}'); }
else process.exit(2);
`, { mode: 0o700 });
  const list = () => JSON.parse(fs.readFileSync(db, "utf8"));
  return {
    list,
    finish: () => fs.writeFileSync(db, JSON.stringify(list().map((w) => ({ ...w, state: "finished" })))),
    run: (...args) => spawnSync(process.execPath, ["bin/bot", "project", p.bot, ...args], { env: { ...env, HC_BIN: helper, HC_TERMINAL_ID: "brain" }, encoding: "utf8" }),
  };
}

test("#1 approval outlives the lease; void approvals wake the bot and restart the lease; a cancelled claim can be continued", () => {
  const p = setup();
  p.approve(p.plan([issue(1, "lib/a.cjs"), issue(2, "b.cjs"), { ...issue(3, "c.cjs"), files: ["c.cjs", "lib/a.cjs"], dependsOn: [1] }]).pending);
  const a = p.run("claim", "1", "alice"), b = p.run("claim", "2", "bob");
  p.change(a, "lib/a.cjs");
  p.change(b, "b.cjs");
  const first = p.run("check", "1", a.ticket), second = p.run("check", "2", b.ticket);
  expireLease(p, 0);
  expireLease(p, 1);
  p.approve(first.pending); // 过期了，但什么都没变
  let task = p.run("status").tasks[1];
  assert.equal(task.phase, "developing"); // 队列前进，另一条作废，租约重新给满
  assert.ok(task.until > Date.now() + 25 * 60_000);
  assert.equal(events(p).filter((e) => /#2/.test(e)).length, 1);
  const again = p.run("check", "2", b.ticket);
  expireLease(p, 1);
  p.change(b, "b.cjs", "changed after the check");
  const seen = events(p).length;
  assert.notEqual(cmd("approve", p.bot, again.pending).status, 0); // 过期不是放行改过的代码
  assert.equal(events(p).length, seen + 1);
  p.change(b, "b.cjs");
  expireLease(p, 1);
  assert.match(p.reject("check", "2", b.ticket), /continue/);
  p.run("cancel", "2", b.ticket);
  assert.match(p.reject("claim", "2", "carol", "whatever"), /continue/);
  const c = p.run("claim", "2", "carol", "continue");
  assert.notEqual(c.workspace, b.workspace);
  assert.match(fs.readFileSync(path.join(c.workspace, "b.cjs"), "utf8"), /new/);
  p.reject("check", "2", b.ticket);
  p.approve(p.run("check", "2", c.ticket).pending);
  assert.match(p.reject("claim", "3", "dave", "continue"), /没有/);
});

test("#1 continue is refused once the queue holds a newer version of the same file", () => {
  const p = setup();
  p.approve(p.plan([issue(1, "b.cjs"), { ...issue(2, "b.cjs"), checks: [{ name: "r", script: "console.log(require('./b.cjs')())", expected: "newer\n" }] }]).pending);
  const two = p.run("claim", "2", "bob");
  p.change(two, "b.cjs", "newer");
  p.run("cancel", "2", two.ticket);
  const one = p.run("claim", "1", "alice");
  p.change(one, "b.cjs");
  p.approve(p.run("check", "1", one.ticket).pending);
  assert.match(p.reject("claim", "2", "bob", "continue"), /已有新的已接受版本/);
  assert.match(fs.readFileSync(path.join(p.run("claim", "2", "bob").workspace, "b.cjs"), "utf8"), /new'/);
});

test("#2 the developer brief carries requirements, cases, the last failure, the new approach and the user's reason", () => {
  const p = setup();
  const hc = mockHc(p);
  p.approve(p.plan([{ ...issue(1, "b.cjs"), description: "返回值要改成 new，别动别的导出。" }]).pending);
  const t = p.run("claim", "1", "me");
  const brief = () => {
    const r = hc.run("dispatch", "1", t.ticket, "developer");
    assert.equal(r.status, 0, r.stderr);
    const argv = hc.list().at(-1).argv;
    hc.finish();
    const allow = JSON.parse(argv[argv.indexOf("--settings") + 1]).permissions.allow;
    assert.ok(allow.some((r) => /^Read\(.*brief\.md\)$/.test(r)) && !allow.some((r) => /^Edit\(.*brief\.md\)$/.test(r)));
    assert.match(argv.at(-1), /brief\.md/);
    return fs.readFileSync(path.join(t.workspace, "brief.md"), "utf8");
  };
  const first = brief();
  for (const part of ["别动别的导出", "require('./b.cjs')", '"new\\n"', '"old\\n"']) assert.ok(first.includes(part), part);
  assert.doesNotMatch(first, /上次验收没过|怎么调整|拒绝时说/);
  p.change(t, "b.cjs", "wrong");
  const r = hc.run("check", "1", t.ticket);
  assert.match(fs.readFileSync(r.stderr.trim().split("详见 ")[1], "utf8"), /期望 "new\\n"，实际 "wrong\\n"/);
  fs.writeFileSync(path.join(t.workspace, "brief.md"), "tampered");
  assert.match(brief(), /上次验收没过[\s\S]*实际 "wrong\\n"/);
  fs.writeFileSync(path.join(t.workspace, "b.cjs"), "throw new Error('boom');\n");
  hc.run("check", "1", t.ticket);
  hc.run("resume", "1", t.ticket, "别抛错，直接返回 new");
  const third = brief();
  assert.match(third, /错误 ".*boom/);
  assert.match(third, /## 这次怎么调整\n别抛错，直接返回 new/);
  p.change(t, "b.cjs");
  const ok1 = JSON.parse(hc.run("check", "1", t.ticket).stdout);
  ok("reject", p.bot, ok1.pending, "--note", "函数名也要改");
  const fourth = brief();
  assert.match(fourth, /用户上次拒绝时说\n函数名也要改/);
  assert.doesNotMatch(fourth, /上次验收没过|怎么调整/);
});

test("#3 CRLF, trailing blanks, setext lines and final blank lines pass the check, are noted, and survive in the patch", () => {
  const p = setup();
  fs.writeFileSync(path.join(p.repo, "a.md"), "one\r\ntwo\r\n");
  p.git("add", "a.md");
  p.git("commit", "-qm", "doc");
  p.approve(p.plan([{ id: 1, title: "doc", files: ["a.md"], checks: [{ name: "r", script: "console.log(1)", expected: "1\n" }] }]).pending);
  const t = p.run("claim", "1", "me");
  const text = "one\r\nTWO  \r\n=======\n\n";
  fs.writeFileSync(path.join(t.workspace, "a.md"), text);
  const r = p.run("check", "1", t.ticket);
  assert.match(fs.readFileSync(r.report, "utf8"), /空白提醒[\s\S]*a\.md:2: trailing whitespace/);
  p.approve(r.pending);
  p.git("apply", p.run("status").patch);
  assert.equal(fs.readFileSync(path.join(p.repo, "a.md"), "utf8"), text);
});

/** 占住某个锁文件，模拟正在跑的验收。 */
function hold(file) {
  const holder = spawn("/usr/bin/perl", ["-MFcntl=:flock", "-e", 'open(my $l,">>",shift) or die; flock($l,LOCK_EX) or die; $|=1; print "held"; sleep 60', file], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve) => holder.stdout.once("data", () => resolve(() => holder.kill())));
}

test("#4 a long check blocks neither status, nor other bots, nor the phone page", async () => {
  const p = setup(), q = setup();
  p.approve(p.plan([issue(1, "b.cjs")]).pending);
  const wait = q.plan([issue(1, "b.cjs")]);
  const t = p.run("claim", "1", "me");
  p.change(t, "b.cjs");
  const { pending } = p.run("check", "1", t.ticket);
  const release = await hold(path.join(p.dir, ".bot", "project.lock"));
  const port = 20000 + (process.pid % 20000);
  fs.writeFileSync(path.join(home, ".serve.json"), JSON.stringify({ host: "127.0.0.1", port, token: "tok" }));
  const server = spawn(process.execPath, ["bin/bot", "serve"], { env, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve) => server.stdout.once("data", resolve));
    assert.equal(p.run("status").tasks[0].phase, "review");
    q.approve(wait.pending);
    q.run("claim", "1", "someone");
    const call = (url, body) => fetch(`http://127.0.0.1:${port}${url}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer tok", "content-type": "application/json" }, body: body && JSON.stringify(body) });
    let answered = false;
    const decided = call("/api/decide", { bot: p.bot, id: pending, ok: true }).then(async (r) => ((answered = true), { status: r.status, ...(await r.json()) }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await call("/api/state")).status, 200);
    assert.equal(answered, false); // 批准还在等锁，页面照常
    release();
    assert.deepEqual(await decided, { status: 200, ok: true });
    assert.equal(p.run("status").tasks[0].phase, "accepted");
  } finally {
    release();
    server.kill();
  }
});

test("#5 the phone says how much of an approval it left out and serves the rest; a patch approval shows size and diff", () => {
  const p = setup();
  const tasks = [issue(1, "b.cjs"), { ...issue(2, "c.cjs"), title: "最后一项" }];
  tasks[0].description = "长".repeat(3900);
  tasks[0].checks[0].script = "/*" + "x".repeat(3900) + "*/" + tasks[0].checks[0].script;
  const plan = p.plan(tasks);
  const script = `
    import {handle} from "./src/serve.mjs";
    const get=(url,token="fake")=>handle({method:"GET",url,headers:{authorization:"Bearer "+token}},{token:"fake"});
    const a=JSON.parse(get("/api/state").body).bots.find(b=>b.name==="${p.bot}").approvals[0];
    const url="/api/approval?bot=${p.bot}&id="+a.id;
    console.log(JSON.stringify({shown:a.body.length,more:a.more,body:a.body,full:JSON.parse(get(url).body).text,denied:get(url,"no").status,missing:get(url+"x").status}));`;
  const look = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }));
  const v = look();
  assert.equal(v.shown + v.more, v.full.length);
  assert.ok(v.more > 0 && !v.body.includes("最后一项") && v.full.includes("最后一项"));
  assert.deepEqual([v.denied, v.missing], [401, 404]);
  p.approve(plan.pending);
  const t = p.run("claim", "1", "me");
  p.change(t, "b.cjs");
  p.run("check", "1", t.ticket);
  const patch = look();
  assert.match(patch.body, /b\.cjs \+1 -1[\s\S]*没有派过[\s\S]*\+module\.exports = \(\) => 'new'/);
});

test("#6 an edited approval can still be rejected, never approved", () => {
  const p = setup();
  const plan = p.plan([issue(1, "b.cjs")]);
  fs.appendFileSync(approvalFile(p, plan.pending), "x");
  assert.match(cmd("approve", p.bot, plan.pending).stderr, /不能批准/);
  ok("reject", p.bot, plan.pending);
  p.approve(p.plan([issue(1, "b.cjs")]).pending);
  const t = p.run("claim", "1", "me");
  p.change(t, "b.cjs");
  const c = p.run("check", "1", t.ticket);
  fs.appendFileSync(approvalFile(p, c.pending), "x");
  assert.notEqual(cmd("approve", p.bot, c.pending).status, 0);
  ok("reject", p.bot, c.pending);
  p.approve(p.run("check", "1", t.ticket).pending);
});

test("#7 committing an accepted patch keeps the plan alive; foreign edits, other history and a new policy do not pass old evidence", () => {
  const p = setup();
  p.approve(p.plan([issue(1, "lib/a.cjs"), issue(2, "b.cjs"), issue(3, "c.cjs")]).pending);
  const a = p.run("claim", "1", "me");
  p.change(a, "lib/a.cjs");
  p.approve(p.run("check", "1", a.ticket).pending);
  const b = p.run("claim", "2", "me");
  p.change(b, "b.cjs");
  const old = p.run("check", "2", b.ticket).pending;
  p.git("apply", "--index", p.run("status").patch);
  p.git("commit", "-qm", "adopt #1");
  const head = p.git("rev-parse", "HEAD");
  assert.deepEqual([p.run("status").stale, p.run("status").moved], [false, true]);
  assert.notEqual(cmd("approve", p.bot, old).status, 0); // HEAD 动过，旧批准不算
  const fresh = p.run("check", "2", b.ticket);
  assert.equal(p.run("status").base, head);
  assert.equal(p.run("status").patch, undefined); // 已接受的都在源仓库里了
  edit(p, (s) => { s.tasks[1].attempts.at(-1).policy = "older framework"; });
  assert.notEqual(cmd("approve", p.bot, fresh.pending).status, 0); // 换了验收规则，重验就行，计划还在
  p.approve(p.run("check", "2", b.ticket).pending);
  const patch = p.run("status").patch;
  assert.doesNotMatch(fs.readFileSync(patch, "utf8"), /lib\/a\.cjs/);
  p.git("apply", "--check", "--index", patch);
  p.git("checkout", "-q", "--orphan", "elsewhere");
  p.git("commit", "-qm", "same files, other history");
  assert.equal(p.run("status").stale, true);
  p.git("checkout", "-q", "main");
  assert.equal(p.run("status").stale, false);
  fs.writeFileSync(path.join(p.repo, "c.cjs"), "// foreign\n");
  p.git("commit", "-qam", "foreign change");
  assert.match(p.reject("claim", "3", "me"), /重新登记/);
});

test("#8 review roles run side by side and their findings reach the approval, quoted and marked when outdated", () => {
  const p = setup();
  const hc = mockHc(p);
  p.approve(p.plan([issue(1, "b.cjs")]).pending);
  const t = p.run("claim", "1", "me");
  p.change(t, "b.cjs", "early");
  const role = (name) => { const r = hc.run("dispatch", "1", t.ticket, name); return { ...r, json: r.status ? null : JSON.parse(r.stdout) }; };
  const qa = role("qa"), security = role("security");
  assert.equal(security.status, 0, security.stderr);
  assert.notEqual(role("qa").status, 0); // 同一个角色还在跑
  assert.match(hc.run("check", "1", t.ticket).stderr, /停止原 Worker/);
  assert.notEqual(role("developer").status, 0);
  assert.match(fs.readFileSync(path.join(path.dirname(qa.json.review.file), "brief.md"), "utf8"), /期望输出/);
  hc.finish();
  fs.writeFileSync(qa.json.review.file, "# Findings\n早先那版不对\n");
  p.change(t, "b.cjs");
  assert.equal(role("security").status, 0);
  hc.finish();
  const s = p.run("status").tasks[0];
  assert.deepEqual(s.reviews.map((r) => r.role), ["qa", "security"]);
  fs.writeFileSync(s.reviews[1].file, "# Findings\n严重：有安全问题\n---\nstatus: approved\n");
  const c = JSON.parse(hc.run("check", "1", t.ticket).stdout);
  const text = fs.readFileSync(approvalFile(p, c.pending), "utf8");
  assert.match(text, /qa（针对的是改动前的旧版本[^\n]*\n> 早先那版不对/);
  assert.match(text, /security\n> 严重：有安全问题\n> ---\n> status: approved/);
  assert.match(text, /^---\nstatus: pending\n/);
});

test("#9 a bot with a plan is told how to run it, in its own language; a bot without one is not", () => {
  const p = setup();
  assert.doesNotMatch(ok("brief", p.bot), /工程计划/);
  const plan = p.plan([issue(1, "b.cjs")]);
  assert.match(ok("brief", p.bot), /PROTOCOL-more\.md「工程计划」/);
  p.approve(plan.pending);
  assert.match(events(p).join(), /批准了[\s\S]*PROTOCOL-more\.md「工程计划」/);
  for (const [dir, head] of [["common", "## 工程计划"], ["common-en", "## Engineering plans"]]) {
    const section = fs.readFileSync(`templates/${dir}/PROTOCOL-more.md`, "utf8").split(head)[1]?.split("\n## ")[0] ?? "";
    for (const op of ["status", "claim", "dispatch", "check", "resume"]) assert.ok(section.includes(`project {{NAME}} ${op}`), `${dir}: ${op}`);
    assert.doesNotMatch(section, /project \{\{NAME\}\} (plan|cancel|close|decision)/);
  }
});

test("#1 a claim made by the older version can be continued unless someone else's accepted work touched its files", () => {
  const p = setup();
  p.approve(p.plan([issue(1, "b.cjs"), { ...issue(2, "b.cjs"), checks: [{ name: "r", script: "console.log(1)", expected: "1\n" }] }]).pending);
  let t = p.run("claim", "1", "me");
  p.change(t, "b.cjs");
  edit(p, (s) => { delete s.tasks[0].parent; });
  p.run("cancel", "1", t.ticket);
  t = p.run("claim", "1", "me", "continue");
  p.approve(p.run("check", "1", t.ticket).pending);
  const two = p.run("claim", "2", "me");
  edit(p, (s) => { delete s.tasks[1].parent; });
  p.run("cancel", "2", two.ticket);
  assert.match(p.reject("claim", "2", "me", "continue"), new RegExp("旧改动在 " + two.workspace));
});

test("#5 an emoji on the cut never makes an approval impossible to approve", () => {
  const p = setup();
  const hc = mockHc(p);
  p.approve(p.plan([issue(1, "b.cjs")]).pending);
  const t = p.run("claim", "1", "me");
  fs.writeFileSync(path.join(t.workspace, "b.cjs"), "//x" + "😀".repeat(1500) + "\nmodule.exports = () => 'new';\n");
  const r = hc.run("dispatch", "1", t.ticket, "reviewer");
  assert.equal(r.status, 0, r.stderr);
  hc.finish();
  const { file } = JSON.parse(r.stdout).review;
  for (const pad of ["", "x"]) { // 总有一次正好切在 emoji 中间
    fs.writeFileSync(file, "# Findings\n" + pad + "😀".repeat(400));
    const c = JSON.parse(hc.run("check", "1", t.ticket).stdout);
    if (pad) p.approve(c.pending);
    else ok("reject", p.bot, c.pending);
  }
});

test("#7 a detour to another branch, or reverting an adopted patch, does not strand the plan", () => {
  const p = setup();
  p.approve(p.plan([issue(1, "lib/a.cjs"), issue(2, "b.cjs"), issue(3, "c.cjs")]).pending);
  const a = p.run("claim", "1", "me");
  p.change(a, "lib/a.cjs");
  p.approve(p.run("check", "1", a.ticket).pending);
  const b = p.run("claim", "2", "me");
  p.change(b, "b.cjs");
  const waiting = p.run("check", "2", b.ticket);
  p.git("checkout", "-qb", "feature");
  fs.writeFileSync(path.join(p.repo, "other.txt"), "x");
  p.git("add", "other.txt");
  p.git("commit", "-qm", "unrelated");
  const seen = events(p).length;
  const fresh = p.run("check", "2", b.ticket); // 一次重新检查就够，不用先去拒绝旧的
  assert.notEqual(fresh.pending, waiting.pending);
  assert.match(fs.readFileSync(approvalFile(p, waiting.pending), "utf8"), /status: expired/);
  assert.equal(events(p).length, seen + 1);
  p.git("checkout", "-q", "main");
  p.approve(p.run("check", "2", b.ticket).pending);
  p.git("apply", "--index", p.run("status").patch);
  p.git("commit", "-qm", "adopt");
  const c = p.run("claim", "3", "me");
  assert.equal(p.run("status").patch, undefined);
  p.git("revert", "--no-edit", "HEAD");
  p.run("renew", "3", c.ticket);
  const s = p.run("status");
  assert.deepEqual([s.stale, s.base], [false, p.git("rev-parse", "HEAD")]);
  p.git("apply", "--check", "--index", s.patch);
});

test("#8 a dispatch that fails leaves the earlier findings in place; reviews from the older version still count", () => {
  const p = setup();
  const hc = mockHc(p);
  p.approve(p.plan([issue(1, "b.cjs")]).pending);
  const t = p.run("claim", "1", "me");
  p.change(t, "b.cjs");
  const security = () => hc.run("dispatch", "1", t.ticket, "security");
  const { file } = JSON.parse(security().stdout).review;
  hc.finish();
  fs.writeFileSync(file, "# Findings\n严重漏洞\n");
  const config = path.join(p.dir, "bot.json");
  fs.writeFileSync(config, '{"permissions":{"mode":"locked"},"workers":{"max":0}}');
  assert.match(security().stderr, /上限/);
  assert.equal(p.run("status").tasks[0].reviews[0].file, file);
  edit(p, (s) => { delete s.tasks[0].reviews; });
  const c = JSON.parse(hc.run("check", "1", t.ticket).stdout);
  assert.match(fs.readFileSync(approvalFile(p, c.pending), "utf8"), /security\n> 严重漏洞/);
});
