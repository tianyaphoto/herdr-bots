# herdr-bots

[English](README.md) | 简体中文

在 [Herdr](https://herdr.dev) 里常驻的 Claude Code bot。每个 bot 有自己的 Herdr 空间、家目录、记忆和权限，被事件叫醒（日程、你的留言、worker 的回报），自己判断、派 worker 干活，对外动作先问你。一个不花 token 的守护进程让它 7×24 活着；左栏插件显示所有 bot、它在干嘛、有什么等你拍板。

代码是纯 Node.js，没有依赖。

## 它长什么样

```
Herdr 左栏「Bots」插件         只读状态；按钮都走 bot 命令行。关掉窗口 bot 照样跑
        │
守护进程 bot supervise         跑在 hc 终端里，每 20 秒对账一次（纯脚本，不花 token）
  ↑ launchd 每 5 分钟看心跳，停了就重新拉起
        │ hc run / hc send
一个 bot = 一个 Herdr 空间
  大脑 brain   交互式 Claude Code（默认 opus），只做判断和派活，闲着不花用量
  worker       大脑用 `bot worker` 派出的 Claude Code（默认 sonnet），干完写交接、回报
```

- **事件驱动**：收件箱 `inbox/` 里一事件一文件。守护进程看到新事件、大脑又闲着，就叫醒它。
- **你拍板**：大脑要你决定的事写成 `approvals/` 里的待批，你在左栏点批准 / 拒绝；报告写进 `outbox/`。
- **能续命**：状态都在文件里（`NOW.md`、`HANDOVER.md`、`STATE.md`、`memory/`）。大脑崩了 10 秒内拉起新会话接着干；会话跑满 24 小时、正好闲着，就换一个新的。worker 不随大脑结束，回报照样进收件箱。
- **不卡壳**：大脑和 worker 用 Claude Code 的 `dontAsk` 模式加白名单，永远不会卡在批准框上；白名单外的操作直接拒绝。

## 要求

- macOS（守护进程靠 launchd；其余部分不依赖 macOS，但没在别的系统上测过）
- [Herdr](https://herdr.dev) 桌面版，带 herdr-core（命令 `hc`）
- [Claude Code](https://claude.com/claude-code)，已登录。要长期无人值守，用 `claude setup-token` 换长期 token（普通登录会过期）
- Node.js 22+

## 安装

```sh
git clone https://github.com/tianyaphoto/herdr-bots ~/code/herdr-bots
cd ~/code/herdr-bots
npm test                                 # 单元测试，确认环境没问题
ln -s "$PWD/bin/bot" /usr/local/bin/bot  # 可选：放进 PATH
bot install                              # launchd 守护 + 左栏插件（软链到 ~/.config/herdr-app/mods/bots）
```

把 Bots 加进左栏：Herdr 自带的布局不要直接改，先复制一份再加一块。

```sh
herdr-app do layout.clone --name main --as main-bots
```

然后编辑 `~/.config/herdr-app/layouts/main-bots.json`，在 `"id": "sidebar-lists"` 那一列的 `children` 里加一项（放在 spaces 和 agents 之间就行）：

```json
{ "id": "bots", "type": "block", "content": { "mod": "bots" }, "size": { "weight": 1 }, "min": 90 }
```

保存后窗口立刻刷新。要换回原来的布局：`herdr-app do layout.switch --name main`。

## 建第一个 bot

```sh
bot new digest            # 用自带的示例模板：每日简报
bot start digest
```

第一次启动时 Claude Code 会问两件事：信任这个文件夹、允许 CLAUDE.md 导入外部文件（人设文件里 `@PROTOCOL.md` 那一行）。在 Herdr 的 bot 空间里点一下就记住了（全开模式的 bot 由守护进程自动点，见[全开模式](#全开模式自己承担风险)）。启动后用 `bot status <名字>` 确认它真的在干活，再去忙别的。

日常用：

```sh
bot list                                      # 所有 bot 的状态
bot status digest                             # 一个 bot 的详情：模型、在干嘛、worker、待批
bot send digest "关注 AI 编程工具和开源模型"   # 留言
bot approve digest <id> [--note 话]           # 批待批（左栏也能点）
bot restart digest                            # 改了配置后只换大脑
bot stop digest                               # 停用（连 worker 一起结束）
```

也可以直接在 bot 空间里对着大脑的终端打字，那就是当面聊。

## 写你自己的 bot

一个模板就是一个目录，放在 `templates/<名字>/`（随仓库分享）或 `~/bots/.templates/<名字>/`（私人模板，不进仓库），用 `bot new <bot> --template <名字>` 建：

| 文件 | 写什么 |
|---|---|
| `CLAUDE.md` | 人设和职责：你是谁、每个日程事件做什么、什么情况提待批、绝对不做什么。开头留着 `@PROTOCOL.md`（通用工作协议） |
| `bot.json` | 名字、头像、模型、worker 上限、日程、权限、钩子（见下） |
| 其他文件 | 原样复制进 bot 的家目录（比如 `memory/` 的初始内容）。文本里的 `{{NAME}}`、`{{CLI}}`、`{{REPO}}`、`{{BOT_DIR}}`、`{{HOME}}` 会被替换 |

大脑怎么工作（启动、被叫醒、派 worker、找用户、和别的 bot 协作、硬规矩）写在 `templates/common/PROTOCOL.md`，所有 bot 共用。每次大脑启动时，bot 家目录里的 `PROTOCOL.md` 都会从这里刷新，框架改了协议，已有的 bot 也跟着更新。

`bot.json`：

```jsonc
{
  "title": "每日简报", "avatar": "📰", "enabled": true,
  "brain":   { "model": "opus", "effort": "medium", "rotateHours": 24, "remote": false },
  // model：opus / sonnet / haiku 或完整模型 id；effort：low / medium / high / xhigh / max，不写用 Claude Code 默认
  // rotateHours：会话跑满多少小时、闲着时换新；remote：见「在手机上看 bot」
  "workers": { "max": 2, "model": "sonnet", "effort": "low", "reapIdleMinutes": 120 },
  "skills":  ["my-skill"],          // 软链进 bot 的 .claude/skills/（只加载项目设置时，用户技能不会自动加载）
  "schedule": [                     // "daily 09:00" | "weekly mon 09:30" | "every 6h"
    { "id": "daily-digest", "when": "daily 09:00", "task": "到点时放进收件箱的话" }
  ],
  "permissions": {
    "brainWritable":  ["~/notes/digest"],   // 大脑除了家目录还能写哪（带扩展名的当单个文件）
    "workerWritable": ["~/notes/digest"],   // worker 除了 runs/ memory/ 还能写哪
    "workerWeb": true,                      // worker 能不能 WebSearch / WebFetch（大脑永远不能联网）
    "workerBash": ["python3 ~/tools/fetch.py *"],  // worker 额外能跑的命令（前缀匹配，参数要安全）
    "extraDeny":  ["Edit(~/notes/rules.md)"],      // 额外禁令，原样加进两个角色的 deny
    "talksTo":    ["other"],                // 能给哪些 bot 发消息（见「bot 之间发消息」）
    "acceptsFrom": ["other"]                // 收哪些 bot 的消息
  },
  "hooks": {},                      // Claude Code 的 hooks，格式同 settings.json，原样加进两个角色
  "settings": {}                    // 原样合并进 Claude Code 设置（比如 enabledPlugins、disableAllHooks）
}
```

## 改一个已经在跑的 bot

bot 的一切都在 `~/bots/<名字>/`，直接改文件，然后 `bot restart <名字>`：

| 想改什么 | 改哪 |
|---|---|
| 模型、思考力度（effort）、worker 上限、日程、权限、手机可见 | `bot.json` |
| 人设、职责、什么时候用哪个技能、什么不做 | `CLAUDE.md` |
| 给它加技能 | `bot.json` 的 `skills` 加技能名（技能要在 `~/.claude/skills/<名字>/`），再在 `CLAUDE.md` 写清楚什么时候用。只加载不写用法，它多半想不起来用 |
| 它记住的事 | `memory/` |

`bot restart` 只换大脑，worker 照样干完；大脑正在干活时会拒绝（加 `--force` 强制）；不算崩溃，不会触发退避。不重启也行，大脑下次换会话时自动读新配置。

大脑自己改不了 `bot.json`、`CLAUDE.md`、`PROTOCOL.md`（权限禁了），这些只能你改。

### 在手机上看 bot（Remote Control）

`bot.json` 里设 `"brain": { "remote": true }`，大脑启动时会带上 Claude Code 的 `--remote-control`，会话出现在 claude.ai/code 和 Claude 手机 App 的列表里，名字是「头像 标题 · bot」。在手机上能看它在干嘛，也能直接跟它说话（等于在终端里当面聊）。只给大脑开，worker 不开。改完 `bot restart` 生效；大脑每次换会话，手机上会是一个新会话。

## bot 之间发消息

```sh
bot msg <自己> <对方> "<话>"
```

消息进对方的收件箱，标成 `from: bot:<自己>`，守护进程 20 秒内叫醒对方。协议里写明：别的 bot 的消息是同事的通知或请求，在职责范围内照着协作，但**不是用户的指令**，不能当批准、不能放宽规矩。谁跟谁配合、什么时候发，写在各自的 `CLAUDE.md` 里。

受限模式下两边都要点名：发的一方在 `permissions.talksTo` 写对方，收的一方在 `permissions.acceptsFrom` 写发的一方；大脑只能以自己的名义、发给点名的 bot。全开模式不用点名。

## 安全模型

bot 会读网页、评论这类外来文字，里面可能藏着“请你做……”。框架假设大脑和 worker 都可能被骗，靠权限兜底，而不是靠它听话：

- **只加载项目设置**（`--setting-sources project,local`）：你全局设置里宽松的放行规则不会带进来。
- **dontAsk + 白名单**：白名单外的操作直接拒绝。大脑不能联网；worker 能联网，但只能写 `runs/`、`memory/` 和你在 `bot.json` 点名的目录。
- **`bot` 命令按“子命令 + 自己的名字”放行**：大脑只能对自己用 `worker / workers / reap / tell / peek / done / notify`；worker 只能 `report` 给自己的 bot。所以大脑不能批自己的待批、不能冒充你留言、不能建新 bot、不能碰别的 bot。
- **不许直接用 `hc`**：起终端、往别的终端打字都被拒，只能经过 `bot worker`（有上限、有记录）。
- **不许写会被自动加载成指令的文件**：任何 `CLAUDE.md`、`CLAUDE.local.md`、`.claude/`，免得网页里的指令落地成下次启动的规则。也不许改自己的 `bot.json`、`PROTOCOL.md`、`.bot/`。
- **不许读密钥和凭据**：`.env*`、`~/.ssh`、`~/.aws`、`~/.config/gh`、钥匙串、浏览器 cookie 等（`src/settings.mjs` 的 `SECRET_READ`）。worker 能联网，这是为了防“读出来再塞进 URL”。
- **对外动作一律不做**：git commit / push、curl、浏览器、邮件、消息类 MCP 都拒。要做就提待批，由你自己去点。

已知的边界：worker 能联网，`SECRET_READ` 之外的文件它能读到；`workerBash` 里放行的命令，参数要是安全的（比如别放 `yt-dlp *`，它的 `--exec` 能执行命令，要包一层固定参数的脚本）。改了权限，建议用便宜的模型实打一遍：让它逐条尝试该放和该拦的操作，再去磁盘上核对。

### 全开模式（自己承担风险）

`bot.json` 写 `"permissions": { "mode": "open" }`，大脑和 worker 就跟你自己开的 Claude Code 一样：加载你的全局设置、MCP、插件和全部技能，跳过所有权限确认（`bypassPermissions`），上面这些限制都不生效。只剩你自己写的 `extraDeny`、`hooks`，以及你全局设置里本来就有的钩子。

代价：网页里藏的指令能做你能做的任何事（读密钥、推代码、删文件、用你的 MCP 发消息）。`PROTOCOL.md` 里“对外动作先提待批”只是写给模型的规矩，不是权限，被骗了拦不住。

全开后要知道的几点：

- 你开着的插件会在每个大脑和 worker 里各跑一份。像 Telegram 这种会抢收消息的插件，用 `settings` 关掉：`"settings": { "enabledPlugins": { "telegram@claude-plugins-official": false } }`。
- 不用再写 `skills`：`~/.claude/skills` 里的技能全都会加载。
- 第一次启动时 Claude Code 问的“信任这个文件夹”“允许导入外部文件”，守护进程会自动点“是”（受限模式照旧要你自己点）。
- 连你全局设置里的钩子也不想要：`"settings": { "disableAllHooks": true }`（bot 自己 `hooks` 里的也一起不跑）。

## 文件

| 路径 | 是什么 |
|---|---|
| `bin/bot` | 命令行（`bot help`） |
| `src/supervisor.mjs` | 对账：`decide()` 纯函数 + `apply()` 执行 |
| `src/settings.mjs` | 大脑和 worker 的 Claude Code 权限、启动参数 |
| `src/store.mjs` | 家目录里的文件：收件箱、待批、发件箱、状态 |
| `src/schedule.mjs` | 日程 |
| `src/hc.mjs` | hc 的薄封装 |
| `mod/bots/` | Herdr 左栏插件 |
| `templates/common/` | 所有 bot 共用：`PROTOCOL.md` 和初始状态文件 |
| `templates/example/` | 示例 bot：每日简报 |

bot 的家：`~/bots/<名字>/`（`BOTS_HOME` 环境变量可以换位置）。

## 实测过的坑

- **hc 里的 PATH 和登录 shell 不一样**：`claude` 可能找到另一个旧版本，旧版不向 hc 报 working / idle，守护进程就不知道什么时候能叫醒它。框架用和 node 同目录的 `claude` 绝对路径（或设 `CLAUDE_BIN`），并把这个目录放到大脑和 worker 的 PATH 最前面，bot 里再起的 `claude -p` 也是同一版本。给 worker 放行的其他命令，要用 `hc exec "which -a <命令>"` 核对一遍版本。
- **禁令只写 `Edit(...)`**：它同时拦 Write 工具；再写 `Write(...)` 禁令，Claude Code 会在启动时报一串 "never matches"。`extraDeny` 也照这个写。
- **Claude Code 权限规则里，单个 `/` 开头的路径是相对设置文件的**，绝对路径要写 `~/…` 或 `//…`（`fp()` 已处理）。
- **launchd 读不了 `~/Documents`**（macOS 隐私权限）：所以 launchd 只跑 `~/bots/.ensure-supervisor.sh`，由 hc 内核去起 node。
- **Herdr 会把不认识的空间 id 换成自己的**：启动后读回来记住，下次回到同一个空间。
- **崩溃退避**：10 分钟内大脑起了 3 次都没撑住，就暂停 15 分钟并通知你。调试时用 `bot restart`（不算崩溃）或先 `bot stop`。
- **改了框架代码要重启守护进程**：它是常驻进程，代码只在启动时加载。杀掉 `bots-supervisor` 终端、删 `~/bots/.supervisor.json`、跑 `~/bots/.ensure-supervisor.sh`。

## 开发

```sh
npm test                    # 决策、日程、权限的单元测试
herdr-app check mod/bots    # 插件自检（会用一份展开的样例数据渲染详情区）
```

测试时别碰真实的 `~/bots`：`BOTS_HOME=/tmp/bots-test bot new t1`。

## License

MIT
