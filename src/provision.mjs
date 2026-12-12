// 大脑启动前要写进 bot 家目录的东西：协议（PROTOCOL.md，带同事名册）、权限文件、MCP 配置、技能链接。
import fs from "node:fs";
import path from "node:path";
import { HOME, REPO, CLI, botDir, internal, PROTOCOL_FILES } from "./paths.mjs";
import * as store from "./store.mjs";
import { brainSettings, workerSettings, writeMcpConfig, isOpen, isFull, workDir, startsAway, messageBlocked } from "./settings.mjs";
import { tr } from "./i18n.mjs";

function ensureSkills(cfg) {
  const dir = path.join(botDir(cfg.name), ".claude", "skills");
  fs.mkdirSync(dir, { recursive: true });
  if (isOpen(cfg)) {
    // open 模式加载用户设置，~/.claude/skills 本来就全在；去掉以前链进来的，免得同名技能出现两份
    for (const s of fs.readdirSync(dir)) {
      const dst = path.join(dir, s);
      try {
        if (fs.lstatSync(dst).isSymbolicLink() && fs.readlinkSync(dst) === path.join(HOME, ".claude", "skills", s)) fs.unlinkSync(dst);
      } catch {}
    }
    return;
  }
  for (const s of cfg.skills ?? []) {
    const src = path.join(HOME, ".claude", "skills", s);
    const dst = path.join(dir, s);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst);
  }
}

// PROTOCOL.md 归框架管：每次写设置（大脑启动）时从 templates/common 刷新，框架改了协议，已有的 bot 也跟着更新。
// 协议分两份：PROTOCOL.md 由人设 @ 导入、每次调用都重读，只放每轮用得上的；PROTOCOL-more.md 是遇到才读的细则（交接拆分、待批格式、复盘……）。
// away：这个 bot 不在家目录启动时的启动目录。协议里的相对路径都是相对家目录写的，开头加一段说明。
// 同事名册：这个 bot 现在能发消息的其他 bot（停用的不列，messageBlocked 也排除了自己），每个一行“名字 + 头像 + 职责”。
// 职责取 bot.json 的 role，没写就用 title。启动时写进 PROTOCOL.md，大脑也能随时 bot peers 查最新的。
export function roster(me) {
  const lines = store
    .listBots()
    .map(store.tryLoadConfig)
    .filter((cfg) => cfg && cfg.enabled !== false && !messageBlocked(me, cfg))
    .map((cfg) => ["-", `\`${cfg.name}\``, cfg.avatar, cfg.role || cfg.title].filter(Boolean).join(" "));
  return lines.length ? lines.join("\n") : tr(me.lang).rosterEmpty;
}

export function renderProtocol(name, lang, away = null, cfg = store.withDefaults(name, { lang }), file = PROTOCOL_FILES[0]) {
  // 名册要扫一遍所有 bot，模板里有 {{ROSTER}} 才算
  const vars = { NAME: name, CLI, REPO, BOT_DIR: botDir(name), HOME, ROSTER: () => roster(cfg), OUTWARD_RULE: tr(lang).outwardRule(cfg.workers.allowOutward, isFull(cfg)), AUTONOMY: tr(lang).autonomyRule(isFull(cfg)) };
  let text = fs.readFileSync(path.join(REPO, "templates", lang === "en" ? "common-en" : "common", file), "utf8");
  if (away && file === PROTOCOL_FILES[0]) text = text.replace("\n", `\n\n${tr(lang).awayNote(away)}\n`);
  for (const [k, v] of Object.entries(vars)) if (text.includes(`{{${k}}}`)) text = text.replaceAll(`{{${k}}}`, typeof v === "function" ? v() : v);
  return text;
}

export function writeSettings(cfg) {
  for (const f of PROTOCOL_FILES) store.writeText(path.join(botDir(cfg.name), f), renderProtocol(cfg.name, cfg.lang, startsAway(cfg) ? workDir(cfg) : null, cfg, f));
  store.writeJson(internal(cfg.name, "brain-settings.json"), brainSettings(cfg));
  store.writeJson(internal(cfg.name, "worker-settings.json"), workerSettings(cfg));
  writeMcpConfig(cfg, "brain");
  ensureSkills(cfg);
}
