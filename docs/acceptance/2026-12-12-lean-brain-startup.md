# 验收：大脑开机包减肥（2026-12-12）

来源：全开模式的大脑开机包太大，每次调用都要重读；要求是成本尽量降、表现不能降（worker 一点不动）。

背景：全开模式的大脑第一次调用、什么都没读就有 5.8–6.6 万 token，每次调用都要重读。实测其中内置工具说明里约 9 千是大脑从来不用的（子代理、工作流、计划模式、定时、worktree、Notebook），技能清单约 9 千。

| 编号 | 场景（用户会怎么说） | 操作 | 必须看到 |
|---|---|---|---|
| A1 | 升级框架后什么都不配，大脑也变轻 | 全开模式的 bot，`bot.json` 不改，生成 `brain-settings.json`，用它起一个会话问“只回复 ok” | 第一次调用的输入 token 比升级前少 7 千以上；会话的工具里没有 Agent、Workflow、EnterPlanMode、CronCreate；Bash / Read / Edit / Write / Grep / Glob / Skill / WebSearch 还在 |
| A2 | 大脑只加载它用得到的技能 | `bot.json` 写 `"brain": { "skills": ["my-skill"] }`，同上起会话，看 `/context` 的 Skills | 用户技能里只剩 `my-skill`；Skills 一行的 token 比不写时少一半以上；`"skills": []` 时用户技能和 Claude Code 自带技能一个都不列 |
| A3 | 没写 `brain.skills` 的老 bot 不受影响 | `bot.json` 不写 `brain.skills` | `brain-settings.json` 里没有 `skillOverrides`；技能清单和升级前一样 |
| A4 | 个别 bot 确实要用子代理 | `bot.json` 写 `"brain": { "keepTools": ["Agent"] }` | 这个 bot 的大脑有 Agent 工具，其余用不上的照样没有 |
| A5 | worker 一点不能变（干活的是它） | 同一个 bot 生成 `worker-settings.json` | 没有新增的工具禁令，没有 `skillOverrides`；用它起会话，第一次调用的 token 和升级前一样（±200） |
| A6 | 写错了不能把 bot 弄坏（非预期路径） | `brain.skills` 写成字符串 `"my-skill"`；`keepTools` 写一个不存在的名字；技能目录不存在 | 不报错；字符串当没写（技能照常全列）；大脑照常能启动、能回话 |
| A7 | 真 bot 上见效 | 重启守护进程和在跑的大脑，看各自新会话第一次调用的上下文 | 配了 `brain.skills` 的每个都比升级前少 1 万以上；大脑按「启动时」正常接上工作（读交接、更新 NOW.md），没有因为缺工具报错 |

平台：macOS，Claude Code 2.1.341，量 token 用 haiku `claude -p … --output-format json` 读 usage；A7 读真实会话记录。

不在范围：缩短各 bot 的人设正文（私人内容，不在这个仓库）；worker 的开机包；受限模式下的技能软链逻辑。
