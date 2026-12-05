// 启动参数里的 PATH：claude 是绝对路径就把它的目录加到最前；找不到、退回裸的 "claude" 时不能出现 PATH=.:（当前目录进 PATH）
// CLAUDE 在模块加载时就定了，所以两种情况各起一个子进程量
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileSync } from "node:child_process";

const settings = new URL("../src/settings.mjs", import.meta.url).href;
const argvWith = (claudeBin) => {
  const code = `const { claudeArgv } = await import(${JSON.stringify(settings)});
console.log(JSON.stringify(claudeArgv({ name: "yt", title: "YT", enabled: true, schedule: [], brain: { model: "opus" }, workers: { model: "sonnet" } }, "worker", { model: "sonnet", title: "w", prompt: "hi" })));`;
  const env = { ...process.env, CLAUDE_BIN: claudeBin, BOTS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "bots-argv-")) };
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" }));
};

test("裸的 claude：不往 PATH 里加东西，照样按 PATH 启动", () => {
  const argv = argvWith("claude");
  assert.equal(argv[0], "/usr/bin/env");
  assert.ok(!argv.some((a) => a.startsWith("PATH=")), argv.slice(0, 4).join(" "));
  assert.ok(argv.includes("claude"));
});

test("绝对路径的 claude：PATH 最前面是它所在的目录", () => {
  const argv = argvWith("/opt/c/bin/claude");
  assert.ok(argv.find((a) => a.startsWith("PATH="))?.startsWith("PATH=/opt/c/bin:"));
  assert.ok(argv.includes("/opt/c/bin/claude"));
});
