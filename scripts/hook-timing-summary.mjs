#!/usr/bin/env node
// Summarise MBX_HOOK_TIMING_LOG lines (one JSON object per supervised hook): per-event and overall count, p50/p90/p99/max of the hook's wall time
// as the supervisor saw it (ms) and of the whole supervisor process (total_ms, which includes starting node), outcomes, and the slowest hooks.
// Usage: node scripts/hook-timing-summary.mjs <log> [production-deadline-ms, default 6000]
import { existsSync, readFileSync } from "node:fs";
const file = process.argv[2];
if (!file || !existsSync(file)) { console.log("no hook timing log" + (file ? ": " + file : "")); process.exit(0); }
const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
const q = (a, p) => a.length ? a[Math.min(a.length - 1, Math.ceil(p * a.length) - 1)] : 0;
const stat = (rs, key) => { const a = rs.map(r => r[key]).sort((x, y) => x - y); return { p50: q(a, .5), p90: q(a, .9), p99: q(a, .99), max: a.at(-1) ?? 0 }; };
// Tests of the deadline itself pass their own MBX_HOOK_DEADLINE_MS (1, 1200, 2500 ms) and are killed on purpose: leave them out of the statistics.
const PROD = Number(process.argv[3] ?? 6000), all = rows.slice();
rows.splice(0, rows.length, ...all.filter(r => r.deadline >= PROD - 50 && r.deadline <= PROD));
console.log("(" + (all.length - rows.length) + " hooks that ran with a deliberately different deadline are left out)");
const by = new Map(); for (const r of rows) { const k = r.event + "/" + r.cli; (by.get(k) ?? by.set(k, []).get(k)).push(r); }
const line = (name, rs) => { const h = stat(rs, "ms"), t = stat(rs, "total_ms"), skipped = rs.filter(r => r.outcome !== "pass").length;
  return name.padEnd(28) + String(rs.length).padStart(5) + "  hook ms p50/p90/p99/max " + [h.p50, h.p90, h.p99, h.max].join("/").padEnd(18) + " process ms p50/p99/max " + [t.p50, t.p99, t.max].join("/").padEnd(16) + " skipped/forwarded " + skipped; };
console.log("hook timings (" + rows.length + " supervised hooks), deadline(s) " + [...new Set(rows.map(r => r.deadline))].join(","));
console.log(line("ALL", rows)); for (const [k, rs] of [...by].sort()) console.log(line(k, rs));
const outcomes = {}; for (const r of rows) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1; console.log("outcomes", JSON.stringify(outcomes));
console.log("slowest 10:"); for (const r of [...rows].sort((a, b) => b.total_ms - a.total_ms).slice(0, 10)) console.log("  " + r.event + "/" + r.cli + " hook " + r.ms + " ms, process " + r.total_ms + " ms, " + r.outcome + (r.status === null ? "" : ", exit " + r.status));
