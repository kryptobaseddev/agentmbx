// T779 (axiom-dev-duet lesson 7): the <project>-<role> name shape is advice. The suggestion follows the prefix the
// project's identities already share (axiom-lead, axiom-qa in axiom-app suggests axiom-<role>), else the folder name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatUnboundStart, suggestedIdentityName } from "../src/identity-status.ts";
import { MbxNode } from "../src/node.ts";
import { noteProject, projectOf, registerIdentity } from "../src/registry.ts";

test("T779 suggestedIdentityName prefers a prefix two or more identities share, else the folder name", () => {
  assert.equal(suggestedIdentityName("/Users/k/axiom-analytics/axiom-app", ["axiom-lead", "axiom-qa", "axiom-dev-duet"]), "axiom-<role>");
  assert.equal(suggestedIdentityName("/Users/k/axiom-analytics/axiom-app", ["axiom-lead"]), "axiom-app-<role>", "one name is not a shared prefix");
  assert.equal(suggestedIdentityName("/Users/k/axiom-analytics/axiom-app", []), "axiom-app-<role>");
  assert.equal(suggestedIdentityName(null, []), "<project>-<role>");
  assert.equal(suggestedIdentityName("/w/x", ["drum", "bass"]), "x-<role>", "names without a dash have no prefix");
  assert.equal(suggestedIdentityName("/w/x", ["a-1", "a-2", "b-1", "b-2", "b-3"]), "b-<role>", "the most shared prefix wins");
});

test("T779 the unbound session-start text suggests the project's shared prefix", () => {
  const root = mkdtempSync(join(tmpdir(), "mbx-t779-"));
  try {
    const dir = join(root, "axiom-app");
    mkdirSync(dir);
    const home = join(root, "home");
    const node = new MbxNode(home);
    const here = projectOf(dir)!;
    for (const [name, role] of [["axiom-lead", "lead"], ["axiom-tickets", "tickets"]]) {
      registerIdentity(node.store, { name, role });
      noteProject(node.store, name, here, true);
    }
    node.close();
    const text = formatUnboundStart(home, here);
    assert.match(text, /mbx_identity \{"action":"register","name":"axiom-<role>","role":"<role>"\}/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
