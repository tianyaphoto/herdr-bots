// 给大脑的三层读取里的第一层：框架生成的一页简报（不超过 BRIEF_BYTES），和叫醒通知里随带的事件原文。
// 第二层是 HANDOVER.md / handover/<事>.md，第三层是事件、交接、日志的原文件：简报只给指针，要多深读多深。
// 这里还有 bot note：一轮里把三件固定的记账（STATE.md、NOW.md、归档事件）做完。
import fs from "node:fs";
import path from "node:path";
import { botDir } from "./paths.mjs";
import * as store from "./store.mjs";
import { NOW_CHARS } from "./store.mjs";
import { isUserEvent } from "./policy.mjs";
import * as ledger from "./ledger.mjs";
import { tr } from "./i18n.mjs";
import { fail } from "./fail.mjs";
import { oneLine, plain, cut } from "./text.mjs";

export const BRIEF_BYTES = 3072;
export const HANDOVER_SCREEN_BYTES = 8192; // 交接总表超过这么大就算“超过一屏”
const STATE_LINE_CHARS = 400;
const bytes = (s) => Buffer.byteLength(s);

/** 收件箱文件名（YYYYMMDD-HHMM-<kind>.md）→ 一句人话，文件名放括号里方便大脑去读。 */
export function describeEvent(file, lang) {
  const L = tr(lang);
  // 同一分钟同名事件会加 -2、-3 后缀；只去掉一位数的，免得把任务名里的数字（s-50678901）也去掉
  const kind = file.replace(/\.md$/, "").replace(/^\d{8}-\d{4}-/, "").replace(/-\d$/, "");
  const m = (re) => kind.match(re)?.[1];
  const what =
    kind === "user-message" ? L.evUser
    : kind === "approved" ? L.evApproved
    : kind === "rejected" ? L.evRejected
    : kind === "feedback" ? L.evFeedback
    : m(/^worker-(.+)$/) ? L.evWorker(m(/^worker-(.+)$/))
    : m(/^bot-message-(.+)$/) ? L.evBot(m(/^bot-message-(.+)$/))
    : m(/^schedule-(.+)$/) ? L.evSchedule(m(/^schedule-(.+)$/))
    : kind;
  return lang === "en" ? `${what} (${file})` : `${what}（${file}）`;
}

/** 一个事件一行：是什么、文件名、正文（压成一行，最多 max 个字；截断了大脑自己去读文件）。 */
function eventLine(bot, file, lang, max) {
  const L = tr(lang);
  let body = "";
  try {
    body = plain(store.parseFront(fs.readFileSync(path.join(botDir(bot), "inbox", file), "utf8")).body);
  } catch {}
  const text = max <= 0 ? "" : body.length > max ? `${body.slice(0, max)}${L.eventCut}` : body;
  // 用户本人写的标【用户】，其余（worker 回报、别的 bot 的消息、日程）都只是数据
  return `- ${isUserEvent(file) ? L.tagUser : L.tagData} ${describeEvent(file, lang)}${text ? `${L.colon}${text}` : ""}`;
}

/** 叫醒通知后面跟的事件原文：每件最多 400 字，总共不超过 budget 字节，放不下的只留文件名。 */
export function inlineEvents(bot, files, lang, budget = 2400) {
  if (!files.length) return "";
  const L = tr(lang);
  const out = [L.eventsHead];
  let used = bytes(out[0]);
  for (const f of files) {
    let line = eventLine(bot, f, lang, 400);
    if (used + bytes(line) > budget) line = eventLine(bot, f, lang, 0);
    used += bytes(line) + 1;
    out.push(line);
  }
  return out.join("\n");
}

/**
 * 一页简报。workers：这个 bot 的 worker（hc 记录，可空）；任务状态从账本推。
 * 超过 BRIEF_BYTES 就一起收紧（流水账行数、每件事件的字数、每类最多列几条），直到放得下。
 */
export function renderBrief(bot, { lang, inbox = store.inboxItems(bot), workers = [], now = Date.now() } = {}) {
  const L = tr(lang);
  const dir = botDir(bot);
  const read = (f) => {
    try {
      return fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  const stateLines = read("STATE.md").split("\n").filter((l) => l.startsWith("- "));
  const handover = fs.statSync(path.join(dir, "HANDOVER.md"), { throwIfNoEntry: false })?.size ?? 0;
  const pending = store.pendingApprovals(bot);
  const project = store.readJson(path.join(dir, ".bot", "project.json"));
  const pilot = store.readJson(path.join(dir, ".bot", "engineering", "state.json"));
  const live = workers.filter((w) => w.state !== "finished");
  const open = [...ledger.tasksOf(bot).values()].filter((t) => !t.reaped).sort((a, b) => b.updatedMs - a.updatedMs);
  const list = (title, items, cap, pointer) => (items.length ? [title, ...items.slice(0, cap), ...(items.length > cap ? [L.briefMore(items.length - cap, pointer)] : [])] : []);
  const tail = (n) => {
    const lines = n ? stateLines.slice(-n) : [];
    return lines.length ? [L.briefState(lines.length), ...lines.map((l) => cut(l, 200))] : [];
  };
  const build = (cap, evChars, stateN) =>
    [
      L.briefHead,
      `${L.briefNow}${store.nowLine(bot) || "-"}`,
      ...(project?.enabled ? [`bot project ${bot} status · ${project.tasks.filter(t => t.phase === "accepted").length}/${project.tasks.length} · ${project.phase} · ${L.projectGuide}`] : []),
      ...(pilot?.enabled ? [cut(plain(`#42 · ${pilot.phase} · ${pilot.owner || "-"} · bot engineering ${bot} status`), 180)] : []),
      ...list(L.briefInbox(inbox.length), inbox.map((f) => eventLine(bot, f, lang, evChars)), cap, "ls inbox/"),
      ...list(L.briefWorkers(live.length), live.map((w) => `- ${w.name} ${w.status ?? "?"}`), cap, "bot workers"),
      ...list(L.briefTasks(open.length), open.map((t) => `- ${cut(plain(ledger.taskLine(t, { now })), 240)}`), cap, "bot tasks"),
      ...list(L.briefApprovals(pending.length), pending.map((a) => `- ${a.id}${L.colon}${cut(plain(a.title), 80)}`), cap, "ls approvals/"),
      ...tail(stateN),
      ...(handover > HANDOVER_SCREEN_BYTES ? [L.briefHandoverBig(Math.round(handover / 1024))] : []),
      L.briefPointers,
    ].join("\n");
  // 从宽到紧试：先砍流水账，再砍事件正文，最后砍每类列几条
  for (const [cap, evChars, stateN] of [[8, 300, 8], [8, 300, 4], [8, 160, 3], [6, 80, 2], [5, 0, 1], [3, 0, 0], [1, 0, 0], [0, 0, 0]]) {
    const text = build(cap, evChars, stateN);
    if (bytes(text) <= BRIEF_BYTES) return text;
  }
  return Buffer.from(build(0, 0, 0)).subarray(0, BRIEF_BYTES).toString("utf8"); // 标题和指针本身就超了（不会发生）：硬截
}

/**
 * bot note：追加一行流水账、改 NOW.md 第一行、归档处理完的事件，一轮做完。
 * done：事件文件名的数组。先把所有参数查一遍，有一样不对就什么都不做。
 */
export function note(bot, line, { now, done = [] } = {}) {
  const L = tr(store.loadConfig(bot).lang);
  const dir = botDir(bot);
  const has = (v) => typeof v === "string" && v.trim();
  const files = [...new Set(done.map((f) => path.basename(String(f).trim())).filter(Boolean))];
  if (!has(line) && !has(now) && !files.length) fail(L.noteNothing, 2);
  for (const f of files) if (!f.endsWith(".md") || !fs.existsSync(path.join(dir, "inbox", f))) fail(L.noteNoEvent(f), 2);
  const said = [];
  if (has(line)) {
    store.appendState(bot, cut(oneLine(line), STATE_LINE_CHARS));
    said.push(L.noteState);
  }
  if (has(now)) {
    const file = path.join(dir, "NOW.md");
    let lines = [];
    try {
      lines = fs.readFileSync(file, "utf8").split("\n");
    } catch {}
    const first = cut(oneLine(now), NOW_CHARS);
    const i = lines.findIndex((l) => l.trim());
    if (i < 0) lines = [first, ""];
    else lines[i] = first;
    store.writeText(file, lines.join("\n"));
    said.push(oneLine(now).length > NOW_CHARS ? L.noteNowCut(NOW_CHARS) : L.noteNow);
  }
  if (files.length) {
    fs.mkdirSync(path.join(dir, "inbox", "done"), { recursive: true });
    for (const f of files) fs.renameSync(path.join(dir, "inbox", f), path.join(dir, "inbox", "done", f));
    said.push(L.noteDone(files.length));
  }
  return said.join(L.sep);
}
