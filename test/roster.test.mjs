// 协议里的同事名册：用临时的 BOTS_HOME，不碰真实的 ~/bots
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-roster-"));
process.env.BOTS_HOME = home;
const { roster, renderProtocol } = await import("../src/supervisor.mjs");
const { loadConfig } = await import("../src/store.mjs");
const rosterOf = (n) => roster(loadConfig(n));

const mk = (n, cfg) => {
  fs.mkdirSync(path.join(home, n), { recursive: true });
  fs.writeFileSync(path.join(home, n, "bot.json"), JSON.stringify(cfg));
};
mk("rosa", { title: "甲", avatar: "🅰️", role: "做甲的活" });
mk("rosb", { title: "乙标题", avatar: "🅱️" });
mk("rosc", { title: "停用的", enabled: false });
mk("rosd", { title: "受限的", permissions: { mode: "locked" } }); // 没在 acceptsFrom 里写别人，谁的消息都不收

test("名册列出能发消息的、没停用的 bot，用 role，没有就用 title", () => {
  const r = rosterOf("rosa");
  assert.ok(r.includes("- `rosb` 🅱️ 乙标题"));
  assert.ok(!r.includes("`rosa`") && !r.includes("rosc") && !r.includes("rosd"));
  assert.ok(rosterOf("rosb").includes("- `rosa` 🅰️ 做甲的活"));
});

test("受限的 bot 没在 talksTo 里点名，名册是空的", () => {
  assert.ok(rosterOf("rosd").includes("没有别的 bot"));
  assert.ok(roster({ ...loadConfig("rosd"), lang: "en" }).includes("No other bot"));
});

test("bot peers 打印同一份名册", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, [path.resolve("bin/bot"), "peers", "rosa"], { env: { ...process.env, BOTS_HOME: home }, encoding: "utf8" });
  assert.equal(out.trim(), rosterOf("rosa"));
});

test("名册渲染进 PROTOCOL.md，中英都替换掉", () => {
  const p = renderProtocol("rosa", "zh", null, loadConfig("rosa"));
  assert.ok(p.includes("- `rosb` 🅱️ 乙标题") && !p.includes("{{ROSTER}}"));
  assert.ok(!renderProtocol("rosa", "en").includes("{{ROSTER}}"));
});
