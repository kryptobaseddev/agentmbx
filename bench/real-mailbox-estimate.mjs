import { backup, DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getEncoding } from "js-tiktoken";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";

const SOURCE = process.env.MBX_SOURCE ?? `${process.env.HOME}/.local/share/agentmbx/mbx.db`;
const OUT = process.env.MBX_ESTIMATE_OUT ?? new URL("../temp/real-mailbox-estimate.json", import.meta.url).pathname;
const COPY = `${OUT}.copy.db`;
const FACT_BYTES = 64;
const round = (value, digits = 3) => Number(value.toFixed(digits));
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const removeCopy = () => {
  for (const suffix of ["", "-shm", "-wal"]) rmSync(`${COPY}${suffix}`, { force: true });
};

async function tokenCounts(rows) {
  const texts = rows.map((row) => JSON.stringify(row));
  const size = Math.ceil(texts.length / 2);
  const chunks = [texts.slice(0, size), texts.slice(size)].filter((chunk) => chunk.length > 0);
  const counts = [];
  for (const chunk of chunks) {
    counts.push(await new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { texts: chunk } });
      worker.once("message", resolve);
      worker.once("error", reject);
    }));
  }
  return counts.flat();
}

async function analyze() {
  if (!existsSync(SOURCE)) throw new Error(`mailbox not found: ${SOURCE}`);
  mkdirSync(dirname(OUT), { recursive: true });
  removeCopy();
  const source = new DatabaseSync(SOURCE, { readOnly: true });
  await backup(source, COPY);
  source.close();
  const db = new DatabaseSync(COPY, { readOnly: true });
  const rows = db.prepare(`SELECT id,ts,from_addr,thread,reply_to,kind,subject,body,origin,trust,authority,received_at,
    EXISTS(SELECT 1 FROM deliveries d WHERE d.msg_id=messages.id AND d.state<>'acked') has_open_delivery
    FROM messages ORDER BY thread,ts,id`).all();
  const comparableRows = rows.map(({ has_open_delivery, ...row }) => row);
  const fullTokens = await tokenCounts(comparableRows);
  const latestTokens = await tokenCounts(comparableRows.map((row) => ({ ...row, facts: ["x".repeat(FACT_BYTES)] })));
  const digestTokens = await tokenCounts(comparableRows.map((row) => {
    const { body, authority, origin, trust, received_at, reply_to, ...rest } = row;
    return { ...rest, facts: ["x".repeat(FACT_BYTES)], content_omitted: true, reason: "THREAD_DIGEST_V1" };
  }));
  const outlineTokens = await tokenCounts(comparableRows.map((row) => ({ id: row.id, content_omitted: true, reason: "THREAD_OUTLINE_V1", open: { tool: "mbx_read", ids: [row.id] } })));
  const threads = new Map();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], token = fullTokens[i], sender = row.from_addr.split("@")[0];
    if (!threads.has(row.thread)) threads.set(row.thread, { rows: [], senders: new Set(), full: 0, older: 0 });
    const thread = threads.get(row.thread);
    thread.rows.push(i); thread.senders.add(sender); thread.full += token;
    if (thread.rows.length > 10) thread.older += token;
  }
  const senderIds = new Map([...new Set(rows.map((row) => row.from_addr.split("@")[0]))].sort()
    .map((sender, i) => [sender, `sender-${String(i + 1).padStart(3, "0")}`]));
  const scenarios = [0.1, 0.5, 1].map((adoption) => {
    const adopted = new Set([...senderIds.keys()].slice(0, Math.ceil(senderIds.size * adoption)));
    let total = 0, eligibleThreads = 0;
    for (const thread of threads.values()) {
      const eligible = [...thread.senders].every((sender) => adopted.has(sender));
      if (eligible) eligibleThreads++;
      const latest = new Set(thread.rows.slice(-10));
      for (const index of thread.rows) {
        if (!eligible) { total += fullTokens[index]; continue; }
        total += latest.has(index) ? latestTokens[index] : digestTokens[index];
      }
    }
    return { senderAdoptionPct: adoption * 100, eligibleThreads, estimatedTokens: total,
      reductionPct: round((fullTokens.reduce((a, b) => a + b, 0) - total) / fullTokens.reduce((a, b) => a + b, 0) * 100) };
  });
  const totalTokens = fullTokens.reduce((a, b) => a + b, 0);
  const outlineScenario = (latestFullRowsPerThread, preserveOpen) => {
    let total = 0;
    for (const thread of threads.values()) {
      const latest = new Set(thread.rows.slice(thread.rows.length - latestFullRowsPerThread));
      for (const index of thread.rows) {
        const full = latest.has(index) || (preserveOpen && rows[index].has_open_delivery === 1);
        total += full ? fullTokens[index] : outlineTokens[index];
      }
    }
    return { latestFullRowsPerThread, estimatedTokens: total,
      reductionPct: round((totalTokens - total) / totalTokens * 100) };
  };
  const outlineScenarios = [0, 1, 10].map((count) => outlineScenario(count, false));
  const outlineOpenScenarios = [0, 1, 10].map((count) => outlineScenario(count, true));
  const openMessages = rows.filter((row) => row.has_open_delivery === 1).length;
  const openTokens = fullTokens.reduce((sum, tokens, index) => sum + (rows[index].has_open_delivery === 1 ? tokens : 0), 0);
  const olderTokens = [...threads.values()].reduce((sum, thread) => sum + thread.older, 0);
  const sizes = rows.map((row) => Buffer.byteLength(row.body)).sort((a, b) => a - b);
  const report = {
    schema: "agentmbx.real-mailbox-estimate/v1",
    source: { sha256: digest(COPY), messages: rows.length, threads: threads.size },
    messageBodyBytes: { median: percentile(sizes, 0.5), p90: percentile(sizes, 0.9) },
    fullReplayTokens: totalTokens,
    olderThanNewest10PerThread: { tokenSharePct: round(olderTokens / totalTokens * 100), tokens: olderTokens },
    model: {
      latestFullRowsPerThread: 10,
      factBytesPerOlderMessage: FACT_BYTES,
      note: "Illustrative token model, not a semantic-coverage proof. Every older message in an eligible thread carries one 64-byte declared fact. Fixed cursor/page framing is excluded.",
      eligibleThreadRule: "A thread is digest-eligible only when every sender in that thread has adopted declarations. Any older message without a declaration forces full replay for the whole thread."
    },
    scenarios,
    outlineUpperBound: {
      scenarios: outlineScenarios,
      note: "Illustrative upper bound only, not semantic-coverage proof. Omitted bodies remain retrievable by stable ID; an agent must read every required body in full before recall can be claimed."
    },
    outlineWithOpenFull: {
      openMessages,
      openTokens,
      scenarios: outlineOpenScenarios,
      breakEven: (() => {
        const perOpenTokens = totalTokens / rows.length + 101800 / 10000;
        return {
          perOpenTokens,
          opensPerMessageAt50Pct: (totalTokens * 0.5 - outlineOpenScenarios[0].estimatedTokens) / perOpenTokens,
          opensPerMessageAtZeroPct: (totalTokens - outlineOpenScenarios[0].estimatedTokens) / perOpenTokens
        };
      })(),
      note: "Conservative model: every message with any unacknowledged delivery stays full, including archived deliveries. This preserves pending work but does not prove recall for historical outlines. Retrieval cost uses the real full-row token mean plus the fixture's per-query cost."
    },
    authors: "Each sender or its harness writes signed metadata.facts. A sender that declares facts incompletely leaves its whole thread on full replay.",
    privacy: "Aggregate counts only: no message IDs, subjects, bodies, envelope text, sender addresses, or thread IDs are included in this report."
  };
  db.close();
  removeCopy();
  return report;
}

if (!isMainThread && workerData?.texts) {
  const encoding = getEncoding("cl100k_base");
  parentPort.postMessage(workerData.texts.map((text) => encoding.encode(text).length));
} else {
  const { writeFileSync } = await import("node:fs");
  const report = await analyze();
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}
