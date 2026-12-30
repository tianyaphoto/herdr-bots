// macOS 没有 flock 命令。锁由内核随最后一个持有该描述符的进程退出而释放。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { BOTS_HOME, BOT_RE, internal } from "./paths.mjs";

const WAIT_SECONDS = 60;
// 依次拿 N 把锁，描述符从 3 开始排，带给后面的程序。先自己的、后全局的，顺序固定，不会互相等死。
const locked = `
  my $n = shift @ARGV;
  $^F = 2 + $n;
  my @locks;
  alarm ${WAIT_SECONDS};
  for my $fd (3 .. 2 + $n) {
    open(my $lock, ">>", shift @ARGV) or die "open lock: $!";
    fileno($lock) == $fd or die "lock descriptor";
    flock($lock, LOCK_EX) or die "flock: $!";
    push @locks, $lock;
  }
  alarm 0;
  exec { $ARGV[0] } @ARGV or die "exec: $!";
`;

function projectPaths(bot, args) {
  const home = fs.realpathSync(BOTS_HOME);
  const dir = path.join(home, bot);
  for (const sub of ["", ".bot", ".bot/projects", "runs", "approvals", "inbox"]) {
    const target = path.join(dir, sub);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("工程输出目录不允许链接");
  }
  for (const file of [path.join(home, ".project.lock"), path.join(dir, ".bot", "project.lock")]) {
    const lock = fs.lstatSync(file, { throwIfNoEntry: false });
    if (lock && (!lock.isFile() || lock.nlink !== 1)) throw new Error("项目锁不允许重定向");
  }
  if (args[0] !== "plan") return;
  const input = args[1];
  const stat = input && fs.lstatSync(input);
  if (!stat?.isFile() || stat.size > 65536) throw new Error("需要 64 KiB 内的计划文件");
  const { repo } = JSON.parse(fs.readFileSync(input, "utf8"));
  if (typeof repo !== "string" || !path.isAbsolute(repo)) throw new Error("需要绝对仓库路径");
  const source = fs.realpathSync(repo);
  const within = (child, parent) => child === parent || child.startsWith(parent + path.sep);
  if (within(home, source) || within(dir, source) || within(source, dir)) throw new Error("源仓库与 Bot 工作目录重叠");
}

export function engineering(bot, args, project = false) {
  if (!BOT_RE.test(bot)) throw new Error("无效的 bot 名字");
  if (project) projectPaths(bot, args);
  const parent = internal(bot);
  if (args[0] === (project ? "plan" : "init")) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(parent)) throw new Error("工程试点未开启");
  // 每个 bot 一把锁：一个 bot 在长时间验收，不耽误别的 bot。只有登记要和别的 bot 抢仓库，再加一把全局的
  const files = [path.join(parent, project ? "project.lock" : "engineering.lock")];
  if (project && args[0] === "plan") files.push(path.join(BOTS_HOME, ".project.lock"));
  const program = [process.execPath, fileURLToPath(new URL(project ? "./project.mjs" : "./engineering.mjs", import.meta.url)), bot, ...args];
  const readOnly = project && (args[0] ?? "status") === "status"; // 只读一份整份替换的状态文件，不用排队
  const [bin, argv] = readOnly ? [program[0], program.slice(1)] : ["/usr/bin/perl", ["-MFcntl=:flock", "-e", locked, String(files.length), ...files, ...program]];
  const result = spawnSync(bin, argv, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: {
    BOTS_HOME, PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: process.env.HOME,
    HC_TERMINAL_ID: process.env.HC_TERMINAL_ID, HC_BIN: process.env.HC_BIN, CLAUDE_BIN: process.env.CLAUDE_BIN,
  } });
  if (result.error) throw result.error;
  if (result.signal === "SIGALRM") throw new Error(`${bot} 正在处理另一条工程命令（多半是验收），等了 ${WAIT_SECONDS} 秒还没轮到。这条没有执行，过一会儿再试`);
  if (result.status !== 0) throw new Error(result.stderr.trim() || "工程任务中断，请检查状态");
  // startWorker 也会打印派工通知，工程命令只返回最后一行状态。
  return result.stdout.trim().split("\n").at(-1);
}
