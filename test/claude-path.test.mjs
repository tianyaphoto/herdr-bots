// claude 路径不能取决于用哪个 node 跑 bot 命令；状态一直为空的 worker 也要能收掉
import { test } from "node:test";
import assert from "node:assert/strict";
import { findClaude } from "../src/paths.mjs";
import { decide } from "../src/supervisor.mjs";

const HOME = "/Users/u";
const NVM = `${HOME}/.nvm/versions/node`;
const fakeFs = (files, nvmVersions = []) => ({
  home: HOME,
  exists: (p) => files.includes(p),
  readdir: (d) => {
    if (d !== NVM || !nvmVersions.length) throw new Error("ENOENT");
    return [...nvmVersions];
  },
});

test("findClaude：Homebrew 的 node 旁边没有 claude 时，找 nvm 里的，不退回 PATH 里的旧版", () => {
  const f = fakeFs([`${NVM}/v22.22.0/bin/claude`], ["v20.1.0", "v22.22.0"]);
  assert.equal(findClaude({ ...f, env: {}, execPath: "/opt/homebrew/Cellar/node/26.7.0/bin/node" }), `${NVM}/v22.22.0/bin/claude`);
});

test("findClaude：nvm 有好几个版本都装了 claude，取版本号最新的（按数字比，不按字符串）", () => {
  const f = fakeFs([`${NVM}/v22.9.1/bin/claude`, `${NVM}/v22.22.0/bin/claude`], ["v22.9.1", "v22.22.0", "system"]);
  assert.equal(findClaude({ ...f, env: {}, execPath: "/x/node" }), `${NVM}/v22.22.0/bin/claude`);
});

test("findClaude：CLAUDE_BIN 优先；官方原生安装优先于 node 旁边的；跟 node 装在一起的优先于 nvm", () => {
  const all = [`${HOME}/.local/bin/claude`, "/n/bin/claude", `${NVM}/v22.0.0/bin/claude`];
  assert.equal(findClaude({ ...fakeFs(all, ["v22.0.0"]), env: { CLAUDE_BIN: "/c/claude" }, execPath: "/n/bin/node" }), "/c/claude");
  assert.equal(findClaude({ ...fakeFs(all, ["v22.0.0"]), env: {}, execPath: "/n/bin/node" }), `${HOME}/.local/bin/claude`);
  assert.equal(findClaude({ ...fakeFs(all.slice(1), ["v22.0.0"]), env: {}, execPath: "/n/bin/node" }), "/n/bin/claude");
});

test("findClaude：NVM_DIR 换了位置也找得到；哪都没有才退回裸的 claude", () => {
  const f = { home: HOME, exists: (p) => p === "/opt/nvm/versions/node/v22.1.0/bin/claude", readdir: (d) => (d === "/opt/nvm/versions/node" ? ["v22.1.0"] : []) };
  assert.equal(findClaude({ ...f, env: { NVM_DIR: "/opt/nvm" }, execPath: "/x/node" }), "/opt/nvm/versions/node/v22.1.0/bin/claude");
  assert.equal(findClaude({ ...fakeFs([]), env: {}, execPath: "/x/node" }), "claude");
});

const MIN = 60000;
const HOUR = 60 * MIN;
const now = new Date("2026-12-06T02:00:00").getTime();
const cfg = { name: "yt", title: "YT", enabled: true, schedule: [], brain: { model: "opus", rotateHours: 24, sleepMinutes: 0 }, workers: { max: 2, model: "sonnet", reapIdleMinutes: 120 } };
const brain = { address: "t9", status: "working" };
const silentW = { name: "yt-a", address: "t10", status: null, state: "live" };
const reaped = (r) => r.actions.filter((a) => a.type === "reap").map((a) => a.worker.name);

test("状态一直为空的 worker：会话记录超过 3 小时没写，收掉", () => {
  const rt = { brainStartedMs: now - 10 * MIN, workerSilentSince: { "yt-a": now - 5 * HOUR } };
  const r = decide({ cfg, rt, brain, workers: [silentW], now, workerActiveMs: { "yt-a": now - 3 * HOUR - MIN } });
  assert.deepEqual(reaped(r), ["yt-a"]);
  assert.match(r.actions[0].reason, /3 小时/);
});

test("状态为空但会话记录刚写过（还在干活）：不收", () => {
  const rt = { brainStartedMs: now - 10 * MIN, workerSilentSince: { "yt-a": now - 5 * HOUR } };
  assert.deepEqual(reaped(decide({ cfg, rt, brain, workers: [silentW], now, workerActiveMs: { "yt-a": now - 10 * MIN } })), []);
});

test("量不到会话记录：从第一次看到它算起，满 3 小时才收；守护进程刚重启不会误收", () => {
  const r1 = decide({ cfg, rt: { brainStartedMs: now - 10 * MIN }, brain, workers: [silentW], now });
  assert.deepEqual(reaped(r1), []);
  assert.equal(r1.rt.workerSilentSince["yt-a"], now);
  assert.deepEqual(reaped(decide({ cfg, rt: r1.rt, brain, workers: [silentW], now: now + 2 * HOUR })), []);
  assert.deepEqual(reaped(decide({ cfg, rt: r1.rt, brain, workers: [silentW], now: now + 3 * HOUR + MIN })), ["yt-a"]);
});

test("状态恢复正常就清掉计时；worker 没了也清掉；reapSilentHours: 0 = 不收", () => {
  const rt = { brainStartedMs: now - 10 * MIN, workerSilentSince: { "yt-a": now - 5 * HOUR, "yt-gone": now - 5 * HOUR } };
  const r = decide({ cfg, rt, brain, workers: [{ ...silentW, status: "working" }], now });
  assert.deepEqual(reaped(r), []);
  assert.deepEqual(r.rt.workerSilentSince, {});
  const off = { ...cfg, workers: { ...cfg.workers, reapSilentHours: 0 } };
  assert.deepEqual(reaped(decide({ cfg: off, rt: { brainStartedMs: now - 10 * MIN, workerSilentSince: { "yt-a": now - 9 * HOUR } }, brain, workers: [silentW], now })), []);
});

test("收掉的 worker 不再要求交接", () => {
  const rt = { brainStartedMs: now - 10 * MIN, workerSilentSince: { "yt-a": now - 5 * HOUR } };
  const r = decide({ cfg, rt, brain, workers: [silentW], now, workerCtx: { "yt-a": 999999 }, workerSids: { "yt-a": "s1" } });
  assert.deepEqual(r.actions.map((a) => a.type), ["reap"]);
});

test("收掉以后同名的新 worker 重新计时，不会一起来就被收（不报状态、闲置两种都是）", () => {
  const rt = { brainStartedMs: now - 10 * MIN, workerSilentSince: { "yt-a": now - 5 * HOUR }, workerIdleSince: { "yt-b": now - 3 * HOUR } };
  const idleW = { name: "yt-b", address: "t11", status: "idle", state: "live" };
  const r1 = decide({ cfg, rt, brain, workers: [silentW, idleW], now });
  assert.deepEqual(reaped(r1).sort(), ["yt-a", "yt-b"]);
  const fresh = [{ ...silentW, address: "t12" }, { ...idleW, address: "t13" }];
  assert.deepEqual(reaped(decide({ cfg, rt: r1.rt, brain, workers: fresh, now: now + MIN / 2 })), []);
});
