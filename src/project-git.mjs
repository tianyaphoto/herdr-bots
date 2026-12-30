// 源仓库只读取提交对象。暂存、worktree、队列和补丁都属于 Bot 私有目录。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";

const gitBin = fs.existsSync("/opt/homebrew/bin/git") ? "/opt/homebrew/bin/git" : "/usr/bin/git";
const max = 256 * 1024;
function git(dir, ...args) {
  const value = execFileSync(gitBin, ["--no-replace-objects", "-C", dir, "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "-c", "user.name=Herdr Preview",
    "-c", "user.email=preview@example.invalid", ...args], {
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    timeout: 10000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  if (!isUtf8(value) || value.includes(0)) throw new Error("仅支持 UTF-8 文本");
  return value.toString();
}

export function origin(repo) {
  const top = fs.realpathSync(git(repo, "rev-parse", "--show-toplevel").trim());
  if (top !== repo) throw new Error("请提供 Git 仓库根目录");
  return {
    common: fs.realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()),
    base: git(repo, "rev-parse", "--verify", "HEAD^{commit}").trim(),
  };
}

export function allowedFile(name) {
  if (typeof name !== "string" || name.length > 160 ||
      !/^(?:[a-z0-9_-]+\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:[cm]?[jt]sx?|py|go|rs|swift|java|gd|css|html|md|txt)$/i.test(name) ||
      /(?:^|\/)(?:claude\.md|agents\.md|node_modules|credentials?|passwords?|secrets?|tokens?|private[-_]?key)(?:[./_-]|$)/i.test(name) ||
      name.toLowerCase() === "brief.md") throw new Error("不允许的项目文件名");
}

export function readFiles(dir, rev, files) {
  const result = {};
  for (const name of files) {
    allowedFile(name);
    const entry = git(dir, "ls-tree", rev, "--", name).trim();
    if (!entry.startsWith("100644 blob ") || entry.split("\t")[1] !== name) throw new Error("未跟踪文件、链接或非普通文件 " + name);
    const spec = rev + ":" + name;
    if (Number(git(dir, "cat-file", "-s", spec)) > max) throw new Error("文件超过 256 KiB");
    result[name] = git(dir, "cat-file", "blob", spec);
  }
  return result;
}

export function writeFiles(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    allowedFile(name);
    const out = path.join(dir, name);
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    fs.writeFileSync(out, text, { mode: 0o600 });
  }
}

export function makeQueue(root, files) {
  const repo = path.join(root, "queue");
  fs.mkdirSync(repo, { mode: 0o700 });
  git(repo, "init", "-q", "--template=", "-b", "preview");
  writeFiles(repo, files);
  git(repo, "add", "--", ...Object.keys(files));
  git(repo, "commit", "-qm", "Read-only source snapshot");
  return git(repo, "rev-parse", "HEAD").trim();
}

/** 在临时 worktree 里把 files 写到 parent 上并暂存，交给 use(tree)。 */
function staged(root, parent, files, use) {
  const repo = path.join(root, "queue");
  const tree = path.join(root, "tree-" + randomUUID());
  git(repo, "worktree", "add", "-q", "--detach", tree, parent);
  try {
    writeFiles(tree, files);
    git(tree, "add", "--", ...Object.keys(files));
    return use(tree, (message) => {
      git(tree, "commit", "-q", "--allow-empty", "-m", message);
      const commit = git(tree, "rev-parse", "HEAD").trim();
      git(repo, "update-ref", "refs/candidates/" + commit, commit);
      return commit;
    });
  } finally {
    // 只移除刚刚创建且不向 Worker 暴露的临时 worktree。
    git(repo, "worktree", "remove", "--force", tree);
  }
}

export function candidate(root, parent, issue, changes) {
  return staged(root, parent, changes, (tree, commit) => {
    const diff = git(tree, "diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv");
    if (!diff) throw new Error("没有代码变更");
    const stat = git(tree, "diff", "--cached", "--numstat").trim().split("\n")
      .map((line) => line.split("\t")).map(([add, del, name]) => `${name} +${add} -${del}`);
    return { diff, stat, warnings: whitespace(tree), commit: commit("Issue #" + issue) };
  });
}

/** 源仓库前移、计划里的文件没被别人改时，把新 HEAD 的内容记成队列里的一个提交，之后的累计补丁以它为起点。 */
export const snapshot = (root, parent, files) => staged(root, parent, files, (tree, commit) => commit("Source snapshot"));

/** 行尾空格、CRLF、文末空行、像冲突标记的行：只提醒。Markdown 和 Windows 换行的文件里它们是正常内容。 */
function whitespace(tree) {
  try {
    git(tree, "diff", "--cached", "--check");
    return [];
  } catch (error) {
    if (error.status !== 2 || !error.stdout) throw error; // 2 = 有提醒；别的是 git 自己出错
    return error.stdout.toString().split("\n").filter((line) => line && !/^[+\- ]/.test(line));
  }
}

/** 某个提交里这些文件的内容编号（按 SHA-1 算，SHA-256 仓库也能和队列比）。不是普通文件就报错。 */
export function blobs(dir, rev, names) {
  const listed = new Map(git(dir, "ls-tree", rev, "--", ...names).split("\n").filter(Boolean).map((entry) => {
    const [meta, name] = entry.split("\t");
    return [name, meta];
  }));
  return Object.fromEntries(names.map((name) => {
    const [, id] = /^100644 blob ([0-9a-f]+)$/.exec(listed.get(name)) ?? [];
    if (!id) throw new Error("不再是普通的已跟踪文件 " + name);
    if (id.length === 40) return [name, id];
    const data = Buffer.from(git(dir, "cat-file", "blob", id));
    return [name, createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex")];
  }));
}

export function descends(dir, base, rev) {
  try {
    git(dir, "merge-base", "--is-ancestor", base, rev);
    return true;
  } catch {
    return false; // 不是后代，或浅克隆里查不到：都按“换了历史”处理
  }
}

export function patch(root, from, to) {
  return git(path.join(root, "queue"), "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", from, to);
}

export function readWorkspace(dir, names) {
  const found = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  for (const entry of found) {
    const name = path.relative(dir, path.join(entry.parentPath, entry.name));
    if (entry.isSymbolicLink() || (entry.isDirectory() ? !names.some(n => n.startsWith(name + "/")) :
      !entry.isFile() || (!names.includes(name) && name !== "brief.md"))) throw new Error("工作区有未授权路径");
  }
  return Object.fromEntries(names.map((name) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max || fs.realpathSync(file) !== file) throw new Error("非法工作区文件");
    const data = fs.readFileSync(file);
    if (!isUtf8(data) || data.includes(0)) throw new Error("工作区只支持 UTF-8 文本");
    return [name, data.toString()];
  }));
}
