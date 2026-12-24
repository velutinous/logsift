// Reads a log file once and groups its lines into templates, following the Drain idea:
// lines with the same number of tokens and the same opening are compared position by position,
// and positions that differ become wildcards.
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { line as parseLine, mask, safe } from "./parse.mjs";

const SIMILAR = 0.7;          // share of positions that must match to join a template
const SAMPLE_LINES = 8;       // line numbers kept per template
const WILD = "<*>";

export class Miner {
  constructor() {
    this.buckets = new Map();   // "length|first token" -> templates
    this.templates = [];
    this.lines = 0; this.events = 0; this.continued = 0; this.unstamped = 0;
    this.first = null; this.last = null;
    this.levels = {};
    this.current = null;
  }

  add(raw, number) {
    this.lines++;
    if (!raw.trim()) return;
    const parsed = parseLine(raw, this.year);
    if (parsed.continues && this.current) {
      this.continued++;
      const t = this.current;
      t.trailing++;
      if (!t.trace && /^(Caused by:|[\w.$]+(Error|Exception)\b)/.test(parsed.message)) t.trace = safe(parsed.message, 200);
      return;
    }
    this.events++;
    if (parsed.time === null) this.unstamped++;
    else { if (this.first === null || parsed.time < this.first) this.first = parsed.time; if (this.last === null || parsed.time > this.last) this.last = parsed.time; }
    const level = parsed.level ?? "none";
    this.levels[level] = (this.levels[level] ?? 0) + 1;
    const tokens = mask(parsed.message);
    const template = this.match(tokens);
    template.count++;
    template.levels[level] = (template.levels[level] ?? 0) + 1;
    if (template.sample.length < SAMPLE_LINES) template.sample.push(number);
    template.lastLine = number;
    if (parsed.time !== null) { template.times.push(parsed.time); template.firstTime ??= parsed.time; template.lastTime = parsed.time; }
    if (!template.example) { template.example = safe(raw); template.firstLine = number; }
    this.current = template;
  }

  match(tokens) {
    const head = tokens[0] && !tokens[0].includes("<") ? tokens[0] : "";
    const key = `${tokens.length}|${head}`;
    let bucket = this.buckets.get(key);
    if (!bucket) this.buckets.set(key, (bucket = []));
    let best = null, bestScore = 0;
    for (const candidate of bucket) {
      let same = 0;
      for (let i = 0; i < tokens.length; i++) if (candidate.tokens[i] === tokens[i]) same++;
      const score = tokens.length ? same / tokens.length : 1;
      if (score > bestScore) { best = candidate; bestScore = score; }
    }
    if (best && bestScore >= SIMILAR) {
      if (bestScore < 1) for (let i = 0; i < tokens.length; i++) if (best.tokens[i] !== tokens[i]) best.tokens[i] = WILD;
      return best;
    }
    const made = { trailingPerEvent() { return this.count ? Math.min(Math.ceil(this.trailing / this.count), 6) : 0; }, tokens, count: 0, levels: {}, sample: [], times: [], firstLine: null, lastLine: null, firstTime: null, lastTime: null, example: "", trailing: 0, trace: "" };
    bucket.push(made);
    this.templates.push(made);
    return made;
  }

  finish() {
    for (const t of this.templates) {
      t.text = t.tokens.join(" ");
      t.id = createHash("sha1").update(t.text).digest("hex").slice(0, 8);
      t.level = ["fatal", "error", "warn", "info", "debug", "none"].find((name) => t.levels[name]);
    }
    this.templates.sort((a, b) => b.count - a.count || a.firstLine - b.firstLine);
    this.byId = new Map(this.templates.map((t) => [t.id, t]));
    return this;
  }
}

const cache = new Map();

/** Read a whole file (plain or .gz) into a finished Miner. Results are reused until the file changes. */
export async function mine(path, { signal } = {}) {
  const info = statSync(path);
  if (!info.isFile()) throw new Error(`${path} is not a file.`);
  const key = `${path}|${info.size}|${info.mtimeMs}`;
  if (cache.has(key)) return cache.get(key);
  const miner = new Miner();
  miner.year = new Date(info.mtimeMs).getUTCFullYear();
  miner.bytes = info.size;
  let stream = createReadStream(path);
  if (path.endsWith(".gz")) stream = stream.pipe(createGunzip());
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  let number = 0;
  for await (const raw of reader) {
    if (signal?.aborted) { reader.close(); throw new Error("Stopped."); }
    miner.add(raw, ++number);
  }
  miner.finish();
  if (cache.size >= 4) cache.delete(cache.keys().next().value);
  cache.set(key, miner);
  return miner;
}

/** Fetch raw lines by number, for showing what a template looks like in place. */
export async function linesAt(path, wanted, context = 0, after = context) {
  const keep = new Set();
  for (const n of wanted) for (let i = n - context; i <= n + after; i++) if (i > 0) keep.add(i);
  const max = Math.max(...keep);
  let stream = createReadStream(path);
  if (path.endsWith(".gz")) stream = stream.pipe(createGunzip());
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  const out = [];
  let number = 0;
  for await (const raw of reader) {
    number++;
    if (keep.has(number)) out.push({ line: number, text: safe(raw, 500) });
    if (number >= max) { reader.close(); break; }
  }
  return out;
}
