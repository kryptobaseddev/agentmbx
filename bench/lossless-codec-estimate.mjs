import { backup, DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync, constants } from "node:zlib";
import { getEncoding } from "js-tiktoken";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";

const SOURCE = process.env.MBX_SOURCE ?? `${process.env.HOME}/.local/share/agentmbx/mbx.db`;
const OUT = process.env.MBX_CODEC_OUT ?? new URL("../temp/lossless-codec-estimate.json", import.meta.url).pathname;
const COPY = `${OUT}.copy.db`;
const round = (value) => Number(value.toFixed(3));

async function tokenCounts(texts) {
  const size = Math.ceil(texts.length / 2);
  const chunks = [texts.slice(0, size), texts.slice(size)].filter((chunk) => chunk.length > 0);
  const counts = await Promise.all(chunks.map((chunk) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { texts: chunk } });
    worker.once("message", resolve);
    worker.once("error", reject);
  })));
  return counts.flat().reduce((sum, count) => sum + count, 0);
}

async function analyze() {
  if (!existsSync(SOURCE)) throw new Error(`mailbox not found: ${SOURCE}`);
  mkdirSync(dirname(OUT), { recursive: true });
  rmSync(COPY, { force: true });
  const source = new DatabaseSync(SOURCE, { readOnly: true });
  await backup(source, COPY);
  source.close();
  const db = new DatabaseSync(COPY, { readOnly: true });
  const rows = db.prepare(`SELECT id,ts,from_addr,thread,reply_to,kind,subject,body,origin,trust,authority,received_at
    FROM messages ORDER BY thread,ts,id`).all();
  db.close();
  const rawPages = [];
  for (let i = 0; i < rows.length; i += 50) rawPages.push(JSON.stringify({ messages: rows.slice(i, i + 50), next_cursor: "cursor", has_more: i + 50 < rows.length }));
  const raw = await tokenCounts(rawPages);
  const gzipTexts = rawPages.map((page) => gzipSync(page, { level: 9 }).toString("base64"));
  const brotliTexts = rawPages.map((page) => brotliCompressSync(Buffer.from(page), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).toString("base64"));
  for (let i = 0; i < rawPages.length; i++) {
    if (gunzipSync(Buffer.from(gzipTexts[i], "base64")).toString() !== rawPages[i]) throw new Error(`gzip decode mismatch on page ${i}`);
    if (brotliDecompressSync(Buffer.from(brotliTexts[i], "base64")).toString() !== rawPages[i]) throw new Error(`brotli decode mismatch on page ${i}`);
  }
  const gzip = await tokenCounts(gzipTexts), brotli = await tokenCounts(brotliTexts);
  const sha256 = createHash("sha256").update(readFileSync(COPY)).digest("hex");
  rmSync(COPY, { force: true });
  return {
    schema: "agentmbx.lossless-codec-estimate/v1",
    source: { sha256, messages: rows.length },
    rawReplayTokens: raw,
    codecs: {
      gzipBase64: { tokens: gzip, reductionPct: round((raw - gzip) / raw * 100), decodeVerified: true },
      brotliBase64: { tokens: brotli, reductionPct: round((raw - brotli) / raw * 100), decodeVerified: true }
    },
    pageCount: rawPages.length,
    note: "Every compressed page decodes byte-for-byte to the identical raw replay page. No message text, IDs, subjects, bodies, sender addresses, or thread IDs are included in this report."
  };
}

if (!isMainThread && workerData?.texts) {
  const encoding = getEncoding("cl100k_base");
  parentPort.postMessage(workerData.texts.map((text) => encoding.encode(text).length));
} else {
  const report = await analyze();
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}
