// 装框架（launchd 保活 + 左栏插件）和建 bot（从模板复制、建 bot 向导）。
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import * as hc from "./hc.mjs";
import * as store from "./store.mjs";
import { BOTS_HOME, REPO, HOME, CLI, NODE, CLAUDE, BOT_RE, SUPERVISOR_FILE, ENSURE_SCRIPT, HC, botDir } from "./paths.mjs";
import { writeSettings } from "./provision.mjs";
import { fail } from "./fail.mjs";

function copyTemplate(src, dst, vars) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyTemplate(s, d, vars);
    } else if (!fs.existsSync(d)) {
      let text = fs.readFileSync(s, "utf8");
      for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{{${k}}}`, v);
      fs.writeFileSync(d, text);
    }
  }
}

// 插件和别的程序找命令行用：launchd 和插件都不在登录 shell 的 PATH 里。
const writeCliJson = () => store.writeJson(path.join(BOTS_HOME, ".cli.json"), { cli: [NODE, CLI] });

// 模板：仓库自带的 templates/<名>，或你自己的 ~/bots/.templates/<名>（放私人模板，不进仓库）。
// 只接受纯名字，不接受路径：免得用 ../ 拿一个 bot 自己写的目录当模板。
function findTemplate(template) {
  if (!/^[a-z0-9-]+$/.test(template) || template === "common" || template === "common-en") fail(`模板名不合格：${template}`);
  for (const root of [path.join(BOTS_HOME, ".templates"), path.join(REPO, "templates")]) {
    const d = path.join(root, template);
    if (fs.existsSync(path.join(d, "bot.json"))) return d;
  }
  fail(`没有这个模板：${template}（找过 ${path.join(BOTS_HOME, ".templates")}/ 和 ${path.join(REPO, "templates")}/）`);
}

export function newBot(name, template = "example") {
  writeCliJson();
  if (!BOT_RE.test(name) || name === "bot") fail("bot 名字只能是小写字母开头、字母和数字，最多 20 个字符，不能叫 bot（worker 名是 <bot>-<任务>，带 - 会和别的 bot 撞）");
  const tplDir = findTemplate(template);
  const dir = botDir(name);
  const vars = { NAME: name, CLI, REPO, BOT_DIR: dir, HOME };
  const lang = store.readJson(path.join(tplDir, "bot.json"), {})?.lang;
  copyTemplate(path.join(REPO, "templates", lang === "en" ? "common-en" : "common"), dir, vars); // 起步文件和协议按 bot 的语言
  copyTemplate(tplDir, dir, vars);
  for (const d of ["inbox/done", "outbox", "approvals", "runs", "memory", ".bot"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  writeSettings(store.loadConfig(name));
  console.log(`建好了：${dir}\n下一步：bot start ${name}（或先看看 ${dir}/bot.json）`);
}

// 建 bot 向导：在当前终端起一个 Claude Code 会话，按 docs/creating-bots.md 问清楚、写好模板、建好、启动、确认在干活。
export function createBot(name, desc) {
  if (name && !BOT_RE.test(name)) fail(`名字只能用小写字母开头、小写字母和数字，最多 20 个字符：${name}`, 2);
  if (name && fs.existsSync(botDir(name))) fail(`已经有叫 ${name} 的 bot 了：${botDir(name)}`, 2);
  const guide = path.join(REPO, "docs", "creating-bots.md");
  const prompt = [
    `You are the herdr-bots bot-creation wizard. Read ${guide} in full first and follow it step by step. Talk to the user in the language they use.`,
    `The bots home folder (BOTS_HOME) is ${BOTS_HOME}: write the template to ${path.join(BOTS_HOME, ".templates")}/<name>/ and the bot will live in ${BOTS_HOME}/<name>/.`,
    name ? `The user wants the bot to be called: ${name}.` : "",
    desc ? `What the user wants the bot to do: ${desc}` : "The user hasn't said what the bot should do yet; start by asking.",
  ].filter(Boolean).join("\n");
  fs.mkdirSync(BOTS_HOME, { recursive: true });
  // 在用户当前目录起（多半已被 Claude Code 信任过，不会弹“信任这个文件夹”）；模板和 bot 用绝对路径写进 BOTS_HOME。
  const r = spawnSync(CLAUDE, ["--permission-mode", "bypassPermissions", "--add-dir", REPO, "--add-dir", BOTS_HOME, "-n", "bot create", prompt], { stdio: "inherit", cwd: process.cwd(), env: { ...process.env, BOTS_HOME } });
  process.exitCode = r.status ?? 1;
}

// ---- 安装：launchd 每 5 分钟 + 登录时检查一次守护进程心跳，停了就在 hc 里重新拉起 ----

const PLIST = path.join(HOME, "Library/LaunchAgents/com.herdr-bots.supervisor.plist");
const MOD_LINK = path.join(HOME, ".config/herdr-app/mods/bots");

export function install() {
  fs.mkdirSync(BOTS_HOME, { recursive: true });
  writeCliJson();
  // launchd 读不了 ~/Documents（macOS 隐私权限），所以它只碰 ~/bots 和 hc；node 脚本由 hc 的内核去跑。
  fs.writeFileSync(
    ENSURE_SCRIPT,
    `#!/bin/zsh
# 由 bot install 生成。launchd 每 5 分钟跑一次：守护进程心跳超过 3 分钟没更新，就在 hc 里重启它。
HB=${SUPERVISOR_FILE}
HC=${HC}
if [[ -f $HB ]] && (( $(date +%s) - $(stat -f %m "$HB") < 180 )); then exit 0; fi
$HC kill bots-supervisor >/dev/null 2>&1
$HC rm bots-supervisor >/dev/null 2>&1
$HC run --bg --no-parent --name bots-supervisor --cwd ${BOTS_HOME} -- ${NODE} ${CLI} supervise >/dev/null && echo "$(date) restarted supervisor"
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    PLIST,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.herdr-bots.supervisor</string>
  <key>ProgramArguments</key><array><string>/bin/zsh</string><string>${ENSURE_SCRIPT}</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>${BOTS_HOME}/.ensure.log</string>
  <key>StandardErrorPath</key><string>${BOTS_HOME}/.ensure.log</string>
</dict>
</plist>
`,
  );
  const uid = process.getuid();
  try {
    execFileSync("launchctl", ["bootout", `gui/${uid}/com.herdr-bots.supervisor`], { stdio: "ignore" });
  } catch {}
  execFileSync("launchctl", ["bootstrap", `gui/${uid}`, PLIST]);
  if (!fs.existsSync(MOD_LINK)) fs.symlinkSync(path.join(REPO, "mod", "bots"), MOD_LINK);
  console.log(`装好了：\n  launchd ${PLIST}（每 5 分钟检查守护进程）\n  左栏插件 ${MOD_LINK} → ${path.join(REPO, "mod", "bots")}`);
}

export function uninstall() {
  try {
    execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/com.herdr-bots.supervisor`], { stdio: "ignore" });
  } catch {}
  fs.rmSync(PLIST, { force: true });
  hc.killAndRemove("bots-supervisor");
  if (fs.lstatSync(MOD_LINK, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(MOD_LINK);
  console.log("卸掉了 launchd 守护、守护进程和左栏插件。bot 的 brain 还在跑的话用 bot stop <bot> 停。");
}
