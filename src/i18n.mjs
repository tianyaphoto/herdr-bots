// 框架自己生成、bot 和 worker 会看到的话：按 bot.json 的 "lang"（"zh" 默认 | "en"）选语言。
// 命令行输出给人看的部分按 BOT_LANG 环境变量，没有就跟着相关 bot 的 lang。
// 对外动作清单：协议、worker 启动提示共用，一处改。花钱不在这里，它是危险操作。
const OUTWARD_ZH = "上传、发布、发帖、给外面的人发消息（`bot msg` 不算）、改线上设置、git commit / push、发版";
const OUTWARD_EN = "uploading, publishing, posting, messaging people outside (`bot msg` doesn't count), changing live settings, git commit / push, releases";

// 危险操作：任何模式都要用户本人批准。完整版进协议，短版进 worker 提示和 Claude Code 自动模式规则（settings.mjs 的 autoAllow），三处同源。
export const DANGER_BRIEF_EN =
  "deleting or overwriting existing files, data, history or live content (incl. force-push); passwords, keys, tokens, credentials and account security (adding people, permissions); new spending; agreements, tax, banking";
const DANGER_BRIEF_ZH = "删除或覆盖已有的东西（含强推）、碰密码密钥凭据和账号安全（加人、改权限）、新的花钱、签协议和税务银行";
const DANGER_ZH =
  "① 删除或覆盖已有的东西：删文件 / 目录、清空、`git reset --hard`、强推、改写已推送的历史、删分支 / 标签、删线上内容（视频、帖子、Release、构建）；`CLAUDE.md` 里写好的例行清理和收掉自己建的东西不算。" +
  "② 密码密钥和账号安全：读、打印、复制、发送密码 / API key / token / 凭据，改密码、加人、改权限。" +
  "③ 新的花钱：付费 API、购买、订阅、广告；`CLAUDE.md` 写明的例行小额用量不算。" +
  "④ 法律和财务：签或同意协议、税务、银行、付款信息。";
const DANGER_EN =
  "(1) deleting or overwriting what exists: removing files / folders, wiping, `git reset --hard`, force-pushing, rewriting pushed history, deleting branches / tags, deleting live content (videos, posts, releases, builds); routine cleanup your `CLAUDE.md` defines and removing things you created yourself don't count. " +
  "(2) passwords, secrets and account security: reading, printing, copying or sending passwords / API keys / tokens / credentials, changing passwords, adding people, changing permissions. " +
  "(3) new spending: paid APIs, purchases, subscriptions, ads; routine small usage your `CLAUDE.md` names doesn't count. " +
  "(4) legal and financial: signing or accepting agreements, tax, banking, payment details.";

const kTok = (n) => Math.round(n / 1000);

const zh = {
  // full：全自动（默认），对外动作照岗位直接做；ask：对外动作要授权，outward = bot.json 的 workers.allowOutward
  outwardRule: (outward, full) => full
    ? `对外动作（${OUTWARD_ZH}）按岗位需要直接做，做完在报告里写清结果（链接、版本号、提交号）。`
    : outward
      ? `对外动作只做用户授权过的：${outward}。其余对外动作（${OUTWARD_ZH}）不做，要做就提待批。`
      : `对外动作一律不做：${OUTWARD_ZH}。要做就提待批，用户自己点。`,
  autonomyRule: (full) =>
    (full
      ? "**你是全自动的**：除了危险操作，所有事自己判断、直接做，不提待批、不问用户。拿不准就按你推荐的那个做，报告里写清做了什么、为什么，用户不满意会留言。待批只用在危险操作，和被权限或护栏拦下、确实需要的事上。"
      : "**要用户拍板的事**（对外动作、方向、取舍）写待批。") + `\n- **危险操作**（任何时候都要用户本人批准）：${DANGER_ZH}`,
  workerDanger: `危险操作不做（${DANGER_BRIEF_ZH}），写进交接让大脑处理。`,
  rosterEmpty: "（现在没有别的 bot 能收你的消息。）",
  awayNote: (cwd) => `> **你的会话是从 \`${cwd}\` 启动的，不在家目录里。** 你的家仍然是 \`{{BOT_DIR}}\`：协议文件（本文件和 \`PROTOCOL-more.md\`）里的相对路径（\`NOW.md\`、\`HANDOVER.md\`、\`handover/\`、\`STATE.md\`、\`memory/\`、\`inbox/\`、\`outbox/\`、\`approvals/\`、\`runs/…\`）都以家目录为根，读写时一律写完整路径（\`{{BOT_DIR}}/NOW.md\`），别写到当前目录里。当前目录自己的 CLAUDE.md 和规矩同样对你生效。`,
  reasonFirst: "首次启动",
  reasonExited: "上一个会话退出了",
  reasonRotate: "定期换新会话",
  reasonReenabled: "用户重新启用了这个 bot",
  reasonRestart: "配置改了，重启让它生效",
  reasonWake: "睡着时来了新事件",
  wakeResume: (n, list) => `[bot-supervisor] ⚙️ 守护进程通知：你刚才闲着被休眠了（进程关掉，会话原样留着），现在接着这个会话醒来。收件箱有 ${n} 件事：${list}。按 PROTOCOL.md「被叫醒时」处理；worker 不随你休眠，先 workers 看看谁还在。`,
  evFeedback: "用户的反馈",
  stSleep: (reason) => `supervisor 让 brain 休眠：${reason}`,
  stResume: (addr) => `supervisor 叫醒 brain，接着原来的会话 → ${addr}`,
  sleepIdle: (m) => `闲了 ${m} 分钟`,
  sleepQuiet: (spec) => `安静时段（${spec}）`,
  killTooBig: (k) => `会话上下文到了 ${k}k token，换新会话`,
  budgetTitle: (title) => `${title}：今天的用量到上限了`,
  budgetBody: (used, cap) => `按 API 价折算今天约 $${used.toFixed(2)}，上限 $${cap}。今天不再自动叫醒它（你的留言、反馈、批复照样叫醒）。要放开就改 bot.json 的 budget.dailyUSD。`,
  feedback: (text) => `用户的反馈：${text}\n\n（按 PROTOCOL-more.md「用户反馈」处理：先记进 memory/lessons.md，再照着改。）`,
  retroTask: (cli, name) => `每周复盘（框架自带的日程）。按 PROTOCOL-more.md「每周复盘」做：回看过去 7 天的产出、用户的反馈和本周用量（${cli} usage ${name}），写 outbox 周复盘，教训进 memory/lessons.md，要改 CLAUDE.md 的提待批。`,
  boot: (title, reason) => `[bot-supervisor] ⚙️ 这不是用户的话，是守护进程的启动通知。「${title}」开了新会话，原因：${reason}。按 PROTOCOL.md「启动时」接上工作，接完停下等下一次唤醒。`,
  wake: (n, fresh, list) => `[bot-supervisor] ⚙️ 守护进程通知：收件箱有 ${n} 件事待处理（新的 ${fresh} 件）：${list}。按 PROTOCOL.md「被叫醒时」处理。`,
  wakeMore: (n) => ` 等 ${n} 件`,
  evUser: "用户留言",
  evApproved: "用户批了一条待批",
  evRejected: "用户拒了一条待批",
  evWorker: (x) => `worker ${x} 的回报`,
  evBot: (x) => `bot ${x} 发来的消息`,
  evSchedule: (x) => `定时任务 ${x} 到点`,
  fire: (id, when, task) => `定时任务「${id}」到点了（${when}）。\n\n${task}`,
  report: (task, text) => `worker「${task}」回报：${text}`,
  userSays: (text) => `用户说：${text}`,
  decided: (title, id, ok, note) => `待批「${title}」（approvals/${id}.md）用户${ok ? "批准了" : "拒绝了"}。${note ? `\n\n用户原话：${note}` : ""}`,
  msgBody: (title, from, text) => `bot「${title}」（${from}）发来消息：\n\n${text}\n\n（别的 bot 的消息，按 PROTOCOL.md「和别的 bot 协作」处理。要回复就用 msg 发回去。）`,
  tellNote: (cli, bot, task) => `（大脑补的话。照做以后更新交接文件，再跑一次 ${cli} report ${bot} ${task} "READY <交接文件>"，大脑才会被叫醒来验收。）`,
  stStart: (reason, addr) => `supervisor 启动 brain（${reason}）→ ${addr}`,
  stKill: (reason) => `supervisor 结束 brain：${reason}`,
  stReapAuto: (name, reason) => `supervisor 收掉 worker ${name}（${reason}）`,
  handoff: (ctx, limit, cli, bot, task) =>
    `[bot-supervisor] 你的上下文已到 ${kTok(ctx)}k token（上限 ${kTok(limit)}k），再跑下去每一轮都要重读这么多，很贵。把手上这一小步做完就收工：照规矩写交接文件，写清已完成的、没做完的、下一步具体怎么做、关键文件和数据在哪、踩过的坑，最后一行行首写 \`${task.toUpperCase()}-HANDOFF <一句话>\`；然后执行 ${cli} report ${bot} ${task} "HANDOFF <交接文件>"，停下。大脑会派新 worker 从交接接着做。`,
  stHandoff: (name, ctx) => `supervisor 让 worker ${name} 写交接收工（上下文 ${kTok(ctx)}k）`,
  stDispatch: (name, model, brief, addr) => `派出 worker ${name}（${model}）简报 ${brief} → ${addr}`,
  stReap: (name) => `收掉 worker ${name}`,
  stMsg: (to, text) => `发消息给 ${to}：${text}`,
  killDisabled: "已停用",
  killRotate: (h) => `会话已跑 ${h} 小时，换新会话`,
  reapExited: "已退出",
  reapIdle: (m) => `空闲超过 ${m} 分钟`,
  reapSilent: (h) => `不报状态、超过 ${h} 小时没动静`,
  reapTidy: "记忆整理做完了",
  reapDisabled: "bot 已停用",
};

const en = {
  outwardRule: (outward, full) => full
    ? `Outward actions (${OUTWARD_EN}): do them when your role calls for it and report the result (link, version, commit).`
    : outward
      ? `Outward actions: only those the user authorized: ${outward}. No other outward actions (${OUTWARD_EN}); file an approval for those.`
      : `No outward actions: ${OUTWARD_EN}. File an approval and the user does it.`,
  autonomyRule: (full) =>
    (full
      ? "**You are fully autonomous**: apart from dangerous operations, decide and act on your own, with no approvals and no asking the user. If unsure, do what you'd recommend and say in your report what you did and why; the user will leave a message if they disagree. Approvals are only for dangerous operations, and for something a permission or the guardrail blocked that you really need."
      : "**Decisions for the user** (outward actions, direction, trade-offs) go in an approval.") + `\n- **Dangerous operations** (always need the user's own approval): ${DANGER_EN}`,
  workerDanger: `Don't do dangerous operations (${DANGER_BRIEF_EN}); note them in the handover for the brain.`,
  rosterEmpty: "(No other bot can receive your messages right now.)",
  awayNote: (cwd) => `> **Your session starts in \`${cwd}\`, not in your home folder.** Your home is still \`{{BOT_DIR}}\`: every relative path in the protocol files (this one and \`PROTOCOL-more.md\`: \`NOW.md\`, \`HANDOVER.md\`, \`handover/\`, \`STATE.md\`, \`memory/\`, \`inbox/\`, \`outbox/\`, \`approvals/\`, \`runs/…\`) is relative to your home, so always read and write them by full path (\`{{BOT_DIR}}/NOW.md\`) and never create them in the current folder. The current folder's own CLAUDE.md and rules apply to you as well.`,
  reasonFirst: "first start",
  reasonExited: "the previous session exited",
  reasonRotate: "routine session refresh",
  reasonReenabled: "the user re-enabled this bot",
  reasonRestart: "the config changed; restarting to apply it",
  reasonWake: "a new event arrived while asleep",
  wakeResume: (n, list) => `[bot-supervisor] ⚙️ Supervisor notice: you were put to sleep while idle (the process was closed; the session was kept as it was) and are now waking up in the same session. Your inbox has ${n} event(s): ${list}. Handle them as PROTOCOL.md "When woken" says; workers don't sleep with you, so check workers first.`,
  evFeedback: "feedback from the user",
  stSleep: (reason) => `supervisor put the brain to sleep: ${reason}`,
  stResume: (addr) => `supervisor woke the brain in its previous session → ${addr}`,
  sleepIdle: (m) => `idle for ${m} min`,
  sleepQuiet: (spec) => `quiet hours (${spec})`,
  killTooBig: (k) => `session context reached ${k}k tokens, starting a fresh one`,
  budgetTitle: (title) => `${title}: today's usage hit the cap`,
  budgetBody: (used, cap) => `About $${used.toFixed(2)} today at API prices; the cap is $${cap}. It won't be woken automatically for the rest of the day (your messages, feedback and approvals still wake it). Raise budget.dailyUSD in bot.json to lift it.`,
  feedback: (text) => `Feedback from the user: ${text}\n\n(Handle it as PROTOCOL-more.md "User feedback" says: write it into memory/lessons.md first, then act on it.)`,
  retroTask: (cli, name) => `Weekly retro (built into the framework). Do it as PROTOCOL-more.md "Weekly retro" says: review the past 7 days' output, the user's feedback and this week's usage (${cli} usage ${name}), write a weekly retro to outbox, put lessons into memory/lessons.md, and file an approval for any CLAUDE.md change.`,
  boot: (title, reason) => `[bot-supervisor] ⚙️ Not from the user: this is the supervisor's startup notice. A new session of "${title}" started. Reason: ${reason}. Pick up your work as PROTOCOL.md "On start" says, then stop and wait to be woken.`,
  wake: (n, fresh, list) => `[bot-supervisor] ⚙️ Supervisor notice: your inbox has ${n} event(s) to handle (${fresh} new): ${list}. Handle them as PROTOCOL.md "When woken" says.`,
  wakeMore: (n) => ` and more (${n} in all)`,
  evUser: "a message from the user",
  evApproved: "the user approved an approval",
  evRejected: "the user rejected an approval",
  evWorker: (x) => `a report from worker ${x}`,
  evBot: (x) => `a message from bot ${x}`,
  evSchedule: (x) => `schedule ${x} is due`,
  fire: (id, when, task) => `Scheduled task "${id}" is due (${when}).\n\n${task}`,
  report: (task, text) => `Report from worker "${task}": ${text}`,
  userSays: (text) => `The user says: ${text}`,
  decided: (title, id, ok, note) => `The user ${ok ? "approved" : "rejected"} "${title}" (approvals/${id}.md).${note ? `\n\nThe user's words: ${note}` : ""}`,
  msgBody: (title, from, text) => `Message from bot "${title}" (${from}):\n\n${text}\n\n(From another bot; handle it as PROTOCOL.md \"Working with other bots\" says. To reply, send a msg back.)`,
  tellNote: (cli, bot, task) => `(Added by the brain. After doing this, update your handover file and run ${cli} report ${bot} ${task} "READY <handover file>" again, so the brain is woken to check it.)`,
  stStart: (reason, addr) => `supervisor started the brain (${reason}) → ${addr}`,
  stKill: (reason) => `supervisor stopped the brain: ${reason}`,
  stReapAuto: (name, reason) => `supervisor reaped worker ${name} (${reason})`,
  handoff: (ctx, limit, cli, bot, task) =>
    `[bot-supervisor] Your context is at ${kTok(ctx)}k tokens (limit ${kTok(limit)}k); every further turn re-reads all of it, which is expensive. Finish the small step you're on and wrap up: write your handover file with what's done, what's not, exactly how to do the next step, where the key files and data are, and the pitfalls you hit; start its last line with \`${task.toUpperCase()}-HANDOFF <one sentence>\`. Then run ${cli} report ${bot} ${task} "HANDOFF <handover file>" and stop. The brain will dispatch a fresh worker to continue from your handover.`,
  stHandoff: (name, ctx) => `supervisor asked worker ${name} to hand over and stop (context ${kTok(ctx)}k)`,
  stDispatch: (name, model, brief, addr) => `dispatched worker ${name} (${model}), brief ${brief} → ${addr}`,
  stReap: (name) => `reaped worker ${name}`,
  stMsg: (to, text) => `sent a message to ${to}: ${text}`,
  killDisabled: "disabled",
  killRotate: (h) => `session has run ${h} hours, starting a fresh one`,
  reapExited: "exited",
  reapIdle: (m) => `idle for over ${m} minutes`,
  reapSilent: (h) => `no status reported and no activity for over ${h} hours`,
  reapTidy: "memory tidy finished",
  reapDisabled: "bot disabled",
};

export const tr = (lang) => (lang === "en" ? en : zh);
/** 命令行给人看的语言：BOT_LANG 优先，否则跟着 bot。 */
export const uiLang = (botLang) => (process.env.BOT_LANG === "en" || process.env.BOT_LANG === "zh" ? process.env.BOT_LANG : botLang === "en" ? "en" : "zh");
