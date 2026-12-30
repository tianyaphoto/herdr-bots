import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const TARGET = "target.git";
const STAGING = "staging.git";
const MARKER = ".eng-git-root";
const MARKER_TEXT = "herdr-eng-git-v1\n";
const FILES = ["export.cjs", "regression.cjs"];
const SHA_RE = /^[0-9a-f]{40}$/;
const GIT_BIN = process.platform === "darwin" && fs.existsSync("/opt/homebrew/bin/git") ? "/opt/homebrew/bin/git" : "/usr/bin/git";
const GIT_PATH = "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin";
const GIT_TIMEOUT_MS = 10_000;

const fail = (message) => {
  throw new Error(message);
};

function validSha(value, label = "提交") {
  if (typeof value !== "string" || !SHA_RE.test(value)) fail(`${label}不是完整 SHA`);
  return value;
}

function safeEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
    PATH: GIT_PATH,
    LC_ALL: "C",
    ...extra,
  });
  return env;
}

function commandArgs(repo, args) {
  return [
    "--no-pager",
    "-c", "core.hooksPath=/dev/null",
    "-c", "protocol.allow=never",
    "-c", "core.fsmonitor=false",
    "-C", repo,
    ...args,
  ];
}

function git(repo, args, options = {}) {
  try {
    return execFileSync(GIT_BIN, commandArgs(repo, args), {
      env: safeEnv(options.env),
      encoding: options.encoding ?? "utf8",
      input: options.input,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      timeout: options.timeout ?? GIT_TIMEOUT_MS,
      stdio: options.stdio,
    });
  } catch (error) {
    const stderr = Buffer.isBuffer(error?.stderr) ? error.stderr.toString("utf8") : String(error?.stderr ?? "");
    const detail = stderr.trim() || String(error?.message ?? "git 操作失败");
    throw new Error(detail, { cause: error });
  }
}

function gitStatus(repo, args, options = {}) {
  const stdio = [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe", options.lockFd ?? "ignore"];
  const result = spawnSync(GIT_BIN, commandArgs(repo, args), {
    env: safeEnv(options.env),
    input: options.input,
    stdio,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    timeout: options.timeout ?? GIT_TIMEOUT_MS,
  });
  if (result.error) throw new Error(result.error.message, { cause: result.error });
  return {
    status: result.status,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? ""),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? ""),
  };
}

function absRoot(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) fail("root 必须是绝对路径");
  const resolved = path.resolve(root);
  let stat;
  try { stat = fs.lstatSync(resolved); } catch (error) { throw new Error("root 不存在", { cause: error }); }
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) fail("root 必须是当前用户私有目录");
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) fail("root 所有者不正确");
  return resolved;
}

function plainEntry(file, type, modeMask = 0) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { throw new Error(`缺少 ${path.basename(file)}`, { cause: error }); }
  if ((type === "dir" && !stat.isDirectory()) || (type === "file" && !stat.isFile()) || stat.isSymbolicLink()) {
    fail(`路径类型不安全：${path.basename(file)}`);
  }
  if (modeMask && (stat.mode & modeMask) !== 0) fail(`路径权限不安全：${path.basename(file)}`);
  if (type === "file" && stat.nlink !== 1) fail(`路径链接数不安全：${path.basename(file)}`);
  return stat;
}

function marker(root, initialize = false) {
  const file = path.join(root, MARKER);
  if (initialize) {
    try {
      if (fs.readdirSync(root).length !== 0) fail("root 必须为空目录");
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try { fs.writeFileSync(fd, MARKER_TEXT); } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error instanceof Error && /root 必须/.test(error.message)) throw error;
      throw new Error("无法建立工程根目录标记", { cause: error });
    }
    return;
  }
  plainEntry(file, "file", 0o077);
  if (fs.readFileSync(file, "utf8") !== MARKER_TEXT) fail("工程根目录标记无效");
}

function repoPath(root, name) {
  const repo = path.join(root, name);
  const rel = path.relative(root, repo);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel !== name) fail("仓库路径越界");
  return repo;
}

function validateRepo(root, name) {
  const repo = repoPath(root, name);
  plainEntry(repo, "dir", 0o077);
  for (const file of ["HEAD", "config"]) plainEntry(path.join(repo, file), "file");
  for (const dir of ["objects", "refs"]) plainEntry(path.join(repo, dir), "dir");
  for (const dir of ["objects/info", "objects/pack", "refs/heads", "refs/tags"]) {
    plainEntry(path.join(repo, dir), "dir");
  }
  const alternates = path.join(repo, "objects", "info", "alternates");
  if (fs.existsSync(alternates)) fail("禁止对象库外链");
  const bare = git(repo, ["rev-parse", "--is-bare-repository"]).trim();
  if (bare !== "true") fail("工程仓库必须是裸仓库");
  return repo;
}

function context(root) {
  const abs = absRoot(root);
  marker(abs);
  return { root: abs, target: validateRepo(abs, TARGET), staging: validateRepo(abs, STAGING) };
}

function validateFiles(files) {
  if (!files || typeof files !== "object" || Array.isArray(files)) fail("fixture 必须是对象");
  const keys = Object.keys(files).sort();
  if (keys.length !== FILES.length || keys.some((key, index) => key !== FILES.toSorted()[index])) {
    fail("fixture 只能包含 export.cjs 和 regression.cjs");
  }
  for (const file of FILES) if (typeof files[file] !== "string") fail(`${file} 必须是字符串`);
  return Object.fromEntries(FILES.map((file) => [file, files[file]]));
}

function identityEnv() {
  return {
    GIT_AUTHOR_NAME: "herdr-eng-git",
    GIT_AUTHOR_EMAIL: "eng-git@invalid",
    GIT_COMMITTER_NAME: "herdr-eng-git",
    GIT_COMMITTER_EMAIL: "eng-git@invalid",
  };
}

function hashBlob(repo, text) {
  const output = git(repo, ["hash-object", "-w", "--stdin"], { input: Buffer.from(text, "utf8") }).trim();
  return validSha(output, "对象");
}

function treeFromEntries(repo, entries) {
  const input = entries.map(({ mode, type, sha, name }) => `${mode} ${type} ${validSha(sha, "树对象")}\t${name}\n`).join("");
  const output = git(repo, ["mktree"], { input }).trim();
  return validSha(output, "树");
}

function commitTree(repo, tree, parents, message) {
  const args = ["commit-tree", validSha(tree, "树")];
  for (const parent of parents) args.push("-p", validSha(parent, "父提交"));
  args.push("-m", message);
  return validSha(git(repo, args, { env: identityEnv() }).trim(), "提交");
}

function updateRef(repo, ref, value, old) {
  if (!/^refs\/heads\/main$/.test(ref)) fail("只能更新固定 main 引用");
  const args = ["update-ref", ref, validSha(value, "提交")];
  if (old !== undefined) args.push(validSha(old, "旧提交"));
  git(repo, args);
}

function fixedRef(repo) {
  const actual = git(repo, ["rev-parse", "--verify", "refs/heads/main^{commit}"]).trim();
  return validSha(actual, "main");
}

function hasCommit(repo, sha) {
  const result = gitStatus(repo, ["cat-file", "-e", `${validSha(sha)}^{commit}`]);
  return result.status === 0;
}

function commitInfo(repo, sha) {
  const id = validSha(sha);
  const output = git(repo, ["cat-file", "-p", `${id}^{commit}`]);
  const tree = output.match(/^tree ([0-9a-f]{40})$/m)?.[1];
  const parents = [...output.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((match) => match[1]);
  if (!tree) fail("提交缺少树对象");
  return { tree, parents };
}

function snapshotIn(repo, sha) {
  const id = validSha(sha);
  const entries = git(repo, ["ls-tree", "-r", "-z", id]).split("\0").filter(Boolean).map((entry) => {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(entry);
    if (!match) fail("树对象格式无效");
    return { mode: match[1], type: match[2], sha: match[3], name: match[4] };
  });
  if (entries.length !== FILES.length || entries.some((entry, index) => entry.name !== FILES.toSorted()[index] || entry.mode !== "100644" || entry.type !== "blob")) {
    fail("提交包含未授权文件");
  }
  const output = {};
  for (const entry of entries) output[entry.name] = git(repo, ["cat-file", "blob", entry.sha]);
  return output;
}

function verifyCommit(repo, sha, files = true) {
  const id = validSha(sha);
  if (!hasCommit(repo, id)) fail("提交对象不存在");
  const info = commitInfo(repo, id);
  if (files) snapshotIn(repo, id);
  return info;
}

function findObjectRepo(contextValue, sha) {
  if (hasCommit(contextValue.staging, sha)) return contextValue.staging;
  if (hasCommit(contextValue.target, sha)) return contextValue.target;
  fail("提交对象不存在");
}

function isAncestor(repo, ancestor, descendant) {
  const result = gitStatus(repo, ["merge-base", "--is-ancestor", validSha(ancestor, "祖先"), validSha(descendant, "后代")]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  const detail = result.stderr.toString("utf8").trim();
  throw new Error(detail || "无法判断提交关系");
}

function fsck(repo, sha) {
  const result = gitStatus(repo, ["fsck", "--full", "--strict", "--no-reflogs", "--no-dangling", "--no-progress", validSha(sha)]);
  if (result.status !== 0) {
    const detail = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
    fail(detail || "对象完整性校验失败");
  }
}

function transfer(repoFrom, repoTo, sha) {
  const id = validSha(sha);
  const pack = gitStatus(repoFrom, ["pack-objects", "--stdout", "--revs", "--quiet"], { input: `${id}\n` });
  if (pack.status !== 0) fail(pack.stderr.toString("utf8").trim() || "无法导出对象");
  const unpack = gitStatus(repoTo, ["unpack-objects", "-r"], { input: pack.stdout });
  if (unpack.status !== 0) {
    const detail = unpack.stderr.toString("utf8").trim();
    if (!/already exists|exists/i.test(detail)) fail(detail || "无法导入对象");
  }
}

function ensureMerge(values) {
  if (!values || typeof values !== "object") fail("合入对象无效");
  const B = validSha(values.B, "B");
  const C = validSha(values.C, "C");
  const M = validSha(values.M, "M");
  if (B === C || B === M || C === M) fail("B、C、M 不能重复");
  return { B, C, M };
}

function verifyMerge(rootContext, values) {
  const ids = ensureMerge(values);
  const repo = rootContext.staging;
  const m = verifyCommit(repo, ids.M);
  verifyCommit(repo, ids.B);
  verifyCommit(repo, ids.C);
  if (m.parents.length !== 2 || m.parents[0] !== ids.B || m.parents[1] !== ids.C) fail("M 的父提交不匹配");
  if (!isAncestor(repo, ids.B, ids.M)) fail("M 不是 B 的快进后代");
  fsck(repo, ids.M);
}

function initBare(repo) {
  try {
    execFileSync(GIT_BIN, [
      "--no-pager",
      "-c", "core.hooksPath=/dev/null",
      "-c", "protocol.allow=never",
      "-c", "core.fsmonitor=false",
      "init", "--bare", "--quiet", "--template=/dev/null", "--object-format=sha1", repo,
    ], { env: safeEnv() });
  } catch (error) {
    const stderr = Buffer.isBuffer(error?.stderr) ? error.stderr.toString("utf8") : String(error?.stderr ?? "");
    throw new Error(stderr.trim() || "无法建立裸仓库", { cause: error });
  }
  fs.chmodSync(repo, 0o700);
}

export function initRepo(root, files) {
  const fixture = validateFiles(files);
  const abs = absRoot(root);
  if (fs.readdirSync(abs).length !== 0) fail("root 必须为空目录");
  const target = repoPath(abs, TARGET);
  const staging = repoPath(abs, STAGING);
  marker(abs, true);
  initBare(target);
  initBare(staging);
  const entries = FILES.map((name) => ({ mode: "100644", type: "blob", sha: hashBlob(staging, fixture[name]), name }));
  const tree = treeFromEntries(staging, entries);
  const initial = commitTree(staging, tree, [], "initial fixture");
  updateRef(staging, "refs/heads/main", initial);
  git(staging, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  transfer(staging, target, initial);
  updateRef(target, "refs/heads/main", initial);
  git(target, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  return initial;
}

export function head(root) {
  const ctx = context(root);
  const sha = fixedRef(ctx.target);
  verifyCommit(ctx.target, sha);
  return sha;
}

export function prepare(root, start, source) {
  const ctx = context(root);
  const base = validSha(start, "start");
  if (typeof source !== "string") fail("source 必须是字符串");
  const B = head(ctx.root);
  verifyCommit(ctx.target, base);
  if (!isAncestor(ctx.target, base, B)) fail("start 不是当前 main 的祖先");
  transfer(ctx.target, ctx.staging, base);
  if (B !== base) transfer(ctx.target, ctx.staging, B);
  const startEntries = git(ctx.staging, ["ls-tree", "-z", base]).split("\0").filter(Boolean).map((entry) => {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(entry);
    if (!match) fail("起始树对象格式无效");
    return { mode: match[1], type: match[2], sha: match[3], name: match[4] };
  });
  if (startEntries.length !== FILES.length || startEntries.some((entry) => entry.mode !== "100644" || entry.type !== "blob" || !FILES.includes(entry.name))) {
    fail("起始提交包含未授权文件");
  }
  const blob = hashBlob(ctx.staging, source);
  const tree = treeFromEntries(ctx.staging, startEntries.map((entry) => entry.name === "export.cjs" ? { ...entry, sha: blob } : entry));
  const C = commitTree(ctx.staging, tree, [base], "candidate");
  const merged = gitStatus(ctx.staging, ["merge-tree", "--write-tree", B, C]);
  if (merged.status !== 0) {
    const detail = merged.stderr.toString("utf8").trim() || merged.stdout.toString("utf8").trim();
    fail(detail || "候选与当前基线冲突");
  }
  const MTree = merged.stdout.toString("utf8").trim().split(/\s+/)[0];
  validSha(MTree, "合并树");
  const M = commitTree(ctx.staging, MTree, [B, C], "merge candidate");
  verifyMerge(ctx, { B, C, M });
  return { B, C, M };
}

export function snapshot(root, sha) {
  const ctx = context(root);
  const id = validSha(sha);
  const repo = findObjectRepo(ctx, id);
  verifyCommit(repo, id);
  return snapshotIn(repo, id);
}

export function land(root, values, lockFd, beforeUpdate) {
  const ctx = context(root);
  if (lockFd !== undefined && (!Number.isInteger(lockFd) || lockFd < 0)) fail("lockFd 无效");
  if (lockFd !== undefined && typeof beforeUpdate !== "function") fail("传入 lockFd 时必须提供 beforeUpdate 回调");
  if (beforeUpdate !== undefined && typeof beforeUpdate !== "function") fail("beforeUpdate 必须是函数");
  const ids = ensureMerge(values);
  const current = head(ctx.root);
  if (current !== ids.B) fail("main 基线已变化");
  verifyMerge(ctx, ids);
  transfer(ctx.staging, ctx.target, ids.M);
  verifyCommit(ctx.target, ids.M);
  if (beforeUpdate) beforeUpdate();
  const update = gitStatus(ctx.target, ["update-ref", "refs/heads/main", ids.M, ids.B], { lockFd });
  if (update.status !== 0) {
    const detail = update.stderr.toString("utf8").trim() || update.stdout.toString("utf8").trim();
    fail(detail || "main 条件更新失败");
  }
  if (fixedRef(ctx.target) !== ids.M) fail("main 更新结果无法确认");
  return ids.M;
}

export function relation(root, values) {
  try {
    const ctx = context(root);
    const ids = ensureMerge(values);
    const current = head(ctx.root);
    const repo = findObjectRepo(ctx, ids.M);
    const m = verifyCommit(repo, ids.M);
    if (m.parents.length !== 2 || m.parents[0] !== ids.B || m.parents[1] !== ids.C) return "unknown";
    if (hasCommit(ctx.target, ids.M) && isAncestor(ctx.target, ids.M, current)) return "landed";
    if (current === ids.B) return "ready";
    if (isAncestor(ctx.target, ids.B, current)) return "advanced";
    return "unknown";
  } catch {
    return "unknown";
  }
}
