// T896: the Claude prompt fast path on a worker thread of the hook supervisor. The supervisor waits on `flag` with its deadline, so a
// stall here is still cut off (process exit ends this thread), while an ordinary prompt costs one node start instead of two.
// flag[0]: 0 running, 1 handled, 2 not handled (run the full hook), 3 store busy. flag[1]: 1 once an answer was printed.
import { writeSync } from "node:fs";
import { workerData } from "node:worker_threads";

const { home, deadlineMs, input, ppid, flag: buffer } = workerData as { home: string; deadlineMs: number; input: Record<string, unknown>; ppid: number; flag: SharedArrayBuffer };
const flag = new Int32Array(buffer);
const finish = (code: number) => { Atomics.store(flag, 0, code); Atomics.notify(flag, 0); };
try {
  const { runPromptFastPath } = await import("./prompt-hook.ts");
  const handled = runPromptFastPath({ home, deadlineMs, input, ppid, out: (text) => { writeSync(1, text); Atomics.store(flag, 1, 1); } });
  finish(handled ? 1 : 2);
} catch (error) {
  finish(/database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String((error as Error)?.message)) ? 3 : 2);
}
