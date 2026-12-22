// T964: macOS process evidence from one persistent /usr/bin/perl per thread, in place of a `ps -p` spawn per read (about 2 ms each,
// two per MBXRPC1 send). Every query is a kernel read taken when it arrives (proc_info), so nothing is cached and freshness is
// unchanged; only the spawn is gone. The kernel answers only what it proves: a pid it cannot read (another user's process, a
// zombie, a pid mid-exit) is left to ps. A reader that fails, hangs past its timeout or answers anything malformed is killed and
// answers nothing (ps reads instead); the next read starts a new one. Linux never uses it (/proc is already a file read).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

/** One pid's kernel answer: the process (birth in lease format, `ps-utc:` lstart), "gone" (proven: ESRCH from proc_info and
 *  kill 0), or undefined (not decided here, a zombie included: ps reads it). */
export type KernelRead = { ppid: number; start: string } | "gone" | undefined;

// Read per line `<seq> <pid> …`, answer `<seq> <token> …`, one token per pid. syscall 336 is proc_info: call 2 PIDINFO, flavor 3
// TBSDINFO; struct proc_bsdinfo offsets as in mcp-relay.ts (pbi_status 4, pbi_pid 12, pbi_ppid 16, pbi_start_tvsec 120; 136
// bytes). ESRCH (3) is gone only when kill 0 agrees; a live zombie gets ESRCH from proc_info but not from kill, so it answers u and
// ps (stat Z) decides. The status 5 (SZOMB) check is defensive only: this flavor does not answer a zombie today, but a kernel that
// did must never make one look alive. Numbers only are passed to syscall (perl passes a string as a pointer).
const READER_PL = [
  '$| = 1;',
  'while (my $l = <STDIN>) {',
  ' my ($q, @p) = split " ", $l; my @o = ($q);',
  ' for my $p (@p) {',
  '  if ($p !~ /^[1-9][0-9]{0,9}$/) { push @o, "u"; next }',
  '  my $b = "\\0" x 136; my $n = syscall(336, 2, 0 + $p, 3, 0, $b, 136); my $e = 0 + $!;',
  '  if ($n == 136) { my ($st) = unpack("L", substr($b, 4, 4)); my ($pid, $pp) = unpack("L L", substr($b, 12, 8)); my ($s) = unpack("Q", substr($b, 120, 8));',
  '   push @o, $pid != $p ? "u" : $st == 5 ? "g" : "p:$pp:$s" }',
  '  elsif ($n == -1 && $e == 3 && !kill(0, 0 + $p) && 0 + $! == 3) { push @o, "g" }',
  '  else { push @o, "u" }',
  ' }',
  ' print "@o\\n";',
  '}',
].join(" ");

/** Test seam: the perl (null: no reader, ps reads) and its script. Production code never reassigns either. */
export const kernelReaderSeams: { perl: string | null; script: string } = {
  perl: process.platform === "darwin" && existsSync("/usr/bin/perl") ? "/usr/bin/perl" : null, script: READER_PL,
};
/** Counts for tests and measurement: queries the reader answered, and readers started. Never reset by production code. */
export const kernelReaderStats = { answered: 0, starts: 0 };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");
/** A birth second as lease evidence: byte-identical to `ps-utc:` + `ps -o lstart=` under TZ=UTC with whitespace collapsed (ps
 *  prints p_starttime's seconds, the same field, at the same one-second precision). */
export function psUtcStart(sec: number): string {
  const d = new Date(sec * 1000);
  return `ps-utc:${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

type Pending = { seq: number; pids: number[]; resolve: (m: Map<number, KernelRead> | null) => void; timer: NodeJS.Timeout };
type Reader = { c: ChildProcess; buf: string; queue: Pending[] };
let reader: Reader | null = null, seq = 0;

/** Kill `r` (a child this module spawned) and answer every query it holds with null (ps reads them). Idempotent. */
function stop(r: Reader) {
  if (reader === r) reader = null;
  for (const p of r.queue.splice(0)) { clearTimeout(p.timer); p.resolve(null); }
  try { r.c.kill("SIGKILL"); } catch { /* already gone */ }
}

/** One answer line for `p`, or null when it is malformed in any way. */
function parse(line: string, p: Pending): Map<number, KernelRead> | null {
  const t = line.split(" ");
  if (t[0] !== String(p.seq) || t.length !== p.pids.length + 1) return null;
  const out = new Map<number, KernelRead>();
  for (let i = 0; i < p.pids.length; i++) {
    const v = t[i + 1]!, m = /^p:(\d{1,10}):(\d{1,12})$/.exec(v);
    if (m && Number(m[2]) > 0) out.set(p.pids[i]!, { ppid: Number(m[1]), start: psUtcStart(Number(m[2])) });
    else if (v === "g") out.set(p.pids[i]!, "gone");
    else if (v === "u") out.set(p.pids[i]!, undefined);
    else return null;
  }
  return out;
}

function start(): Reader | null {
  const perl = kernelReaderSeams.perl;
  if (!perl) return null;
  let c: ChildProcess;
  // A clean environment, as kernelPeer (T950): no PERL5OPT or PERL5LIB.
  try { c = spawn(perl, ["-e", kernelReaderSeams.script], { stdio: ["pipe", "pipe", "ignore"], env: { LC_ALL: "C" } }); } catch { return null; }
  const r: Reader = { c, buf: "", queue: [] };
  kernelReaderStats.starts += 1;
  // The reader never keeps its host alive; a pending query's timer does, until it is answered.
  c.unref();
  for (const s of [c.stdin, c.stdout] as unknown as ({ unref?: () => void } | null)[]) s?.unref?.();
  c.on("error", () => stop(r));
  c.on("exit", () => stop(r));
  c.stdin!.on("error", () => stop(r));
  c.stdout!.setEncoding("utf8");
  c.stdout!.on("data", (d: string) => {
    r.buf += d;
    for (let nl = r.buf.indexOf("\n"); nl >= 0; nl = r.buf.indexOf("\n")) {
      const line = r.buf.slice(0, nl), p = r.queue.shift();
      r.buf = r.buf.slice(nl + 1);
      if (!p) { stop(r); return; }
      clearTimeout(p.timer);
      const m = parse(line, p);
      if (!m) { p.resolve(null); stop(r); return; }
      kernelReaderStats.answered += 1;
      p.resolve(m);
    }
    if (r.buf.length > 1 << 16) stop(r);
  });
  return r;
}

/** Read `pids` from the kernel now. Null: no reader, or it failed, hung past `timeoutMs` or answered malformed (it was killed;
 *  the next call starts another). Each pid in the map is either decided or undefined (ps decides). */
export function readKernelProcs(pids: number[], timeoutMs: number): Promise<Map<number, KernelRead> | null> {
  if (!pids.length || timeoutMs < 1) return Promise.resolve(null);
  const r = reader ??= start();
  if (!r) return Promise.resolve(null);
  return new Promise((resolve) => {
    const p: Pending = { seq: ++seq, pids, resolve, timer: setTimeout(() => stop(r), timeoutMs) };
    r.queue.push(p);
    try { r.c.stdin!.write(`${p.seq} ${pids.join(" ")}\n`); } catch { stop(r); }
  });
}

/** Test seams: the live reader's pid (null: none running), and stopping it so the next read starts one from the seams. */
export const kernelReaderPid = (): number | null => reader?.c.pid ?? null;
export const _stopKernelReader = (): void => { if (reader) stop(reader); };
