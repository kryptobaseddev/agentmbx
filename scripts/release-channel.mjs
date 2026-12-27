// T1119: which channel a release belongs to. Runs can finish out of order (0.5.118 published after 0.5.119), and both npm's `latest`
// and GitHub's Latest otherwise go to whichever finished last. Usage: gh api … | node scripts/release-channel.mjs <tag>
// stdin: published release tags, one per line. Prints latest, next (a prerelease) or superseded (a newer stable one is out).
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const parse = (tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number) ?? null;
const newer = (a, b) => { const i = a.findIndex((x, k) => x !== b[k]); return i >= 0 && a[i] > b[i]; };

export function releaseChannel(tag, published) {
  if (/^v\d+\.\d+\.\d+-/.test(tag)) return "next";
  const mine = parse(tag);
  if (!mine) throw new Error(`not a release tag: ${tag}`);
  return published.map(parse).some((v) => v && newer(v, mine)) ? "superseded" : "latest";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(releaseChannel(process.argv[2] ?? "", readFileSync(0, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)));
