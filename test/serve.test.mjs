// bot serve 的请求处理：令牌、待批（选项 / 批注 / 推迟）、留言、报告。直接调 handle()，不开端口。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bots-serve-"));
process.env.BOTS_HOME = home;
const { handle, webState, urlOf } = await import("../src/serve.mjs");
const store = await import("../src/store.mjs");

const cfg = { host: "127.0.0.1", port: 4310, token: "tok-" + "x".repeat(28) };
const dir = (...rest) => path.join(home, "web", ...rest);
for (const d of ["inbox", "approvals", "outbox", ".bot"]) fs.mkdirSync(dir(d), { recursive: true });
fs.writeFileSync(dir("bot.json"), JSON.stringify({ title: "网页 bot", avatar: "🧪" }));
fs.writeFileSync(dir(".bot", "state.json"), JSON.stringify({ brain: { status: "working" }, now: "在验收", workers: [{ name: "web-a" }], spend: { todayUsd: 1.5 } }));
const approval = (id, front, body = "推荐：A，因为便宜。") => fs.writeFileSync(dir("approvals", `${id}.md`), `---\nstatus: pending\ntitle: ${id} 的标题\ncreated: 2026-12-15 10:00\n${front}---\n\n${body}\n`);
approval("pick", "options: 方案 A | 方案 B\nrecommended: 方案 A\n");
approval("plain", "");
approval("later", "");
fs.writeFileSync(dir("outbox", "2026-12-15-日报.md"), "# 今天发了两个版本\n\n细节……\n");

const auth = { cookie: `bt=${cfg.token}`, host: "127.0.0.1:4310" };
const get = (url, headers = auth) => handle({ method: "GET", url, headers }, cfg);
const post = (url, body, headers = {}) => handle({ method: "POST", url, headers: { ...auth, "content-type": "application/json", origin: "http://127.0.0.1:4310", ...headers }, body: JSON.stringify(body) }, cfg);
const status = (id) => store.approvals("web").find((a) => a.id === id).status;
const lastEvent = () => fs.readFileSync(dir("inbox", store.inboxItems("web").at(-1)), "utf8");

test("A10 没令牌进不来：页面、接口、改状态都是 401，待批没变", () => {
  assert.equal(get("/", {}).status, 401);
  assert.equal(get("/api/state", {}).status, 401);
  assert.equal(get("/?t=wrong").status === 200, true, "已有 cookie 时地址里的错令牌不影响");
  assert.equal(get("/?t=wrong", {}).status, 401);
  assert.equal(get("/api/state", { cookie: "bt=" }).status, 401);
  assert.equal(get("/api/state", { cookie: `bt=${cfg.token}x` }).status, 401);
  const r = handle({ method: "POST", url: "/api/decide", headers: { cookie: "bt=nope", "content-type": "application/json" }, body: JSON.stringify({ bot: "web", id: "plain", ok: true }) }, cfg);
  assert.equal(r.status, 401);
  assert.equal(status("plain"), "pending");
});

test("带令牌的链接：给页面、种 cookie；之后凭 cookie 或 Bearer 进", () => {
  const r = get(`/?t=${cfg.token}`, {});
  assert.equal(r.status, 200);
  assert.match(r.headers["set-cookie"], new RegExp(`^bt=${cfg.token}; .*HttpOnly; SameSite=Lax`));
  assert.match(r.headers["content-security-policy"], /default-src 'none'/);
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  assert.match(r.body, /<title>Bots<\/title>/);
  assert.equal(get("/").headers["set-cookie"], undefined);
  assert.equal(get("/api/state", { authorization: `Bearer ${cfg.token}` }).status, 200);
  assert.equal(urlOf(cfg), `http://127.0.0.1:4310/?t=${cfg.token}`);
  assert.equal(urlOf({ ...cfg, host: "::1" }), `http://[::1]:4310/?t=${cfg.token}`);
});

test("状态：bot、待批（选项和推荐项）、未读报告", () => {
  const s = JSON.parse(get("/api/state").body);
  const b = s.bots.find((x) => x.name === "web");
  assert.deepEqual([b.title, b.avatar, b.status, b.now, b.workers, b.todayUsd], ["网页 bot", "🧪", "working", "在验收", 1, 1.5]);
  const pick = b.approvals.find((a) => a.id === "pick");
  assert.deepEqual(pick.options, ["方案 A", "方案 B"]);
  assert.equal(pick.recommended, "方案 A");
  assert.match(pick.body, /因为便宜/);
  assert.deepEqual(b.approvals.find((a) => a.id === "plain").options, []);
  assert.deepEqual(b.reports, [{ id: "2026-12-15-日报", title: "今天发了两个版本" }]);
});

test("A9 点选项 = 批准并说明选了哪个，批复以用户的名义进收件箱", () => {
  const r = post("/api/decide", { bot: "web", id: "pick", option: "方案 A", text: "尽快" });
  assert.equal(r.status, 200, r.body);
  assert.equal(status("pick"), "approved");
  const ev = lastEvent();
  assert.match(ev, /^---\nkind: approved\nfrom: user\n/);
  assert.match(ev, /用户原话：选：方案 A\n尽快/);
  assert.equal(post("/api/decide", { bot: "web", id: "pick", option: "方案 B" }).status, 409, "批过的不能再批");
});

test("普通待批：拒绝带批注；乱写的选项、不存在的待批和 bot 都拒", () => {
  assert.equal(post("/api/decide", { bot: "web", id: "plain", option: "方案 Z" }).status, 400);
  assert.equal(post("/api/decide", { bot: "web", id: "../bot", ok: true }).status, 404);
  assert.equal(post("/api/decide", { bot: "../web", id: "plain", ok: true }).status, 404);
  assert.equal(status("plain"), "pending");
  assert.equal(post("/api/decide", { bot: "web", id: "plain", ok: false, text: "太贵了" }).status, 200);
  assert.equal(status("plain"), "rejected");
  assert.match(lastEvent(), /kind: rejected[\s\S]*用户原话：太贵了/);
});

test("A11 推迟：待批不动，只是标上到期时间，到期自己回来；可取消", () => {
  const now = Date.parse("2026-12-15T10:00:00");
  const at = (t) => JSON.parse(handle({ method: "GET", url: "/api/state", headers: auth }, cfg, t).body).bots[0].approvals.find((a) => a.id === "later");
  const snooze = (days, t = now) => handle({ method: "POST", url: "/api/snooze", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ bot: "web", id: "later", days }) }, cfg, t);
  assert.equal(snooze(1).status, 200);
  assert.equal(status("later"), "pending");
  assert.equal(at(now + 3600e3).snoozedUntil, now + 86400e3);
  assert.equal(at(now + 86400e3 + 1).snoozedUntil, null, "到期自己回来");
  snooze(3);
  assert.equal(snooze(0).status, 200);
  assert.equal(at(now + 60e3).snoozedUntil, null);
  assert.equal(handle({ method: "POST", url: "/api/snooze", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ bot: "web", id: "nope", days: 1 }) }, cfg).status, 404);
});

test("A11 留言进收件箱，算用户的话；空的不收", () => {
  const before = store.inboxItems("web").length;
  assert.equal(post("/api/send", { bot: "web", text: "  明天先做登录页  " }).status, 200);
  assert.match(lastEvent(), /^---\nkind: user-message\nfrom: user\n[\s\S]*用户说：明天先做登录页\n$/);
  assert.equal(post("/api/send", { bot: "web", text: "   " }).status, 400);
  assert.equal(store.inboxItems("web").length, before + 1);
});

test("报告：读全文、标已读；报告 id 不会被当成路径", () => {
  const r = get("/api/report?bot=web&id=2026-12-15-%E6%97%A5%E6%8A%A5");
  assert.equal(r.status, 200);
  assert.match(JSON.parse(r.body).text, /细节……/);
  assert.equal(get("/api/report?bot=web&id=..%2Fbot").status, 404);
  assert.equal(get("/api/report?bot=nope&id=x").status, 404);
  assert.equal(post("/api/seen", { bot: "web", ids: ["2026-12-15-日报", "../../etc/passwd"] }).status, 200);
  assert.deepEqual(webState().bots[0].reports, []);
  assert.deepEqual(store.readJson(dir(".bot", "seen.json")), ["2026-12-15-日报.md"]);
});

test("POST 的门槛：只收 JSON；别的网页借 cookie 发来的（Origin 不是自己）拒掉；坏 JSON、未知路径", () => {
  assert.equal(handle({ method: "POST", url: "/api/send", headers: { ...auth, "content-type": "text/plain" }, body: "{}" }, cfg).status, 415);
  assert.equal(post("/api/send", { bot: "web", text: "x" }, { origin: "http://evil.example" }).status, 403);
  assert.equal(handle({ method: "POST", url: "/api/send", headers: { ...auth, "content-type": "application/json" }, body: "{" }, cfg).status, 400);
  assert.equal(post("/api/nope", { bot: "web" }).status, 404);
  assert.equal(get("/api/nope").status, 404);
});
