// 任务账本：.bot/ledger.jsonl，只追加，一行一个事实（派出、回报、证据、验收、裁决、收掉）。
// 任务到哪一步由这些事实推出来（fold），没有“标成完成”的写法：大脑改不了 .bot/，只能通过 bot 命令往里加事实。
// 证据绑定代码：回报和验收各记一次当时工作副本的指纹，对得上才算验过。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { internal } from "./paths.mjs";
import * as store from "./store.mjs";
import { tr } from "./i18n.mjs";
import { fail, need } from "./fail.mjs";
import { plain, cut } from "./text.mjs";

export const BREAKER_ROUNDS = 2; // 连续几轮没过就不许再让它改，先裁决
const TAIL_BYTES = 1500; // RED 时回给大脑的输出尾巴；全文在日志文件里
const OUT_BYTES = 2048; // bot verify 整段回话的上限
const CMD_CHARS = 300; // 验收命令最长这么多字，只能一行：它会原样进简报和 bot tasks 的输出，不能让 worker 借它伪造别的行
const ledgerFile = (bot) => internal(bot, "ledger.jsonl");

export function append(bot, ev) {
  const file = ledgerFile(bot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...ev }) + "\n"); // 一行远小于 4KB，O_APPEND 写不会和别的进程交错
}

export function read(bot) {
  let text = "";
  try {
    text = fs.readFileSync(ledgerFile(bot), "utf8");
  } catch {}
  return text.split("\n").flatMap((l) => {
    try {
      return l ? [JSON.parse(l)] : [];
    } catch {
      return []; // 写到一半的行（进程被杀）：跳过，不让整本账读不出来
    }
  });
}

/** 事实 → 每个任务现在的样子。同名任务再派一次就是一条新记录。 */
export function fold(events) {
  const tasks = new Map();
  for (const e of events) {
    if (e.kind === "dispatch") {
      tasks.set(e.task, { task: e.task, repo: e.repo ?? null, updatedMs: e.ts, reported: false, evidence: null, verify: null, fails: 0, reaped: false });
      continue;
    }
    const t = tasks.get(e.task);
    if (!t) continue;
    t.updatedMs = e.ts;
    if (e.kind === "report") t.reported = true;
    else if (e.kind === "evidence") t.evidence = { cmd: e.cmd, exit: e.exit, head: e.head, ts: e.ts };
    else if (e.kind === "verify") {
      if (e.other) continue; // 大脑换了一条命令跑的：只是看一眼，不算验过，也不动连续失败的计数
      t.verify = { cmd: e.cmd, exit: e.exit, head: e.head, ts: e.ts };
      t.fails = e.exit === 0 ? 0 : t.fails + 1;
    } else if (e.kind === "decision") {
      t.fails = 0;
      if (!t.evidence) t.verify = null; // 没有 worker 证据的任务：裁决之后大脑可以换一条验收命令
    }
    else if (e.kind === "reap") t.reaped = true;
  }
  return tasks;
}

export const tasksOf = (bot) => fold(read(bot));

/**
 * 任务状态，前面的规则先赢。headNow：工作副本现在的指纹（不给就不判 STALE）。
 * FAILED×n 连续 n 轮验收没过 · STALE 验过的不是现在这份代码（或不是回报的那份）· VERIFIED:<指纹> · EVIDENCE 有证据没验 · REPORTED 回报了没证据 · RUNNING
 */
export function statusOf(t, headNow = null) {
  const v = t.verify;
  if (t.evidence && (!v || t.evidence.ts > v.ts)) return "EVIDENCE"; // 验过之后又交了新证据：等下一次验
  if (v && v.exit !== 0) return t.fails ? `FAILED×${t.fails}` : "REWORK"; // 裁决过、计数清零了：在返工
  if (v) {
    const moved = (t.evidence?.head && t.evidence.head !== v.head) || (headNow && headNow !== v.head);
    return moved ? "STALE" : `VERIFIED:${short(v.head)}`;
  }
  if (t.reported) return "REPORTED";
  return "RUNNING";
}

export const short = (head) => String(head ?? "").split("+").map((s) => s.slice(0, 7)).join("+");


/**
 * 工作副本现在这份代码的指纹：“HEAD 提交号前 12 位 + 内容哈希前 12 位”。内容 = 所有被跟踪的和没被忽略的新文件，
 * 按磁盘上原样的字节、文件类型和可执行位算（子模块里面不算）。不是 git 仓库、还没有提交时返回 null。
 *
 * 工作副本是 worker 能写的，这里又跑在 bot 命令自己的进程里（不过 Claude Code 的权限），所以只问 git 两件不读对象的事
 * （HEAD 是哪个提交、有哪些文件），内容自己读。不用 diff / status / ls-tree / hash-object：它们会执行 .git/config 里的
 * 外部 diff、过滤器、fsmonitor，缺对象时还会去“远程”取（uploadpack、sshCommand 都是命令）。取对象和所有传输协议一并关掉。
 */
export function fingerprint(repo) {
  const git = (...args) =>
    execFileSync("git", ["-C", repo, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args], {
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      // GIT_ALLOW_PROTOCOL 为空 = 一个传输协议都不许，仓库配置盖不掉它（-c protocol.allow 会被 protocol.<名>.allow 盖过），老版本 git 也认
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
  try {
    const head = git("rev-parse", "--verify", "HEAD^{commit}").trim();
    const files = [...new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean))].sort();
    const all = crypto.createHash("sha256");
    for (const file of files) all.update(`${file}\0${entryOf(path.join(repo, file))}\n`);
    return `${head.slice(0, 12)}+${all.digest("hex").slice(0, 12)}`;
  } catch {
    return null;
  }
}

/** 一个路径现在是什么：没了、符号链接（指向哪）、普通文件（可执行位 + 内容哈希）、别的（目录、管道…）。 */
function entryOf(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return "gone";
  if (st.isSymbolicLink()) return `link ${fs.readlinkSync(file)}`;
  if (!st.isFile()) return "other";
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); // 刚查完就被换成管道或链接也不会卡住
    if (!fs.fstatSync(fd).isFile()) return "other";
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) hash.update(buf.subarray(0, n));
    return `file ${st.mode & 0o111 ? "x" : "-"} ${hash.digest("hex")}`;
  } catch {
    return "unreadable";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 验收命令：一行、不带控制字符、不超过 CMD_CHARS 个字。不合格直接报错。 */
function cleanCmd(cmd, L) {
  const s = typeof cmd === "string" ? cmd.trim() : "";
  if (!s) fail(L.evidenceNeedCmd, 2);
  if (s.length > CMD_CHARS || plain(s) !== s) fail(L.evidenceBadCmd(CMD_CHARS), 2); // plain 会动它，说明里面有换行、看不见的字符或框架的标记
  return s;
}

const fmtAge = (ms) => (ms < 90e3 ? `${Math.round(ms / 1e3)}s` : ms < 5400e3 ? `${Math.round(ms / 60e3)}m` : ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`);

/** bot tasks：一个任务一行。默认不列收掉超过一天的。验过、还没收掉的任务要量工作副本现在的指纹（跑 git），一个工作副本只量一次。 */
export function tasksReport(bot, { all = false, now = Date.now() } = {}) {
  const rows = [...tasksOf(bot).values()].filter((t) => all || !t.reaped || now - t.updatedMs < 86400e3).sort((a, b) => b.updatedMs - a.updatedMs);
  if (!rows.length) return tr(store.loadConfig(bot).lang).tasksNone;
  const heads = new Map();
  const headOf = (repo) => (heads.has(repo) ? heads : heads.set(repo, fingerprint(repo))).get(repo);
  return rows.map((t) => taskLine(t, { now, head: t.repo && !t.reaped && t.verify?.exit === 0 ? headOf(t.repo) : null })).join("\n");
}

/** 一个任务一行：名字、状态、工作副本、多久前有动静、证据命令。head：工作副本现在的指纹（给了才判 STALE）。 */
export function taskLine(t, { now = Date.now(), head = null } = {}) {
  return [t.task, statusOf(t, head), t.repo ? `[${path.basename(t.repo)}]` : "", fmtAge(now - t.updatedMs), t.evidence ? `$ ${t.evidence.cmd} → exit ${t.evidence.exit}` : "", t.reaped ? "(reaped)" : ""].filter(Boolean).join(" ");
}

/** worker 回报：记一笔；带了验收命令就连同当时代码的指纹记成证据。返回要加进回报事件里的一行（没有证据返回 ""）。 */
export function noteReport(bot, task, text, opt = {}) {
  const lang = tr(store.loadConfig(bot).lang);
  // 先把证据查完再记账：证据写错时什么都不记（回报事件也不会进收件箱）
  const cmd = opt.cmd === undefined ? null : cleanCmd(opt.cmd, lang);
  const exit = Number(opt.exit === undefined || opt.exit === true ? NaN : opt.exit);
  if (cmd && !Number.isInteger(exit)) fail(lang.evidenceNeedExit, 2);
  append(bot, { kind: "report", task, text: text.slice(0, 200) });
  if (!cmd) return "";
  const t = tasksOf(bot).get(task);
  const head = t?.repo ? fingerprint(t.repo) : null;
  append(bot, { kind: "evidence", task, cmd, exit, head });
  return lang.evidenceLine(cmd, exit, short(head));
}

/**
 * bot verify：在任务的工作副本里重跑验收命令，记一笔，回一行 GREEN / RED。
 * 不写 --cmd 就用 worker 证据里的那条。返回 { ok, text }；text 不超过 2KB，完整输出在日志文件里。
 */
export async function verify(bot, task, opt = {}, { now = Date.now() } = {}) {
  const cfg = store.loadConfig(bot);
  const L = tr(cfg.lang);
  const t = tasksOf(bot).get(need(task, "任务名")) ?? fail(L.verifyNoTask(task), 2);
  if (!t.repo) fail(L.verifyNoRepo(task), 2);
  const cmd = opt.cmd === undefined ? t.evidence?.cmd : cleanCmd(opt.cmd, L);
  if (!cmd) fail(L.verifyNoCmd(task), 2);
  // 算数的只有一条命令：worker 交的那条；worker 没交时是大脑第一次验用的那条（裁决之后可以换）。
  // 换一条照跑，但不算验过、不动计数：不然换一条必过的命令就能刷成 VERIFIED、绕过熔断。
  const counted = t.evidence?.cmd ?? t.verify?.cmd ?? cmd;
  const other = cmd !== counted;
  // 权限规则都在 settings 和 guard；只有 verify 用得到，记账、看任务不加载它们
  const [{ verifyAllowed }, { gateCheck }] = await Promise.all([import("./settings.mjs"), import("./guard.mjs")]);
  if (!verifyAllowed(cfg, cmd)) fail(L.verifyNotAllowed(cmd), 2);
  // 命令是 worker 写的，算外来内容：过一遍护栏（偷数据的通道、读密钥、大范围删除），拦了就不跑
  const why = gateCheck("Bash", { command: cmd }, [], cfg.autonomy !== "ask");
  if (why) fail(L.verifyGated(cmd, why), 2);
  const head = fingerprint(t.repo) ?? fail(L.verifyNotGit(t.repo), 2);
  const minutes = Number(opt.timeout) || cfg.verify?.timeoutMinutes || 30;
  const timeoutMs = Math.round(Math.min(Math.max(minutes, 1), 240) * 60000); // 1 分钟到 4 小时
  const r = spawnSync("/bin/sh", ["-c", cmd], { cwd: t.repo, encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const exit = r.status ?? 124; // 超时或被信号杀掉
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const log = internal(bot, "verify", `${task}-${store.fileStamp(new Date(now))}.log`);
  store.writeText(log, `$ ${cmd}\n# cwd ${t.repo} · head ${head} · exit ${exit}\n\n${output}`);
  append(bot, { kind: "verify", task, cmd, exit, head, ...(other && { other: true }) });
  const fails = tasksOf(bot).get(task).fails; // 连续几轮没过只有 fold 一处会算
  const lines = [`${exit === 0 ? "GREEN" : "RED"} ${task} @${short(head)} · ${cut(cmd, 100)} · exit ${exit}${r.status === null ? L.verifyTimedOut : ""}`];
  if (other) lines.push(L.verifyOther(cut(counted, 100)));
  if (t.evidence?.head && t.evidence.head !== head) lines.push(L.verifyMoved(short(t.evidence.head), short(head)));
  if (fingerprint(t.repo) !== head) lines.push(L.verifyDirtied);
  if (exit !== 0) {
    const after = [L.verifyLog(log), ...(other ? [] : [fails >= BREAKER_ROUNDS ? L.breakerTripped(fails, task) : L.verifyRound(fails)])];
    // 整段回话不超过 OUT_BYTES：别的行占多少，输出尾巴就让多少。按字节截（中文一个字 3 字节），截在半个字上的那几个字节丢掉
    const room = Math.max(0, Math.min(TAIL_BYTES, OUT_BYTES - Buffer.byteLength([...lines, ...after].join("\n")) - 8));
    const raw = Buffer.from(output.trimEnd());
    const tail = raw.length > room ? `…\n${raw.subarray(raw.length - room).toString("utf8").replace(/^\uFFFD+/, "")}` : raw.toString("utf8");
    lines.push(tail, ...after);
  }
  return { ok: exit === 0, text: lines.filter(Boolean).join("\n") };
}

/** bot tell 之前：连续两轮没过就不许再让它改。带 --decision 说清改了哪条验收标准或边界，记一笔，才放行。 */
export function breakerCheck(bot, task, decision) {
  const t = tasksOf(bot).get(task);
  if (!t) return () => {};
  const has = typeof decision === "string" && decision.trim();
  if (t.fails >= BREAKER_ROUNDS && !has) fail(tr(store.loadConfig(bot).lang).breakerRefuse(t.fails, task));
  // 返回“记下裁决”：调用方把话真的发出去之后再调，免得话没发成、计数却清零了
  return () => has && append(bot, { kind: "decision", task, text: decision.trim().slice(0, 500) });
}
