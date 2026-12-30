// bot serve：手机上看的网页。等你拍板的待批（选项、推荐项、批注、推迟）、未读报告、给 bot 留言。
// 只是 bot 命令行的另一个入口：改状态走 store 里同一份逻辑（store.decide / addEvent / markSeen），自己不存业务状态。
// 没有账号：链接里的令牌就是钥匙（第一次打开后换成 cookie）。默认只听 127.0.0.1，要给手机用由用户自己选地址。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { SERVE_FILE, SERVE_TERMINAL, SNOOZE_FILE, internal } from "./paths.mjs";
import * as store from "./store.mjs";
import { tr } from "./i18n.mjs";
import { fail } from "./fail.mjs";

const DEFAULTS = { enabled: false, host: "127.0.0.1", port: 4310 };
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "web.html");
const COOKIE = "bt";
const DAY = 86400000;
const MAX_BODY = 64 * 1024;
const BODY_CHARS = 6000; // 待批正文每次轮询都带着，只带开头；全文走 /api/approval
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

const loadServe = () => ({ ...DEFAULTS, ...store.readJson(SERVE_FILE, {}) });
function saveServe(cfg) {
  store.writeJson(SERVE_FILE, cfg);
  fs.chmodSync(SERVE_FILE, 0o600); // 里面有令牌
}
const withToken = (cfg) => (cfg.token ? cfg : { ...cfg, token: crypto.randomBytes(24).toString("base64url") });
export const urlOf = (cfg) => `http://${cfg.host.includes(":") ? `[${cfg.host}]` : cfg.host}:${cfg.port}/?t=${cfg.token}`;

const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a ?? "")), Buffer.from(String(b ?? ""))];
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};
const cookieOf = (headers) => Object.fromEntries(String(headers.cookie ?? "").split(";").map((p) => p.trim().split("=")).filter((p) => p.length === 2))[COOKIE];
const authed = (headers, token) => same(cookieOf(headers), token) || same(String(headers.authorization ?? "").replace(/^Bearer\s+/i, ""), token);

// ---- 推迟：只是“先别在首页催我”，待批本身不动；到期自己回来 ----
function snoozes(now = Date.now()) {
  const all = store.readJson(SNOOZE_FILE, {});
  return Object.fromEntries(Object.entries(all).filter(([, until]) => until > now));
}

/** 页面要的全部数据。待批正文、报告标题都是 bot 写的文字：页面只当纯文本显示。 */
export function webState(now = Date.now()) {
  const snoozed = snoozes(now);
  const bots = store.listBots().flatMap((name) => {
    const cfg = store.tryLoadConfig(name);
    if (!cfg) return [];
    const s = store.readJson(internal(name, "state.json"), {});
    const project = store.readJson(internal(name, "project.json"));
    return [{
      name,
      title: cfg.title || name,
      avatar: cfg.avatar || "🤖",
      status: cfg.enabled === false ? "off" : s.brain ? s.brain.status || "starting" : s.sleeping ? "asleep" : "down",
      now: s.now || "",
      workers: (s.workers ?? []).length,
      ...(project?.enabled && { project: {
        phase: project.phase,
        tasks: project.tasks.map(({ id, title, phase, owner, failures, dependsOn }) => ({
          id, title, phase, owner, failures,
          waitingFor: dependsOn.filter(n => !project.tasks.some(t => t.id === n && t.phase === "accepted")),
        })),
      } }),
      todayUsd: s.spend?.todayUsd ?? null,
      approvals: store.pendingApprovals(name).map((a) => ({
        id: a.id,
        title: a.title,
        body: a.body.trim().slice(0, BODY_CHARS),
        more: Math.max(0, a.body.trim().length - BODY_CHARS), // 还有多少字没给：页面要写明，点“展开全文”再取
        created: a.meta.created || "",
        options: a.options,
        recommended: a.recommended,
        snoozedUntil: snoozed[`${name}/${a.id}`] ?? null,
      })),
      reports: store.outbox(name, { unseen: true, limit: 8 }).map((o) => ({ id: o.id, title: o.title })),
    }];
  });
  return { bots, now };
}

const json = (status, body, headers = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", ...headers }, body: JSON.stringify(body) });
const bad = (status, error) => json(status, { ok: false, error });

/**
 * 一个请求进、一个应答出，不碰网络，方便单测。req：{ method, url, headers, body(字符串) }。
 * 没带令牌一律 401；POST 还要求 JSON、来源是这个页面自己（防别的网页借浏览器里的 cookie 发请求）。
 */
export function handle(req, cfg, now = Date.now()) {
  if (!URL.canParse(req.url, "http://x")) return { status: 400, headers: { "content-type": "text/plain; charset=utf-8" }, body: "bad url" };
  const url = new URL(req.url, "http://x");
  const headers = req.headers ?? {};
  const viaLink = same(url.searchParams.get("t"), cfg.token);
  if (!viaLink && !authed(headers, cfg.token)) {
    return url.pathname.startsWith("/api/") ? bad(401, "unauthorized") : { status: 401, headers: { "content-type": "text/plain; charset=utf-8" }, body: "401 · 需要带令牌的链接：在电脑上跑 bot serve url\n401 · This page needs the link with its token: run `bot serve url` on the computer.\n" };
  }
  if (req.method === "GET" && url.pathname === "/") {
    return {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        "referrer-policy": "no-referrer",
        ...(viaLink ? { "set-cookie": `${COOKIE}=${cfg.token}; Max-Age=${30 * 86400}; Path=/; HttpOnly; SameSite=Lax` } : {}),
      },
      body: fs.readFileSync(PAGE, "utf8"),
    };
  }
  if (req.method === "GET" && url.pathname === "/api/state") return json(200, webState(now));
  const botOf = (name) => (store.listBots().includes(name) ? name : null);
  if (req.method === "GET" && url.pathname === "/api/report") {
    const bot = botOf(url.searchParams.get("bot"));
    const r = bot && store.outbox(bot).find((o) => o.id === url.searchParams.get("id")); // 只认列得出来的报告，id 不会被当成路径
    if (!r) return bad(404, "no such report");
    return json(200, { ok: true, title: r.title, text: fs.readFileSync(r.file, "utf8").slice(0, 200000) });
  }
  if (req.method === "GET" && url.pathname === "/api/approval") {
    const bot = botOf(url.searchParams.get("bot"));
    const a = bot && store.approvals(bot).find((x) => x.id === url.searchParams.get("id"));
    if (!a) return bad(404, "no such approval");
    return json(200, { ok: true, text: a.body.trim() });
  }
  if (req.method !== "POST") return bad(404, "not found");
  if (!/^application\/json\s*(;|$)/i.test(String(headers["content-type"] ?? ""))) return bad(415, "json only");
  if (headers.origin && headers.origin !== `http://${headers.host}`) return bad(403, "foreign origin");
  let body;
  try {
    body = JSON.parse(req.body || "{}");
  } catch {
    return bad(400, "bad json");
  }
  if (!body || typeof body !== "object") return bad(400, "bad json");
  const bot = botOf(body.bot);
  if (!bot) return bad(404, "no such bot");
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
  switch (url.pathname) {
    case "/api/decide": {
      const a = store.approvals(bot).find((x) => x.id === body.id);
      if (!a) return bad(404, "no such approval");
      if (a.status !== "pending") return bad(409, `already ${a.status}`);
      const option = typeof body.option === "string" ? body.option.trim() : "";
      if (option && !a.options.includes(option)) return bad(400, "no such option");
      // 点选项 = 批准并说明选了哪个；批复以用户的名义进 bot 的收件箱（和 bot approve 同一条路）
      const note = [option && tr(store.loadConfig(bot).lang).picked(option), text].filter(Boolean).join("\n");
      store.decide(bot, a.id, option ? true : body.ok === true, note);
      return json(200, { ok: true });
    }
    case "/api/snooze": {
      if (!store.approvals(bot).some((x) => x.id === body.id)) return bad(404, "no such approval");
      const days = Number(body.days);
      const all = snoozes(now);
      if (days > 0 && days <= 30) all[`${bot}/${body.id}`] = now + days * DAY;
      else delete all[`${bot}/${body.id}`];
      store.writeJson(SNOOZE_FILE, all);
      return json(200, { ok: true });
    }
    case "/api/send":
      if (!text) return bad(400, "empty");
      store.userMessage(bot, text);
      return json(200, { ok: true });
    case "/api/seen": {
      const known = new Set(store.outbox(bot).map((o) => o.id));
      store.markSeen(bot, (Array.isArray(body.ids) ? body.ids : []).filter((id) => known.has(id)));
      return json(200, { ok: true });
    }
    default:
      return bad(404, "not found");
  }
}

/** 工程待批要等文件锁、可能还要重新核对，会占住好几秒到一分钟：放到另一个线程，别让整个网页停住。普通待批照旧当场做完。 */
export function slowDecision(req, cfg) {
  if (req.method !== "POST" || !/^\/api\/decide(\?|$)/.test(req.url) || !authed(req.headers ?? {}, cfg.token)) return false;
  try {
    return /^(project|eng42)-[a-f0-9]{32}$/.test(JSON.parse(req.body).id);
  } catch {
    return false;
  }
}

function inThread(req, cfg) {
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./serve-decide.mjs", import.meta.url), { workerData: { req, cfg } });
    worker.once("message", resolve);
    worker.once("error", (e) => resolve(bad(500, e.message)));
    worker.once("exit", () => resolve(bad(500, "decision thread stopped"))); // 已经有结果的话这句不起作用
  });
}

function startServer(cfg) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on("end", async () => {
      let out;
      try {
        const r = { method: req.method, url: req.url, headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") };
        out = slowDecision(r, cfg) ? await inThread(r, cfg) : handle(r, cfg);
      } catch (e) {
        out = bad(500, e.message);
      }
      res.writeHead(out.status, { "cache-control": "no-store", "x-content-type-options": "nosniff", ...out.headers });
      res.end(out.body);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve(server));
  });
}

const openWarning = (cfg) => (LOOPBACK.has(cfg.host) ? "" : `\n注意：${cfg.host} 这个地址，同一网络里的设备都连得上。链接里的令牌就是钥匙，别发给别人；想换令牌，删掉 ${SERVE_FILE} 里的 token 再 bot serve on。`);

/** bot serve：不带子命令 = 前台跑；on / off = 交给守护进程保活 / 关掉；url = 打出带令牌的链接。 */
export async function serveCommand(sub, opt = {}) {
  const prev = loadServe();
  const port = opt.port === undefined ? prev.port : Number(opt.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("--port 要写 1–65535 的端口号", 2);
  const cfg = withToken({ ...prev, host: typeof opt.host === "string" ? opt.host : prev.host, port });
  if (!prev.token && sub !== "on" && sub !== "off") saveServe(cfg); // 第一次用：令牌存下来，下次还是同一个链接
  const stopTerminal = async () => {
    try {
      const hc = await import("./hc.mjs");
      for (const t of hc.ls({ all: true })) if (t.name === SERVE_TERMINAL) hc.killAndRemove(t.address);
    } catch {} // hc 连不上：守护进程下一轮会按设置对齐
  };
  switch (sub) {
    case "on":
      saveServe({ ...cfg, enabled: true });
      await stopTerminal(); // 地址或端口可能改了：关掉旧的，守护进程下一轮按新设置拉起
      console.log(`开了。守护进程 20 秒内把它拉起来，以后一直保活。打开：\n${urlOf(cfg)}${openWarning(cfg)}`);
      break;
    case "off":
      saveServe({ ...cfg, enabled: false });
      await stopTerminal();
      console.log("关了。");
      break;
    case "url":
      console.log(`${urlOf(cfg)}${prev.enabled ? "" : "\n（现在没开：bot serve on）"}${openWarning(cfg)}`);
      break;
    case undefined: {
      await startServer(cfg).catch((e) => fail(`起不来：${e.message}`));
      console.log(`bot serve 在跑：\n${urlOf(cfg)}${openWarning(cfg)}`);
      await new Promise(() => {}); // 一直跑到被杀
      break;
    }
    default:
      fail(`bot serve 不认识 ${sub}：只有 on / off / url，或不带子命令直接跑`, 2);
  }
}
