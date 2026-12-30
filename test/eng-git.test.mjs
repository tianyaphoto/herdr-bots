import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { initRepo, head, prepare, snapshot, land, relation } from "../src/eng-git.mjs";

const fixture = { "export.cjs": "module.exports = 1;\n", "regression.cjs": "module.exports = 2;\n" };

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-eng-git-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(root, ...args) {
  return execFileSync("git", ["-C", path.join(root, "target.git"), ...args], { encoding: "utf8" }).trim();
}

function gitInput(root, input, ...args) {
  return execFileSync("git", ["-C", path.join(root, "target.git"), ...args], { input, encoding: "utf8" }).trim();
}

test("初始化、候选合并、快进合入及关系判定", (t) => {
  const root = makeRoot(t);
  const initial = initRepo(root, fixture);
  assert.match(initial, /^[0-9a-f]{40}$/);
  assert.equal(head(root), initial);
  assert.deepEqual(snapshot(root, initial), fixture);

  const result = prepare(root, initial, "module.exports = 3;\n");
  assert.deepEqual(Object.keys(result).sort(), ["B", "C", "M"]);
  assert.equal(result.B, initial);
  assert.notEqual(result.C, initial);
  assert.notEqual(result.M, result.C);
  assert.deepEqual(snapshot(root, result.M), { ...fixture, "export.cjs": "module.exports = 3;\n" });
  assert.equal(relation(root, result), "ready");

  land(root, result);
  assert.equal(head(root), result.M);
  assert.equal(relation(root, result), "landed");
});

test("基线前移会合并到新 B，冲突则拒绝且不改变 main", (t) => {
  const root = makeRoot(t);
  const initial = initRepo(root, fixture);
  const candidate = prepare(root, initial, "module.exports = 3;\n");

  const regression = gitInput(root, "module.exports = 4;\n", "hash-object", "-w", "--stdin");
  const tree = git(root, "rev-parse", `${initial}^{tree}`);
  const lines = git(root, "ls-tree", tree).split("\n").filter(Boolean).map((line) => {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(line);
    assert.ok(match);
    const [, mode, type, sha, name] = match;
    return `${mode} ${type} ${name === "regression.cjs" ? regression : sha}\t${name}`;
  }).join("\n") + "\n";
  const changedTree = execFileSync("git", ["-C", path.join(root, "target.git"), "mktree"], { input: lines, encoding: "utf8" }).trim();
  const changed = execFileSync("git", ["-C", path.join(root, "target.git"), "commit-tree", changedTree, "-p", initial, "-m", "baseline"], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
  git(root, "update-ref", "refs/heads/main", changed, initial);

  const merged = prepare(root, initial, "module.exports = 3;\n");
  assert.equal(merged.B, changed);
  assert.equal(snapshot(root, merged.M)["regression.cjs"], "module.exports = 4;\n");
  assert.equal(relation(root, candidate), "advanced");

  const exportBlob = gitInput(root, "module.exports = 8;\n", "hash-object", "-w", "--stdin");
  const exportTreeLines = git(root, "ls-tree", changed).split("\n").filter(Boolean).map((line) => {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(line);
    assert.ok(match);
    const [, mode, type, sha, name] = match;
    return `${mode} ${type} ${name === "export.cjs" ? exportBlob : sha}\t${name}`;
  }).join("\n") + "\n";
  const exportTree = execFileSync("git", ["-C", path.join(root, "target.git"), "mktree"], { input: exportTreeLines, encoding: "utf8" }).trim();
  const changedExport = execFileSync("git", ["-C", path.join(root, "target.git"), "commit-tree", exportTree, "-p", changed, "-m", "conflicting baseline"], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
  git(root, "update-ref", "refs/heads/main", changedExport, changed);
  assert.throws(() => prepare(root, initial, "module.exports = 9;\n"), /conflict|冲突|CONFLICT/i);
  assert.equal(head(root), changedExport);
});

test("配置污染、越界路径和无效对象均被拒绝", (t) => {
  const root = makeRoot(t);
  const initial = initRepo(root, fixture);
  fs.writeFileSync(path.join(root, "target.git", "config"), "[core]\n\thooksPath = /definitely/not-a-hook\n");
  assert.equal(head(root), initial);
  assert.deepEqual(snapshot(root, initial), fixture);
  assert.doesNotThrow(() => prepare(root, initial, "x"));
  assert.throws(() => snapshot(root, "../HEAD"), /sha|对象|提交|invalid/i);
  assert.throws(() => land(root, { B: initial, C: initial, M: "0".repeat(40) }), /对象|提交|父|完整|候选|重复/i);

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-eng-git-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(root, path.join(outside, "link"));
  assert.throws(() => head(path.join(outside, "link")), /path|路径|私有|链接|root/i);
});

test("fixture 键和值必须固定", (t) => {
  const root = makeRoot(t);
  assert.throws(() => initRepo(root, { ...fixture, extra: "no" }), /fixture|文件|键/i);
  assert.throws(() => initRepo(root, { ...fixture, "export.cjs": 1 }), /string|字符串|文件/i);
  assert.throws(() => initRepo("relative", fixture), /absolute|绝对|路径/i);
});

test("land 在最终 update-ref 前调用 beforeUpdate，回调失败不写 main", (t) => {
  const root = makeRoot(t);
  const initial = initRepo(root, fixture);
  const result = prepare(root, initial, "module.exports = 3;\n");
  let called = 0;
  assert.throws(() => land(root, result, undefined, () => {
    called++;
    assert.equal(git(root, "cat-file", "-e", `${result.M}^{commit}`), "");
    throw new Error("lease revoked");
  }), /lease revoked/);
  assert.equal(called, 1);
  assert.equal(head(root), initial);

  const lock = fs.openSync(path.join(root, "lock"), "w");
  t.after(() => fs.closeSync(lock));
  assert.throws(() => land(root, result, lock), /beforeUpdate|回调/i);
  let succeeded = 0;
  land(root, result, lock, () => { succeeded++; });
  assert.equal(succeeded, 1);
  assert.equal(head(root), result.M);
});
