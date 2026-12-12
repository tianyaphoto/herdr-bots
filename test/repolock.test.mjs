// repo 锁：hc 用假的（不碰真实终端）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

process.env.BOTS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "bots-repolock-"));
const { repoKey, repoHolder } = await import("../src/worker.mjs");

test("repoKey：git 仓库按根目录算（子目录、软链都认得）；还没建的目录按绝对路径算", () => {
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "repo-")));
  execFileSync("git", ["init", "-q", real]);
  fs.mkdirSync(path.join(real, "src"));
  fs.symlinkSync(real, real + "-link");
  assert.equal(repoKey(path.join(real, "src")), real);
  assert.equal(repoKey(real + "-link"), real);
  assert.equal(repoKey(real + "-wt-new"), real + "-wt-new");
});

test("repoHolder：按 bot.repo 标签问 hc，有人带着这个标签就是被锁着", () => {
  const seen = [];
  const ls = ({ label }) => (seen.push(label), label === "bot.repo=/r/a" ? [{ name: "eng-ink-dev" }] : []);
  assert.equal(repoHolder("/r/a", ls), "eng-ink-dev");
  assert.equal(repoHolder("/r/b", ls), null);
  assert.deepEqual(seen, ["bot.repo=/r/a", "bot.repo=/r/b"]);
});
