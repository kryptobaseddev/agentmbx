// T1187: a power cut at one named step of a change of identity. Only the disposable child of fresh-identity.test.ts preloads this.
import { changeSeams } from "../../src/identity-change.ts";

changeSeams.step = (name) => { if (name === process.env.TEST_CRASH_STEP) process.kill(process.pid, "SIGKILL"); };
