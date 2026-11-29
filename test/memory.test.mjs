// 记忆快照 / 对比 / 撤销：用临时的 BOTS_HOME，不碰真实的 ~/bots
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-mem-"));
process.env.BOTS_HOME = home;
const memory = await import("../src/memory.mjs");
const mem = path.join(home, "t1", "memory");

test("快照、对比、撤销，撤销本身也能撤销", () => {
  fs.mkdirSync(mem, { recursive: true });
  fs.mkdirSync(path.join(home, "t1", ".bot"), { recursive: true });
  fs.writeFileSync(path.join(home, "t1", "STATE.md"), "");
  fs.writeFileSync(path.join(mem, "a.md"), "旧的说法\n");
  const id = memory.snapshot("t1");
  assert.deepEqual(memory.snapshots("t1"), [id]);
  assert.equal(memory.diff("t1").text, "", "刚拍完没有差别");
  fs.writeFileSync(path.join(mem, "a.md"), "整理后的说法\n");
  fs.writeFileSync(path.join(mem, "b.md"), "新文件\n");
  const d = memory.diff("t1");
  assert.equal(d.id, id);
  assert.match(d.text, /整理后的说法/);
  const r = memory.undo("t1", id);
  assert.equal(fs.readFileSync(path.join(mem, "a.md"), "utf8"), "旧的说法\n");
  assert.ok(!fs.existsSync(path.join(mem, "b.md")));
  memory.undo("t1", r.saved); // 反悔
  assert.equal(fs.readFileSync(path.join(mem, "a.md"), "utf8"), "整理后的说法\n");
  assert.throws(() => memory.undo("t1", "nope"), /没有这份快照/);
});
