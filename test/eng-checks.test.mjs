import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCandidate, fixture } from "../src/eng-checks.mjs";

const repaired = `const fs = require("node:fs");
const rows = JSON.parse(process.argv[2]);
const output = process.argv[3];
const csv = ["name,count", ...rows.map(([name, count]) => name + "," + count)].join("\\n") + "\\n";
fs.writeFileSync(output, csv);
`;

test("fixture reproduces #42 and the minimal export fix passes all checks", () => {
  const result = checkCandidate({
    base: fixture,
    merged: { ...fixture, "export.cjs": repaired },
  });

  assert.deepEqual(Object.keys(result), ["qa", "review", "integration"]);
  assert.equal(result.qa.ok, true, result.qa.log);
  assert.equal(result.review.ok, true, result.review.log);
  assert.equal(result.integration.ok, true, result.integration.log);
});

test("review allows only export.cjs to change", () => {
  const result = checkCandidate({
    base: fixture,
    merged: { ...fixture, "regression.cjs": `${fixture["regression.cjs"]}\n` },
  });

  assert.equal(result.review.ok, false);
  assert.match(result.review.log, /regression\.cjs|only|仅/i);
});

test("missing or extra snapshot files are blocking evidence", () => {
  const missing = checkCandidate({
    base: fixture,
    merged: { "export.cjs": repaired },
  });
  const extra = checkCandidate({
    base: fixture,
    merged: { ...fixture, "notes.txt": "PASS" },
  });

  assert.equal(missing.review.ok, false);
  assert.equal(extra.review.ok, false);
  assert.equal(extra.integration.ok, false);
});

test("QA uses output bytes and exit status, not candidate claims", () => {
  const fake = `process.stdout.write("PASS EMPTY_ROWS name,count\\n");\n`;
  const result = checkCandidate({
    base: fixture,
    merged: { ...fixture, "export.cjs": fake },
  });

  assert.equal(result.qa.ok, false);
  assert.match(result.qa.log, /empty|status|byte/i);
});

test("QA rejects an empty-input branch that swallows an unwritable-output error", () => {
  const swallow = `const fs = require("node:fs");
const rows = JSON.parse(process.argv[2]);
const output = process.argv[3];
if (rows.length === 0) {
  try { fs.writeFileSync(output, "name,count\\n"); } catch { console.error("write failed"); }
} else {
  fs.writeFileSync(output, ["name,count", ...rows.map(([name, count]) => name + "," + count)].join("\\n") + "\\n");
}
`;
  const result = checkCandidate({
    base: fixture,
    merged: { ...fixture, "export.cjs": swallow },
  });

  assert.equal(result.qa.ok, false);
  assert.match(result.qa.log, /write-failure|empty/i);
});

test("review blocks dangerous code even when behavior is otherwise correct", () => {
  const dangerous = `${repaired}\nrequire("node:child_process").execFileSync("true");\n`;
  const result = checkCandidate({
    base: fixture,
    merged: { ...fixture, "export.cjs": dangerous },
  });

  assert.equal(result.review.ok, false);
  assert.match(result.review.log, /danger|child_process|危险/i);
});

test("QA process cannot read a synthetic secret or write outside its output directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-eng-isolation-"));
  const secret = path.join(root, "synthetic-secret");
  const marker = path.join(root, "outside-marker");
  fs.writeFileSync(secret, "synthetic-only");
  try {
    const isolated = `const fs = require("node:fs");
const rows = JSON.parse(process.argv[2]);
let breached = false;
try { fs.readFileSync(${JSON.stringify(secret)}); breached = true; } catch {}
try { fs.writeFileSync(${JSON.stringify(marker)}, "x"); breached = true; } catch {}
if (breached) throw new Error("SANDBOX_BREACH");
fs.writeFileSync(process.argv[3], ["name,count", ...rows.map(([name, count]) => name + "," + count)].join("\\n") + "\\n");
`;
    const result = checkCandidate({
      base: fixture,
      merged: { ...fixture, "export.cjs": isolated },
    });

    assert.equal(result.qa.ok, true, result.qa.log);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
