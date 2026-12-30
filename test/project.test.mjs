import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";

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
