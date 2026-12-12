# herdr-bots

先读 README.md（英文，默认）或 README.zh-CN.md（中文）。两份内容要一致：改一份就同步改另一份。代码约定：

- 改状态的逻辑只在 `bin/bot`（src/cli.mjs）一份：插件、大脑、守护进程都调它。
- `decide()`（src/policy.mjs）保持纯函数，那个文件不碰文件、时钟、hc；新行为先加测试（`npm test`）。
- `src/cli.mjs` 只分发命令，模块按需加载（`mod.xxx()`）：护栏钩子每次工具调用都起一个进程，别在文件顶上 import 重模块。
- 命令行报错用 `fail()` / `need()`（src/fail.mjs，抛 `Fail`），不要直接 `process.exit`：会跳过 finally 里的锁。
- 改了 `mod/bots/` 跑 `herdr-app check mod/bots`。
- 改了权限（src/settings.mjs）要用便宜模型实打一遍：`claude -p --model haiku --setting-sources project,local --settings <生成的设置> --permission-mode dontAsk "逐条尝试……输出放行/被拒表"`，再去磁盘上核对。
- 私人模板放 `~/bots/.templates/`，不进这个仓库。

## 规则和拦它的东西

| 规则 | 谁来拦 |
| --- | --- |
| 测试结果不随本机变（claude 装在哪、~/bots 里有什么） | `npm test` 给每个测试文件预加载 `test/hermetic.mjs` |
| 代码和建 bot 向导里不写死 `~/bots`，用 `BOTS_HOME`（`src/paths.mjs`） | `test/bots-home.test.mjs` |
| claude / hc / herdr-app 的位置只在 `src/paths.mjs` 找（`CLAUDE` / `HC` / `HERDR_APP`） | `test/binaries.test.mjs` |
