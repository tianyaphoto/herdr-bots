// macOS 没有 flock 命令。锁由内核随最后一个持有该描述符的进程退出而释放。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { BOTS_HOME, BOT_RE, internal } from "./paths.mjs";

const locked = `
  $^F = 3;
  open(my $lock, ">>", shift @ARGV) or die "open lock: $!";
  fileno($lock) == 3 or die "lock descriptor";
  alarm 60;
  flock($lock, LOCK_EX) or die "flock: $!";
  alarm 0;
  exec { $ARGV[0] } @ARGV or die "exec: $!";
`;

export function engineering(bot, args) {
  if (!BOT_RE.test(bot)) throw new Error("无效的 bot 名字");
  const parent = internal(bot);
  if (args[0] === "init") fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(parent)) throw new Error("工程试点未开启");
  const result = spawnSync("/usr/bin/perl", ["-MFcntl=:flock", "-e", locked,
    path.join(parent, "engineering.lock"), process.execPath, fileURLToPath(new URL("./engineering.mjs", import.meta.url)),
    bot, ...args], { encoding: "utf8", env: {
    BOTS_HOME, PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: process.env.HOME,
    HC_TERMINAL_ID: process.env.HC_TERMINAL_ID, HC_BIN: process.env.HC_BIN, CLAUDE_BIN: process.env.CLAUDE_BIN,
  } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "工程任务中断，请检查状态");
  // startWorker 也会打印派工通知，工程命令只返回最后一行状态。
  return result.stdout.trim().split("\n").at(-1);
}
