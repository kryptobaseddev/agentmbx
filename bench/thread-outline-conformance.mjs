import { getEncoding } from "js-tiktoken";
import { createDigestFixture, fullCatchupCommitAllowed, fullReplay, pages, tokens } from "./thread-digest-conformance.mjs";

const FULL = "full";
const OUTLINE = "thread-outline-v1";
const OPEN_MESSAGES = 1000;

/** Return the additive outline view, preserving open deliveries in full. */
export function threadOutline(messages, openIds, view = OUTLINE) {
  const full = fullReplay(messages);
  if (view === FULL) return full;
  if (view !== OUTLINE) throw new Error("cursor scope mismatch");
  return messages.map((message) => {
    if (openIds.has(message.id)) {
      const { metadata, ...row } = message;
      return row;
    }
    return { id: message.id, content_omitted: true, reason: "THREAD_OUTLINE_V1", open: { tool: "mbx_read", ids: [message.id] } };
  });
}

/** Retrieve exact required facts by stable ID and caller-supplied exact query. */
export function selectFacts(messages, queries) {
  const index = new Map();
  for (const message of messages) {
    const key = message.body.slice(0, message.body.indexOf(":") + 1);
    const matches = index.get(key) ?? [];
    matches.push(message);
    index.set(key, matches);
  }
  return queries.map((query) => {
    const matches = index.get(query) ?? [];
    if (matches.length !== 1) throw new Error(`expected one exact match for ${query}`);
    const message = matches[0];
    const at = message.body.indexOf(query);
    return { id: message.id, text: message.body.slice(at, at + query.length) };
  });
}

/** Run outline and exact-retrieval checks, including query and retrieval tokens in the total. */
export async function verifyOutlineFixture(messages = createDigestFixture()) {
  const encoding = getEncoding("cl100k_base");
  const openIds = new Set(messages.slice(-OPEN_MESSAGES).map((message) => message.id));
  const full = fullReplay(messages);
  const outline = threadOutline(messages, openIds);
  const fullById = new Map(full.map((row) => [row.id, row]));
  const queries = messages.map((_, index) => `required-fact-${index}:`);
  const recall = selectFacts(messages, queries);
  if (recall.length !== 10_000 || new Set(recall.map((row) => row.text)).size !== 10_000) throw new Error("required-fact recall mismatch");
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (fullById.get(message.id)?.body !== message.body) throw new Error(`full replay body mismatch ${message.id}`);
    if (recall[i].id !== message.id || recall[i].text !== `required-fact-${i}:`) throw new Error(`fact retrieval mismatch ${message.id}`);
    if (openIds.has(message.id) && outline[i].body !== message.body) throw new Error(`open delivery body mismatch ${message.id}`);
    if (!openIds.has(message.id) && (outline[i].content_omitted !== true || outline[i].reason !== "THREAD_OUTLINE_V1"
      || outline[i].open?.tool !== "mbx_read" || outline[i].open?.ids?.[0] !== message.id)) throw new Error(`missing outline marker ${message.id}`);
  }
  const fullTokens = await tokens(pages(full), encoding);
  const outlineTokens = await tokens(pages(outline), encoding);
  const recallTokens = await tokens(pages(recall), encoding);
  const queryTokens = await tokens(pages(queries.map((query) => ({ query }))), encoding);
  const totalTokens = outlineTokens + recallTokens + queryTokens;
  if (totalTokens > fullTokens * 0.5) throw new Error(`token budget failed: ${totalTokens}/${fullTokens} (outline ${outlineTokens}, recall ${recallTokens}, queries ${queryTokens})`);
  if (fullCatchupCommitAllowed(OUTLINE) || !fullCatchupCommitAllowed(FULL)) throw new Error("outline committed full checkpoint");
  let refused = false;
  try { threadOutline(messages, openIds, "other-view"); } catch { refused = true; }
  if (!refused) throw new Error("unknown outline view accepted");
  const secondHarness = threadOutline(messages, openIds);
  const secondRecall = selectFacts(messages, queries);
  if (JSON.stringify(secondHarness) !== JSON.stringify(outline) || JSON.stringify(secondRecall) !== JSON.stringify(recall)) throw new Error("harness results differ");
  const opensPerMessageAt50Pct = (fullTokens * 0.5 - outlineTokens) / (recallTokens + queryTokens);
  const opensPerMessageAtZeroPct = (fullTokens - outlineTokens) / (recallTokens + queryTokens);
  return { messages: messages.length, openMessages: openIds.size, recalledFacts: recall.length, fullTokens, outlineTokens, recallTokens, queryTokens, totalTokens, reductionPct: (fullTokens - totalTokens) / fullTokens * 100,
    breakEven: { opensPerMessageAt50Pct, opensPerMessageAtZeroPct } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(await verifyOutlineFixture(), null, 2));
}
