import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createServer } from "../lib/mcp.mjs";
import { Miner, mine } from "../lib/mine.mjs";
import { line, mask, safe, stamp } from "../lib/parse.mjs";
import { bucketSize, bursts, fresh, patterns } from "../lib/report.mjs";
import { allowed, call, roots, TOOLS, UserError } from "../lib/tools.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(root, "examples", "app.log"), yesterday = join(root, "examples", "yesterday.log");
const bin = join(root, "bin", "logsift.mjs");
const here = { allowedRoots: [root], cwd: root };
const write = (text, name = "x.log") => { const file = join(mkdtempSync(join(tmpdir(), "logsift-")), name); writeFileSync(file, text); return file; };

test("timestamps: ISO with zone and fraction, syslog, access-log and epoch forms", () => {
  assert.equal(stamp("2026-01-12T10:00:00Z x").time, Date.UTC(2026, 0, 12, 10) / 1000);
  assert.equal(stamp("2026-01-12 10:00:00,250 x").time, Date.UTC(2026, 0, 12, 10) / 1000 + 0.25);
  assert.equal(stamp("[2026-01-12T12:00:00+02:00] x").time, Date.UTC(2026, 0, 12, 10) / 1000);
  assert.equal(stamp("Jan 12 10:00:00 host app[1]: x", 2026).time, Date.UTC(2026, 0, 12, 10) / 1000);
  assert.equal(stamp('1.2.3.4 - - [12/Jan/2026:11:00:00 +0100] "GET / HTTP/1.1" 200 5').time, Date.UTC(2026, 0, 12, 10) / 1000);
  assert.equal(stamp("1768212000.500 x").time, 1768212000.5);
  assert.equal(stamp("no time here"), null);
});

test("lines: level and message from text, syslog, key=value and JSON; stack frames continue the event before", () => {
  assert.deepEqual(line("2026-01-12T10:00:00Z ERROR [db] gone"), { time: Date.UTC(2026, 0, 12, 10) / 1000, level: "error", message: "[db] gone", continues: false });
  assert.equal(line("Jan 12 10:00:00 web1 nginx[99]: WARNING: upstream slow").level, "warn");
  assert.equal(line("2026-01-12T10:00:00Z level=fatal msg=boom").level, "fatal");
  const json = line('{"level":50,"time":1768212000000,"msg":"db down","err":{"message":"ECONNREFUSED"}}');
  assert.deepEqual([json.level, json.time, json.message], ["error", 1768212000, "db down: ECONNREFUSED"]);
  assert.equal(line('{"severity":"WARNING","timestamp":"2026-01-12T10:00:00Z","message":"slow"}').level, "warn");
  for (const frame of ["    at f (/srv/a.js:1:1)", "Caused by: java.io.IOException: x", "Traceback (most recent call last):", '  File "a.py", line 3, in <module>']) assert.equal(line(frame).continues, true, frame);
  assert.equal(line("plain words without a time").continues, false);
});

test("masking keeps the words and replaces what varies", () => {
  const out = (text) => mask(text).join(" ");
  assert.equal(out("user 4411 signed in from 10.2.3.4:8080 after 35ms"), "user <n> signed in from <ip> after <n>ms");
  assert.equal(out("request_id=38b42c83-5484-f3e3-2248-c1e89af9ed02 took 1.5s"), "request_id=<uuid> took <n>s");
  assert.equal(out("GET /api/orders/99812 200"), "GET /api/orders/<n> <n>");
  assert.equal(out("build=2583879654f9c79f7b997afc298a4553de3c2169 at 2026-01-12T10:00:00Z"), "build=<hex> at <time>");
  assert.equal(out("mail to someone@example.com failed (code 550)"), "mail to <email> failed (code <n>)");
  assert.equal(out("the cache was cleared"), "the cache was cleared");
});

test("credentials are hidden from every line shown, and long lines are cut", () => {
  assert.equal(safe("Authorization: Bearer FAKE-SENTINEL-abcdef0123456789 status=401"), "Authorization: Bearer [hidden] status=401");
  assert.equal(safe("login password=hunter2hunter2 ok"), "login password=[hidden] ok");
  assert.equal(safe('{"api_key":"FAKE-SENTINEL-1234567890"}'), '{"api_key":"[hidden]"}');
  assert.match(safe("x".repeat(900)), /^x{300} … \(\+600 chars\)$/);
});

test("similar lines join one template and differing words become wildcards; different lines stay apart", () => {
  const miner = new Miner();
  ["job email-1 finished in 2s", "job invoice-2 finished in 3s", "job thumbnail-9 finished in 1s", "disk is full on volume a", "completely different words appear here now"].forEach((text, i) => miner.add(`2026-01-12T10:00:0${i}Z INFO ${text}`, i + 1));
  miner.finish();
  assert.deepEqual(miner.templates.map((t) => [t.text, t.count]), [["job <*> finished in <n>s", 3], ["disk is full on volume a", 1], ["completely different words appear here now", 1]]);
  assert.match(miner.templates[0].id, /^[0-9a-f]{8}$/);
});

test("sample log: the planted story is found", async () => {
  const miner = await mine(app);
  assert.equal(miner.lines, 4331);
  assert.equal(miner.events + miner.continued, 4331);
  assert.equal(miner.continued, 100, "two stack frames for each of the 50 pricing errors");
  assert.ok(miner.templates.length < 20, `4,231 events should boil down to a handful of patterns, got ${miner.templates.length}`);
  const db = miner.templates.find((t) => t.text.includes("timed out after"));
  const price = miner.templates.find((t) => t.text.includes("failed to price order"));
  assert.deepEqual([db.count, db.level, price.count, price.level, price.trailing], [166, "error", 50, "error", 100]);

  const b = bursts(miner);
  assert.equal(b.bucketSeconds, 60);
  assert.equal(b.bursts.length, 1, "only the database outage is a burst; ordinary traffic is not");
  assert.deepEqual([b.bursts[0].id, b.bursts[0].from, b.bursts[0].to, b.bursts[0].events], [db.id, "2026-01-12T10:10:00Z", "2026-01-12T10:14:00Z", 160]);

  const late = fresh(miner);
  assert.deepEqual(late.newPatterns.map((p) => p.id), [price.id, miner.templates.find((t) => t.text.includes("is live")).id]);
  assert.ok(late.gonePatterns.some((g) => g.template.includes("nightly export")), "the report job that stopped is listed");

  const against = fresh(miner, { baseline: await mine(yesterday) });
  assert.deepEqual(against.newPatterns.slice(0, 2).map((p) => p.id), [db.id, price.id]);
  assert.equal(against.newCount, 5);
  assert.equal(against.goneCount, 0);
});

test("patterns can be filtered by level, text, time and count", async () => {
  const miner = await mine(app);
  assert.equal(patterns(miner, { level: "error" }).matched, 3);
  assert.equal(patterns(miner, { level: "problem" }).matched, 6);
  assert.deepEqual(patterns(miner, { contains: "PRICE" }).patterns.map((p) => p.count), [50]);
  assert.equal(patterns(miner, { level: "error", until: Date.UTC(2026, 0, 12, 9, 5) / 1000 }).matched, 1, "only declined cards happen in the first five minutes");
  assert.equal(patterns(miner, { level: "problem", minCount: 2 }).matched, 5);
  assert.equal(patterns(miner, { limit: 3 }).patterns.length, 3);
});

test("a rate change against a baseline is reported after scaling for file size", () => {
  const build = (errors, lines) => { const m = new Miner(); let n = 0; for (let i = 0; i < lines; i++) m.add(`2026-01-12T10:00:00Z INFO all fine here`, ++n); for (let i = 0; i < errors; i++) m.add(`2026-01-12T10:00:00Z ERROR upstream refused the call`, ++n); return m.finish(); };
  const changed = fresh(build(60, 1000), { baseline: build(6, 1000) }).changedRate;
  assert.deepEqual(changed.map((c) => [c.before, c.now]), [[6, 60]]);
  assert.deepEqual(fresh(build(12, 2000), { baseline: build(6, 1000) }).changedRate, [], "twice the errors in twice the lines is no change");
});

test("files with no timestamps still give patterns, and say why there are no bursts", async () => {
  const file = write("starting worker 1\nstarting worker 2\nstarting worker 3\nfatal: out of memory\n");
  const out = await call("logsift_overview", { path: file }, { allowedRoots: [dirname(file)] });
  assert.equal(out.result.from, null);
  assert.deepEqual(out.result.topPatterns.map((p) => [p.template, p.count]), [["starting worker <n>", 3], ["out of memory", 1]]);
  assert.equal(out.result.levels.fatal, 1);
  assert.match((await call("logsift_bursts", { path: file }, { allowedRoots: [dirname(file)] })).text, /no timestamps/);
  assert.equal(bucketSize(7200), 60);
});

test("gzip files and empty files are read", async () => {
  const gz = write(gzipSync("2026-01-12T10:00:00Z ERROR a 1\n2026-01-12T10:00:01Z ERROR a 2\n"), "old.log.gz");
  assert.equal((await mine(gz)).templates[0].count, 2);
  const empty = await mine(write(""));
  assert.deepEqual([empty.lines, empty.templates.length], [0, 0]);
});

test("raw lines come back bounded, with the stack trace that follows and no credential", async () => {
  const miner = await mine(app);
  const price = miner.templates.find((t) => t.text.includes("failed to price order"));
  const out = await call("logsift_lines", { path: "examples/app.log", pattern_id: price.id }, here);
  assert.ok(out.result.lines.length <= 60);
  assert.match(out.text, /at priceOrder \(\/srv\/app\/orders\/price\.js:88:27\)\n.*at async handle/);
  const token = miner.templates.find((t) => t.text.includes("upstream rejected"));
  const shown = await call("logsift_lines", { path: "examples/app.log", pattern_id: token.id }, here);
  assert.doesNotMatch(JSON.stringify(shown), /FAKE-SENTINEL/);
  const all = await call("logsift_overview", { path: "examples/app.log" }, here);
  assert.doesNotMatch(JSON.stringify(all), /FAKE-SENTINEL/);
  const range = await call("logsift_lines", { path: "examples/app.log", from_line: 1, to_line: 500 }, here);
  assert.equal(range.result.lines.length, 60, "a range is capped at 60 lines");
});

test("only files inside the allowed folders can be read, symlinks included", () => {
  const dir = mkdtempSync(join(tmpdir(), "logsift-root-")), outside = write("secret\n", "outside.log");
  writeFileSync(join(dir, "in.log"), "x\n");
  symlinkSync(outside, join(dir, "link.log"));
  mkdirSync(join(dir, "sub"));
  assert.ok(allowed("in.log", [dir], dir).endsWith("in.log"));
  assert.throws(() => allowed("link.log", [dir], dir), /outside the folders/);
  assert.throws(() => allowed("../" + outside.split("/").slice(-2).join("/"), [dir], dir), /outside the folders/);
  assert.throws(() => allowed(outside, [dir], dir), /outside the folders/);
  assert.throws(() => allowed("missing.log", [dir], dir), /No file at/);
  assert.throws(() => allowed(undefined, [dir], dir), UserError);
  assert.deepEqual(roots({ LOGSIFT_ROOTS: `${dir},/nope/missing` }, dir).map((r) => r.endsWith(dir.split("/").pop())), [true]);
});

test("bad arguments are refused with a message that says how to fix them", async () => {
  await assert.rejects(call("logsift_patterns", { path: "examples/app.log", since: "teatime" }, here), /not a time I can read/);
  await assert.rejects(call("logsift_lines", { path: "examples/app.log", pattern_id: "zzzzzzzz" }, here), /No pattern with id/);
  await assert.rejects(call("logsift_lines", { path: "examples/app.log" }, here), /Give pattern_id/);
  await assert.rejects(call("logsift_overview", { path: "examples/app.log", command: "rm" }, here), /no argument called command/);
  await assert.rejects(call("logsift_run", {}, here), /Unknown tool/);
});

const info = { name: "logsift", version: "test" };

test("MCP, handshake form: version is negotiated, tools are listed read-only, a call returns text and structure", async () => {
  const server = createServer({ info, env: {}, cwd: root });
  const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal((await server.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).result.protocolVersion, "2025-11-25");
  assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.ok(list.result.tools.every((t) => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false));
  assert.equal(list.result.resultType, undefined);
  const out = await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "logsift_bursts", arguments: { path: "examples/app.log" } } });
  assert.equal(out.result.isError, false);
  assert.equal(out.result.structuredContent.bursts[0].events, 160);
  assert.match(out.result.content[0].text, /160 events/);
});

test("MCP, stateless form: discover, per-request version, result type, and a refused version", async () => {
  const server = createServer({ info, env: {}, cwd: root });
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const found = await server.handle({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } });
  assert.ok(found.result.supportedVersions.includes("2026-07-28"));
  assert.deepEqual([found.result.resultType, found.result.cacheScope, typeof found.result.ttlMs], ["complete", "public", "number"]);
  const list = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } });
  assert.deepEqual([list.result.resultType, list.result.cacheScope, list.result._meta["io.modelcontextprotocol/serverInfo"].name], ["complete", "public", "logsift"]);
  const out = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { _meta: meta, name: "logsift_patterns", arguments: { path: "examples/app.log", level: "error", limit: 1 } } });
  assert.deepEqual([out.result.resultType, out.result.structuredContent.patterns[0].count], ["complete", 166]);
  const refused = await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2031-01-01" } } });
  assert.deepEqual([refused.error.code, refused.error.data.requested], [-32022, "2031-01-01"]);
  assert.ok(refused.error.data.supported.includes("2026-07-28"));
});

test("MCP errors: a file outside the folder is a tool error, an unknown tool or method is a protocol error", async () => {
  const server = createServer({ info, env: {}, cwd: root });
  const outside = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "logsift_overview", arguments: { path: "/etc/hostname" } } });
  assert.equal(outside.result.isError, true);
  assert.match(outside.result.content[0].text, /outside the folders|No file at/);
  assert.equal((await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "shell", arguments: {} } })).error.code, -32602);
  assert.equal((await server.handle({ jsonrpc: "2.0", id: 3, method: "resources/list" })).error.code, -32601);
  assert.equal((await server.handle({ id: 4, method: "tools/list" })).error.code, -32600);
});

test("the server process speaks newline-delimited JSON over standard input and output, and prints nothing else", async () => {
  const child = spawn(process.execPath, [bin, "mcp"], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write("this is not json\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "logsift_overview", arguments: { path: "examples/app.log" } } }) + "\n");
  child.stdin.end();
  const code = await new Promise((done) => child.on("close", done));
  const messages = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([code, err, messages.length], [0, "", 3]);
  assert.equal(messages.find((m) => m.id === 1).result.serverInfo.name, "logsift");
  assert.equal(messages.find((m) => m.id === null).error.code, -32700);
  const overview = messages.find((m) => m.id === 2).result;
  assert.equal(overview.structuredContent.events, 4231);
  assert.ok(overview.content[0].text.length < 8000, "462 kB of log comes back as a few kB of text");
});

test("command line: text and JSON output, and clear errors", () => {
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", cwd: root });
  assert.match(run("overview", "examples/app.log").stdout, /4331 lines, 4231 events, 13 patterns/);
  assert.equal(JSON.parse(run("bursts", "examples/app.log", "--json").stdout).bursts.length, 1);
  assert.match(run("new", "examples/app.log", "--baseline", "examples/yesterday.log").stdout, /New patterns \(5\)/);
  const missing = run("overview", "nope.log");
  assert.deepEqual([missing.status, missing.stderr], [2, "No file at nope.log.\n"]);
  assert.equal(run("explode").status, 2);
  assert.match(run("--help").stdout, /logsift mcp/);
});
