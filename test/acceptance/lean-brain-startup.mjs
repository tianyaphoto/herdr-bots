#!/usr/bin/env node
// 验收：大脑开机包减肥（A1–A6）。真调 Claude（haiku），花钱，不在 npm test 里跑。
// 用法: ACC_SKILL=<技能名> node test/acceptance/lean-brain-startup.mjs <基线副本路径> <证据目录>
// 全程临时 BOTS_HOME，不碰 ~/bots、~/.claude，不启动守护进程。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
const pexec = promisify(execFile);

const NEW = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = path.resolve(process.argv[2] || "");
const EVID = path.resolve(process.argv[3] || "evidence");
const NODE = process.execPath;
const CLAUDE = process.env.CLAUDE_BIN_TEST || "claude";
const SKILL = process.env.ACC_SKILL; // 你 ~/.claude/skills 里任意一个技能的名字
if (!SKILL) { console.error("先设 ACC_SKILL=<~/.claude/skills 里的一个技能名>"); process.exit(2); }
const GEN = path.join(NEW, "test/acceptance/gen-settings.mjs");
if (!fs.existsSync(path.join(BASE, "src/settings.mjs"))) { console.error("需要基线副本路径作第一个参数"); process.exit(2); }

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lean-acc-")));
const HN = path.join(T, "new"), HB = path.join(T, "base");
fs.mkdirSync(HN); fs.mkdirSync(HB);
const EMPTY = path.join(T, "empty-mcp.json");
fs.writeFileSync(EMPTY, '{"mcpServers":{}}');
let calls = 0;
const OPEN = { title: "t", role: "r", enabled: false, permissions: { mode: "open" } };
const cfgOf = (brain) => JSON.stringify({ ...OPEN, ...(brain ? { brain } : {}) });

const gen = (repo, home, name, json) => execFileSync(NODE, [GEN, repo, name, json], { env: { ...process.env, BOTS_HOME: home }, encoding: "utf8" });
const sf = (home, name, role) => path.join(home, name, ".bot", `${role}-settings.json`);
const rj = (f) => JSON.parse(fs.readFileSync(f, "utf8"));

async function claude(home, name, role, prompt, fmt, out) {
  calls++;
  const args = ["-p", prompt, "--model", "haiku", "--no-session-persistence", "--strict-mcp-config", "--mcp-config", EMPTY,
    "--setting-sources", "user,project,local", "--settings", sf(home, name, role)];
  if (fmt === "json") args.push("--output-format", "json");
  if (fmt === "stream") args.push("--output-format", "stream-json", "--verbose");
  let stdout = "", stderr = "", code = 0;
  try { ({ stdout, stderr } = await pexec(CLAUDE, args, { cwd: path.join(home, name), maxBuffer: 1 << 26, timeout: 240000, env: { ...process.env, BOTS_HOME: home } })); }
  catch (e) { stdout = e.stdout || ""; stderr = e.stderr || String(e); code = e.code ?? 1; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, stdout); fs.writeFileSync(out + ".stderr", stderr + `\nexit=${code}\n`);
  return { stdout, stderr, code, file: out };
}
const parseJsonRun = (r) => {
  const line = r.stdout.split("\n").find((l) => l.startsWith("{"));
  const j = JSON.parse(line); const u = j.usage || {};
  if (j.is_error || !(u.input_tokens + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) > 0)) throw new Error(`Claude 调用没有成功（环境问题？）：${String(j.result).slice(0, 120)}`);
  return { j, tokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), result: j.result };
};
const initTools = (r) => {
  for (const l of r.stdout.split("\n")) { if (!l.startsWith("{")) continue; const m = JSON.parse(l); if (m.type === "system" && m.subtype === "init") return m.tools; }
  return null;
};
const kNum = (s) => { s = s.trim().replace(/^~/, ""); const m = s.match(/^([\d.]+)\s*(k?)/i); return m ? parseFloat(m[1]) * (m[2] ? 1000 : 1) : s.startsWith("<") ? 10 : NaN; };
const skillsRow = (txt) => { const m = txt.match(/^\|\s*Skills\s*\|\s*([^|]+)\|/m); return m ? kNum(m[1]) : 0; };
const skillRows = (txt) => {
  const i = txt.indexOf("### Skills"); if (i < 0) return [];
  const sec = txt.slice(i).split(/\n### /)[0];
  return sec.split("\n").filter((l) => l.startsWith("|")).slice(2).map((l) => l.split("|").map((c) => c.trim()).filter(Boolean)).filter((c) => c.length >= 2).map(([name, source]) => ({ name, source }));
};

const results = []; // {id, ok, note}
const rec = (id, checks) => { const fails = checks.filter((c) => !c[0]); results.push({ id, ok: fails.length === 0, note: checks.map((c) => `${c[0] ? "ok " : "FAIL"} ${c[1]}`).join("\n    ") }); };
const norm = (o, home, repo) => JSON.parse(JSON.stringify(o).replaceAll(home, "<HOME>").replaceAll(repo, "<REPO>"));

// ---- 准备：生成所有设置 ----
gen(NEW, HN, "a1", cfgOf(null));
gen(NEW, HN, "x1", cfgOf({ skills: [SKILL] }));
gen(NEW, HN, "x0", cfgOf({ skills: [] }));
gen(NEW, HN, "k1", cfgOf({ keepTools: ["Agent"] }));
let genErr = null;
const bad = { "bad-str": cfgOf({ skills: SKILL }), "bad-tool": cfgOf({ keepTools: ["NoSuchToolXyz"] }), "bad-skill": cfgOf({ skills: ["no-such-skill-xyz"] }),
  "bad-dir": JSON.stringify({ ...OPEN, skills: ["no-such-skill-xyz"] }) };
for (const [n, j] of Object.entries(bad)) { try { gen(NEW, HN, n, j); } catch (e) { genErr = `${n}: ${e.message}`; } }
gen(BASE, HB, "a1", cfgOf(null));

const ev = (id, f) => path.join(EVID, id, f);
const Q = "只回复 ok";
const run = {
  newOk: claude(HN, "a1", "brain", Q, "json", ev("A1", "new-brain-ok.json")),
  baseOk: claude(HB, "a1", "brain", Q, "json", ev("A1", "base-brain-ok.json")),
  newInit: claude(HN, "a1", "brain", Q, "stream", ev("A1", "new-brain-init.stream.jsonl")),
  baseInit: claude(HB, "a1", "brain", Q, "stream", ev("A1", "base-brain-init.stream.jsonl")),
  newW: claude(HN, "a1", "worker", Q, "json", ev("A5", "new-worker-ok.json")),
  baseW: claude(HB, "a1", "worker", Q, "json", ev("A5", "base-worker-ok.json")),
  newCtx: claude(HN, "a1", "brain", "/context", null, ev("A3", "new-a1-context.txt")),
  baseCtx: claude(HB, "a1", "brain", "/context", null, ev("A3", "base-a1-context.txt")),
  x1Ctx: claude(HN, "x1", "brain", "/context", null, ev("A2", "x1-context.txt")),
  x0Ctx: claude(HN, "x0", "brain", "/context", null, ev("A2", "x0-context.txt")),
  k1Init: claude(HN, "k1", "brain", Q, "stream", ev("A4", "k1-brain-init.stream.jsonl")),
  strCtx: claude(HN, "bad-str", "brain", "/context", null, ev("A6", "bad-str-context.txt")),
  strOk: claude(HN, "bad-str", "brain", Q, "json", ev("A6", "bad-str-ok.json")),
  toolOk: claude(HN, "bad-tool", "brain", Q, "json", ev("A6", "bad-tool-ok.json")),
  skillOk: claude(HN, "bad-skill", "brain", Q, "json", ev("A6", "bad-skill-ok.json")),
  dirOk: claude(HN, "bad-dir", "brain", Q, "json", ev("A6", "bad-dir-ok.json")),
};
const R = {}; await Promise.all(Object.entries(run).map(async ([k, p]) => (R[k] = await p)));

// ---- A1 ----
{
  const n = parseJsonRun(R.newOk), b = parseJsonRun(R.baseOk), tools = initTools(R.newInit) || [], baseTools = initTools(R.baseInit) || [];
  // Claude Code 2.1.341 里子代理工具在 init 里叫 Task（Agent 的别名），两个名字都要不在
  const has = (ts, t) => ts.includes(t) || (t === "Agent" && ts.includes("Task"));
  const saved = b.tokens - n.tokens;
  fs.writeFileSync(ev("A1", "tokens.txt"), `base=${b.tokens} new=${n.tokens} saved=${saved}\ntools=${tools.join(",")}\nbaseTools=${baseTools.join(",")}\n`);
  rec("A1", [[saved >= 7000, `输入 token 升级前 ${b.tokens} → 升级后 ${n.tokens}，少 ${saved}（要求 ≥7000）`],
    ...["Agent", "Workflow", "EnterPlanMode", "CronCreate"].map((t) => [!has(tools, t), `工具里没有 ${t}（升级前${has(baseTools, t) ? "有" : "也没有"}）`]),
    ...["Bash", "Read", "Edit", "Write", "Grep", "Glob", "Skill", "WebSearch"].map((t) => [has(tools, t) === has(baseTools, t) && (has(tools, t) || !["Bash", "Read", "Edit", "Write", "Skill", "WebSearch"].includes(t)), `工具 ${t}：升级后${has(tools, t) ? "有" : "无"}，升级前${has(baseTools, t) ? "有" : "无"}${["Grep", "Glob"].includes(t) && !has(baseTools, t) ? "（此 claude 版本本来就不列，不是升级造成的）" : ""}`]),
    [/ok/i.test(n.result), `会话回话 ${JSON.stringify(n.result)}`]]);
}
// ---- A2 ----
{
  const all = skillsRow(R.newCtx.stdout), one = skillsRow(R.x1Ctx.stdout), zero = skillsRow(R.x0Ctx.stdout);
  const xr = skillRows(R.x1Ctx.stdout), user1 = xr.filter((r) => r.source === "User").map((r) => r.name);
  const zr = skillRows(R.x0Ctx.stdout);
  rec("A2", [[user1.length === 1 && user1[0] === SKILL, `点名一个技能的配置：用户技能 = ${JSON.stringify(user1)}（全部行 ${xr.length}，来源 ${[...new Set(xr.map((r) => r.source))]}）`],
    [one > 0 && one * 2 <= all, `Skills 行 token：不写 ${all} vs 点名一个 ${one}（要求 ≤ 一半）`],
    [zr.filter((r) => r.source === "User" || /built-?in|bundled/i.test(r.source)).length === 0, `skills=[]：用户和自带技能行数 ${zr.filter((r) => r.source === "User" || /built-?in|bundled/i.test(r.source)).length}（要求 0）；剩余行（插件带的，README 说照旧）：${zr.map((r) => r.name + "/" + r.source)}；Skills 行 token ${zero}`],
    [skillRows(R.baseCtx.stdout).some((r) => /built-?in/i.test(r.source)), "对照：升级前确实列了自带技能（否则上一条没意义）"]]);
}
// ---- A3 ----
{
  const sNew = rj(sf(HN, "a1", "brain")), sBase = rj(sf(HB, "a1", "brain"));
  const nn = skillRows(R.newCtx.stdout).map((r) => r.name).sort(), bn = skillRows(R.baseCtx.stdout).map((r) => r.name).sort();
  rec("A3", [[!JSON.stringify(sNew).includes("skillOverrides"), "brain-settings.json 不含 skillOverrides"],
    [bn.length > 5 && JSON.stringify(nn) === JSON.stringify(bn), `技能清单与升级前一致：升级后 ${nn.length} 个，升级前 ${bn.length} 个`]]);
}
// ---- A4 ----
{
  const k = initTools(R.k1Init) || [], a = initTools(R.newInit) || [];
  const has = (ts, t) => ts.includes(t) || (t === "Agent" && ts.includes("Task"));
  const diff = k.filter((t) => !a.includes(t)), gone = ["Workflow", "EnterPlanMode", "CronCreate", "NotebookEdit", "EnterWorktree"];
  fs.writeFileSync(ev("A4", "tools-diff.txt"), `k1 - a1 = ${diff}\nk1 tools=${k}\n`);
  rec("A4", [[has(k, "Agent"), "keepTools:[Agent] 的大脑有 Agent（init 里叫 Task）"], ...gone.map((t) => [!k.includes(t), `仍没有 ${t}`]), [!has(a, "Agent"), "对照：不写 keepTools 的大脑没有 Agent"]]);
}
// ---- A5 ----
{
  const wn = rj(sf(HN, "a1", "worker")), wb = rj(sf(HB, "a1", "worker"));
  const nn = norm(wn, HN, NEW), bb = norm(wb, HB, BASE);
  const dn = nn.permissions?.deny || [], db = bb.permissions?.deny || [];
  const n = parseJsonRun(R.newW), b = parseJsonRun(R.baseW), d = n.tokens - b.tokens;
  fs.writeFileSync(ev("A5", "tokens.txt"), `base=${b.tokens} new=${n.tokens} diff=${d}\n`);
  rec("A5", [[dn.filter((x) => !db.includes(x)).length === 0, `worker 没有新增禁令（新增：${JSON.stringify(dn.filter((x) => !db.includes(x)))}）`],
    [!JSON.stringify(wn).includes("skillOverrides"), "worker 设置无 skillOverrides"],
    [JSON.stringify(nn) === JSON.stringify(bb), "worker-settings.json 与升级前逐字段一致（路径归一化后）"],
    [Math.abs(d) <= 200, `worker 第一次调用 token：升级前 ${b.tokens} 升级后 ${n.tokens}，差 ${d}（要求 ±200）`]]);
}
// ---- A6 ----
{
  const okOf = (r) => { try { const p = parseJsonRun(r); return [r.code === 0 && !p.j.is_error && /ok/i.test(p.result), `exit=${r.code} result=${JSON.stringify(p.result)}`]; } catch (e) { return [false, `无法解析输出 exit=${r.code}`]; } };
  const strNames = skillRows(R.strCtx.stdout).map((r) => r.name).sort(), allNames = skillRows(R.newCtx.stdout).map((r) => r.name).sort();
  const strSet = rj(sf(HN, "bad-str", "brain"));
  const toolDeny = rj(sf(HN, "bad-tool", "brain")).permissions?.deny || [];
  const c = [[genErr === null, `生成设置不报错${genErr ? "：" + genErr : ""}`]];
  for (const [k, l] of [["strOk", "skills 写成字符串"], ["toolOk", "keepTools 写不存在的名字"], ["skillOk", "brain.skills 写不存在的技能"], ["dirOk", "顶层 skills 写不存在的技能目录"]]) { const [o, m] = okOf(R[k]); c.push([o, `${l}：能启动能回话 ${m}`]); }
  c.push([!JSON.stringify(strSet).includes("skillOverrides"), "字符串 skills：无 skillOverrides"]);
  c.push([allNames.length > 5 && JSON.stringify(strNames) === JSON.stringify(allNames), `字符串 skills：技能照常全列（${strNames.length} vs 不写 ${allNames.length}）`]);
  c.push([toolDeny.includes("Agent"), "keepTools 写错名字时，其余禁令照旧（Agent 仍被禁）"]);
  rec("A6", c);
}

const lines = results.map((r) => `${r.ok ? "PASS" : "FAIL"} ${r.id}\n    ${r.note}`).join("\n");
fs.writeFileSync(path.join(EVID, "run-summary.txt"), `${lines}\nClaude 调用次数：${calls}\n临时目录：${T}\n`);
console.log(lines, `\nClaude 调用次数：${calls}`);
fs.rmSync(T, { recursive: true, force: true });
process.exit(results.every((r) => r.ok) ? 0 : 1);
