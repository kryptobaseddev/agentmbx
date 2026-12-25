// T968: process-evidence reads (ps, the kernel reader, /proc) must never run while this thread holds the store's write lock: a
// read can take up to its 1 s budget, and every other writer (sends, acks, the wake pass) waits behind the lock. Store.tx counts
// its open write transactions here; each process read asks noteProcRead first. With the guard on (MBX_TEST_PROC_WRITE_LOCK=1, or
// writeLockSeams.guard in a test), a read under the lock is recorded and thrown, an entry point that answers unknown under the
// lock because no evidence was read before it records one too (noteLockedMiss, T969), and a process that recorded one exits non-zero.

/** Test seam: `open` is this thread's open write transactions (Store.tx maintains it); `guard` arms the check. */
export const writeLockSeams = { open: 0, guard: process.env.MBX_TEST_PROC_WRITE_LOCK === "1", violations: [] as string[] };

let reported = false;
/** True while this thread holds the store write lock. Evidence entry points then answer from what was read before the lock (their
 *  caches) or unknown, and never read: unknown still refuses, so a cold cache costs a retry, never a read under the lock. */
export const underWriteLock = (): boolean => writeLockSeams.open > 0;

function record(at: string): void {
  writeLockSeams.violations.push(at);
  if (!reported && process.env.MBX_TEST_PROC_WRITE_LOCK === "1") {
    reported = true;
    process.once("exit", () => {
      process.stderr.write(`T968: ${writeLockSeams.violations.length} process read(s) under the store write lock:\n${writeLockSeams.violations.join("\n---\n")}\n`);
      process.exitCode = 1;
    });
  }
}
const stack = (): string => new Error().stack?.split("\n").slice(3, 13).join("\n") ?? "";

/** Called at every process-evidence read. Under the guard, a read while a write transaction is open fails. */
export function noteProcRead(what: string): void {
  if (!writeLockSeams.guard || writeLockSeams.open === 0) return;
  const at = `${what} under the store write lock\n${stack()}`;
  record(at);
  throw Object.assign(new Error(at), { code: "PROC_READ_UNDER_WRITE_LOCK" });
}

/** T969: called where an evidence entry point answers unknown under the lock because nothing read before it answers (no cache,
 *  or one too old). Under the guard that is recorded (not thrown: the caller's unknown path still runs): code under the lock
 *  must use evidence it read before the transaction. */
export function noteLockedMiss(what: string): void {
  if (writeLockSeams.guard) record(`${what} answered unknown under the store write lock (no evidence read before it)\n${stack()}`);
}
