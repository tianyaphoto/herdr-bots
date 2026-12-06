// The bots home is BOTS_HOME (default ~/bots). Code and the bot-create guide that spell out
// ~/bots send users and agents to the wrong folder when BOTS_HOME is set (80ae55a, c59cc8e).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const files = [
  ...fs.readdirSync(path.join(root, "src")).filter((f) => f.endsWith(".mjs")).map((f) => `src/${f}`),
  "bin/bot",
  "docs/creating-bots.md",
];

const codePart = (file, line) => {
  if (file.endsWith(".md")) return line;
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) return "";
  return line.split(/\s\/\/\s/)[0];
};

test("no hard-coded ~/bots: use BOTS_HOME from src/paths.mjs", () => {
  const hits = files.flatMap((file) =>
    fs
      .readFileSync(path.join(root, file), "utf8")
      .split("\n")
      .map((line, i) => ({ file, n: i + 1, code: codePart(file, line) }))
      .filter(({ code }) => code.includes("~/bots") && !code.includes("BOTS_HOME")),
  );
  assert.equal(
    hits.length,
    0,
    `hard-coded ~/bots at ${hits.map(({ file, n }) => `${file}:${n}`).join(", ")}: interpolate BOTS_HOME (or SUPERVISOR_FILE / botDir / internal) from src/paths.mjs; in docs/creating-bots.md write $BOTS_HOME`,
  );
});
