// Splits one log line into time, level and message, and turns the message into a template by masking the parts that vary.

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const LEVELS = { TRACE: "debug", DEBUG: "debug", DBG: "debug", INFO: "info", INF: "info", NOTICE: "info", WARN: "warn", WARNING: "warn", WRN: "warn", ERROR: "error", ERR: "error", SEVERE: "error", FATAL: "fatal", CRITICAL: "fatal", CRIT: "fatal", PANIC: "fatal", EMERG: "fatal", ALERT: "fatal" };
const PINO = { 10: "debug", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };

const ISO = /^\[?(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?\s*(Z|[+-]\d{2}:?\d{2})?\]?\s*/;
const SYSLOG = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+/;
const CLF = /\[(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?\]\s*/;
const EPOCH = /^\[?(\d{10})(?:\.(\d{1,6})|(\d{3}))?\]?\s+/;
const LEVEL = /^[\s\-:|]*[\[(<]?\s*(TRACE|DEBUG|DBG|INFO|INF|NOTICE|WARNING|WARN|WRN|ERROR|ERR|SEVERE|FATAL|CRITICAL|CRIT|PANIC|EMERG|ALERT)\s*[\])>]?[\s\-:|]+/i;
const CONTINUES = /^(\s+\S|Caused by:|Traceback \(most recent call last\)|\.\.\. \d+ more|[\w.$]+(Error|Exception)\b.*$|\})/;

function offset(zone) {
  if (!zone || zone === "Z") return 0;
  const sign = zone[0] === "-" ? -1 : 1, digits = zone.slice(1).replace(":", "");
  return sign * (Number(digits.slice(0, 2)) * 3600 + Number(digits.slice(2, 4)) * 60);
}

/** Read a timestamp at the start of a line. Times without a zone are read as UTC. @returns {{time: number, rest: string} | null} */
export function stamp(line, year = new Date().getUTCFullYear()) {
  let m = ISO.exec(line);
  if (m) {
    const ms = m[7] ? Number(("0." + m[7])) : 0;
    return { time: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 - offset(m[8]) + ms, rest: line.slice(m[0].length) };
  }
  m = SYSLOG.exec(line);
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) return { time: Date.UTC(year, MONTHS[m[1].toLowerCase()], +m[2], +m[3], +m[4], +m[5]) / 1000, rest: line.slice(m[0].length) };
  m = CLF.exec(line);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) {
    const zone = m[7] ? m[7].slice(0, 3) + ":" + m[7].slice(3) : "";
    return { time: Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1], +m[4], +m[5], +m[6]) / 1000 - offset(zone), rest: line.slice(0, m.index) + line.slice(m.index + m[0].length) };
  }
  m = EPOCH.exec(line);
  if (m) return { time: Number(m[1]) + (m[2] ? Number("0." + m[2]) : m[3] ? Number(m[3]) / 1000 : 0), rest: line.slice(m[0].length) };
  return null;
}

function fromJson(line) {
  let record;
  try { record = JSON.parse(line); } catch { return null; }
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const pick = (...keys) => { for (const key of keys) if (record[key] !== undefined && record[key] !== null) return record[key]; };
  const when = pick("time", "timestamp", "ts", "@timestamp", "t");
  let time = null;
  if (typeof when === "number") time = when > 1e12 ? when / 1000 : when;
  else if (typeof when === "string") { const parsed = Date.parse(when); if (!Number.isNaN(parsed)) time = parsed / 1000; }
  const rawLevel = pick("level", "severity", "lvl", "levelname");
  const level = typeof rawLevel === "number" ? PINO[Math.floor(rawLevel / 10) * 10] ?? null : LEVELS[String(rawLevel ?? "").toUpperCase()] ?? null;
  const text = pick("msg", "message", "event", "error", "err");
  const extra = pick("err", "error");
  const detail = extra && typeof extra === "object" ? extra.message ?? extra.code : typeof extra === "string" && extra !== text ? extra : null;
  const message = [typeof text === "string" ? text : JSON.stringify(text ?? record), detail].filter(Boolean).join(": ");
  return { time, level, message };
}

/**
 * @returns {{time: number|null, level: string|null, message: string, continues: boolean}}
 *   `continues` marks a line that belongs to the event before it, such as a stack-trace frame.
 */
export function line(raw, year) {
  if (raw.startsWith("{")) {
    const record = fromJson(raw);
    if (record) return { ...record, continues: false };
  }
  const stamped = stamp(raw, year);
  if (!stamped && CONTINUES.test(raw)) return { time: null, level: null, message: raw.trim(), continues: true };
  let rest = stamped ? stamped.rest : raw;
  // syslog and container prefixes: "host app[123]:" before the level
  const prefix = /^(?:[\w.-]+\s+)?[\w./-]+(?:\[\d+\])?:\s+/.exec(rest);
  let level = null;
  let found = LEVEL.exec(rest);
  if (!found && prefix) { found = LEVEL.exec(rest.slice(prefix[0].length)); if (found) rest = rest.slice(prefix[0].length); }
  if (found) { level = LEVELS[found[1].toUpperCase()]; rest = rest.slice(found[0].length); }
  else {
    const inline = /\b(?:level|severity|lvl)=["']?(\w+)/i.exec(rest);
    if (inline) level = LEVELS[inline[1].toUpperCase()] ?? null;
  }
  return { time: stamped ? stamped.time : null, level, message: rest.trim(), continues: false };
}

const WHOLE = [
  [/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "<uuid>"],
  [/^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?$/, "<ip>"],
  [/^\[?[0-9a-f:]*:[0-9a-f:]*:[0-9a-f:]+\]?(?::\d+)?$/i, "<ip>"],
  [/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/, "<time>"],
  [/^\d{2}:\d{2}:\d{2}(?:[.,]\d+)?$/, "<time>"],
  [/^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/, "<email>"],
  [/^0x[0-9a-f]+$/i, "<hex>"],
  [/^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i, "<hex>"],
  [/^[+-]?\d+(?:[.,]\d+)?(?:ns|us|µs|ms|s|m|h|b|kb|mb|gb|kib|mib|gib|%)$/i, "<n><unit>"],
  [/^[+-]?\d+(?:[.,]\d+)*$/, "<n>"],
  [/^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w+/=-]{24,}$/, "<token>"],
];

function maskToken(token) {
  const core = token.replace(/^[("'\[<{]+|[)"'\]>},;:.!?]+$/g, "");
  if (!core) return token;
  const wrap = (value) => token.replace(core, value);
  for (const [pattern, name] of WHOLE) {
    if (pattern.test(core)) return wrap(name === "<n><unit>" ? "<n>" + core.replace(/^[+-]?\d+(?:[.,]\d+)?/, "") : name);
  }
  const pair = /^([\w.-]+[=:])(.+)$/.exec(core);
  if (pair && !core.startsWith("http")) {
    const value = maskToken(pair[2]);
    if (value !== pair[2]) return wrap(pair[1] + value);
  }
  if (/\d/.test(core)) return wrap(core.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>").replace(/\d+(?:\.\d+)?/g, "<n>"));
  return token;
}

/** Mask the varying parts of a message, token by token. */
export function mask(message) {
  return message.length > 2000 ? message.slice(0, 2000).split(/\s+/).map(maskToken) : message.split(/\s+/).filter(Boolean).map(maskToken);
}

const SECRET = [
  [/\b(bearer|basic)\s+[^\s"',;]{6,}/gi, "$1 [hidden]"],
  [/\b(authorization|bearer|token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|session|cookie)(["']?\s*[:=]\s*["']?)(?!bearer\b|basic\b)([^\s"',;&]{6,})/gi, "$1$2[hidden]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}/g, "[hidden jwt]"],
  [/\b(?:sk|pk|ghp|gho|xox[abp])[-_][\w-]{16,}/g, "[hidden key]"],
];

/** Shorten a raw line and hide anything that looks like a credential before it is shown. */
export function safe(raw, limit = 300) {
  let text = raw;
  for (const [pattern, to] of SECRET) text = text.replace(pattern, to);
  return text.length > limit ? text.slice(0, limit) + ` … (+${text.length - limit} chars)` : text;
}
