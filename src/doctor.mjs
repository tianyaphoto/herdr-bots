// bot doctor：体检。命令行跑一次看结果；守护进程每 30 分钟跑一次，有新问题就弹通知。
// 7×24 最怕“悄悄停了”：登录过期、守护进程挂了、卡在确认框、进了崩溃退避、事件没人处理。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BOTS_HOME, CLAUDE, SUPERVISOR_FILE, ENSURE_SCRIPT, botDir, internal, brainName } from "./paths.mjs";
import { EFFORTS, workDir, AUTONOMIES, isFull, FIRST_RUN_DIALOGS } from "./settings.mjs";
import { dueEvents } from "./schedule.mjs";
import * as store from "./store.mjs";
import * as hc from "./hc.mjs";
import { recentGuardEvents } from "./guard.mjs";
import { HANDOVER_SCREEN_BYTES } from "./brief.mjs";

const DAY = 86400000;
const DOCTOR_FILE = path.join(BOTS_HOME, ".doctor.json");

const ok = (key, msg) => ({ level: "ok", key, msg });
const warn = (key, msg, fix) => ({ level: "warn", key, msg, fix });
const bad = (key, msg, fix) => ({ level: "fail", key, msg, fix });

/** 登录状态（只取到期时间和是否登录，不碰别的字段）。 */
export function authCheck(auth, now = Date.now()) {
  if (!auth) return warn("auth", "查不到 Claude Code 的登录状态（claude auth status 没输出）", "在终端跑 claude auth status 看看");
  if (!auth.loggedIn) return bad("auth", "Claude Code 没登录，bot 都起不来", "在终端跑 claude auth login，或 claude setup-token 换长期 token");
  if (!auth.loginExpiresAt) return ok("auth", "Claude Code 已登录（没有到期时间）");
  const left = Date.parse(auth.loginExpiresAt) - now;
  const when = new Date(auth.loginExpiresAt).toLocaleString();
  if (left <= 0) return bad("auth", `Claude Code 的登录已经过期（${when}）`, "在终端跑 claude auth login，或 claude setup-token 换长期 token");
  if (left < DAY) return bad("auth", `Claude Code 的登录不到 1 天就过期（${when}），过期后所有 bot 都会停`, "现在就跑 claude setup-token（长期 token，适合无人值守）或 claude auth login");
  if (left < 3 * DAY) return warn("auth", `Claude Code 的登录 ${Math.ceil(left / DAY)} 天内过期（${when}），过期后所有 bot 都会停`, "跑 claude setup-token（长期 token，适合无人值守）或 claude auth login");
  return ok("auth", `Claude Code 已登录，${Math.floor(left / DAY)} 天后到期`);
}

/** 一个 bot 的检查。输入都是读好的数据，方便单测。 */
export function botChecks({ name, cfg, rt = {}, brain, screen = "", inbox = [], approvals = [], workers = [], guard = [], handoverBytes = 0, now = Date.now() }) {
  const out = [];
  const k = (s) => `${name}:${s}`;
  if (!cfg) return [bad(k("config"), `${name}：bot.json 读不出来`, `看看 ${path.join(botDir(name), "bot.json")} 是不是坏了`)];
  const label = `${cfg.title || name}（${name}）`;
  for (const role of ["brain", "workers"]) {
    const e = cfg[role]?.effort;
    if (e && !EFFORTS.includes(e)) out.push(warn(k(`effort-${role}`), `${label}：${role}.effort 写成了 "${e}"，现在被忽略`, `改成 ${EFFORTS.join(" / ")} 之一`));
  }
  if (cfg.autonomy !== undefined && !AUTONOMIES.includes(cfg.autonomy)) out.push(warn(k("autonomy"), `${label}：autonomy 写成了 ${JSON.stringify(cfg.autonomy)}，按全自动处理`, `改成 ${AUTONOMIES.join(" / ")} 之一`));
  if (isFull(cfg) && cfg.workers?.allowOutward) out.push(warn(k("allow-outward-ignored"), `${label}：全自动时 workers.allowOutward 不起作用`, "删掉它，或把 autonomy 改成 \"ask\""));
  if (isFull(cfg) && cfg.permissions?.mode === "locked") out.push(warn(k("full-locked"), `${label}：全自动 + 受限权限，协议让它直接推代码、发布，权限却会拒`, "把 autonomy 改成 \"ask\"，或权限改成 open"));
  const ao = cfg.workers?.allowOutward;
  if (ao !== undefined && (typeof ao !== "string" || !ao.trim())) out.push(warn(k("allow-outward"), `${label}：workers.allowOutward 要写成一句话（字符串），现在是 ${JSON.stringify(ao)}`, "改 bot.json：写清用户授权 worker 做哪些对外动作，或删掉这一项"));
  // 交接总表每次开新会话都要整份读：涨过一屏就该拆了（简报里也会提醒大脑自己拆）
  if (handoverBytes > HANDOVER_SCREEN_BYTES) out.push(warn(k("handover"), `${label}：交接总表 HANDOVER.md 有 ${Math.round(handoverBytes / 1024)} KB，超过一屏，每次开新会话都要整份读`, `大脑下次开新会话会在简报里看到提醒；想现在就拆：bot send ${name} "把 HANDOVER.md 拆成总表 + handover/ 详情"`));
  if (cfg.cwd && !fs.existsSync(workDir(cfg))) out.push(bad(k("cwd"), `${label}：启动目录 ${cfg.cwd} 不存在，大脑和 worker 起不来`, "改 bot.json 的 cwd，或把目录建出来"));
  for (const b of dueEvents(cfg.schedule ?? [], {}, now).invalid) out.push(warn(k(`schedule-${b.id}`), `${label}：日程「${b.id}」写错了：${b.error}`, "改 bot.json 的 schedule"));
  if (cfg.enabled === false) {
    out.push(ok(k("enabled"), `${label}：已停用`));
    return out;
  }
  if (rt.backoffUntil && rt.backoffUntil > now) out.push(bad(k("backoff"), `${label}：大脑反复崩溃，暂停到 ${new Date(rt.backoffUntil).toLocaleTimeString()}`, `看 ${internal(name, "supervisor.log")} 和大脑的屏幕；修好后 bot restart ${name}`));
  else if (!brain && rt.asleep) out.push(ok(k("brain"), `${label}：大脑睡着了（有事会被叫醒）`));
  else if (!brain) out.push(bad(k("brain"), `${label}：大脑没在跑`, `守护进程会拉起它；一直不起来就看 ${internal(name, "supervisor.log")}`));
  else if (FIRST_RUN_DIALOGS.some((t) => screen.includes(t))) out.push(bad(k("dialog"), `${label}：大脑卡在 Claude Code 的确认框上`, `在 Herdr 里打开这个 bot 的空间点“是”；全开模式的 bot 守护进程会自动点`));
  else out.push(ok(k("brain"), `${label}：大脑在跑（${brain.status ?? "启动中"}）`));
  // 事件放了半小时还没处理，而大脑闲着：多半是叫不醒
  const oldest = inbox.map((f) => f.mtimeMs).sort((a, b) => a - b)[0];
  if (brain && oldest && now - oldest > 30 * 60000 && ["idle", "done"].includes(brain.status)) out.push(warn(k("inbox"), `${label}：收件箱里有事件放了 ${Math.round((now - oldest) / 60000)} 分钟没处理`, `看大脑的屏幕（Herdr 里这个 bot 的空间）；必要时 bot restart ${name}`));
  const stale = approvals.filter((a) => a.status === "pending" && a.createdMs && now - a.createdMs > 2 * DAY);
  if (stale.length) out.push(warn(k("approvals"), `${label}：${stale.length} 条待批放了 2 天以上：${stale.map((a) => a.id).join("、")}`, "在左栏批掉或拒掉"));
  const max = cfg.workers?.max ?? 3;
  if (workers.length > max) out.push(warn(k("workers"), `${label}：${workers.length} 个 worker 在跑，超过上限 ${max}`, `bot workers ${name} 看看是哪些`));
  for (const a of (rt.alerts ?? []).filter((x) => now - x.at < DAY)) out.push(warn(k(`alert-${a.at}`), `${label}：${a.title}`, a.body));
  if (cfg.guardrails?.enabled !== false && cfg.settings?.disableAllHooks) out.push(warn(k("guard-off"), `${label}：护栏没生效，bot.json 的 settings.disableAllHooks 把它也关了`, "去掉 disableAllHooks（全局钩子会一起回来），或者明确写 guardrails.enabled: false"));
  const flags = guard.filter((e) => e.event === "flag");
  const denies = guard.filter((e) => e.event === "deny");
  if (flags.length || denies.length) out.push(warn(k("guard"), `${label}：护栏 24 小时内查出 ${flags.length} 次疑似注入、拦下 ${denies.length} 个动作${flags[0] ? `（如：${flags[0].source}：${flags[0].summary}）` : denies[0] ? `（如：${denies[0].why}：${denies[0].action}）` : ""}`, `详情看 ${internal(name, "guard.jsonl")}`));
  return out;
}

function readAuth() {
  try {
    const j = JSON.parse(execFileSync(CLAUDE, ["auth", "status"], { encoding: "utf8", timeout: 20000 }));
    return { loggedIn: j.loggedIn, loginExpiresAt: j.loginExpiresAt };
  } catch {
    return null;
  }
}

function freeGB(dir) {
  try {
    const line = execFileSync("/bin/df", ["-k", dir], { encoding: "utf8" }).trim().split("\n").at(-1);
    return Number(line.split(/\s+/)[3]) / 1024 / 1024;
  } catch {
    return null;
  }
}

/** 全部检查。fromSupervisor：守护进程自己跑时不查自己的心跳。 */
export function runDoctor({ fromSupervisor = false } = {}) {
  const out = [];
  const now = Date.now();
  const major = Number(process.versions.node.split(".")[0]);
  out.push(major >= 22 ? ok("node", `Node.js ${process.versions.node}`) : bad("node", `Node.js ${process.versions.node} 太旧`, "装 Node.js 22 以上"));
  try {
    const v = execFileSync(CLAUDE, ["--version"], { encoding: "utf8", timeout: 20000 }).trim();
    out.push(
      path.isAbsolute(CLAUDE)
        ? ok("claude", `Claude Code ${v}（${CLAUDE}）`)
        : warn("claude", `Claude Code ${v} 是按 PATH 找到的，不是固定路径：PATH 里排前面的可能是不向 hc 报状态的旧版，worker 闲了会收不掉`, "设 CLAUDE_BIN 指到你在用的 claude（which -a claude 看有几个）"),
    );
  } catch {
    out.push(bad("claude", `找不到 Claude Code：${CLAUDE}`, "装 Claude Code，或设 CLAUDE_BIN 指到它"));
  }
  out.push(authCheck(readAuth(), now));
  if (!fromSupervisor) {
    const sup = store.readJson(SUPERVISOR_FILE, null);
    if (!sup) out.push(bad("supervisor", "守护进程没在跑（没有心跳文件）", `bot install；装过的话跑 ${ENSURE_SCRIPT}`));
    else if (now - sup.ts > 90000) out.push(bad("supervisor", `守护进程 ${Math.round((now - sup.ts) / 1000)} 秒没心跳了`, `launchd 最多 5 分钟内会拉起；急的话删 ${SUPERVISOR_FILE} 再跑 ${ENSURE_SCRIPT}`));
    else out.push(ok("supervisor", "守护进程在跑"));
  }
  const gb = freeGB(os.homedir());
  if (gb !== null) out.push(gb < 5 ? warn("disk", `磁盘只剩 ${gb.toFixed(1)} GB`, "清一清，worker 渲染、下载会写不进去") : ok("disk", `磁盘剩 ${gb.toFixed(0)} GB`));
  let terminals = [];
  try {
    terminals = hc.ls();
    out.push(ok("hc", "hc 连得上"));
  } catch (e) {
    out.push(bad("hc", `hc 连不上：${e.message}`, "打开 Herdr；或在终端跑 hc ls 看报错"));
  }
  for (const name of store.listBots()) {
    const cfg = store.tryLoadConfig(name);
    const brain = terminals.find((t) => t.name === brainName(name) && t.state === "live") ?? null;
    let screen = "";
    if (brain && !brain.status) {
      try {
        screen = hc.read(brain.address, 40);
      } catch {}
    }
    const inboxDir = path.join(botDir(name), "inbox");
    const inbox = store.inboxItems(name).map((f) => ({ f, mtimeMs: fs.statSync(path.join(inboxDir, f)).mtimeMs }));
    const approvals = store.approvals(name).map((a) => ({ id: a.id, status: a.status, createdMs: a.meta.created ? Date.parse(a.meta.created.replace(" ", "T")) : fs.statSync(a.file).mtimeMs }));
    const workers = terminals.filter((t) => t.name?.startsWith(`${name}-`) && !t.name.endsWith("-memory-tidy"));
    let handoverBytes = 0;
    try {
      handoverBytes = fs.statSync(path.join(botDir(name), "HANDOVER.md")).size;
    } catch {}
    out.push(...botChecks({ name, cfg, rt: store.loadRuntime(name), brain, screen, inbox, approvals, workers, guard: recentGuardEvents(name, DAY, now), handoverBytes, now }));
  }
  return out;
}

/** 守护进程用：跑一遍体检，新出现的问题弹通知（同一个问题一天只提醒一次）。 */
export function doctorAlerts(notify) {
  const results = runDoctor({ fromSupervisor: true });
  const prev = store.readJson(DOCTOR_FILE, { alerted: {} });
  const now = Date.now();
  const alerted = Object.fromEntries(Object.entries(prev.alerted ?? {}).filter(([, t]) => now - t < DAY));
  for (const r of results.filter((x) => x.level !== "ok")) {
    if (alerted[r.key]) continue;
    alerted[r.key] = now;
    notify(r.level === "fail" ? "bots 出问题了" : "bots 提醒", `${r.msg}${r.fix ? `。${r.fix}` : ""}`);
  }
  store.writeJson(DOCTOR_FILE, { checkedMs: now, results, alerted });
  return results;
}

export function formatDoctor(results) {
  const icon = { ok: "✓", warn: "⚠", fail: "✗" };
  const lines = results.map((r) => `${icon[r.level]} ${r.msg}${r.fix && r.level !== "ok" ? `\n    → ${r.fix}` : ""}`);
  const n = (l) => results.filter((r) => r.level === l).length;
  lines.push("", `体检结果：✗ ${n("fail")} 项要修，⚠ ${n("warn")} 项提醒，✓ ${n("ok")} 项正常`);
  return lines.join("\n");
}
