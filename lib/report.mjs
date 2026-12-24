// Turns a mined log into the answers an assistant needs: an overview, the patterns, the bursts and what is new.

const BAD = new Set(["fatal", "error"]);
const STEPS = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 6 * 3600, 86400];
export const iso = (seconds) => (seconds === null || seconds === undefined ? null : new Date(seconds * 1000).toISOString().replace(".000Z", "Z"));
const share = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

function brief(t, total) {
  return {
    id: t.id, level: t.level, count: t.count, share: share(t.count, total), template: t.text.length > 400 ? t.text.slice(0, 400) + " …" : t.text,
    first: iso(t.firstTime), last: iso(t.lastTime), firstLine: t.firstLine, lines: t.sample, example: t.example,
    ...(t.trailing ? { followedBy: `${t.trailing} continuation lines (stack traces or wrapped text)` } : {}),
    ...(t.trace ? { firstTrace: t.trace } : {}),
  };
}

/** @param {{level?: string, contains?: string, limit?: number, since?: number, until?: number, minCount?: number}} [filter] */
export function patterns(miner, filter = {}) {
  const want = filter.level === "problem" ? (t) => BAD.has(t.level) || t.level === "warn" : filter.level ? (t) => t.levels[filter.level] : () => true;
  const needle = filter.contains?.toLowerCase();
  const matched = miner.templates.filter((t) => want(t) && (!needle || t.text.toLowerCase().includes(needle) || t.example.toLowerCase().includes(needle))
    && (filter.since === undefined || (t.lastTime !== null && t.lastTime >= filter.since))
    && (filter.until === undefined || (t.firstTime !== null && t.firstTime <= filter.until))
    && t.count >= (filter.minCount ?? 1));
  const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
  return { matched: matched.length, shown: Math.min(limit, matched.length), patterns: matched.slice(0, limit).map((t) => brief(t, miner.events)) };
}

export function bucketSize(range) {
  return STEPS.find((step) => range / step <= 120) ?? 86400;
}

/**
 * A burst is a stretch where a template fires far above its usual rate:
 * at least 5 events in a bucket, at least 4 times the template's median bucket (counting empty buckets),
 * and at least 6 standard deviations above it if the events arrived at random.
 */
export function bursts(miner, { limit = 15, level } = {}) {
  if (miner.first === null || miner.last === miner.first) return { bucketSeconds: null, bursts: [], note: "No time range to look for bursts in: the lines carry no timestamps, or all carry the same one." };
  const step = bucketSize(miner.last - miner.first);
  const slots = Math.floor((miner.last - miner.first) / step) + 1;
  const found = [];
  for (const t of miner.templates) {
    if (t.times.length < 5) continue;
    if (level === "problem" ? !(BAD.has(t.level) || t.level === "warn") : level && !t.levels[level]) continue;
    const counts = new Array(slots).fill(0);
    for (const time of t.times) counts[Math.floor((time - miner.first) / step)]++;
    const sorted = [...counts].sort((a, b) => a - b);
    const median = sorted[Math.floor(slots / 2)];
    const threshold = Math.max(5, 4 * Math.max(median, 1), median + 6 * Math.sqrt(Math.max(median, 1)));
    for (let i = 0; i < slots; i++) {
      if (counts[i] < threshold) continue;
      let end = i, peak = counts[i], total = 0;
      while (end < slots && counts[end] >= threshold) { peak = Math.max(peak, counts[end]); total += counts[end]; end++; }
      found.push({ id: t.id, level: t.level, template: t.text.slice(0, 300), from: iso(miner.first + i * step), to: iso(miner.first + end * step), events: total, peakPerBucket: peak, usualPerBucket: median, timesUsual: Math.round(peak / Math.max(median, 1)), shareOfTemplate: share(total, t.count), example: t.example });
      i = end;
    }
  }
  found.sort((a, b) => (BAD.has(b.level) - BAD.has(a.level)) || b.timesUsual * b.events - a.timesUsual * a.events);
  return { bucketSeconds: step, matched: found.length, bursts: found.slice(0, limit) };
}

/**
 * What is in the later part that was not in the earlier part. The earlier part is another file (`baseline`)
 * or everything before `splitAt` in the same file.
 */
export function fresh(miner, { baseline, splitAt, limit = 20 } = {}) {
  const total = miner.events;
  if (baseline) {
    const known = new Map(baseline.templates.map((t) => [t.id, t]));
    const scale = baseline.events ? miner.events / baseline.events : 1;
    const added = miner.templates.filter((t) => !known.has(t.id));
    const now = new Set(miner.templates.map((t) => t.id));
    const gone = baseline.templates.filter((t) => !now.has(t.id));
    const changed = miner.templates.filter((t) => known.has(t.id) && t.count >= 5)
      .map((t) => ({ t, before: known.get(t.id).count, ratio: t.count / Math.max(known.get(t.id).count * scale, 0.5) }))
      .filter((x) => x.ratio >= 3 || x.ratio <= 1 / 3).sort((a, b) => Math.abs(Math.log(b.ratio)) - Math.abs(Math.log(a.ratio)));
    return {
      comparedWith: "baseline file", newPatterns: order(added).slice(0, limit).map((t) => brief(t, total)), newCount: added.length,
      gonePatterns: gone.slice(0, limit).map((t) => ({ id: t.id, level: t.level, countBefore: t.count, template: t.text.slice(0, 300) })), goneCount: gone.length,
      changedRate: changed.slice(0, limit).map((x) => ({ id: x.t.id, level: x.t.level, template: x.t.text.slice(0, 300), before: x.before, now: x.t.count, timesExpected: Math.round(x.ratio * 10) / 10 })),
      note: "Rates are compared after scaling for the two files' sizes.",
    };
  }
  if (miner.first === null) return { newPatterns: [], note: "The lines carry no timestamps, so there is no earlier and later part. Pass a baseline file instead." };
  const cut = splitAt ?? miner.first + (miner.last - miner.first) * 0.75;
  const added = miner.templates.filter((t) => t.firstTime !== null && t.firstTime >= cut);
  const stopped = miner.templates.filter((t) => t.lastTime !== null && t.lastTime < cut && t.count >= 5);
  return {
    comparedWith: `everything before ${iso(cut)}${splitAt ? "" : " (the first three quarters of the time range)"}`,
    newPatterns: order(added).slice(0, limit).map((t) => brief(t, total)), newCount: added.length,
    gonePatterns: stopped.slice(0, limit).map((t) => ({ id: t.id, level: t.level, countBefore: t.count, last: iso(t.lastTime), template: t.text.slice(0, 300) })), goneCount: stopped.length,
  };
}

const rank = { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, none: 5 };
const order = (list) => [...list].sort((a, b) => rank[a.level] - rank[b.level] || b.count - a.count);

export function overview(miner, path) {
  const problems = patterns(miner, { level: "problem", limit: 8 });
  const top = patterns(miner, { limit: 8 });
  const burst = bursts(miner, { limit: 5 });
  const news = miner.first === null ? null : fresh(miner, { limit: 5 });
  const covered = top.patterns.reduce((sum, p) => sum + p.count, 0);
  return {
    file: path, bytes: miner.bytes, lines: miner.lines, events: miner.events, continuationLines: miner.continued,
    from: iso(miner.first), to: iso(miner.last), withoutTimestamp: miner.unstamped,
    levels: miner.levels, patterns: miner.templates.length,
    topPatterns: top.patterns, topCoverage: share(covered, miner.events),
    problemPatterns: problems.patterns, problemPatternCount: problems.matched,
    bursts: burst.bursts, bucketSeconds: burst.bucketSeconds,
    newLate: news ? { comparedWith: news.comparedWith, count: news.newCount, patterns: news.newPatterns } : null,
  };
}

/** A compact plain-text rendering, so an assistant reads tens of lines instead of the file. */
export function text(kind, result) {
  const out = [];
  const one = (p) => {
    out.push(`  [${p.id}] ${String(p.level).toUpperCase()} ×${p.count}${p.share !== undefined ? ` (${p.share}%)` : ""}  ${p.template}`);
    if (p.first) out.push(`      ${p.first} to ${p.last}, first at line ${p.firstLine}`);
    if (p.firstTrace) out.push(`      trace: ${p.firstTrace}`);
    if (p.followedBy) out.push(`      followed by ${p.followedBy}`);
    out.push(`      e.g. ${p.example}`);
  };
  const burst = (b) => out.push(`  [${b.id}] ${String(b.level).toUpperCase()} ${b.from} to ${b.to}: ${b.events} events, peak ${b.peakPerBucket} per bucket against a usual ${b.usualPerBucket} (${b.timesUsual}×)`, `      ${b.template}`);
  if (kind === "overview") {
    out.push(`${result.file}: ${result.lines} lines, ${result.events} events, ${result.patterns} patterns${result.from ? `, ${result.from} to ${result.to}` : ", no timestamps found"}`);
    out.push(`Levels: ${Object.entries(result.levels).map(([k, v]) => `${k} ${v}`).join(", ")}${result.continuationLines ? `. ${result.continuationLines} continuation lines folded into their events.` : ""}`, "");
    out.push(`Top patterns (these ${result.topPatterns.length} cover ${result.topCoverage}% of events):`); result.topPatterns.forEach(one);
    out.push("", `Error and warning patterns (${result.problemPatternCount}):`); result.problemPatterns.forEach(one); if (!result.problemPatterns.length) out.push("  none");
    out.push("", `Bursts${result.bucketSeconds ? ` (buckets of ${result.bucketSeconds}s)` : ""}:`); result.bursts.forEach(burst); if (!result.bursts.length) out.push("  none");
    if (result.newLate) { out.push("", `New compared with ${result.newLate.comparedWith} (${result.newLate.count}):`); result.newLate.patterns.forEach(one); if (!result.newLate.patterns.length) out.push("  none"); }
  } else if (kind === "patterns") {
    out.push(`${result.matched} patterns match, showing ${result.shown}:`); result.patterns.forEach(one);
  } else if (kind === "bursts") {
    out.push(result.note ?? `${result.matched} bursts (buckets of ${result.bucketSeconds}s), showing ${result.bursts.length}:`); result.bursts.forEach(burst);
  } else if (kind === "new") {
    if (result.note && !result.comparedWith) out.push(result.note);
    else {
      out.push(`Compared with ${result.comparedWith}.`, "", `New patterns (${result.newCount}):`); result.newPatterns.forEach(one); if (!result.newPatterns.length) out.push("  none");
      out.push("", `Patterns that stopped (${result.goneCount}):`); result.gonePatterns.forEach((g) => out.push(`  [${g.id}] ${String(g.level).toUpperCase()} ×${g.countBefore} before  ${g.template}`)); if (!result.gonePatterns.length) out.push("  none");
      if (result.changedRate) { out.push("", "Patterns whose rate changed at least 3×:"); result.changedRate.forEach((c) => out.push(`  [${c.id}] ${String(c.level).toUpperCase()} ${c.before} before, ${c.now} now (${c.timesExpected}× expected)  ${c.template}`)); if (!result.changedRate.length) out.push("  none"); }
    }
  } else if (kind === "lines") {
    out.push(`[${result.id}] ${result.template}`, `${result.count} events; showing ${result.lines.length} lines:`);
    let previous = 0;
    for (const l of result.lines) { if (previous && l.line > previous + 1) out.push("  …"); out.push(`  ${l.line}: ${l.text}`); previous = l.line; }
  }
  return out.join("\n");
}
