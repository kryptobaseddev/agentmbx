// T968: process-evidence reads (ps, the kernel reader, /proc) must never run while this thread holds the store's write lock: a
// read can take up to its 1 s budget, and every other writer (sends, acks, the wake pass) waits behind the lock. Store.tx counts
// its open write transactions here; each process read asks noteProcRead first. With the guard on (MBX_TEST_PROC_WRITE_LOCK=1, or
// writeLockSeams.guard in a test), a read under the lock is recorded and thrown, and a process that recorded one exits non-zero.
/** Test seam: `open` is this thread's open write transactions (Store.tx maintains it); `guard` arms the check. */
export const writeLockSeams = { open: 0, guard: process.env.MBX_TEST_PROC_WRITE_LOCK === "1", violations: [] };
let reported = false;
/** Called at every process-evidence read. Under the guard, a read while a write transaction is open fails. */
export function noteProcRead(what) {
    if (!writeLockSeams.guard || writeLockSeams.open === 0)
        return;
    const at = `${what} under the store write lock\n${new Error().stack?.split("\n").slice(2, 12).join("\n") ?? ""}`;
    writeLockSeams.violations.push(at);
    if (!reported && process.env.MBX_TEST_PROC_WRITE_LOCK === "1") {
        reported = true;
        process.once("exit", () => {
            process.stderr.write(`T968: ${writeLockSeams.violations.length} process read(s) under the store write lock:\n${writeLockSeams.violations.join("\n---\n")}\n`);
            process.exitCode = 1;
        });
    }
    throw Object.assign(new Error(at), { code: "PROC_READ_UNDER_WRITE_LOCK" });
}
