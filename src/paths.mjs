// 所有路径从这里取。BOTS_HOME 可以用环境变量换（测试用临时目录）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOME = os.homedir();
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BOTS_HOME = process.env.BOTS_HOME || path.join(HOME, "bots");
export const CLI = path.join(REPO, "bin", "bot");
export const NODE = process.execPath;
/**
 * 找 claude 的绝对路径，按顺序取第一个存在的。
 * hc 内核的 PATH 跟登录 shell 不一样，排前面的 /opt/homebrew/bin/claude 是旧的 2.1.80，不向 hc 报状态：
 * 会话状态一直是空的，守护进程就看不出 worker 闲了，收不掉。以前只找“跟当前 node 装在一起的”，
 * 可 `bot` 命令被 Homebrew 的 node 跑起来时（#!/usr/bin/env node），那旁边没有 claude，就退回了旧版。
 * 所以再找几个固定的安装位置，都没有才退回 PATH 里的 claude。CLAUDE_BIN 可以直接指定。
 */
export function findClaude({ env = process.env, home = HOME, execPath = process.execPath, exists = fs.existsSync, readdir = fs.readdirSync } = {}) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const fixed = [
    path.join(home, ".local", "bin", "claude"), // 官方原生安装（会自动更新）
    path.join(home, ".claude", "local", "claude"), // 旧的本地安装
    path.join(path.dirname(execPath), "claude"), // 跟当前 node 装在一起的（npm -g）
  ].find((p) => exists(p));
  if (fixed) return fixed;
  // nvm 装的：版本号按数字从新到旧（v22.22.0 排在 v22.9.1 前面）。护栏每次工具调用都加载这个文件，所以前面找到了就不读目录
  const nvm = path.join(env.NVM_DIR || path.join(home, ".nvm"), "versions", "node");
  try {
    const versions = readdir(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return versions.map((v) => path.join(nvm, v, "bin", "claude")).find((p) => exists(p)) ?? "claude";
  } catch {
    return "claude";
  }
}
export const CLAUDE = findClaude();
const installed = (tool) => [path.join(HOME, ".local", "bin", tool), path.join("/opt/homebrew/bin", tool)].find((p) => fs.existsSync(p));
export const HC = process.env.HC_BIN || installed("hc") || "hc";
export const HERDR_APP = installed("herdr-app") || "herdr-app";

export const botDir = (name) => path.join(BOTS_HOME, name);
export const internal = (name, ...rest) => path.join(botDir(name), ".bot", ...rest);
export const SUPERVISOR_FILE = path.join(BOTS_HOME, ".supervisor.json");
export const ENSURE_SCRIPT = path.join(BOTS_HOME, ".ensure-supervisor.sh");
// 手机网页（bot serve）的设置：{ enabled, host, port, token }。带令牌，受限模式的 bot 不许读
export const SERVE_FILE = path.join(BOTS_HOME, ".serve.json");
export const SERVE_TERMINAL = "bots-serve";
export const SNOOZE_FILE = path.join(BOTS_HOME, ".serve-snooze.json"); // 手机网页上“推迟”的待批：{ "<bot>/<id>": 到期时间 }
// 框架维护的协议：第一份由人设 @ 导入、每次调用都读；其余是遇到才读的细则。大脑都改不了
export const PROTOCOL_FILES = ["PROTOCOL.md", "PROTOCOL-more.md"];
// workers.mcp / brain.mcp 抄出来的 MCP 定义（带密钥）
export const mcpFile = (name, role) => internal(name, `${role}-mcp.json`);

// 终端名只能是 a-z 0-9 - _，1–32 个字符（hc 的限制）。
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// bot 名只用字母数字（不带 -），且不能叫 bot：这样 "<bot>-" 前缀只属于这一个 bot 的 worker，不会和别的 bot 或 brain（bot-<名>）撞。
export const BOT_RE = /^[a-z][a-z0-9]{0,19}$/;
export const isWorkerOf = (bot, name) => Boolean(name?.startsWith(`${bot}-`)) && !name.startsWith("bot-");
export const brainName = (bot) => `bot-${bot}`;
export const workerName = (bot, task) => `${bot}-${task}`;
export const taskOf = (bot, worker) => worker.slice(bot.length + 1);

export const expandHome = (p) => (p.startsWith("~/") ? path.join(HOME, p.slice(2)) : p);
