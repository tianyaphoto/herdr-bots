// bot 命令行。用户、brain、守护进程、左栏插件都走这里，改状态的逻辑只有一份。
// 每个命令只加载它用得到的模块：护栏钩子（bot guard）每次工具调用都要起一个进程，不能让它把整个框架都读一遍。
import fs from "node:fs";
import path from "node:path";
import * as store from "./store.mjs";
import { BOTS_HOME, CLI, SUPERVISOR_FILE, botDir, internal, isWorkerOf } from "./paths.mjs";
import { tr, uiLang } from "./i18n.mjs";
import { Fail, fail, need } from "./fail.mjs";

const HELP = `bot — Herdr 里常驻的 Claude Code bot

  bot list                         所有 bot 和状态
  bot status <bot>                 一个 bot 的详细状态
  bot new <bot> [--template example]  从模板建一个 bot（${BOTS_HOME}/<bot>/）；模板在 templates/ 或 ${BOTS_HOME}/.templates/
  bot start <bot> | stop <bot>     启用 / 停用（停用会结束它的 brain 和 worker）
  bot restart <bot> [--force] [--reason 话]  只换大脑，让改过的 bot.json / CLAUDE.md / 技能生效（worker 不受影响）；--reason 写进启动通知
  bot create [名字] [描述…]        建 bot 向导：问清楚、写好人设和配置、建好、启动、确认它在干活
  bot doctor                       体检：登录、守护进程、每个 bot 卡没卡住（守护进程每 30 分钟也跑一次，出事弹通知）
  bot memory-diff <bot> [快照]     看夜间整理改了记忆的哪些地方
  bot memory-undo <bot> [快照]     撤销一次整理，换回快照
  bot memory-tidy <bot>            现在就整理一次记忆（平时每天夜里自动跑）
  bot msg <自己> <对方> <话…>      bot 之间发消息（进对方收件箱，标成来自 bot，不算用户的话）
  bot send <bot> <话…>             给 bot 留一条消息（进 inbox，守护进程叫醒它）
  bot feedback <bot> <话…>         给 bot 的产出提反馈（它会记进 memory/lessons.md，以后照着改）
  bot usage [bot] [--days 7]       用量：每个 bot 今天 / 最近几天用了多少 token，按 API 价折算多少钱
  bot approve <bot> <id> [--note 话] | reject <bot> <id> [--note 话]
  bot seen <bot> <outbox id…>      把发件箱的报告标成已读
  bot tick [bot]                   跑一轮对账（守护进程每 20 秒跑一次）
  bot supervise [--interval 秒]    守护进程本体（由 launchd 拉起，放在 hc 终端里）
  bot install | uninstall          装 / 卸 launchd 守护和左栏插件
  bot serve [on|off|url] [--host 127.0.0.1] [--port 4310]  手机网页：待批卡片、未读报告、给 bot 留言。on = 开着并由守护进程保活；url = 打出带令牌的链接

brain 专用：
  bot worker <bot> <任务名> --brief <runs/…/brief.md> [--model sonnet] [--effort medium] [--repo <工作副本>]
  bot workers <bot>                列出 worker（带锁着的工作副本）
  bot peers <bot>                  列出能发消息的同事 bot 和职责
  bot reap <bot> <任务名>          收掉一个 worker
  bot tell <bot> <任务名> <话…> [--decision 改了什么]  给自己的 worker 补一句（连续两轮验收没过，要带 --decision 才发得出去）
  bot peek <bot> <任务名> [--lines 60]  看自己的 worker 的屏幕
  bot done <bot> <事件文件名…>     处理完的事件挪进 inbox/done/
  bot note <bot> <流水账一行…> [--now 在干嘛] [--done 事件,事件]  一轮记完账：追加 STATE.md、改 NOW.md 第一行、归档事件
  bot brief <bot>                  一页简报（不超过 3 KB）：收件箱原文、worker、任务、待批、流水账最后几行
  bot project <bot> <操作>           真实项目只读预演，plan / claim / dispatch / check / status / resume / cancel / close
  bot engineering <bot> <操作>       隔离工程试点，init / claim / start / dispatch / check / land / status / cancel / disable
  bot tasks <bot> [--all]          每个任务到哪一步（由账本推出：RUNNING / REPORTED / EVIDENCE / VERIFIED / STALE / FAILED）
  bot verify <bot> <任务名> [--cmd 命令] [--timeout 分钟]  在任务的工作副本里重跑验收命令，回一行 GREEN / RED
  bot notify <bot> <标题> [正文]   给用户弹一条系统通知
  bot usage <bot>                  看自己的用量（复盘用）

worker 专用：
  bot report <bot> <任务名> <话…> [--cmd 验收命令 --exit 退出码]  回报给大脑（进收件箱）；带证据就连同当时代码的指纹记进账本
`;

function flags(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) opt[k] = true;
      else {
        opt[k] = v;
        i++;
      }
    } else pos.push(a);
  }
  return { pos, opt };
}

const mustExist = (name) => {
  need(name, "bot 名字");
  if (!fs.existsSync(path.join(botDir(name), "bot.json"))) fail(`没有这个 bot：${name}（${botDir(name)}）`);
  return name;
};

function ago(ms, lang) {
  if (!ms) return "-";
  const s = Math.round((Date.now() - ms) / 1000);
  if (lang === "en") return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  return s < 90 ? `${s} 秒前` : s < 5400 ? `${Math.round(s / 60)} 分钟前` : `${Math.round(s / 3600)} 小时前`;
}

async function status(name) {
  const [usage, { EFFORTS }] = await Promise.all([import("./usage.mjs"), import("./settings.mjs")]);
  const s = store.readJson(internal(name, "state.json"), {});
  const sup = store.readJson(SUPERVISOR_FILE, null);
  const cfg = store.loadConfig(name);
  const m = (r) => `${r.model}${r.effort ? `/${r.effort}` : ""}${r.effort && !EFFORTS.includes(r.effort) ? `（⚠ effort 只能是 ${EFFORTS.join("/")}，现在被忽略）` : ""}`;
  const k = (n) => usage.fmtTokens(n ?? 0);
  const sp = s.spend;
  if (uiLang(cfg.lang) === "en") {
    const a = (ms) => ago(ms, "en");
    return [
      `${s.avatar ?? ""} ${s.title ?? name} (${name})${s.enabled === false ? " — disabled" : ""}`,
      `  brain: ${s.brain ? `${s.brain.address} ${s.brain.status ?? "?"}, started ${a(s.brain.startedMs)}` : s.sleeping ? `asleep (next event ${s.resumable ? "resumes the same session" : "starts a fresh session"})` : "not running"}`,
      ...(s.ctxTokens ? [`  context: ${k(s.ctxTokens)} / fresh session above ${k(s.rotateTokens)}`] : []),
      ...(sp ? [`  usage (API prices): today ${usage.fmtUsd(sp.todayUsd)} (${k(sp.todayTokens)} tokens) · 7 days ${usage.fmtUsd(sp.weekUsd)}${cfg.budget?.dailyUSD ? ` · daily cap $${cfg.budget.dailyUSD}` : ""}`] : []),
      `  models: brain ${m(cfg.brain)} · workers ${m(cfg.workers)}${cfg.brain.remote ? " · on your phone" : ""}`,
      `  doing: ${s.now || "-"}`,
      `  workers: ${s.workers?.length ? s.workers.map((w) => `${w.name}(${w.status ?? "?"})`).join(" ") : "none"}`,
      `  inbox ${s.inbox ?? 0} · approvals ${s.approvals?.length ?? 0} · unread reports ${s.unread ?? 0}`,
      ...(s.approvals ?? []).map((x) => `    approval ${x.id}: ${x.title}`),
      ...(s.outbox ?? []).filter((o) => !o.seen).map((o) => `    unread ${o.id}: ${o.title}`),
      `  updated ${a(s.updatedMs)}; supervisor heartbeat ${sup ? a(sup.ts) : "none (not installed or not running)"}`,
    ].join("\n");
  }
  const lines = [
    `${s.avatar ?? ""} ${s.title ?? name}（${name}）${s.enabled === false ? " — 已停用" : ""}`,
    `  brain：${s.brain ? `${s.brain.address} ${s.brain.status ?? "?"}，启动于 ${ago(s.brain.startedMs)}` : s.sleeping ? `😴 睡着了（下次有事${s.resumable ? "接着原来的会话" : "开新会话"}）` : "没在跑"}`,
    ...(s.ctxTokens ? [`  上下文：${k(s.ctxTokens)} / 超过 ${k(s.rotateTokens)} 换新会话`] : []),
    ...(sp ? [`  用量（按 API 价折算）：今天 ${usage.fmtUsd(sp.todayUsd)}（${k(sp.todayTokens)} token）· 7 天 ${usage.fmtUsd(sp.weekUsd)}${cfg.budget?.dailyUSD ? ` · 每日上限 $${cfg.budget.dailyUSD}` : ""}`] : []),
    `  模型：大脑 ${m(cfg.brain)} · worker ${m(cfg.workers)}${cfg.brain.remote ? " · 手机可见" : ""}`,
    `  在干嘛：${s.now || "-"}`,
    `  worker：${s.workers?.length ? s.workers.map((w) => `${w.name}(${w.status ?? "?"})`).join(" ") : "无"}`,
    `  收件箱 ${s.inbox ?? 0} · 待批 ${s.approvals?.length ?? 0} · 未读报告 ${s.unread ?? 0}`,
    ...(s.approvals ?? []).map((a) => `    待批 ${a.id}：${a.title}`),
    ...(s.outbox ?? []).filter((o) => !o.seen).map((o) => `    未读 ${o.id}：${o.title}`),
    `  状态更新于 ${ago(s.updatedMs)}；守护进程心跳 ${sup ? ago(sup.ts) : "没有（没装或没在跑）"}`,
  ];
  return lines.join("\n");
}

// bot usage：每个 bot 今天、最近 N 天用了多少，按模型分。订阅用户不按这个付钱，但能看出谁花得多。
async function usageReport(names, days) {
  const usage = await import("./usage.mjs");
  const k = usage.fmtTokens;
  const $ = usage.fmtUsd;
  const rows = [];
  let sum = 0;
  for (const name of names) {
    const ledger = usage.scan(name);
    const t = usage.today(ledger);
    const w = usage.total(ledger, usage.lastDays(days));
    sum += w.usd;
    const fams = Object.entries(w.byFamily)
      .sort((a, b) => b[1].usd - a[1].usd)
      .map(([f, v]) => `${f} ${$(v.usd)}`)
      .join(" · ");
    const s = store.readJson(internal(name, "state.json"), {});
    const ctx = s.ctxTokens ? `，上下文 ${k(s.ctxTokens)}` : "";
    rows.push(`${name}：今天 ${$(t.usd)}（${k(t.tokens)} token，${t.calls} 次调用）· ${days} 天 ${$(w.usd)}（${k(w.tokens)}）${fams ? `\n  按模型：${fams}` : ""}${s.sleeping ? "\n  😴 睡着" : ""}${ctx}`);
  }
  rows.push(`\n合计 ${days} 天约 ${$(sum)}。按 API 价折算（Opus $4/$20、Sonnet $2/$10、Haiku $0.1/$0.5 每百万 token，缓存读 1 折）；订阅额度不按这个扣，只用来比谁花得多。`);
  return rows.join("\n");
}

async function notify(bot, title, body = "") {
  const { notifyMac } = await import("./supervisor.mjs");
  // 安静时段不弹，只记一笔（报告和待批照样写在 outbox / approvals 里，早上看得到）
  const shown = notifyMac(title, body, store.loadConfig(bot).brain?.quietHours);
  store.log(bot, `bot notify: ${title}${shown ? "" : " (quiet, not shown)"}`);
  if (!shown) console.log("现在是安静时段，没弹通知（报告照样在 outbox 里）。");
}

// Claude Code 钩子入口：stdin 是钩子事件 JSON，stdout 是钩子的答复。任何错误都放行，绝不卡住会话。
async function guardHook(phase, bot) {
  const { onPre, onPost } = await import("./guard.mjs");
  try {
    const ev = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
    const c = store.loadConfig(bot);
    const g = { ...c.guardrails, lang: c.lang, full: store.isFull(c) };
    const out = phase === "pre" ? onPre(bot, ev, g) : phase === "post" ? onPost(bot, ev, g) : null;
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (e) {
    process.stderr.write(`bot guard: ${e.message}\n`);
  }
}

async function run(argv) {
  const [cmd, ...rest] = argv;
  const { pos, opt } = flags(rest);
  const words = (from, what) => need(pos.slice(from).join(" "), what);
  const lang = (bot) => tr(store.loadConfig(bot).lang);
  switch (cmd) {
    case "guard":
      await guardHook(pos[0], pos[1]);
      break;
    case "list":
      for (const b of store.listBots()) console.log((await status(b)) + "\n");
      if (!store.listBots().length) console.log(`还没有 bot。bot new <名字> 建一个（放在 ${BOTS_HOME}）。`);
      break;
    case "status":
      console.log(await status(mustExist(pos[0])));
      break;
    case "new":
      (await import("./setup.mjs")).newBot(need(pos[0], "bot 名字"), opt.template || "example");
      break;
    case "create":
      (await import("./setup.mjs")).createBot(pos[0], pos.slice(1).join(" "));
      break;
    case "install":
      (await import("./setup.mjs")).install();
      break;
    case "uninstall":
      (await import("./setup.mjs")).uninstall();
      break;
    case "restart":
      console.log(JSON.stringify((await import("./supervisor.mjs")).restartBrain(mustExist(pos[0]), { force: opt.force === true, reason: typeof opt.reason === "string" ? opt.reason : undefined })));
      break;
    case "start":
    case "stop": {
      const bot = mustExist(pos[0]);
      if (cmd === "start" && store.loadConfig(bot).enabled === false) {
        const rt = store.loadRuntime(bot);
        rt.restartReason = lang(bot).reasonReenabled; // 启动通知里写准原因（也不算崩溃）
        store.saveRuntime(bot, rt);
      }
      store.saveConfigField(bot, "enabled", cmd === "start");
      console.log(JSON.stringify((await import("./supervisor.mjs")).tick(bot)));
      break;
    }
    case "tick":
      console.log(JSON.stringify((await import("./supervisor.mjs")).tick(pos[0])));
      break;
    case "supervise":
      await (await import("./supervisor.mjs")).supervise(Number(opt.interval) || 20);
      break;
    case "doctor": {
      const { runDoctor, formatDoctor } = await import("./doctor.mjs");
      const results = runDoctor();
      console.log(formatDoctor(results));
      if (results.some((r) => r.level === "fail")) process.exitCode = 1;
      break;
    }
    case "memory-tidy":
      console.log(`开始整理记忆，快照 ${(await import("./supervisor.mjs")).tidyNow(mustExist(pos[0]))}。做完会在 outbox/ 写一份报告。`);
      break;
    case "memory-diff": {
      const { id, text } = (await import("./memory.mjs")).diff(mustExist(pos[0]), pos[1]);
      console.log(text ? `快照 ${id} → 现在的 memory/：\n\n${text}` : `快照 ${id} 和现在的 memory/ 一样。`);
      break;
    }
    case "memory-undo": {
      const r = (await import("./memory.mjs")).undo(mustExist(pos[0]), pos[1]);
      console.log(`memory/ 换回了快照 ${r.restored}。换之前的样子存成了快照 ${r.saved}（反悔就 bot memory-undo ${pos[0]} ${r.saved}）。`);
      break;
    }
    case "msg": {
      const [from, to] = [mustExist(pos[0]), mustExist(pos[1])];
      const text = words(2, "要说的话");
      const [fc, tc] = [store.loadConfig(from), store.loadConfig(to)];
      const why = (await import("./settings.mjs")).messageBlocked(fc, tc);
      if (why) fail(`发不了：${why}`);
      const f = store.addEvent(to, `bot-message-${from}`, tr(tc.lang).msgBody(fc.title || from, from, text), { from: `bot:${from}` });
      store.appendState(from, tr(fc.lang).stMsg(to, text.slice(0, 80)));
      console.log(`发到 ${to} 的收件箱了：${path.basename(f)}${tc.enabled === false ? `（${to} 现在停用，启用后才会处理）` : ""}`);
      break;
    }
    case "send": {
      const text = words(1, "要说的话");
      const f = store.userMessage(mustExist(pos[0]), text);
      console.log(`留好了：${f}`);
      break;
    }
    case "feedback": {
      const text = words(1, "反馈的话");
      const f = store.addEvent(mustExist(pos[0]), "feedback", lang(pos[0]).feedback(text), { from: "user" });
      console.log(`记下了：${path.basename(f)}。它会写进 memory/lessons.md，以后照着改。`);
      break;
    }
    case "usage":
      console.log(await usageReport(pos[0] ? [mustExist(pos[0])] : store.listBots(), Number(opt.days) || 7));
      break;
    case "approve":
    case "reject":
      console.log(store.decide(mustExist(pos[0]), need(pos[1], "待批 id"), cmd === "approve", opt.note === true ? "" : opt.note || ""));
      break;
    case "seen":
      store.markSeen(mustExist(pos[0]), pos.slice(1));
      break;
    case "worker":
      (await import("./worker.mjs")).startWorker(mustExist(pos[0]), pos[1], opt);
      break;
    case "report":
      (await import("./worker.mjs")).report(mustExist(pos[0]), pos[1], pos.slice(2).join(" "), opt);
      break;
    case "note":
      console.log((await import("./brief.mjs")).note(mustExist(pos[0]), pos.slice(1).join(" "), { now: opt.now, done: typeof opt.done === "string" ? opt.done.split(",") : [] }));
      break;
    case "brief": {
      const bot = mustExist(pos[0]);
      const [{ renderBrief }, hc] = await Promise.all([import("./brief.mjs"), import("./hc.mjs")]);
      let workers = [];
      try {
        workers = hc.ls().filter((t) => isWorkerOf(bot, t.name));
      } catch {} // hc 连不上：简报照出，只是没有 worker 那一段
      console.log(renderBrief(bot, { lang: store.loadConfig(bot).lang, workers }));
      break;
    }
    case "project":
    case "engineering": {
      if (pos[1] === "decision" || Object.keys(opt).length) fail("请使用 bot approve / reject 处理待批，工程操作只接受位置参数");
      console.log((await import("./eng-command.mjs")).engineering(mustExist(pos[0]), pos.slice(1), cmd === "project"));
      break;
    }
    case "tasks":
      console.log((await import("./ledger.mjs")).tasksReport(mustExist(pos[0]), { all: opt.all === true }));
      break;
    case "verify": {
      const r = await (await import("./ledger.mjs")).verify(mustExist(pos[0]), pos[1], opt);
      console.log(r.text);
      if (!r.ok) process.exitCode = 1;
      break;
    }
    case "serve":
      await (await import("./serve.mjs")).serveCommand(pos[0], opt);
      break;
    case "peers":
      console.log((await import("./provision.mjs")).roster(store.loadConfig(mustExist(pos[0]))));
      break;
    case "workers": {
      const hc = await import("./hc.mjs");
      for (const t of hc.ls().filter((t) => isWorkerOf(mustExist(pos[0]), t.name))) console.log(`${t.name}\t${t.address}\t${t.status ?? "-"}\t${hc.get(t.address)?.labels?.["bot.repo"] ?? ""}`);
      break;
    }
    case "reap": {
      const worker = await import("./worker.mjs");
      const t = worker.ownWorker(mustExist(pos[0]), pos[1]);
      worker.reap(pos[0], t, lang(pos[0]).stReap(t.name));
      console.log(`收掉了 ${t.name}`);
      break;
    }
    case "tell": {
      const t = (await import("./worker.mjs")).ownWorker(mustExist(pos[0]), pos[1]);
      const text = words(2, "要说的话");
      const decided = (await import("./ledger.mjs")).breakerCheck(pos[0], pos[1], opt.decision); // 两轮验收没过：先裁决，不许原样返工
      // 返工改完常常忘了再回报，大脑就一直等到 30 分钟的提醒：每条补话都带上这句
      (await import("./hc.mjs")).send(t.address, `${text}\n${lang(pos[0]).tellNote(CLI, pos[0], pos[1])}`);
      decided();
      console.log(`已发给 ${t.name}`);
      break;
    }
    case "peek":
      console.log((await import("./hc.mjs")).read((await import("./worker.mjs")).ownWorker(mustExist(pos[0]), pos[1]).address, Number(opt.lines) || 60));
      break;
    case "done":
      console.log((await import("./brief.mjs")).note(mustExist(pos[0]), "", { done: need(pos.slice(1).length && pos.slice(1), "事件文件名") }));
      break;
    case "notify":
      await notify(mustExist(pos[0]), need(pos[1], "标题"), pos.slice(2).join(" "));
      break;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      break;
    default:
      throw new Fail(`不认识的命令：${cmd}`, 2, true);
  }
}

export async function main(argv) {
  try {
    await run(argv);
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    console.error(e.help ? `${e.message}\n\n${HELP}` : e.message);
    process.exitCode = e.code;
  }
}
