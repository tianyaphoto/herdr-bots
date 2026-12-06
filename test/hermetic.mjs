// npm test preloads this into every test file so results don't depend on the host:
// which claude is installed (CLAUDE is resolved once, at import) or what lives in ~/bots.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-bots-test-"));
process.env.CLAUDE_BIN = "/hermetic/bin/claude";
process.env.BOTS_HOME = path.join(tmp, "bots");
process.env.CLAUDE_PROJECTS_DIR = path.join(tmp, "projects");
