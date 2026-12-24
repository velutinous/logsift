#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "../lib/mcp.mjs";
import { call, UserError } from "../lib/tools.mjs";

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
const HELP = `logsift ${pkg.version}: boil a huge log file down to its patterns.

  logsift overview <file>                 size, levels, top patterns, errors, bursts, what's new
  logsift patterns <file> [--level problem|error|warn|info|debug] [--contains text] [--limit n] [--since time] [--until time]
  logsift bursts <file> [--level ...]     stretches where a pattern fires far above its usual rate
  logsift new <file> [--baseline file | --split-at time]
  logsift lines <file> (--pattern id | --from n [--to n]) [--context n]
  logsift mcp                             run as an MCP server for Claude or another assistant

  --json    print the full result as JSON

From a shell, logsift reads any file you name. As an MCP server it reads only inside the folder it was
started in, or the folders listed in LOGSIFT_ROOTS.
`;

const [command, ...rest] = process.argv.slice(2);
const names = { overview: "logsift_overview", patterns: "logsift_patterns", bursts: "logsift_bursts", new: "logsift_new", lines: "logsift_lines" };
const flags = { "--level": "level", "--contains": "contains", "--limit": "limit", "--since": "since", "--until": "until", "--baseline": "baseline_path", "--split-at": "split_at", "--pattern": "pattern_id", "--from": "from_line", "--to": "to_line", "--context": "context", "--min-count": "min_count" };
const numeric = new Set(["limit", "from_line", "to_line", "context", "min_count"]);

if (!command || command === "--help" || command === "-h" || command === "help") process.stdout.write(HELP);
else if (command === "--version") console.log(pkg.version);
else if (command === "mcp") await serve({ info: { name: "logsift", title: "logsift", version: pkg.version } });
else if (names[command]) {
  const args = {};
  let asJson = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--json") asJson = true;
    else if (flags[rest[i]]) {
      const key = flags[rest[i]], value = rest[++i];
      if (value === undefined) { console.error(`${rest[i - 1]} needs a value.`); process.exit(2); }
      args[key] = numeric.has(key) ? Number(value) : value;
    } else if (rest[i].startsWith("--")) { console.error(`Unknown option ${rest[i]}. Run logsift --help.`); process.exit(2); }
    else if (!args.path) args.path = rest[i];
  }
  try {
    // a person at a shell chose the file, so any readable path is allowed
    const out = await call(names[command], args, { allowedRoots: ["/", ...("ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((d) => d + ":\\"))] });
    process.stdout.write(asJson ? JSON.stringify(out.result, null, 2) + "\n" : out.text + "\n");
  } catch (error) {
    console.error(error instanceof UserError ? error.message : `logsift could not read the file: ${error.message}`);
    process.exit(error instanceof UserError ? 2 : 1);
  }
} else { console.error(`Unknown command ${command}. Run logsift --help.`); process.exit(2); }
