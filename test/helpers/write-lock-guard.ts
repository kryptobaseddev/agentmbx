// T968: import this first in a test file to run it under the write-lock guard.
// A ps, kernel-reader or /proc read made while a store write transaction is open throws PROC_READ_UNDER_WRITE_LOCK. An evidence
// lookup there that answers unknown because no cache read before the lock answers it is recorded (T969). The file fails if any
// was recorded (even one a caller swallowed). The env reaches the file's RPC workers and child processes, which run under the guard too.
import { after } from "node:test";
import assert from "node:assert/strict";
import { writeLockSeams } from "../../src/write-lock.ts";

process.env.MBX_TEST_PROC_WRITE_LOCK = "1";
writeLockSeams.guard = true;
after(() => assert.deepEqual(writeLockSeams.violations, [], "a process read ran under the store write lock"));
