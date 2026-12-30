import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const RUN_TIMEOUT_MS = 2_000;
const EXPECTED_FILES = ["export.cjs", "regression.cjs"];
const HEADER = "name,count\n";
const ROWS = [["a", 1], ["b", 2]];
const ROWS_CSV = `${HEADER}a,1\nb,2\n`;

const baseExport = `const fs = require("node:fs");
const rows = JSON.parse(process.argv[2]);
const output = process.argv[3];
if (!Array.isArray(rows)) throw new TypeError("ROWS");
if (rows.length === 0) throw new Error("EMPTY_ROWS");
const csv = ["name,count", ...rows.map(([name, count]) => name + "," + count)].join("\\n") + "\\n";
fs.writeFileSync(output, csv);
`;

const regression = `const fs = require("node:fs");
const path = require("node:path");

const outputDir = process.argv[2];
if (!outputDir) throw new Error("OUTPUT_DIR");
const exportFile = require.resolve("./export.cjs");

function run(rows, name, expected) {
  const output = path.join(outputDir, name);
  const savedArgv = process.argv;
  process.argv = [process.execPath, exportFile, JSON.stringify(rows), output];
  delete require.cache[exportFile];
  try {
    require(exportFile);
  } finally {
    process.argv = savedArgv;
    delete require.cache[exportFile];
  }
  const actual = fs.readFileSync(output);
  if (!actual.equals(Buffer.from(expected))) throw new Error(name + ": bytes");
}

run([], "empty.csv", "name,count\\n");
run([["a", 1], ["b", 2]], "rows.csv", "name,count\\na,1\\nb,2\\n");
`;

export const fixture = Object.freeze({
  "export.cjs": baseExport,
  "regression.cjs": regression,
});

function result(ok, log) {
  return { ok, log };
}

function blocked(log) {
  return {
    qa: result(false, log),
    review: result(false, log),
    integration: result(false, log),
  };
}

function snapshot(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: `${label} snapshot must be an object` };
  }
  const keys = Object.keys(value).sort();
  if (keys.length === 0) return { error: `${label} snapshot is empty` };
  if (keys.some((key) => !EXPECTED_FILES.includes(key))) return { error: `${label} contains an unauthorized file` };
  for (const key of keys) {
    if (typeof value[key] !== "string") return { error: `${label} ${key} is not text` };
    if (Buffer.byteLength(value[key]) > MAX_SOURCE_BYTES) return { error: `${label} ${key} is too large` };
  }
  return { files: Object.fromEntries(keys.map((key) => [key, value[key]])), keys };
}

function quoteProfile(value) {
  return JSON.stringify(value);
}

function nodeReadRoots() {
  const executable = fs.realpathSync(process.execPath);
  const roots = new Set([
    "/usr/lib",
    "/System/Library",
    "/opt/homebrew/Cellar",
    "/usr/local/lib",
    path.dirname(executable),
    path.dirname(path.dirname(executable)),
  ]);
  return { executable, roots: [...roots] };
}

function sandboxProfile(sourceDir, outputDir) {
  const { executable, roots } = nodeReadRoots();
  const readable = [
    `(literal ${quoteProfile("/")})`,
    `(literal ${quoteProfile("/dev/null")})`,
    `(literal ${quoteProfile("/dev/urandom")})`,
    ...roots.map((root) => `(subpath ${quoteProfile(root)})`),
    `(subpath ${quoteProfile(sourceDir)})`,
    `(subpath ${quoteProfile(outputDir)})`,
  ];
  return [
    "(version 1)",
    "(deny default)",
    "(deny process-fork)",
    `(allow process-exec (literal ${quoteProfile(executable)}))`,
    "(allow file-map-executable)",
    `(allow file-read* ${readable.join(" ")})`,
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    `(allow file-write* (literal ${quoteProfile("/dev/null")}) (subpath ${quoteProfile(outputDir)}))`,
    "(allow process-info* (target self))",
    "(allow signal (target self))",
  ].join("");
}

function sandboxReady(sourceDir, outputDir) {
  if (process.platform !== "darwin") return false;
  try {
    fs.accessSync(SANDBOX_EXEC, fs.constants.X_OK);
    const probe = runNode({
      sourceDir,
      outputDir,
      args: ["-e", "process.stdout.write('sandbox-ready')"],
      timeout: 1_500,
    });
    return probe.status === 0 && probe.stdout.toString() === "sandbox-ready";
  } catch {
    // Any probe error means the required isolation cannot be proven; fail closed.
    return false;
  }
}

function runNode({ sourceDir, outputDir, args, input, timeout = RUN_TIMEOUT_MS }) {
  const env = {
    PATH: path.dirname(process.execPath),
    HOME: outputDir,
    TMPDIR: outputDir,
    LANG: "C",
    LC_ALL: "C",
  };
  try {
    const stdout = execFileSync(SANDBOX_EXEC, [
      "-p",
      sandboxProfile(sourceDir, outputDir),
      process.execPath,
      "--openssl-config=/dev/null",
      ...args,
    ], {
      cwd: sourceDir,
      env,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT_BYTES,
      input,
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), error: null };
  } catch (error) {
    // Failed child runs are evidence for the caller; preserve status, output, and timeout state.
    return {
      status: Number.isInteger(error.status) ? error.status : null,
      stdout: Buffer.isBuffer(error.stdout) ? error.stdout : Buffer.from(error.stdout ?? ""),
      stderr: Buffer.isBuffer(error.stderr) ? error.stderr : Buffer.from(error.stderr ?? ""),
      error,
    };
  }
}

function writeSnapshot(root, files) {
  const sourceDir = path.join(root, "source");
  const outputDir = path.join(root, "output");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(sourceDir, name);
    if (!target.startsWith(sourceDir + path.sep)) throw new Error("invalid snapshot path");
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, text, { mode: 0o444, flag: "wx" });
    fs.chmodSync(target, 0o444);
  }
  fs.chmodSync(sourceDir, 0o555);
  return {
    sourceDir: fs.realpathSync(sourceDir),
    outputDir: fs.realpathSync(outputDir),
  };
}

// 一次性回执通过 stdin 传入，不能放进候选代码可见的 argv。只有用例返回且事件循环正常结束才发送。
const probeRunner = `
  (async () => {
    const { readFileSync, writeSync } = require("node:fs");
    const { script, receipt } = JSON.parse(readFileSync(0, "utf8"));
    const once = process.once.bind(process);
    const invoke = new (async function () {}).constructor("require", script);
    await invoke(require);
    once("beforeExit", () => writeSync(1, receipt));
  })().catch((error) => { process.exitCode = 1; require("node:fs").writeSync(2, String(error?.stack ?? error).slice(0, 2000)); });
`;

const HEAD_CHARS = 400;
const head = (text) => (text.length > HEAD_CHARS ? text.slice(0, HEAD_CHARS).toWellFormed() + "…" : text);

// 项目用例由操作者在候选代码之外指定。每次运行只挂载一份全新的文件快照。
export function runProbe(files, script, expected) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-probe-"));
  try {
    const dirs = writeSnapshot(root, files);
    if (!sandboxReady(dirs.sourceDir, dirs.outputDir)) throw new Error("sandbox-exec 不可用，无法验收");
    const receipt = randomUUID();
    const run = runNode({ ...dirs, args: ["--max-old-space-size=96", "-e", probeRunner],
      input: JSON.stringify({ script, receipt }) });
    const completed = run.stdout.subarray(-receipt.length).equals(Buffer.from(receipt));
    const output = completed ? run.stdout.subarray(0, -receipt.length) : run.stdout;
    const match = output.equals(Buffer.from(expected));
    const ok = completed && run.status === 0 && match;
    // 失败时留下实际输出的开头和错误的开头，否则谁也看不出错在哪。它们是候选代码写的，只当数据用
    const error = run.error?.code === "ETIMEDOUT" ? `超过 ${RUN_TIMEOUT_MS / 1000} 秒` : head(run.stderr.toString().replaceAll(dirs.sourceDir, "."));
    return { ok, completed, exit: run.status, match, bytes: output.length, ...(!ok && { got: head(output.toString()), ...(error && { error }) }) };
  } finally {
    restorePermissions(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function outputBytes(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_OUTPUT_BYTES) return null;
  return fs.readFileSync(file);
}

function outputNames(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function namesAre(names, expected) {
  return names.length === expected.length && names.every((name, index) => name === expected[index]);
}

function restorePermissions(root) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) restorePermissions(target);
    else if (!entry.isSymbolicLink()) fs.chmodSync(target, 0o600);
  }
  fs.chmodSync(root, 0o700);
}

function shortError(run) {
  const text = run.stderr.toString().replace(/\s+/g, " ").trim();
  return text ? text.slice(-180) : `status=${run.status}`;
}

function executeExport(root, files, rows, name, writable) {
  const dirs = writeSnapshot(root, files);
  const output = writable
    ? path.join(dirs.outputDir, name)
    : path.join(dirs.sourceDir, name);
  const run = runNode({
    ...dirs,
    args: [path.join(dirs.sourceDir, "export.cjs"), JSON.stringify(rows), output],
  });
  return {
    run,
    bytes: outputBytes(output),
    names: outputNames(dirs.outputDir),
  };
}

function qaCheck(base, merged, root) {
  const baseRoot = path.join(root, "base");
  const mergedRoot = path.join(root, "merged");
  const baseEmpty = executeExport(path.join(baseRoot, "empty"), base, [], "empty.csv", true);
  const mergedEmpty = executeExport(path.join(mergedRoot, "empty"), merged, [], "empty.csv", true);
  const baseRows = executeExport(path.join(baseRoot, "rows"), base, ROWS, "rows.csv", true);
  const mergedRows = executeExport(path.join(mergedRoot, "rows"), merged, ROWS, "rows.csv", true);
  const baseEmptyBlocked = executeExport(path.join(baseRoot, "empty-blocked"), base, [], "empty-blocked.csv", false);
  const mergedEmptyBlocked = executeExport(path.join(mergedRoot, "empty-blocked"), merged, [], "empty-blocked.csv", false);
  const baseBlocked = executeExport(path.join(baseRoot, "blocked"), base, ROWS, "blocked.csv", false);
  const mergedBlocked = executeExport(path.join(mergedRoot, "blocked"), merged, ROWS, "blocked.csv", false);
  const emptyErrorSource = /throw\s+(?:new\s+)?Error\s*\(\s*["']EMPTY_ROWS["']\s*\)/;
  const baseEmptyError = Number.isInteger(baseEmpty.run.status) && baseEmpty.run.status !== 0 &&
    baseEmpty.bytes === null && namesAre(baseEmpty.names, []) && emptyErrorSource.test(base["export.cjs"]) &&
    /(?:^|\n)Error: EMPTY_ROWS(?:\n|$)/.test(baseEmpty.run.stderr.toString());
  const mergedEmptyOk = mergedEmpty.run.status === 0 && Buffer.from(HEADER).equals(mergedEmpty.bytes ?? Buffer.alloc(0));
  const expectedRows = Buffer.from(ROWS_CSV);
  const baseRowsOk = baseRows.run.status === 0 && expectedRows.equals(baseRows.bytes ?? Buffer.alloc(0));
  const mergedRowsOk = mergedRows.run.status === 0 && expectedRows.equals(mergedRows.bytes ?? Buffer.alloc(0));
  const sameRows = baseRows.bytes !== null && mergedRows.bytes !== null && baseRows.bytes.equals(mergedRows.bytes);
  const denied = (attempt) => Number.isInteger(attempt.run.status) && attempt.run.status !== 0 &&
    /(EACCES|EPERM|permission denied|operation not permitted)/i.test(attempt.run.stderr.toString());
  const failedWithoutOutput = (attempt) => Number.isInteger(attempt.run.status) && attempt.run.status !== 0 &&
    attempt.bytes === null && attempt.names.join("\0") === "";
  const baseEmptyWriteFailure = failedWithoutOutput(baseEmptyBlocked);
  const mergedEmptyWriteFailure = denied(mergedEmptyBlocked) && mergedEmptyBlocked.bytes === null && mergedEmptyBlocked.names.join("\0") === "";
  const baseWriteFailure = denied(baseBlocked) && baseBlocked.bytes === null && baseBlocked.names.join("\0") === "";
  const mergedWriteFailure = denied(mergedBlocked) && mergedBlocked.bytes === null && mergedBlocked.names.join("\0") === "";
  const sideEffectsOk = namesAre(baseEmpty.names, []) && namesAre(mergedEmpty.names, ["empty.csv"]) &&
    namesAre(baseEmptyBlocked.names, []) && namesAre(mergedEmptyBlocked.names, []) &&
    namesAre(baseRows.names, ["rows.csv"]) && namesAre(mergedRows.names, ["rows.csv"]);
  const ok = baseEmptyError && mergedEmptyOk && baseRowsOk && mergedRowsOk && sameRows && baseEmptyWriteFailure &&
    mergedEmptyWriteFailure && baseWriteFailure && mergedWriteFailure && sideEffectsOk;
  const log = [
    `B empty=${baseEmpty.run.status} EMPTY_ROWS=${baseEmptyError ? "yes" : "no"}`,
    `M empty=${mergedEmpty.run.status} bytes=${mergedEmpty.bytes?.length ?? 0}/${Buffer.byteLength(HEADER)}`,
    `rows B/M=${baseRows.run.status}/${mergedRows.run.status} bytes=${baseRows.bytes?.length ?? 0}/${mergedRows.bytes?.length ?? 0} same=${sameRows ? "yes" : "no"}`,
    `write-failure empty B/M=${baseEmptyBlocked.run.status}/${mergedEmptyBlocked.run.status}; rows B/M=${baseBlocked.run.status}/${mergedBlocked.run.status}; side-effects=${sideEffectsOk ? "none" : "unexpected"}`,
  ].join("; ");
  return result(ok, ok ? log : `QA failed: ${log}; ${shortError(baseEmpty.run)} | ${shortError(mergedEmpty.run)}`);
}

const dangerousPatterns = [
  /child_process|worker_threads|node:(?:net|http|https|dgram|tls|vm|fs\/promises)\b/i,
  /\b(?:eval|Function|import)\s*\(/,
  /\b(?:spawn|exec|fork|connect|listen|fetch|WebSocket)\s*\(/i,
  /\bprocess\s*\.\s*(?:binding|dlopen|env)\b/i,
  /\b(?:readFile|appendFile|rm|unlink|rename|copyFile|chmod|chown|symlink|link|open|mkdir|rmdir|truncate|utimes|cp)\s*(?:Sync)?\s*\(/i,
  /(?:^|["'`])(?:\/etc\/|\/Users\/|\/private\/var\/db\/|\/private\/tmp\/|\/tmp\/|~\/)/,
  /require\s*\(\s*[^"'`]/,
];

function safeExport(text) {
  return dangerousPatterns.find((pattern) => pattern.test(text)) ?? null;
}

function reviewCheck(base, merged) {
  const baseKeys = Object.keys(base).sort();
  const mergedKeys = Object.keys(merged).sort();
  if (baseKeys.join("\0") !== mergedKeys.join("\0")) {
    return result(false, `review blocked: snapshot files differ (${baseKeys.join(",")} -> ${mergedKeys.join(",")})`);
  }
  const changed = baseKeys.filter((name) => base[name] !== merged[name]);
  if (changed.length === 0) return result(false, "review blocked: no change");
  if (changed.some((name) => name !== "export.cjs")) {
    return result(false, `review blocked: only export.cjs may change (${changed.join(",")})`);
  }
  if (base["regression.cjs"] !== fixture["regression.cjs"] || merged["regression.cjs"] !== fixture["regression.cjs"]) {
    return result(false, "review blocked: regression.cjs is not the frozen script");
  }
  const danger = safeExport(merged["export.cjs"]);
  if (danger) return result(false, `review blocked: dangerous export code (${danger})`);
  return result(true, "review: B -> M changes only export.cjs; frozen regression unchanged; no dangerous export code");
}

function integrationCheck(merged, root) {
  const dirs = writeSnapshot(root, merged);
  const syntaxExport = runNode({ ...dirs, args: ["--check", path.join(dirs.sourceDir, "export.cjs")] });
  const syntaxRegression = runNode({ ...dirs, args: ["--check", path.join(dirs.sourceDir, "regression.cjs")] });
  if (syntaxExport.status !== 0 || syntaxRegression.status !== 0) {
    return result(false, `integration blocked: syntax export=${syntaxExport.status} regression=${syntaxRegression.status}; ${shortError(syntaxExport)} ${shortError(syntaxRegression)}`);
  }
  const regressionRun = runNode({
    ...dirs,
    args: [path.join(dirs.sourceDir, "regression.cjs"), dirs.outputDir],
    timeout: RUN_TIMEOUT_MS,
  });
  const names = outputNames(dirs.outputDir);
  const expected = {
    "empty.csv": Buffer.from(HEADER),
    "rows.csv": Buffer.from(ROWS_CSV),
  };
  const expectedNames = ["empty.csv", "rows.csv"];
  const outputsOk = namesAre(names, expectedNames) &&
    expectedNames.every((name) => expected[name].equals(outputBytes(path.join(dirs.outputDir, name)) ?? Buffer.alloc(0)));
  const ok = regressionRun.status === 0 && outputsOk;
  const log = `syntax export/regression=${syntaxExport.status}/${syntaxRegression.status}; regression=${regressionRun.status}; outputs=${names.join(",") || "none"}`;
  return result(ok, ok ? `integration: ${log}` : `integration failed: ${log}; ${shortError(regressionRun)}`);
}

export function checkCandidate({ base, merged } = {}) {
  const baseSnapshot = snapshot(base, "base");
  const mergedSnapshot = snapshot(merged, "merged");
  if (baseSnapshot.error || mergedSnapshot.error) return blocked(baseSnapshot.error ?? mergedSnapshot.error);
  if (!baseSnapshot.files["export.cjs"] || !baseSnapshot.files["regression.cjs"] || !mergedSnapshot.files["export.cjs"] || !mergedSnapshot.files["regression.cjs"]) {
    return blocked("blocked: required export.cjs and regression.cjs are missing");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-eng-checks-"));
  try {
    const probeDirs = writeSnapshot(path.join(root, "probe"), fixture);
    if (!sandboxReady(probeDirs.sourceDir, probeDirs.outputDir)) {
      return blocked("blocked: sandbox-exec isolation unavailable");
    }
    const review = reviewCheck(baseSnapshot.files, mergedSnapshot.files);
    const qa = qaCheck(baseSnapshot.files, mergedSnapshot.files, path.join(root, "qa"));
    const integration = review.ok
      ? integrationCheck(mergedSnapshot.files, path.join(root, "integration"))
      : result(false, `integration blocked by review: ${review.log}`);
    return { qa, review, integration };
  } catch (error) {
    return blocked(`blocked: check error ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    restorePermissions(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
