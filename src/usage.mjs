// 用量账本：从 Claude Code 的会话记录（~/.claude/projects/<目录>/<会话>.jsonl）里数每个 bot 用了多少 token。
// 一个 bot 的会话 = 工作目录在 bot 家目录（含子目录）里的会话：大脑、worker、夜间整理都算。
// 从别的目录启动的 bot（bot.json 的 cwd）：那个目录里还有用户自己的会话，只算启动时登记过会话 id 的（noteSession）。
// 增量读：每个文件记下读到哪个字节，下次从那里接着读，所以每轮对账都跑也不费事。
import fs from "node:fs";
import path from "node:path";
import { HOME, botDir, internal } from "./paths.mjs";
import { readJson, writeJson } from "./store.mjs";

export const PROJECTS = process.env.CLAUDE_PROJECTS_DIR || path.join(HOME, ".claude", "projects");
const KEEP_DAYS = 60;

// 按 API 价折算（美元 / 百万 token），2026-11 的官方价。缓存写按 5 分钟缓存的 1.25 倍算。
// 订阅用户不按这个付钱，但它能看出谁花得多、优化前后差多少。
export const PRICES = {
  opus: { in: 4, out: 20, cw: 5, cr: 0.2 },
  sonnet: { in: 2, out: 10, cw: 2.5, cr: 0.1 },
  haiku: { in: 0.1, out: 0.5, cw: 0.125, cr: 0.01 },
};
export const family = (model = "") => (/opus|fable|mythos/i.test(model) ? "opus" : /haiku/i.test(model) ? "haiku" : "sonnet");

export function costOf(model, u) {
  const p = PRICES[family(model)];
  return ((u.in ?? 0) * p.in + (u.out ?? 0) * p.out + (u.cw ?? 0) * p.cw + (u.cr ?? 0) * p.cr) / 1e6;
}

// Claude Code 存会话记录的目录名：工作目录里非字母数字的字符都换成 -
export const encodeDir = (dir) => dir.replace(/[^a-zA-Z0-9]/g, "-");

/** 这个 bot 的会话记录目录（家目录本身和它下面的子目录）。bot 名只有字母数字，所以前缀不会撞到别的 bot。 */
export function projectDirs(name, root = PROJECTS) {
  const base = encodeDir(botDir(name));
  try {
    return fs
      .readdirSync(root)
      .filter((d) => d === base || d.startsWith(`${base}-`))
      .map((d) => path.join(root, d));
  } catch {
    return [];
  }
}

const sessionsFile = (name) => internal(name, "sessions.tsv");

/**
 * 登记一个会话（一行：会话 id、启动目录，worker 再加一列终端名）。
 * 不在家目录启动的：记账时靠它从别人的会话里认出自己的。worker 的：守护进程靠它量 worker 的上下文。
 */
export function noteSession(name, id, cwd, worker = null) {
  if (cwd === botDir(name) && !worker) return; // 家目录里的大脑会话按目录就认得出，不用登记
  fs.mkdirSync(path.dirname(sessionsFile(name)), { recursive: true });
  fs.appendFileSync(sessionsFile(name), `${id}\t${cwd}${worker ? `\t${worker}` : ""}\n`);
}

/** { worker 终端名: 会话 id }。同名 worker 派过多次的，后登记的算数。 */
export const workerSessions = (name) => Object.fromEntries(notedSessions(name).filter((s) => s.worker).map((s) => [s.worker, s.id]));

/** 登记过的会话：[{ dir: 记录目录, id: 会话 id, worker?: worker 终端名 }]。 */
export function notedSessions(name, root = PROJECTS) {
  let text = "";
  try {
    text = fs.readFileSync(sessionsFile(name), "utf8");
  } catch {}
  return text
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([id, cwd]) => id && cwd)
    .map(([id, cwd, worker]) => ({ dir: path.join(root, encodeDir(cwd)), id, ...(worker && { worker }) }));
}

// 子代理的记录在 <会话目录>/subagents/*.jsonl
function subagentFiles(sessionDir) {
  const sub = path.join(sessionDir, "subagents");
  try {
    return fs.readdirSync(sub).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(sub, f));
  } catch {
    return [];
  }
}

/** 找一个会话的记录文件，找不到返回 null。 */
export function transcriptOf(sessionId, root = PROJECTS, prefer = []) {
  if (!sessionId) return null;
  for (const d of prefer) {
    const f = path.join(d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}

const usageOf = (u) => ({ in: u.input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, out: u.output_tokens ?? 0 });

/** 会话现在的上下文有多长（最后一次调用模型时读进去的 token 数）。读不到返回 0。 */
export function contextTokens(file) {
  if (!file) return 0;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      try {
        const e = JSON.parse(lines[i]);
        const u = e.type === "assistant" && e.message?.usage;
        if (u) {
          const x = usageOf(u);
          return x.in + x.cw + x.cr;
        }
      } catch {}
    }
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return 0;
}

const localDate = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * 把一段 jsonl 文字记进账本。同一次调用的多个内容块会各写一行、带同样的 usage，按 message.id 去重。
 * ledger: { days: { 日期: { 模型族: {in,cw,cr,out,calls} } } }；state: { lastId }。返回新的 lastId。
 */
export function addLines(ledger, text, lastId = null) {
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const u = e.type === "assistant" && e.message?.usage;
    if (!u) continue;
    const id = e.message.id || e.requestId || e.uuid;
    if (id && id === lastId) continue;
    lastId = id;
    const day = localDate(Date.parse(e.timestamp) || Date.now());
    const fam = family(e.message.model);
    const slot = (((ledger.days ??= {})[day] ??= {})[fam] ??= { in: 0, cw: 0, cr: 0, out: 0, calls: 0 });
    const x = usageOf(u);
    for (const k of ["in", "cw", "cr", "out"]) slot[k] += x[k];
    slot.calls++;
  }
  return lastId;
}

/** 增量扫描这个 bot 的所有会话记录，更新 .bot/usage.json，返回账本。 */
export function scan(name, { root = PROJECTS, now = Date.now() } = {}) {
  const file = internal(name, "usage.json");
  const ledger = readJson(file, null) ?? { files: {}, days: {} };
  ledger.files ??= {};
  let changed = false;
  // 家目录的记录目录全算：会话记录在目录顶层，子代理的在 <会话id>/subagents/ 下
  const entries = [];
  for (const dir of projectDirs(name, root)) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".jsonl")) entries.push(path.join(dir, e.name));
        else if (e.isDirectory()) entries.push(...subagentFiles(path.join(dir, e.name)));
      }
    } catch {}
  }
  // 别的启动目录只算登记过的会话，按 id 直接找，不去列那个目录（里面可能有用户自己的几百个会话）
  for (const { dir, id } of notedSessions(name, root)) entries.push(path.join(dir, `${id}.jsonl`), ...subagentFiles(path.join(dir, id)));
  for (const full of entries) {
    let size;
    try {
      size = fs.statSync(full).size;
    } catch {
      continue;
    }
    const st = (ledger.files[full] ??= { offset: 0, lastId: null });
    if (size < st.offset) Object.assign(st, { offset: 0, lastId: null }); // 文件被重写过
    if (size === st.offset) continue;
    const fd = fs.openSync(full, "r");
    try {
      const buf = Buffer.alloc(size - st.offset);
      fs.readSync(fd, buf, 0, buf.length, st.offset);
      const end = buf.lastIndexOf(0x0a); // 只读到最后一个完整行，半行留到下次
      if (end < 0) continue;
      st.lastId = addLines(ledger, buf.subarray(0, end + 1).toString("utf8"), st.lastId);
      st.offset += end + 1;
      changed = true;
    } finally {
      fs.closeSync(fd);
    }
  }
  // 只留最近 KEEP_DAYS 天；记录文件没了的条目也删掉
  const cutoff = localDate(now - KEEP_DAYS * 86400000);
  for (const d of Object.keys(ledger.days ?? {})) if (d < cutoff) (delete ledger.days[d], (changed = true));
  for (const f of Object.keys(ledger.files)) if (!fs.existsSync(f)) (delete ledger.files[f], (changed = true));
  if (changed) writeJson(file, ledger);
  return ledger;
}

/** 某几天的合计：{ usd, tokens, calls, byFamily }。days 是日期字符串数组。 */
export function total(ledger, days) {
  const out = { usd: 0, tokens: 0, calls: 0, byFamily: {} };
  for (const d of days) {
    for (const [fam, u] of Object.entries(ledger.days?.[d] ?? {})) {
      out.usd += costOf(fam, u);
      out.tokens += u.in + u.cw + u.cr + u.out;
      out.calls += u.calls;
      const b = (out.byFamily[fam] ??= { usd: 0, tokens: 0 });
      b.usd += costOf(fam, u);
      b.tokens += u.in + u.cw + u.cr + u.out;
    }
  }
  return out;
}

export const lastDays = (n, now = Date.now()) => Array.from({ length: n }, (_, i) => localDate(now - i * 86400000));
export const today = (ledger, now = Date.now()) => total(ledger, [localDate(now)]);

export const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
export const fmtUsd = (x) => `$${x < 10 ? x.toFixed(2) : Math.round(x)}`;
