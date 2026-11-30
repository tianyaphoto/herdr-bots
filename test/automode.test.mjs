// 全开模式的 bot：自动模式分类器的默认放行规则
import { test } from "node:test";
import assert from "node:assert/strict";
import { workerSettings, brainSettings, autoAllow } from "../src/settings.mjs";

const open = (extra = {}) => ({ name: "yt", permissions: { mode: "open" }, workers: {}, ...extra });

test("带 $defaults、默认放行规则在前、bot 自己的接在后面（不重复 $defaults）", () => {
  const allow = workerSettings(open({ settings: { autoMode: { allow: ["$defaults", "own rule"] } } })).autoMode.allow;
  assert.deepEqual(allow, ["$defaults", autoAllow(undefined), "own rule"]);
  assert.deepEqual(brainSettings(open()).autoMode.allow, ["$defaults", autoAllow(undefined)]);
});

test("没写 allowOutward：对外动作不在授权内；写了就点名放行那几件", () => {
  assert.match(autoAllow(undefined), /Not covered: outward actions/);
  const r = autoAllow("在自己的频道定时发布");
  assert.match(r, /在自己的频道定时发布/);
  assert.doesNotMatch(r, /Not covered: outward/);
  assert.match(workerSettings(open({ workers: { allowOutward: "x" } })).autoMode.allow[1], /authorized for it: x\./);
});

test("受限模式不加", () => {
  assert.equal(workerSettings({ name: "yt", permissions: { mode: "locked" }, workers: {} }).autoMode, undefined);
});
