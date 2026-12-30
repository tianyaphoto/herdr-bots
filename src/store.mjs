// bot 家目录里的文件：配置、运行状态、收件箱、待批、发件箱。
import fs from "node:fs";
import path from "node:path";
import { BOTS_HOME, botDir, internal, NAME_RE } from "./paths.mjs";
import { tr } from "./i18n.mjs";
import { engineering } from "./eng-command.mjs";
import { stamp, fileStamp } from "./time.mjs";

export { stamp, fileStamp, localDate } from "./time.mjs";

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** 先写临时文件再改名，读的人不会读到半个文件。 */
export function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 2) + "\n");
}

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function listBots() {
  if (!fs.existsSync(BOTS_HOME)) return [];
  return fs
    .readdirSync(BOTS_HOME)
    .filter((n) => NAME_RE.test(n) && fs.existsSync(path.join(BOTS_HOME, n, "bot.json")))
    .sort();
}

export const AUTONOMIES = ["full", "ask"]; // full：全自动（默认），只有危险操作找用户批准；ask：对外动作也要批
export const isFull = (cfg) => cfg.autonomy !== "ask";

// 护栏的默认值（guard.mjs 的钩子和 bot.json 的 guardrails 共用这一份）
export const GUARD_DEFAULTS = { enabled: true, scan: "always", model: "haiku", gate: true, allowTools: [] };

// bot.json 的默认值。权限默认全开（"open"）；要受限写 "permissions": { "mode": "locked" }。
// 注意：settings.mjs 里的函数拿到没写 mode 的对象时按受限处理（单测直接传对象），默认全开只在这里补。
export function withDefaults(name, cfg) {
  return {
    name,
    lang: "zh", // 框架给 bot 的协议和通知用哪种语言："zh" | "en"
    enabled: true,
    autonomy: "full", // "full"：全自动，只有危险操作找用户批准；"ask"：对外动作也要批（或在 workers.allowOutward 里点名授权）
    schedule: [],
    ...cfg,
    brain: { model: "opus", ...cfg.brain },
    workers: { max: 3, model: "sonnet", reapIdleMinutes: 120, reapSilentHours: 3, ...cfg.workers },
    permissions: { mode: "open", ...cfg.permissions },
    memoryTidy: { enabled: true, at: "03:00", model: "sonnet", ...cfg.memoryTidy },
    retro: { enabled: true, when: "weekly sun 20:00", ...cfg.retro }, // 每周复盘；那周没动静就跳过
    budget: { ...cfg.budget }, // dailyUSD：按 API 价折算的每日上限，到了就不再自动叫醒（不写 = 不限）
    guardrails: { ...GUARD_DEFAULTS, ...cfg.guardrails },
  };
}

export function loadConfig(name) {
  const cfg = readJson(path.join(botDir(name), "bot.json"));
  if (!cfg) throw new Error(`没有这个 bot，或 bot.json 坏了：${name}`);
  return withDefaults(name, cfg);
}

export function tryLoadConfig(name) {
  try {
    return loadConfig(name);
  } catch {
    return null;
  }
}

export function saveConfigField(name, key, value) {
  const file = path.join(botDir(name), "bot.json");
  const cfg = readJson(file);
  cfg[key] = value;
  writeJson(file, cfg);
}

export const loadRuntime = (name) => readJson(internal(name, "runtime.json"), {});
export const saveRuntime = (name, rt) => writeJson(internal(name, "runtime.json"), rt);

/**
 * 用一个目录当锁（mkdir 是原子的）。拿到返回释放函数，被别人占着返回 null；占了超过 staleMs 的当成死锁，抢过来。
 * release.touch()：长活中途续期，别让别的进程以为锁过期。
 */
export function dirLock(dir, staleMs) {
  try {
    fs.mkdirSync(dir);
  } catch {
    let age = Infinity;
    try {
      age = Date.now() - fs.statSync(dir).mtimeMs;
    } catch {}
    if (age < staleMs) return null;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  const release = () => fs.rmSync(dir, { recursive: true, force: true });
  release.touch = () => {
    try {
      const t = new Date();
      fs.utimesSync(dir, t, t);
    } catch {}
  };
  return release;
}

// ---- 收件箱：一事件一文件；bot 处理完挪进 inbox/done/ ----

export function inboxItems(name) {
  const dir = path.join(botDir(name), "inbox");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
}

export function addEvent(name, kind, body, { from = "supervisor" } = {}) {
  const slug = kind.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  let file = path.join(botDir(name), "inbox", `${fileStamp()}-${slug}.md`);
  for (let i = 2; fs.existsSync(file); i++) file = file.replace(/(-\d+)?\.md$/, `-${i}.md`);
  writeText(file, `---\nkind: ${kind}\nfrom: ${from}\ncreated: ${stamp()}\n---\n\n${body.trim()}\n`);
  return file;
}

// ---- 待批：approvals/<id>.md，frontmatter 里 status: pending | approved | rejected ----

export function parseFront(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2] };
}

const splitOptions = (s) => String(s ?? "").split("|").map((o) => o.trim()).filter(Boolean).slice(0, 6);

/** 所有待批。options / recommended：frontmatter 里写了 `options: A | B`、`recommended: A` 时，手机网页上是几个选项按钮。 */
export function approvals(name) {
  const dir = path.join(botDir(name), "approvals");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => {
      const { meta, body } = parseFront(fs.readFileSync(path.join(dir, f), "utf8"));
      return { id: f.replace(/\.md$/, ""), file: path.join(dir, f), status: meta.status || "pending", title: meta.title || f, meta, body, options: splitOptions(meta.options), recommended: (meta.recommended || "").trim() };
    });
}
export const pendingApprovals = (name) => approvals(name).filter((a) => a.status === "pending");

/** 用户给 bot 留言（bot send、手机网页都走这里）：进收件箱，算用户本人的话。 */
export const userMessage = (name, text) => addEvent(name, "user-message", tr(loadConfig(name).lang).userSays(text), { from: "user" });

export function decide(name, id, approved, note = "") {
  const a = approvals(name).find((x) => x.id === id);
  if (!a) throw new Error(`没有这条待批：${id}`);
  if (a.status !== "pending") throw new Error(`这条已经是 ${a.status} 了：${id}`);
  const text = fs.readFileSync(a.file, "utf8");
  const status = approved ? "approved" : "rejected";
  // 工程授权只从用户决策入口写入，Bot 可编辑的待批文本不是凭据。
  if (/^project-[a-f0-9]{32}$/.test(id) && fs.existsSync(internal(name, "project.json"))) {
    engineering(name, ["decision", id, status, ...(note ? [note.replaceAll("\0", "")] : [])], true); // 批注一起给：拒绝的理由要进下一份简报
  }
  if (/^eng42-[a-f0-9]{32}$/.test(id) && fs.existsSync(internal(name, "engineering"))) {
    engineering(name, ["decision", id, status]);
  }
  let next = text.replace(/^status:.*$/m, `status: ${status}`);
  if (next === text) next = text.replace(/^---\n/, `---\nstatus: ${status}\n`);
  next = next.replace(/\n---\n/, `\ndecided: ${stamp()}\n---\n`);
  if (note) next += `\n\n## 用户批注（${stamp()}）\n\n${note}\n`;
  writeText(a.file, next);
  addEvent(name, approved ? "approved" : "rejected", tr(loadConfig(name).lang).decided(a.title, id, approved, note), { from: "user" });
  return status;
}

// ---- 发件箱：bot 写给用户的报告；看过的记在 .bot/seen.json ----

/** unseen：只要没看过的；limit：最多几份。都在读文件之前筛（网页每几秒要一次，不能把历史报告全读一遍）。 */
export function outbox(name, { unseen = false, limit = Infinity } = {}) {
  const dir = path.join(botDir(name), "outbox");
  if (!fs.existsSync(dir)) return [];
  const seen = new Set(readJson(internal(name, "seen.json"), []));
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md") && !(unseen && seen.has(f)))
    .sort()
    .reverse()
    .slice(0, limit)
    .map((f) => {
      const file = path.join(dir, f);
      const first = fs.readFileSync(file, "utf8").split("\n").find((l) => l.trim() && !l.startsWith("---")) ?? f;
      return { id: f.replace(/\.md$/, ""), file, title: first.replace(/^#+\s*/, "").slice(0, 120), seen: seen.has(f) };
    });
}

export function markSeen(name, ids) {
  const file = internal(name, "seen.json");
  const seen = new Set(readJson(file, []));
  for (const id of ids) seen.add(id.endsWith(".md") ? id : `${id}.md`);
  writeJson(file, [...seen]);
}

export const NOW_CHARS = 160; // 左栏和简报只显示这么长；bot note 写的时候也按它截
/** NOW.md 的第一行非空文字：bot 自己写的“现在在干嘛”。 */
export function nowLine(name) {
  try {
    const line = fs.readFileSync(path.join(botDir(name), "NOW.md"), "utf8").split("\n").find((l) => l.trim());
    return (line ?? "").replace(/^#+\s*/, "").slice(0, NOW_CHARS);
  } catch {
    return "";
  }
}

export function appendState(name, line) {
  fs.appendFileSync(path.join(botDir(name), "STATE.md"), `- ${stamp()} ${line}\n`);
}

export function log(name, line) {
  const file = internal(name, "supervisor.log");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
}
