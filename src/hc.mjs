// hc（herdr-core）的薄封装。所有调用都同步、带超时，失败抛 HcError（带 hc 的 error.kind）。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME } from "./paths.mjs";

const HC = process.env.HC_BIN || [path.join(HOME, ".local/bin/hc"), "/opt/homebrew/bin/hc"].find((p) => fs.existsSync(p)) || "hc";

export class HcError extends Error {
  constructor(message, kind, code) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}

function call(args, { timeout = 30000, json = true } = {}) {
  try {
    // --json 紧跟子命令放：放在最后会落到 `run ... -- 程序` 的程序参数里
    const out = execFileSync(HC, json ? [args[0], "--json", ...args.slice(1)] : args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
    if (!json) return out;
    const text = out.trim();
    return text ? JSON.parse(text) : null;
  } catch (e) {
    let kind = "failed";
    let message = String(e.stderr || e.message || e).trim();
    try {
      const err = JSON.parse(message).error;
      kind = err.kind;
      message = `${err.message}${err.hint ? ` (${err.hint})` : ""}`;
    } catch {}
    throw new HcError(`hc ${args[0]}: ${message}`, kind, e.status);
  }
}

/** 活着的终端（hc ls 的精简记录：address, name, agent, status, state, turn, cwd）。label："K=V"，只要带这个标签的。 */
export function ls({ all = false, label } = {}) {
  const d = call(["ls", ...(all ? ["--all"] : []), ...(label ? ["--label", label] : [])]);
  return Array.isArray(d) ? d : d?.terminals ?? [];
}

/** 一个终端的完整记录（labels、parent、created_ms、status{app,state}…），找不到返回 null。 */
export function get(t) {
  try {
    return call(["get", t]);
  } catch (e) {
    if (e.kind === "not_found" || e.code === 3) return null;
    throw e;
  }
}

/**
 * 起一个后台终端。opts: name, cwd, labels{}, parent(false=没有父终端), outliveParent, notify(false=不给父终端写通知)
 * 返回 hc 的 JSON（含 address）。
 */
export function run(argv, opts = {}) {
  const args = ["run", "--bg"];
  if (opts.name) args.push("--name", opts.name);
  if (opts.cwd) args.push("--cwd", opts.cwd);
  for (const [k, v] of Object.entries(opts.labels ?? {})) args.push("--label", `${k}=${v}`);
  if (opts.parent === false) args.push("--no-parent");
  else if (opts.parent) args.push("--parent", opts.parent);
  if (opts.outliveParent) args.push("--outlive-parent");
  if (opts.notify === false) args.push("--no-notify");
  args.push("--", ...argv);
  return call(args, { timeout: 60000 });
}

export const send = (t, text) => call(["send", t, text], { timeout: 90000 });
export const kill = (t) => call(["kill", t]);
export const rm = (t) => call(["rm", t]);
export const label = (t, kv) => call(["label", t, ...Object.entries(kv).map(([k, v]) => `${k}=${v}`)]);
export const keys = (t, ...k) => call(["keys", t, ...k]);
export const read = (t, lines = 60) => call(["read", t, "--lines", String(lines)], { json: false });

/** 结束并删掉一个终端，已经没了也不报错。 */
export function killAndRemove(t) {
  for (const f of [kill, rm]) {
    try {
      f(t);
    } catch {}
  }
}
