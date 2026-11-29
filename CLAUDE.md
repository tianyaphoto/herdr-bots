# herdr-bots

先读 README.md（英文，默认）或 README.zh-CN.md（中文）。两份内容要一致：改一份就同步改另一份。代码约定：

- 改状态的逻辑只在 `bin/bot`（src/cli.mjs）一份：插件、大脑、守护进程都调它。
- `decide()` 保持纯函数，新行为先加测试（`npm test`）。
- 改了 `mod/bots/` 跑 `herdr-app check mod/bots`。
- 改了权限（src/settings.mjs）要用便宜模型实打一遍：`claude -p --model haiku --setting-sources project,local --settings <生成的设置> --permission-mode dontAsk "逐条尝试……输出放行/被拒表"`，再去磁盘上核对。
- 测试别碰真实的 ~/bots：用 `BOTS_HOME=临时目录`。
- 私人模板放 `~/bots/.templates/`，不进这个仓库。
