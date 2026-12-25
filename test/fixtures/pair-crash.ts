// T850: lose the HTTP response after the real receive transaction committed.
// Only the first disposable receiver preloads this fixture.
import { MbxNode } from "../../src/node.ts";

const receive = MbxNode.prototype.receive;
MbxNode.prototype.receive = function (message, via) {
  const result = receive.call(this, message, via);
  if (result === "accepted") process.exit(86);
  return result;
};
