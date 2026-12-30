// 真实项目只读预演。所有状态转换由 eng-command 的跨 Bot 文件锁串行化。
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BOTS_HOME, BOT_RE, botDir, internal, workerName } from "./paths.mjs";
import { listBots, loadConfig, writeText, writeJson } from "./store.mjs";
import { allowedFile, origin, readFiles, writeFiles, makeQueue, candidate, patch, readWorkspace } from "./project-git.mjs";
import { runProbe } from "./eng-checks.mjs";

const [bot, action = "status", arg, token, note, ...extra] = process.argv.slice(2);
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const policy = hash(["project.mjs", "project-git.mjs", "eng-checks.mjs", "worker.mjs"].map(name =>
  fs.readFileSync(new URL(name, import.meta.url), "utf8")));
const statePath = (name) => internal(name, "project.json");
const pendingPath = (id) => path.join(botDir(bot), "approvals", id + ".md");
const roles = ["developer", "reviewer", "qa", "architect", "performance", "security"];
const lease = 30 * 60_000;
const sourceNames = t => [...t.files, ...t.context];
const load = file => JSON.parse(fs.readFileSync(file, "utf8"));
const lock = fs.statSync(path.join(BOTS_HOME, ".project.lock"));
const fd = fs.fstatSync(3);
assert(lock.ino === fd.ino && lock.dev === fd.dev && BOT_RE.test(bot), "缺少项目锁");
const home = fs.realpathSync(botDir(bot));
const state = statePath(bot);
let plan = fs.existsSync(state) ? load(state) : null;
const queue = () => path.join(plan.root, "queue");
const allFiles = () => [...new Set(plan.tasks.flatMap(sourceNames))];
const accepted = () => plan.tasks.filter(t => t.phase === "accepted");

function save() {
  writeJson(state, plan);
}

function validate({ repo, tasks }) {
  assert(typeof repo === "string" && path.isAbsolute(repo) && !/[\r\n]/.test(repo), "需要绝对仓库路径");
  assert(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 32, "仅支持 1 到 32 项任务");
  const ids = new Set();
  const normalized = tasks.map(({ id, title, files, context = [], dependsOn = [], checks }) => {
    assert(Number.isSafeInteger(id) && id > 0 && !ids.has(id), "任务编号重复或无效");
    ids.add(id);
    assert(typeof title === "string" && title.trim() && title.length < 300 && !/[\r\n]/.test(title), "任务标题无效");
    assert(Array.isArray(files) && files.length && Array.isArray(context) && Array.isArray(dependsOn), "需要文件和依赖列表");
    const names = [...files, ...context];
    assert(names.length <= 24 && new Set(names).size === names.length, "文件重复或过多");
    names.forEach(allowedFile);
    assert(Array.isArray(checks) && checks.length > 0 && checks.length <= 8, "每项任务需要 1 到 8 个验收用例");
    const cases = checks.map(({ name, script, expected, before }) => {
      assert(typeof name === "string" && name.trim() && name.length < 100 && typeof script === "string" &&
        script.trim() && script.length <= 4096 && typeof expected === "string" && expected.length <= 4096 &&
        (before === undefined || (typeof before === "string" && before.length <= 4096 && before !== expected)), "验收用例不合法");
      return { name, script, expected, before };
    });
    assert(new Set(cases.map(c => c.name)).size === cases.length, "验收用例重名");
    return { id, title, files, context, dependsOn, checks: cases, phase: "waiting", failures: 0, attempts: [] };
  });
  const seen = new Set();
  function visit(id, stack) {
    if (seen.has(id)) return;
    assert(ids.has(id) && !stack.includes(id), "依赖不存在或形成环");
    for (const prev of normalized.find(t => t.id === id).dependsOn) visit(prev, [...stack, id]);
    seen.add(id);
  }
  for (const id of ids) visit(id, []);
  return { repo: fs.realpathSync(repo), tasks: normalized };
}

function ask(item, title, body) {
  item.pending = "project-" + randomUUID().replaceAll("-", "");
  const text = `---\nstatus: pending\ntitle: ${title}\n---\n${body}\n`;
  item.approvalHash = hash(text);
  writeText(pendingPath(item.pending), text);
}

function expire(item) {
  if (item.pending) {
    const file = pendingPath(item.pending);
    if (fs.existsSync(file)) writeText(file, fs.readFileSync(file, "utf8").replace(/^status: pending$/m, "status: expired"));
    delete item.pending;
    delete item.approvalHash;
  }
}

function register() {
  assert(!plan?.enabled, "请先关闭当前项目计划");
  assert(typeof arg === "string" && fs.lstatSync(arg).isFile() && fs.statSync(arg).size <= 65536, "计划必须是 64 KiB 内的 JSON 文件");
  const { repo, tasks } = validate(load(arg));
  const { common, base } = origin(repo);
  for (const other of listBots()) {
    const file = statePath(other);
    if (!fs.existsSync(file)) continue;
    const otherPlan = load(file);
    assert(!otherPlan.enabled || otherPlan.common !== common, "仓库已被其他工程计划占用");
  }
  const names = [...new Set(tasks.flatMap(sourceNames))];
  assert(names.length <= 64 && new Set(names.map(x => x.toLowerCase())).size === names.length, "文件过多或存在大小写冲突");
  const files = readFiles(repo, base, names);
  assert(Buffer.byteLength(JSON.stringify(files)) <= 1024 * 1024, "项目快照超过 1 MiB");
  const id = randomUUID();
  const root = path.join(home, ".bot", "projects", id);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const initial = makeQueue(root, files);
  plan = { id, enabled: true, root, repo, common, base, tasks, policy, initial, current: initial, phase: "design" };
  ask(plan, "审批只读工程计划", `仓库 ${repo}\n提交 ${base}\n仅生成补丁，不更新源仓库。\n${JSON.stringify(tasks, null, 2)}`);
  save();
  return { id, pending: plan.pending, base, phase: plan.phase };
}

function stale() {
  const now = origin(plan.repo);
  return now.common !== plan.common || now.base !== plan.base || policy !== plan.policy;
}

function summary(t) {
  const { id, title, phase, pending, owner, workspace, ticket, until, failures, report, worker, review } = t;
  return { id, title, phase, pending, owner, workspace, ticket, until, failures, report, worker, review,
    waitingFor: t.dependsOn.filter(n => !accepted().some(a => a.id === n)), last: t.attempts.at(-1) };
}

function status() {
  return { id: plan.id, phase: plan.phase, pending: plan.pending, base: plan.base, stale: plan.enabled && stale(),
    patch: plan.bundle, tasks: plan.tasks.map(summary) };
}

async function stopped(t) {
  if (!t.worker) return;
  const { ls } = await import("./hc.mjs");
  assert(!ls().some(w => w.name === workerName(bot, t.worker) && w.state !== "finished"), "请先停止原 Worker");
  delete t.worker;
}

function inputs(t) {
  assert(fs.realpathSync(t.workspace) === t.workspace, "不接受工作区链接");
  const files = readWorkspace(t.workspace, sourceNames(t));
  const base = readFiles(queue(), plan.current, sourceNames(t));
  for (const name of t.context) assert(files[name] === base[name], "只读上下文已改变，请重新认领");
  return Object.fromEntries(t.files.map(name => [name, files[name]]));
}

function claim(t) {
  assert(t.phase === "waiting" && !summary(t).waitingFor.length, "任务已占用或尚有依赖");
  assert(typeof token === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(token), "需要认领人");
  for (const active of plan.tasks.filter(x => x.ticket && x.phase !== "accepted")) {
    assert(!active.files.some(n => sourceNames(t).includes(n)) && !t.files.some(n => active.context.includes(n)), "与活跃任务的文件范围冲突");
  }
  const ticket = randomUUID();
  const dir = path.join(home, "runs", "engproj-" + ticket);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assert(fs.realpathSync(dir) === dir, "非法 runs 路径");
  writeFiles(dir, readFiles(queue(), plan.current, sourceNames(t)));
  const brief = [`#${t.id} ${t.title}`, `只改 ${t.files.join(", ")}`, `验收 ${t.checks.map(c => c.name).join(", ")}`].join("\n");
  writeText(path.join(dir, "brief.md"), brief);
  Object.assign(t, { phase: t.failures >= 2 ? "paused" : "developing", ticket, owner: token, workspace: dir, until: Date.now() + lease, brief });
}

async function dispatch(t) {
  assert(roles.includes(note), "请选择开发、评审或专项分析角色");
  await stopped(t);
  const changes = inputs(t);
  const developer = note === "developer";
  const { startWorker } = await import("./worker.mjs");
  const dir = developer ? t.workspace : path.join(home, "runs", "engproj-" + randomUUID());
  const report = "findings.md";
  let spec = { files: t.files, context: t.context, prompt: t.brief };
  if (!developer) {
    assert(!sourceNames(t).includes(report), "findings.md 为评审保留文件");
    fs.mkdirSync(dir, { mode: 0o700 });
    const base = readFiles(queue(), plan.current, sourceNames(t));
    const originals = Object.fromEntries(t.files.map(name => ["original/" + name, base[name]]));
    writeFiles(dir, { ...base, ...changes, ...originals, [report]: "# Findings\n" });
    const prompt = `以 ${note} 身份独立检查 #${t.id} ${t.title}。original/ 存放改动前版本。将证据、风险及建议写入 findings.md，不能批准交付。`;
    writeText(path.join(dir, "brief.md"), prompt);
    spec = { files: [report], context: [...sourceNames(t), ...Object.keys(originals)], prompt };
    t.review = { role: note, file: path.join(dir, report), snapshot: hash(changes), parent: plan.current };
  }
  t.worker = "p" + randomUUID().slice(0,8);
  save();
  startWorker(bot, t.worker, { brief: path.join(dir, "brief.md") }, spec);
}

function check(t) {
  const changes = inputs(t);
  const parent = plan.current;
  const { commit, diff } = candidate(plan.root, parent, t.id, changes);
  const base = readFiles(queue(), parent, allFiles());
  const merged = readFiles(queue(), commit, allFiles());
  const evidence = [];
  for (const check of t.checks) {
    if (check.before !== undefined) evidence.push({ id: t.id, name: check.name, stage: "before", ...runProbe(base, check.script, check.before) });
  }
  for (const task of [...accepted(), t]) {
    for (const c of task.checks) evidence.push({ id: task.id, name: c.name, stage: "after", ...runProbe(merged, c.script, c.expected) });
  }
  const result = { parent, commit, source: hash(changes), diff: hash(diff), evidence, time: Date.now() };
  t.attempts.push(result);
  t.report = path.join(plan.root, commit + ".md");
  const report = [`# Issue ${t.id} · ${t.title}`, `Source HEAD ${plan.base}`, `Preview ${parent} → ${commit}`,
    ...evidence.map(e => `- ${e.ok ? "PASS" : "FAIL"} #${e.id} ${e.stage} · ${e.name} (exit ${e.exit}, ${e.bytes} bytes)`),
    "", "## Diff", "", "```diff", diff, "```"].join("\n");
  writeText(t.report, report);
  if (!evidence.every(e => e.ok)) {
    if (++t.failures >= 2) t.phase = "paused";
    save();
    throw new Error("验收未通过，详见 " + t.report);
  }
  assert(!stale() && Date.now() < t.until && hash(inputs(t)) === result.source, "验收期间状态变化，请重验");
  t.failures = 0;
  t.phase = "review";
  ask(t, `复核 #${t.id} 的补丁，仅加入本地预演队列`, `请阅读本机报告并核对差异。\n${t.report}\n报告摘要 ${hash(report)}\n${commit}`);
  result.report = hash(report);
  save();
}

function decide() {
  const item = [plan, ...plan.tasks].find(t => t.pending === arg);
  assert(item && ["approved","rejected"].includes(token), "不存在或已失效的审批");
  assert(hash(fs.readFileSync(pendingPath(arg), "utf8")) === item.approvalHash, "审批内容已改变");
  if (token === "rejected") {
    if (item === plan) { plan.enabled = false; plan.phase = "rejected"; }
    else item.phase = "developing";
  } else if (item === plan) {
    assert(!stale(), "基线或策略已变化");
    plan.phase = "active";
  } else {
    const r = item.attempts.at(-1);
    const approve = item.phase === "review" && r && r.evidence.length > 0 && r.evidence.every(e => e.ok) &&
      plan.current === r.parent && !stale() && item.until > Date.now() &&
      r.source === hash(inputs(item)) && hash(fs.readFileSync(item.report, "utf8")) === r.report &&
      hash(patch(plan.root, r.parent, r.commit)) === r.diff;
    if (!approve) {
      expire(item);
      item.phase = "developing";
      save();
      throw new Error("审批证据已失效，请重新验收");
    }
    const bundle = path.join(plan.root, r.commit + ".patch");
    writeText(bundle, patch(plan.root, plan.initial, r.commit));
    assert(!stale() && Date.now() < item.until, "审批过期");
    plan.bundle = bundle;
    plan.current = r.commit;
    item.phase = "accepted";
    for (const other of plan.tasks) {
      if (other.phase !== "review") continue;
      expire(other);
      other.phase = "developing";
    }
  }
  item.decision = { id: arg, result: token, time: Date.now() };
  delete item.pending;
  delete item.approvalHash;
  save();
  return { phase: item.phase };
}

async function main() {
  assert(!extra.length, "多余的参数");
  assert(loadConfig(bot).permissions.mode === "locked" || ["close","status"].includes(action), "工程模式需要 locked");
  if (action === "plan") return register();
  assert(plan, "尚未创建项目计划");
  if (action === "status") return status();
  assert(plan.enabled, "计划已关闭");
  if (action === "decision") return decide();
  if (action === "close") {
    assert(arg === plan.id, "计划编号不匹配");
    for (const t of plan.tasks) await stopped(t);
    for (const t of [plan, ...plan.tasks]) expire(t);
    plan.enabled = false;
    plan.phase = "closed";
    save();
    return status();
  }
  assert(plan.phase === "active" && !stale(), "尚未批准或源仓库基线已变化，需要重新制定计划");
  const task = plan.tasks.find(t => String(t.id) === arg);
  assert(task, "无此任务");
  if (action === "claim") claim(task);
  else {
    assert(token && task.ticket === token && task.phase !== "accepted", "认领凭据无效");
    if (action === "cancel") {
      await stopped(task);
      expire(task);
      delete task.ticket;
      task.phase = "waiting";
    } else {
      assert(Date.now() < task.until, "认领过期，先取消再重新认领");
      if (action === "renew") task.until = Date.now() + lease;
      else if (action === "resume") {
        assert(task.phase === "paused" && note?.trim().length >= 4, "请记录原因和调整方案");
        task.resolution = note;
        task.phase = "developing";
        task.failures = 0;
      } else {
        assert(task.phase === "developing", "请先处理当前审批或失败");
        if (action === "dispatch") await dispatch(task);
        else if (action === "check") { await stopped(task); check(task); }
        else throw new Error("未知项目操作");
      }
    }
  }
  save();
  return summary(task);
}

try { console.log(JSON.stringify(await main())); }
catch (error) { console.error(error.message); process.exitCode = 1; }
