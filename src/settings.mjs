// 给 brain 和 worker 生成 Claude Code 的权限文件，以及启动命令。
// 只加载 project/local 设置（不吃用户全局设置里不限路径的 Write、git commit 等放行），
// 用 dontAsk：白名单外的操作直接拒绝，不弹批准框，所以 bot 永远不会卡在“等人点”上。
// 这是安全边界：bot 会读网页、评论这类外来文字，里面可能藏着指令。
// 例外：bot.json 写 "permissions": { "mode": "open" } 就不设边界，见 isOpen。
import fs from "node:fs";
import path from "node:path";
import { CLI, CLAUDE, HOME, BOTS_HOME, botDir, internal, expandHome, PROTOCOL_FILES, mcpFile } from "./paths.mjs";
import { guardHooks } from "./guard.mjs";
import { readJson, writeJson, AUTONOMIES, isFull } from "./store.mjs";
import { DANGER_BRIEF_EN } from "./i18n.mjs";

// Claude Code 的路径规则里，单个 / 开头是“相对设置文件”，绝对路径要写 // 或 ~/。
export const fp = (p) => {
  const abs = expandHome(p);
  return abs.startsWith(`${HOME}/`) ? `~${abs.slice(HOME.length)}` : `/${abs}`;
};

// 带扩展名的当文件（只放行这一个），否则当目录（放行整棵树）。
const isFile = (p) => /\.[a-z0-9]+$/i.test(path.basename(p));
const rw = (paths) => paths.map(fp).flatMap((p) => (isFile(p) ? [`Edit(${p})`, `Write(${p})`] : [`Edit(${p}/**)`, `Write(${p}/**)`]));
// 命令里的 ~ 不会被展开再匹配：写 ~ 和写绝对路径两种都放行。
const bashRules = (cmds) => [...new Set(cmds.flatMap((c) => [c, c.replaceAll("~/", `${HOME}/`)]))].map((c) => `Bash(${c})`);

// bot.json 的 "cwd"：大脑和 worker 从哪个目录启动（不写 = bot 家目录）。写了别的目录（比如你平时开工的工作区），
// 会话就加载那个目录自己的 CLAUDE.md 和项目设置；bot 的家用 --add-dir 加进来，人设照样加载。
export const workDir = (cfg) => (cfg.cwd ? path.resolve(expandHome(cfg.cwd)) : botDir(cfg.name));
export const startsAway = (cfg) => workDir(cfg) !== botDir(cfg.name);

/** 角色能写的目录，要用 --add-dir 加进 Claude Code 的工作目录，否则写不进去。 */
export const writableDirs = (cfg, role) => [
  ...new Set(((role === "brain" ? cfg.permissions?.brainWritable : cfg.permissions?.workerWritable) ?? []).map(expandHome).map((p) => (isFile(p) ? path.dirname(p) : p))),
];

const SECRET_FILES = ["**/.env*", "**/*.p8", "**/*.p12", "**/*.pem", "**/*.key", "**/id_rsa*", "**/id_ed25519*"];
// 默认不许读的：密钥和登录凭据。worker 能联网，被网页里的指令骗去读了再塞进 URL 就泄露了。
const SECRET_READ = [
  ...SECRET_FILES,
  "~/.ssh/**",
  "~/.aws/**",
  "~/.gnupg/**",
  "~/.netrc",
  "~/.npmrc",
  "~/.docker/config.json",
  "~/.kube/**",
  "~/.config/gh/**",
  "~/.config/gcloud/**",
  "~/.claude.json",
  `${fp(BOTS_HOME)}/*/.bot/worker-mcp.json`, // workers.mcp / brain.mcp 从 ~/.claude.json 抄出来的服务器定义，带密钥
  `${fp(BOTS_HOME)}/*/.bot/brain-mcp.json`,
  `${fp(BOTS_HOME)}/.serve.json`, // 手机网页的令牌：拿到它就能替用户批待批
  "~/.claude/.credentials.json",
  "~/Library/Keychains/**",
  "~/Library/Cookies/**",
  "~/Library/Application Support/Google/Chrome/**",
];
const AUTOLOADED = ["CLAUDE.md", "CLAUDE.local.md", "**/CLAUDE.md", "**/CLAUDE.local.md", ".claude/**", "**/.claude/**"];

// 两种角色都不许碰的：对外动作、子代理、hc（起终端、往别的终端打字都走 bot 命令行）、改自己的权限和规矩，
// 以及写任何会被 Claude Code 自动当成指令加载的文件（CLAUDE.md、.claude/），免得网页里藏的指令落地生根。
function commonDeny(cfg) {
  const dir = botDir(cfg.name);
  const roots = [...new Set([dir, workDir(cfg), ...writableDirs(cfg, "brain"), ...writableDirs(cfg, "worker")].map(fp))]; // 启动目录的 CLAUDE.md 也会被自动加载，同样不许写
  return [
    "Agent",
    "NotebookEdit",
    "Bash(git commit*)",
    "Bash(git push*)",
    "Bash(git -C * commit*)",
    "Bash(git -C * push*)",
    "Bash(hc *)",
    "Bash(curl *)",
    "Bash(* --dangerously*)",
    "mcp__claude-in-chrome",
    "mcp__claude_ai_Gmail",
    "mcp__plugin_telegram_telegram",
    // 禁令只写 Edit(...)：Claude Code 的 Edit 禁令同时拦 Write，写 Write(...) 会报 "never matches"
    ...["bot.json", ...PROTOCOL_FILES, ".bot/**"].map((f) => `Edit(${fp(dir)}/${f})`),
    ...roots.flatMap((r) => AUTOLOADED.map((f) => `Edit(${r}/${f})`)),
    ...SECRET_FILES.map((f) => `Edit(${f})`),
    ...SECRET_READ.map((f) => `Read(${f})`),
    ...(cfg.permissions?.extraDeny ?? []), // bot.json 里自己加的禁令（比如不许改某些说明文件）
  ];
}

// bot.json 的 hooks 原样放进 Claude Code 设置（格式同 settings.json 的 hooks）。框架自己不带钩子。
// 钩子 = 护栏（默认开，guardrails.enabled: false 关掉）+ bot.json 自己写的 hooks，同一个事件的放在一起。
export const guardOn = (cfg) => cfg.guardrails?.enabled !== false;
const hooksOf = (cfg) => {
  const merged = {};
  for (const src of [guardOn(cfg) ? guardHooks(cfg.name) : {}, cfg.hooks ?? {}])
    for (const [event, list] of Object.entries(src)) merged[event] = [...(merged[event] ?? []), ...list];
  return Object.keys(merged).length ? { hooks: merged } : {};
};

// find（-exec）、rg（--pre）能执行任意命令，不放；找文件用 Glob / Grep 工具。
const READ_ONLY_BASH = ["ls *", "wc *", "date", "date *", "head *", "tail *", "grep *", "test *", "du *", "jq *", "mkdir *"];

// brain 能用的 bot 子命令，名字钉死成自己：不能 approve 自己的待批、不能冒充用户留言、不能建新 bot、不能动别的 bot。
export const BRAIN_COMMANDS = ["worker", "workers", "reap", "tell", "peek", "done", "notify", "usage", "peers", "note", "brief", "tasks", "verify"];

/** bot verify 能不能跑这条验收命令：受限模式要在 bot.json 的 verify.commands 里点过名（否则大脑等于拿到了任意执行）；全开模式本来就能跑任何命令。 */
export const verifyAllowed = (cfg, cmd) => isOpen(cfg) || (cfg.verify?.commands ?? []).includes(cmd);

// 夜间整理记忆的会话：不管 bot 是不是全开，都只能读、只能改 memory/ 和写一份 outbox 报告，不能跑命令、不能联网。
// 它要读 STATE.md 和记忆里抄来的外来文字，权限收紧才放心让它半夜自己跑。
export function tidySettings(cfg) {
  const dir = botDir(cfg.name);
  return {
    permissions: {
      defaultMode: "dontAsk",
      allow: ["Read", "Glob", "Grep", ...rw([path.join(dir, "memory"), path.join(dir, "outbox")])],
      deny: ["Bash", "WebSearch", "WebFetch", "Agent", "NotebookEdit", ...SECRET_READ.map((f) => `Read(${f})`)],
    },
    disableAllHooks: true,
  };
}

// "open"：和你自己开的 Claude Code 一样——加载你的全局设置、MCP、插件和技能，跳过所有权限确认。
// 只留 bot.json 里自己写的 extraDeny 和 hooks（以及你全局设置里本来就有的钩子）。
export const isOpen = (cfg) => cfg.permissions?.mode === "open";
export { AUTONOMIES, isFull };
// 跳过确认之外，Claude Code 的自动模式分类器还会单独拦动作（例如 Chrome 里点“发布 / 预定”），无人值守时就卡住。
// 默认告诉它：这是用户预先授权的 bot，岗位内的事放行。全自动（默认）的连对外动作一起放行；"ask" 的只放行 workers.allowOutward 写的。
// 删用户已有的数据、碰凭据、花钱、签协议永不放行（和协议的危险清单一致），分类器照拦。
// "$defaults" 保留 Claude Code 自带的放行规则（不写会被整个替换）；bot.json 的 settings.autoMode.allow 接在后面写这个 bot 专门的授权。
export const autoAllow = (outward, full) =>
  "Unattended herdr-bots session: a bot working for the user with no one watching; the user pre-authorized the actions its role (CLAUDE.md, PROTOCOL.md, brief) calls for. " +
  (full
    ? "That includes outward actions its role calls for: git commit / push to the user's repos, releases, uploading, publishing and posting on the user's own accounts. "
    : outward
      ? `Outward actions the user authorized for it: ${outward}. `
      : "Not covered: outward actions (publishing, posting, uploading, messaging people outside). ") +
  `Never covered: ${DANGER_BRIEF_EN}.`;
const openSettings = (cfg) => {
  const s = cfg.settings ?? {};
  const own = (s.autoMode?.allow ?? []).filter((r) => r !== "$defaults");
  return {
    ...s,
    autoMode: { ...s.autoMode, allow: ["$defaults", autoAllow(cfg.workers?.allowOutward, isFull(cfg)), ...own] },
    permissions: { defaultMode: "bypassPermissions", deny: [...(cfg.permissions?.extraDeny ?? [])] },
    ...hooksOf(cfg),
  };
};

// bot 之间发消息（bot msg）：受限模式两边都要点名——发的一方 permissions.talksTo 写对方，
// 收的一方 permissions.acceptsFrom 写发的一方。全开模式的 bot 不用点名。返回 null 表示可以发，否则是不能发的原因。
export function messageBlocked(fromCfg, toCfg) {
  if (fromCfg.name === toCfg.name) return "不能给自己发";
  if (!isOpen(fromCfg) && !(fromCfg.permissions?.talksTo ?? []).includes(toCfg.name))
    return `${fromCfg.name} 的 bot.json 没在 permissions.talksTo 里写 ${toCfg.name}`;
  if (!isOpen(toCfg) && !(toCfg.permissions?.acceptsFrom ?? []).includes(fromCfg.name))
    return `${toCfg.name} 的 bot.json 没在 permissions.acceptsFrom 里写 ${fromCfg.name}`;
  return null;
}

// ---- 大脑的开机包减肥：工具说明和技能清单每次调用都要重读一遍，worker 不受影响 ----
// 无人值守的大脑用不上的内置工具（一万多次大脑调用里几乎没出现过），有的还会把它卡住（计划模式等人批）或绕开框架
// （子代理不算进 worker 上限和用量，协议只许用 bot worker 派活；定时归 bot.json 的 schedule 管）。
// 禁掉以后工具说明不进开机包，实测省约 9 千 token。某个 bot 确实要用，写 brain.keepTools: ["Agent"]。
export const BRAIN_UNUSED_TOOLS = ["Agent", "Workflow", "NotebookEdit", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree", "ReportFindings"];

// Claude Code 自带的技能不在 ~/.claude/skills 里，扫目录扫不到。新版本多出来的不在这张表里，只是照旧列着。
const BUNDLED_SKILLS = ["claude-api", "claude-approvals", "claude-in-chrome", "code-review", "dataviz", "debug", "fewer-permission-prompts", "init", "keybindings-help", "loop", "plugin-authoring", "review", "run", "schedule", "security-review", "ship", "simplify", "steward", "update-config", "workflow-authoring"];
const ls = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const skillsIn = (dir) => ls(dir).filter((n) => fs.existsSync(path.join(dir, n, "SKILL.md")));
// 这个会话会加载技能的目录：用户的（含 claude.ai 同步下来的，多一层目录）、bot 家目录的、启动目录的（bot.json 写了 cwd 时）。
const skillRoots = (cfg) => {
  const user = path.join(HOME, ".claude", "skills");
  const synced = path.join(user, "synced");
  const project = [...new Set([botDir(cfg.name), workDir(cfg)])].map((d) => path.join(d, ".claude", "skills"));
  return [user, ...ls(synced).map((d) => path.join(synced, d)), ...project];
};
/**
 * brain.skills（技能名数组）：大脑的技能清单里只留这几个，[] = 一个都不留；不写返回 null，照常全列（一百多个技能约 9 千 token）。
 * 用的是 Claude Code 的 skillOverrides：它没有“默认全关”的写法，只能扫一遍技能目录，把没点名的逐个写 "off"。插件带的技能不归它管。
 */
export function skillOverrides(cfg, roots) {
  const keep = cfg.brain?.skills;
  if (!Array.isArray(keep)) return null;
  const names = [...(roots ?? skillRoots(cfg)).flatMap(skillsIn), ...BUNDLED_SKILLS];
  // 同步来的技能在清单里显示成“anthropic-skills:名字”，照着那个写也认
  const kept = (n) => keep.some((k) => k === n || String(k).endsWith(`:${n}`));
  return Object.fromEntries(names.filter((n) => !kept(n)).map((n) => [n, "off"]));
}
// 两种模式的大脑都套一层。bot.json 的 settings.skillOverrides 写了的以它为准。
function leanBrain(cfg, s) {
  const off = skillOverrides(cfg);
  const keep = Array.isArray(cfg.brain?.keepTools) ? cfg.brain.keepTools : []; // 写错当没写，不能让大脑起不来
  const unused = BRAIN_UNUSED_TOOLS.filter((t) => !keep.includes(t));
  return {
    ...s,
    ...(off ? { skillOverrides: { ...off, ...s.skillOverrides } } : {}),
    permissions: { ...s.permissions, deny: [...new Set([...s.permissions.deny, ...unused])] }, // 受限模式本来就禁 Agent、NotebookEdit
  };
}

export function brainSettings(cfg) {
  return leanBrain(cfg, isOpen(cfg) ? openSettings(cfg) : closedBrainSettings(cfg));
}

function closedBrainSettings(cfg) {
  const p = cfg.permissions ?? {};
  return {
    ...(cfg.settings ?? {}),
    permissions: {
      defaultMode: "dontAsk",
      allow: [
        "Read",
        "Glob",
        "Grep",
        "Skill",
        ...rw([botDir(cfg.name), ...(p.brainWritable ?? [])]),
        ...(readJson(internal(cfg.name, "project.json"))?.enabled ? [
          `Bash(${CLI} project ${cfg.name} status)`,
          ...["claim", "renew", "dispatch", "check", "resume"].map((op) => `Bash(${CLI} project ${cfg.name} ${op} *)`),
        ] : []),
        ...(readJson(internal(cfg.name, "engineering", "state.json"))?.enabled ? [
          `Bash(${CLI} engineering ${cfg.name} status)`,
          ...["claim", "start", "renew", "dispatch", "check", "land", "recover", "resume"].map((op) =>
            `Bash(${CLI} engineering ${cfg.name} ${op} *)`),
        ] : []),
        ...BRAIN_COMMANDS.flatMap((c) => [`Bash(${CLI} ${c} ${cfg.name})`, `Bash(${CLI} ${c} ${cfg.name} *)`]),
        ...(p.talksTo ?? []).map((to) => `Bash(${CLI} msg ${cfg.name} ${to} *)`), // 只能以自己的名义、发给点名的 bot
        ...READ_ONLY_BASH.map((c) => `Bash(${c})`),
      ],
      deny: [...commonDeny(cfg), "WebSearch", "WebFetch"],
    },
    ...hooksOf(cfg),
  };
}

// worker 不需要大脑的工作协议（它的规矩在派活的提示词里）：bot 的 CLAUDE.md 用 @PROTOCOL.md 导入它，
// 不排除的话每个 worker 每一轮都要多读几千 token。
const workerExcludes = (cfg) => ({ claudeMdExcludes: [...(cfg.settings?.claudeMdExcludes ?? []), path.join(botDir(cfg.name), "PROTOCOL.md")] });

// workers.mcp / brain.mcp（服务器名数组）：全开模式的 worker / 大脑只连这几个 MCP，[] = 一个都不连。不写 = 连用户配的全部。
// 大脑只拆解、派活，一般用不上 MCP：每个服务器的说明和工具清单都在开机包里，每次调用都要重读一遍。
// 受限模式本来就不连 MCP（--strict-mcp-config），也不放行 mcp__ 工具，所以不管它，免得白抄一份密钥出来
const mcpList = (cfg, role) => (role === "brain" ? cfg.brain?.mcp : role === "worker" ? cfg.workers?.mcp : undefined);
export const mcpOnly = (cfg, role) => isOpen(cfg) && Array.isArray(mcpList(cfg, role));

/** 点名的服务器，从用户的 ~/.claude.json 里抄出定义，写成 --mcp-config 文件（<role>-mcp.json）的内容。找不到的名字跳过。 */
export function mcpConfig(cfg, role, userConfig = path.join(HOME, ".claude.json")) {
  const all = readJson(userConfig, {})?.mcpServers ?? {};
  return { mcpServers: Object.fromEntries((mcpList(cfg, role) ?? []).filter((n) => all[n]).map((n) => [n, all[n]])) };
}
/** 这个角色限定了 MCP 就现写一份配置（改了 bot.json 不用等重启）。 */
export function writeMcpConfig(cfg, role) {
  if (mcpOnly(cfg, role)) writeJson(mcpFile(cfg.name, role), mcpConfig(cfg, role));
}

export function workerSettings(cfg) {
  return { ...(isOpen(cfg) ? openSettings(cfg) : closedWorkerSettings(cfg)), ...workerExcludes(cfg) };
}

function closedWorkerSettings(cfg) {
  const dir = botDir(cfg.name);
  const p = cfg.permissions ?? {};
  return {
    ...(cfg.settings ?? {}),
    permissions: {
      defaultMode: "dontAsk",
      allow: [
        "Read",
        "Glob",
        "Grep",
        "Skill",
        ...(p.workerWeb === false ? [] : ["WebSearch", "WebFetch"]),
        ...rw([path.join(dir, "runs"), path.join(dir, "memory"), ...(p.workerWritable ?? [])]),
        `Bash(${CLI} report ${cfg.name} *)`, // 回报只能进自己 bot 的收件箱
        ...READ_ONLY_BASH.map((c) => `Bash(${c})`),
        ...bashRules(p.workerBash ?? []),
      ],
      deny: commonDeny(cfg),
    },
    ...hooksOf(cfg),
  };
}

/** claude 的启动参数。--add-dir 是可变参数，后面必须紧跟一个普通选项（-n）再放提示词。 */
// Remote Control 会话名：出现在 claude.ai/code 和手机 App 的会话列表里
export const remoteName = (cfg) => `${cfg.avatar ? cfg.avatar + " " : ""}${cfg.title || cfg.name} · bot`;

// 首次进新文件夹时 Claude Code 会问两件事：信任这个文件夹、允许 CLAUDE.md 导入外部文件。这是确认框上“是”那一项的字样。
export const FIRST_RUN_DIALOGS = ["Yes, I trust this folder", "Yes, allow external imports"];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// session：{ id } 新会话用指定的会话 id；{ resume } 接着原来的会话（睡醒时）
export function claudeArgv(cfg, role, { model, effort, title, prompt, session }) {
  const away = role !== "tidy" && startsAway(cfg); // 整理记忆永远在家目录里跑
  const extra = role === "tidy" ? [] : [...new Set([...(away ? [botDir(cfg.name)] : []), ...writableDirs(cfg, role)])];
  const open = role !== "tidy" && isOpen(cfg); // 整理记忆永远是受限的
  const onlyMcp = mcpOnly(cfg, role);
  return [
    // PATH 前面加上 claude 所在目录：bot 里再起的 claude（审核脚本、技能里的 claude -p）用同一个版本，
    // 不会落到 hc 环境 PATH 里的旧版。env 会 exec 成 claude，hc 照样认得出它。
    "/usr/bin/env",
    // 找不到绝对路径（退回裸的 "claude"）时不加：dirname 是 "."，会把当前目录塞进 PATH
    ...(path.isAbsolute(CLAUDE) ? [`PATH=${path.dirname(CLAUDE)}:${process.env.PATH ?? "/usr/bin:/bin"}`] : []),
    `BOTS_HOME=${BOTS_HOME}`, // hc 起的终端不继承守护进程的环境：不带上的话，会话里的 bot 命令和护栏会去默认的 ~/bots 找
    ...(away ? ["CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1"] : []), // 不在家目录启动：让 --add-dir 进来的家目录 CLAUDE.md（人设）也加载
    CLAUDE,
    "--model",
    model,
    ...(EFFORTS.includes(effort) ? ["--effort", effort] : []), // 写错的值忽略，bot status 会提示
    "--setting-sources",
    open ? "user,project,local" : "project,local",
    "--settings",
    internal(cfg.name, `${role}-settings.json`),
    "--permission-mode",
    open ? "bypassPermissions" : "dontAsk",
    ...(open && !onlyMcp ? [] : ["--strict-mcp-config"]),
    // --mcp-config 也是可变参数：后面紧跟的必须是选项（下面至少还有 -n），不能是提示词
    ...(onlyMcp ? ["--mcp-config", mcpFile(cfg.name, role)] : []),
    ...(role === "brain" && cfg.brain?.remote ? ["--remote-control", remoteName(cfg)] : []),
    ...(session?.resume ? ["--resume", session.resume] : session?.id ? ["--session-id", session.id] : []),
    ...(extra.length ? ["--add-dir", ...extra] : []),
    "-n",
    title,
    prompt,
  ];
}
