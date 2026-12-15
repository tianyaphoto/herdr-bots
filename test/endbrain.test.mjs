// 结束大脑：闲着的先敲 /exit 让它自己退出，等不到再杀。hc 换成一个记参数、按状态文件回话的假脚本。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bots-end-"));
const log = path.join(tmp, "hc.log");
const state = path.join(tmp, "state.json");
const fake = path.join(tmp, "hc");
// get：回状态文件（没有就报 not_found）；按了 enter 且 QUIT_ON_ENTER 文件在：改成 finished
fs.writeFileSync(
  fake,
  `#!/bin/sh
echo "$*" >> "${log}"
if [ "$1" = get ]; then
  if [ -f "${state}" ]; then cat "${state}"; else echo '{"error":{"kind":"not_found","message":"gone"}}' >&2; exit 3; fi
  exit 0
fi
if [ "$1" = keys ] && [ "$4" = enter ] && [ -f "${tmp}/quit-on-enter" ]; then echo '{"state":"finished"}' > "${state}"; fi
echo '{}'
`,
  { mode: 0o755 },
);
process.env.BOTS_HOME = path.join(tmp, "bots");
process.env.HC_BIN = fake;
const { endBrain } = await import("../src/supervisor.mjs");
const calls = () => fs.readFileSync(log, "utf8").trim().split("\n");
const reset = (s) => {
  fs.rmSync(log, { force: true });
  fs.rmSync(path.join(tmp, "quit-on-enter"), { force: true });
  if (s) fs.writeFileSync(state, JSON.stringify(s));
  else fs.rmSync(state, { force: true });
};

test("闲着的大脑：先清草稿、敲 /exit、回车，它自己退出后再 kill + rm 收尾", () => {
  reset({ state: "live", status: { state: "idle" } });
  fs.writeFileSync(path.join(tmp, "quit-on-enter"), "");
  const t0 = Date.now();
  endBrain("t1");
  const c = calls();
  assert.equal(c.find((l) => l.startsWith("keys")), "keys --json t1 ctrl+u / e x i t");
  assert.ok(c.includes("keys --json t1 enter"));
  assert.deepEqual(c.slice(-2), ["kill --json t1", "rm --json t1"]);
  assert.ok(Date.now() - t0 < 5000, "退出了就不用等满超时");
});

test("正在干活的大脑：不敲 /exit（会打断它或变成一条消息），直接杀", () => {
  reset({ state: "live", status: { state: "working" } });
  endBrain("t1");
  assert.ok(!calls().some((l) => l.startsWith("keys")));
  assert.deepEqual(calls().slice(-2), ["kill --json t1", "rm --json t1"]);
});

test("大脑已经没了：不报错，照旧 kill + rm（它们对没了的终端不报错）", () => {
  reset(null);
  assert.doesNotThrow(() => endBrain("t1"));
  assert.ok(!calls().some((l) => l.startsWith("keys")));
});
