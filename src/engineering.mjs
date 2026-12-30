// 仅针对 #42 的本地试点。入口由 eng-command 持仓库锁启动，目标路径不接受命令行参数。
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BOT_RE, botDir, internal, workerName } from "./paths.mjs";
import { loadConfig, parseFront, writeText } from "./store.mjs";
import { initRepo, head, prepare, snapshot, relation, land } from "./eng-git.mjs";
import { fixture, checkCandidate } from "./eng-checks.mjs";

const [bot, action = "status", arg, extra, ...rest] = process.argv.slice(2);
const root = internal(bot, "engineering");
const file = path.join(root, "state.json");
const lease = 30 * 60_000;
const digest = (text) => createHash("sha256").update(text).digest("hex");
const policy = digest(["engineering.mjs", "eng-checks.mjs", "eng-git.mjs"].map((name) =>
  fs.readFileSync(new URL(name, import.meta.url), "utf8")).join("\0"));
const design = "#42 修复空输入导出，只改 export.cjs。空输入只输出 name,count 表头及换行，非空结果逐字节不变，写入错误必须失败。禁止修改测试。";
const id = () => "eng42-" + randomUUID().replaceAll("-", "");
const requireThat = (ok, why) => { if (!ok) throw new Error(why); };
const roles = ["qa", "review", "integration"];
let s;

function save(event) {
  s.history.push({ event, phase: s.phase, owner: s.owner, epoch: s.epoch, time: Date.now(), op: s.pending || s.op });
  const tmp = file + "." + randomUUID();
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(s));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  const d = fs.openSync(root, "r");
  try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
}

function phase(...allowed) {
  requireThat(allowed.includes(s.phase), `当前状态 ${s.phase} 不支持 ${action}`);
}

function current() {
  requireThat(arg === String(s.epoch), "无效或已过期的认领代次");
}

function active() {
  requireThat(s.until > Date.now(), "认领已过期，请停止旧任务并接管");
  requireThat(s.policy === policy, "检查策略变化，请取消后重新认领和审批");
}

function approvalFile(key) {
  requireThat(/^eng42-[a-f0-9]{32}$/.test(key), "待批编号无效");
  return path.join(botDir(bot), "approvals", key + ".md");
}

function request(kind) {
  const title = kind === "design" ? "批准 #42 的修复设计" : "批准 #42 合入本地试点 main";
  const body = [design, `仓库 ${s.repo} · ${s.owner} · 认领代次 ${s.epoch}`, `策略 ${s.policy}`,
    ...(kind === "merge" ? [`B ${s.B}`, `C ${s.C}`, `M ${s.M}`, "QA、审查和集成均通过。"] : [])].join("\n");
  s.pending = id();
  s.phase = kind;
  s.request = `---\nstatus: pending\ntitle: ${title}\n---\n${body}\n`;
  save("request");
  writeText(approvalFile(s.pending), s.request);
}

function invalidate() {
  if (s.pending) {
    const f = approvalFile(s.pending);
    if (fs.existsSync(f) && parseFront(fs.readFileSync(f, "utf8")).meta.status === "pending") {
      writeText(f, s.request.replace("status: pending", "status: expired"));
    }
  }
  if (s.evidence) s.past.push({ op: s.op || s.pending, evidence: s.evidence });
  for (const k of ["pending","request","op","evidence","source","B","C","M","intent"]) delete s[k];
}

function blocked(reason) {
  invalidate();
  s.phase = "developing";
  save(reason);
  throw new Error(reason);
}

function workDir() {
  return path.join(botDir(bot), "runs", s.workspace);
}

function source() {
  const dir = workDir();
  requireThat(fs.realpathSync(dir) === path.join(fs.realpathSync(botDir(bot)), "runs", s.workspace), "工作区不可重定向");
  const fd = fs.openSync(path.join(dir, "export.cjs"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireThat(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 16384, "源文件不是独立的小型普通文件");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

function verifyBinding() {
  active();
  if (head(root) !== s.B) blocked("主分支已变化，重新检查并审批");
  if (digest(source()) !== s.source) blocked("候选文件已变化，重新检查并审批");
  // 合入提交还可能包含基线上的无冲突改动，原始交付文件只与 C 比较。
  requireThat(digest(snapshot(root, s.C)["export.cjs"]) === s.source, "提交内容不匹配");
  for (const role of roles) {
    const e = s.evidence?.[role];
    requireThat(e?.ok === true && e.binding === binding() && e.role === role && typeof e.log === "string" && e.log.trim(), "验收证据缺失或过期");
  }
}

function binding() {
  return digest(JSON.stringify([s.repo, s.design, s.epoch, s.policy, s.attempt, s.B, s.C, s.M, s.source]));
}

async function stopped() {
  if (s.worker) {
    const { ls } = await import("./hc.mjs");
    requireThat(!ls().some((w) => w.name === workerName(bot, s.worker) && w.state !== "finished"), "旧 worker 尚未停止");
    delete s.worker;
  }
}

function reconcile() {
  const state = relation(root, s);
  if (state === "landed") {
    s.phase = "landed";
    save("confirmed");
    return true;
  }
  requireThat(state !== "unknown", "合入结果未知，停止并核对历史");
  if (state === "advanced") blocked("主分支已前移，需重新集成");
  requireThat(state === "ready", "无法确认当前引用");
  return false;
}

async function run() {
  requireThat(BOT_RE.test(bot) && !rest.length, "无效参数");
  const lock = fs.fstatSync(3);
  const expected = fs.statSync(internal(bot, "engineering.lock"));
  requireThat(lock.ino === expected.ino && lock.dev === expected.dev, "缺少协调器锁");
  const cfg = loadConfig(bot);
  if (!["status","cancel","disable"].includes(action)) requireThat(cfg.permissions.mode === "locked", "试点要求 permissions.mode 为 locked");
  if (action === "init") {
    requireThat(!fs.existsSync(root), "工程仓库已存在，禁止重新初始化");
    fs.mkdirSync(root, { mode: 0o700 });
    s = { enabled: true, repo: randomUUID(), phase: "idle", epoch: 0, attempt: 0, failures: 0,
      initial: initRepo(root, fixture), history: [], past: [], execution: 0 };
    save("init");
    return;
  }
  requireThat(fs.lstatSync(root).isDirectory() && fs.lstatSync(file).isFile(), "缺少可信工程状态");
  s = JSON.parse(fs.readFileSync(file, "utf8"));
  requireThat(s.repo && s.initial && Array.isArray(s.history) && Number.isSafeInteger(s.epoch), "工程状态损坏，停止写入");
  if (action === "status") return;
  requireThat(s.enabled, "工程试点已停用");
  if (action === "land" || action === "recover") {
    current();
    requireThat(extra && extra === s.op, "合入操作号不匹配");
    if (s.phase === "landed") return;
  }
  if (s.phase === "landing" && reconcile()) {
    requireThat(["land","recover","disable"].includes(action), "已合入，无法取消");
    if (action !== "disable") return;
  }
  if (action === "decision") {
    phase("design", "merge");
    requireThat(s.pending === arg && ["approved","rejected"].includes(extra), "批准已失效");
    requireThat(fs.readFileSync(approvalFile(arg), "utf8") === s.request, "待批内容已变化");
    if (extra === "rejected") s.phase = "rejected";
    else {
      active();
      if (s.phase === "design") {
        s.design = arg;
        s.phase = "approved";
      } else {
        verifyBinding();
        s.op = arg;
        s.phase = "ready";
      }
    }
    delete s.pending;
    delete s.request;
    save(extra + " " + arg);
    return;
  }
  if (action === "claim" || action === "takeover") {
    if (action === "claim") phase("idle", "cancelled", "rejected");
    else {
      phase("design", "approved", "developing", "merge", "ready", "paused");
      requireThat(extra === String(s.epoch) && Date.now() >= s.until, "认领未过期或代次不匹配");
    }
    requireThat(typeof arg === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(arg), "请提供负责人");
    await stopped();
    invalidate();
    s.owner = arg;
    s.epoch++;
    s.until = Date.now() + lease;
    s.start = head(root);
    s.policy = policy;
    delete s.workspace;
    delete s.design;
    request("design");
    return;
  }
  current();
  if (action === "cancel" || action === "disable") {
    if (action === "cancel") phase("design","approved","developing","merge","ready","landing","paused");
    if (s.phase !== "landed") invalidate();
    if (action === "disable") s.enabled = false;
    s.phase = action === "disable" ? "disabled" : "cancelled";
    save(action);
    return;
  }
  active();
  if (action === "renew") {
    phase("design", "approved", "developing", "merge", "ready", "paused");
    s.until = Date.now() + lease;
  } else if (action === "start") {
    phase("approved");
    s.workspace = "eng42-" + randomUUID();
    fs.mkdirSync(path.join(botDir(bot), "runs"), { recursive: true });
    requireThat(fs.lstatSync(path.join(botDir(bot), "runs")).isDirectory(), "runs 不能为链接");
    fs.mkdirSync(workDir(), { mode: 0o700 });
    const base = snapshot(root, s.start);
    writeText(path.join(workDir(), "export.cjs"), base["export.cjs"]);
    writeText(path.join(workDir(), "brief.md"), design + "\n只编辑本目录的 export.cjs。回报改动，由独立检查器执行测试。\n");
    s.phase = s.failures >= 2 ? "paused" : "developing";
  } else if (action === "dispatch") {
    phase("developing");
    await stopped();
    source();
    requireThat(fs.readdirSync(workDir()).sort().join(",") === "brief.md,export.cjs", "工程目录混入额外文件");
    const { startWorker } = await import("./worker.mjs");
    s.worker = "d" + randomUUID().slice(0, 8);
    save("dispatch-intent");
    startWorker(bot, s.worker, { brief: path.join(workDir(), "brief.md") }, design);
  } else if (action === "resume") {
    phase("paused");
    requireThat(extra?.trim().length >= 4 && extra.length <= 300, "需要记录失败原因与调整方案");
    s.failures = 0;
    s.phase = "developing";
    save("decision: " + extra);
    return;
  } else if (action === "check") {
    phase("developing");
    await stopped();
    const text = source();
    invalidate();
    s.attempt++;
    s.source = digest(text);
    try {
      Object.assign(s, prepare(root, s.start, text));
      const results = checkCandidate({ base: snapshot(root, s.B), merged: snapshot(root, s.M) });
      s.evidence = Object.fromEntries(roles.map((role) => [role, {
        role, binding: binding(), time: Date.now(), ok: results[role].ok === true, log: String(results[role].log || "").slice(0, 2048),
      }]));
      verifyBinding();
    } catch (err) {
      s.failures++;
      if (s.failures >= 2) s.phase = "paused";
      save("failed: " + err.message.slice(0, 400));
      throw err;
    }
    s.failures = 0;
    request("merge");
    return;
  } else if (action === "land" || action === "recover") {
    phase(action === "recover" ? "landing" : "ready");
    verifyBinding();
    if (s.phase === "ready") s.intent = { op: s.op, binding: binding() };
    requireThat(s.intent?.op === s.op && s.intent.binding === binding(), "合入意图已失效");
    s.execution++;
    s.phase = "landing";
    save("intent");
    land(root, s, 3, () => {
      // 导入对象期间机器可能休眠。即将更新引用时仍须拥有当前授权。
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      requireThat(saved.phase === "landing" && saved.execution === s.execution &&
        saved.intent?.op === s.op && saved.intent.binding === binding() &&
        saved.until === s.until && loadConfig(bot).permissions.mode === "locked", "合入授权失效");
      requireThat(digest(source()) === s.source, "交付文件已变化");
      active();
    });
    requireThat(reconcile(), "合入未生效");
    return;
  } else throw new Error("未知工程操作");
  save(action);
}

try {
  await run();
  const { past, request: ignored, history, ...status } = s;
  console.log(JSON.stringify({ ...status, last: history.at(-1), historyCount: history.length, priorChecks: past.length }));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
