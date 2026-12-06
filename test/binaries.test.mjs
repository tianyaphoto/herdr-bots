// hc and launchd run with a different PATH than your login shell, so a bare "claude" there is an
// old build that never reports status (26b87a5, 03a57b4). Tool locations are resolved once, in
// src/paths.mjs; everything else imports CLAUDE / HC / HERDR_APP.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const TOOLS = "claude|hc|herdr-app";
const LOOKUP = new RegExp(`existsSync\\(p\\)\\)|\\|\\|\\s*"(${TOOLS})"|\\b(execFileSync|execFile|spawnSync|spawn)\\(\\s*"(${TOOLS})"`);

test("tool binaries are only located in src/paths.mjs", () => {
  const hits = fs
    .readdirSync(path.join(root, "src"))
    .filter((f) => f.endsWith(".mjs") && f !== "paths.mjs")
    .flatMap((f) =>
      fs
        .readFileSync(path.join(root, "src", f), "utf8")
        .split("\n")
        .flatMap((line, i) => (LOOKUP.test(line) ? [`src/${f}:${i + 1}`] : [])),
    );
  assert.equal(hits.length, 0, `own binary lookup at ${hits.join(", ")}: import CLAUDE / HC / HERDR_APP from src/paths.mjs (add the tool there if it's new)`);
});
