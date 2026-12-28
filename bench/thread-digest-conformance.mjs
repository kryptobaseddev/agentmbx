import { getEncoding } from "js-tiktoken";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";

const FULL = "full";
const DIGEST = "thread-digest-v1";
const LATEST = 10;

/** Return a stable uppercase base-36 fixture ID. */
export function fixtureId(index) {
  return index.toString(36).toUpperCase().padStart(26, "0");
}

/** Create the deterministic 10,000-fact conformance fixture. */
export function createDigestFixture(count = 10_000) {
  return Array.from({ length: count }, (_, i) => ({
    id: fixtureId(i),
    thread: "fixture-thread",
    ts: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    from_addr: "sender@bench-local",
    kind: "message",
    subject: `history ${i}`,
    body: `required-fact-${i}:${"x".repeat(1024)}`,
    metadata: { facts: [`required-fact-${i}`] },
  }));
}

/** Reject a malformed or oversized signed fact declaration. */
export function validateFactDeclaration(facts) {
  if (!Array.isArray(facts) || facts.length > 32) throw new Error("invalid fact declaration");
  let bytes = 0;
  for (const fact of facts) {
    if (typeof fact !== "string" || Buffer.byteLength(fact) > 256) throw new Error("invalid fact declaration");
    bytes += Buffer.byteLength(fact);
  }
  if (bytes > 4096) throw new Error("invalid fact declaration");
}

/** Return the unchanged full-replay rows. */
export function fullReplay(messages) {
  return messages.map(({ metadata, ...row }) => row);
}

/** Return the additive digest view, or the full thread when a declaration is absent. */
export function threadDigest(messages, view = DIGEST) {
  const full = fullReplay(messages);
  if (view === FULL) return full;
  if (view !== DIGEST) throw new Error("cursor scope mismatch");
  const latest = new Set(messages.slice(-LATEST).map((message) => message.id));
  if (messages.some((message) => !latest.has(message.id) && message.metadata.facts === undefined)) return full;
  return messages.map((message) => {
    if (latest.has(message.id)) {
      const { metadata, ...row } = message;
      return { ...row, facts: [...message.metadata.facts] };
    }
    validateFactDeclaration(message.metadata.facts);
    const { body, metadata, ...row } = message;
    return { ...row, facts: [...message.metadata.facts], content_omitted: true, reason: "THREAD_DIGEST_V1" };
  });
}

/** Return whether a view may commit the full-replay catch-up checkpoint. */
export function fullCatchupCommitAllowed(view) {
  return view === FULL;
}

/** Split replay rows into deterministic 50-item pages. */
export function pages(rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += 50) out.push({ messages: rows.slice(i, i + 50), next_cursor: "cursor", has_more: i + 50 < rows.length });
  return out;
}

/** Count cl100k tokens in replay pages, using at most two tokenizer workers. */
export async function tokens(pages, encoding) {
  const texts = pages.map((page) => JSON.stringify(page));
  if (texts.length < 4) return texts.reduce((sum, text) => sum + encoding.encode(text).length, 0);
  const size = Math.ceil(texts.length / 2);
  const chunks = Array.from({ length: 2 }, (_, i) => texts.slice(i * size, (i + 1) * size)).filter((chunk) => chunk.length > 0);
  const counts = await Promise.all(chunks.map((chunk) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { texts: chunk } });
    worker.once("message", resolve);
    worker.once("error", reject);
  })));
  return counts.flat().reduce((sum, count) => sum + count, 0);
}

/** Run the fixture's model checks without asserting a production implementation. */
export async function verifyDigestFixture(messages = createDigestFixture()) {
  const encoding = getEncoding("cl100k_base");
  const full = fullReplay(messages), digest = threadDigest(messages);
  const facts = digest.flatMap((row) => row.facts ?? []);
  if (facts.length !== 10_000 || new Set(facts).size !== 10_000) throw new Error("required-fact count mismatch");
  const digestById = new Map(digest.map((row) => [row.id, row]));
  const fullById = new Map(full.map((row) => [row.id, row]));
  for (const message of messages) {
    if (!digestById.has(message.id)) throw new Error(`missing stable id ${message.id}`);
    if (fullById.get(message.id)?.body !== message.body) throw new Error(`full replay body mismatch ${message.id}`);
  }
  for (const row of digest.slice(0, -LATEST)) {
    if (row.content_omitted !== true || row.reason !== "THREAD_DIGEST_V1") throw new Error("missing elision marker");
  }
  const fullTokens = await tokens(pages(full), encoding), digestTokens = await tokens(pages(digest), encoding);
  if (digestTokens > fullTokens * 0.5) throw new Error(`token budget failed: ${digestTokens}/${fullTokens}`);
  const fallback = threadDigest(messages.map((message, i) => i === 42 ? { ...message, metadata: {} } : message));
  if (fallback.some((row) => row.content_omitted)) throw new Error("absent declaration did not force full replay");
  const empty = threadDigest(messages.slice(0, 11).map((message, i) => i === 0 ? { ...message, metadata: { facts: [] } } : message));
  if (empty[0].facts.length !== 0 || empty[0].content_omitted !== true) throw new Error("explicit empty facts were not preserved");
  if (fullCatchupCommitAllowed(DIGEST) || !fullCatchupCommitAllowed(FULL)) throw new Error("digest committed full checkpoint");
  const secondHarness = threadDigest(messages);
  if (JSON.stringify(secondHarness) !== JSON.stringify(digest)) throw new Error("harness results differ");
  for (const invalid of [undefined, Array(33).fill("x"), ["x".repeat(257)], ["x".repeat(4097)]])
    if (invalid !== undefined) {
      let refused = false;
      try { validateFactDeclaration(invalid); } catch { refused = true; }
      if (!refused) throw new Error("malformed fact declaration accepted");
    }
  return { messages: messages.length, facts: facts.length, fullTokens, digestTokens, reductionPct: (fullTokens - digestTokens) / fullTokens * 100 };
}

if (!isMainThread && workerData?.texts) {
  const encoding = getEncoding("cl100k_base");
  parentPort.postMessage(workerData.texts.map((text) => encoding.encode(text).length));
} else if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(await verifyDigestFixture(), null, 2));
}
