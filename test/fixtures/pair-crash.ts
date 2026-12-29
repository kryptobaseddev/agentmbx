// T850, T1169: lose the HTTP response after the real receive transaction committed.
// Only the first disposable receiver preloads this fixture.
import { MbxNode } from "../../src/node.ts";

let accepted = 0;
const receive = MbxNode.prototype.receive;
MbxNode.prototype.receive = function (message, via) {
  const result = receive.call(this, message, via);
  if (result === "accepted") {
    if (process.env.TEST_PAIR_CRASH === "kill-second") {
      if (++accepted === 2) process.kill(process.pid, "SIGKILL");
    } else process.exit(86);
  }
  return result;
};
