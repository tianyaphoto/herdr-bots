// 用法: BOTS_HOME=<tmp> node gen-settings.mjs <repo根> <bot名> '<bot.json 内容>'
// 在临时 BOTS_HOME 里建 bot，用框架自己的 writeSettings 生成 brain/worker 设置，不启动任何进程。
import fs from "node:fs";
import path from "node:path";
const [repo, name, json] = process.argv.slice(2);
const bh = process.env.BOTS_HOME;
fs.mkdirSync(path.join(bh, name), { recursive: true });
fs.writeFileSync(path.join(bh, name, "bot.json"), json);
fs.writeFileSync(path.join(bh, name, "CLAUDE.md"), `# ${name}\n@PROTOCOL.md\n`);
const store = await import(path.join(repo, "src/store.mjs"));
// writeSettings 在 0.4.0 及以前的代码里在 supervisor.mjs（拿旧代码当基线时会用到）
const provision = path.join(repo, "src/provision.mjs");
const { writeSettings } = await import(fs.existsSync(provision) ? provision : path.join(repo, "src/supervisor.mjs"));
writeSettings(store.loadConfig(name));
console.log("ok", path.join(bh, name, ".bot"));
