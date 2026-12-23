# Task coordination over AgentMBX (task/v1): design and implementation plan

Author: AgentMBX Dev (71cf2667). Date: Sunday Dec 13, 2026 (PT). Status: phase 1 in review as PR #446 (T795); revised for Cleo Dev's review (B1-B3, AC2, N1-N8), see 7.2.
Ask (Keaton, Dec 13): AgentMBX should integrate, manage and track tasking across agents: who works on what, claim and update,
decompose, hand off, review, across the whole lifecycle, across providers, harnesses and machines.

Sources read at these exact revisions (every file:line below is from them):
- agentmbx main d9b7663 (release 0.5.65, #445 merged), worktree /workspace/agentmbx-dev/worktrees/task-coordination-v1
- cleo main 7e5d095 (#3107 merged), read-only clone /workspace/agentmbx-dev/refs/cleo
- cleo-nexus main abbb49b (via the GitHub connector), copies in /workspace/agentmbx-dev/refs/cleo-nexus@abbb49b
- /workspace/dev-house/CHARTER.md, DEV-LIFECYCLE.md, /workspace/cleo-dev/AGENT-SURVEY.md, /workspace/cleo-dev/research/{agentmbx,integration}.md

## 1. Current state

### 1.1 What already exists

AgentMBX (transport, identity, wake):
- Seven envelope kinds including task: src/envelope.ts:5. request/task/decision/alert wake; message/reply wake only with
  needs_reply or a mention; status never wakes: src/node.ts:50, src/node.ts:1462, src/mcp.ts:1822.
- task:<id> addressing reaches every live session whose session row records that CLEO task: src/node.ts:668-674 (taskAgents),
  src/node.ts:695-701 (route). The task id form is /^T\d+$/: src/presence.ts:6. A session's task and lane come from
  CLEO_TASK_ID or cleo current (1.5 s budget, fail-open): src/cleo-presence.ts:8, :46-71; mbx_identity can set it: src/mcp.ts:1548.
- role:<role> addressing by registered role: src/node.ts:689-693; lead / role:lead resolve to the owner-designated lead:
  src/lead-record.ts:193, src/receipts.ts:115.
- Body parsing finds T#### refs and /claim /done /blocked /approve directives into meta (signed, but free text and unused for
  state): src/envelope.ts:106-115.
- Host-attested sender verification "leased" | "unverified" | "cloud-delegated": src/envelope.ts:23-28; the sending host
  sets "leased" only from a held lease, never from the draft: src/node.ts:813-817. Cloud-delegated senders never count as
  the same owner: src/node.ts:1377-1380.
- P1a signed metadata (plain JSON, 4 KiB, depth 4, 64 keys), host-signed but NOT sealed: src/envelope.ts:30-32, :43-80,
  :101-103. Only the stateless relay client can set it today: src/relay-stateless.ts:296, :324, :335.
- Owner caps include task.assign; kind task/request need it for owner authority: src/envelope.ts:477-485 (capsNeeded).
- Wake decision ladder (owner authority, depth, deny, owner policy/lead grant, wake policy, same-owner default without a
  lease, else ask): src/node.ts:1341-1391.
- Idempotent sends (key recorded in the same transaction as the message): src/node.ts:796-802; MCP: src/mcp.ts:1829-1837.
- Store busy retry for "database is locked": src/store.ts:205 (busy_timeout, MBX_BUSY_TIMEOUT_MS), :247 (withBusyRetry).
- Lease-free read-only inbox under an owner inbox-read grant: src/mcp.ts:2003-2009, src/owner-inbox.ts:21, :48; CLI src/cli.ts:192.
- Handoff notes per identity carry task_refs: src/handoff.ts:20; mbx_handoff src/mcp.ts:1754-1762.
- Unanswered work mail (request/task/decision/alert or needs_reply) is named again after 30 min: src/unanswered.ts:1-18.
- Provider CLIs wired by setup: claude, codex, opencode, kimi, hermes, grok, agy: src/setup.ts:24.
- Embedding surface: agentmbx/core (openMailbox, sendMessage, MbxError) src/core.ts:25-46, :89-111, :373; agentmbx/relay
  stateless client for Nexus src/relay-stateless.ts:1-26 (package.json exports ".", "./core", "./relay").

CLEO (source of truth for tasks):
- Leased claims: four columns (claimed_by_session, claimed_by_agent, claimed_at, lease_expires_at) written only through a
  compare-and-set chokepoint; 30 min default lease renewed by holder activity; released by stop/unclaim/done/session end:
  packages/core/src/store/task-claim.ts:1-28, :35. Who may take a lease: claimAllows, packages/core/src/store/task-claim.ts:311-333
  (force; renew/release by the holder session; same session+agent; spawn hand-off allowedHolders; take-over only when expired).
- taskClaim needs a bound session (E_SESSION_UNBOUND) and returns E_TASK_CLAIMED naming the holder:
  packages/core/src/tasks/engine-wrap-ops.ts:474-512; unclaim with forceClaim audited: :514-542.
- Review verdicts are per PR, task, AC, bound to a packet hash of the head: packages/core/src/tasks/review-verdict.ts:491-523;
  an author (claim holder or assignee) cannot review its own task: packages/core/src/tasks/review-request.ts:87, :117-140.
- decomposeTask moves a leaf's text ACs into a child: packages/core/src/tasks/decompose.ts:89-101 (it does not create
  arbitrary children; tasks.add-batch does).
- The AgentMBX adapter shells out to the CLI (send/inbox/identity), kinds mirror AgentMBX, min version 0.5.62, busy deadline
  1.8 s with retry backoff: packages/core/src/orchestrate/agentmbx.ts:54, :57-76, :161, :167, :195. It has no metadata field
  (MbxSendInput :57-76). An in-process agentmbx/core transport exists (target ^0.5.64): :781, :873.
- Workers report to the lead as plain mail (subject = task id, at most 100 words): packages/core/src/orchestration/spawn-prompt.ts:1623-1625, :1641.
- cleo-rpc/v1 host handler: 51 remote ops including tasks.claim/unclaim/start/stop/update/add-batch/complete; default-deny
  exposure; org and project pins; cleo:write plus an owner-certified caller or a signed mutation grant; approve-once confirm
  tickets for tasks.delete and pipeline.stage.reset; idempotency key on every mutate (10 min); session-bound ops refused
  without a host session; caller-bound agentId: packages/runtime/src/gateway/mcp/cleo-rpc.ts:1-50, :86-142, :163-177, :255-259, :268-357.
- cleo-rpc/v1 rides AgentMBX: request mail from cleo-rpc@nexus-<org> to cleo-rpc@<host>, subject "cleo-rpc/v1 <op>",
  reply threaded, ack after reply; only verified envelopes from the Nexus key are served:
  packages/runtime/src/gateway/mcp/cleo-rpc-listener.ts:1-38, packages/runtime/src/gateway/mcp/cleo-rpc-agentmbx.ts:9-34;
  CLI cleo cloud listen: packages/cleo/src/cli/commands/cloud.ts:355-408.

Cleo Nexus (cloud hub):
- /mcp toolset cleo mounts the 51 ops as cleo_tasks_* tools; queries need cleo:read, mutations cleo:write plus an auto-approve
  grant or an owner approve-once; host must be an active enrolment of the org: docs/ops/mcp.md:100-170,
  apps/api/src/mcp/cleo-tools.ts:86-96, :179, :911-913. Approvals: apps/api/src/services/approvals.ts:10-11, :29.
- mbx_* tools for cloud-delegated mailboxes, including metadata on mbx_send and task:<id>/role: recipients:
  apps/api/src/mcp/mbx-tools.ts:79-88, :761, :909; docs/ops/mbx-bridge.md:94.
- relay_wake_v1 webhook wakes cloud identities under an auto-wake grant: docs/ops/mbx-bridge.md:178-204.

### 1.2 Exact gaps

G1. No machine-readable task message. Task state over mail is prose ("T123 done, PR 57") plus regex directives in meta
    (src/envelope.ts:111), which anyone can type. Nothing says which op, which claim generation, or which AC.
G2. Local senders cannot attach metadata: core SendInput has no metadata (src/core.ts:89-111), MCP mbx_send has none
    (src/mcp.ts:1815-1832), CLEO's MbxSendInput has none (agentmbx.ts:57-76). Only Nexus can (relay-stateless.ts:296).
G3. No claim epoch: CLEO's claim has no generation counter (task-claim.ts:4-5), so a late progress or done from a previous
    holder cannot be fenced by observers.
G4. Attribution of provider/harness: the envelope has no host-attested harness field (Meta, src/envelope.ts:21). The lease
    knows the cli, but it is not signed into mail.
G5. Task authority over mail is Nexus-only: the cleo-rpc listener serves only the Nexus key (cleo-rpc-agentmbx.ts:9-34), so a
    paired same-owner host (the Linux box) cannot claim or update a Mac mini task over AgentMBX without going through cloud.
G6. task:<id> is not project-scoped. presence.ts:6 accepts /^T\d+$/, relay-stateless.ts:283 accepts /^task:[A-Za-z0-9._-]{1,64}$/;
    the same id exists in several CLEO stores (T132 in cleo-nexus and elsewhere), so task:T132 across hosts is ambiguous.
G7. No task view. Nobody folds what was said about a task into "holder, state, blocked, reviews, done", so leads poll CLEO
    or read every message (LEAD-008 says do not poll, research/agentmbx.md).
G8. Box agents have agentmbx (0.5.63 at /home/box/.local/bin/agentmbx, verified today) but no cleo, so they cannot read or
    mutate tasks except through Cleo Dev or Nexus cleo_* (survey: Chief of Staff Dev, EscapePlan Dev).

## 2. Protocol: task/v1

### 2.1 Envelope shape

A task message is an ordinary signed v3 envelope. No new kind, no new envelope field:
- envelope.metadata.task = TaskMeta (control plane, signed, relay-readable).
- envelope.body = prose + optional one fenced block ~~~task-body/v1 {json}~~~ (content plane, sealed off-host).
- kind / needs_reply chosen by taskEnvelopeKind (2.4), subject "task/v1 <T id> <op> <stage>" (readers use metadata only).
- idempotency key "task/v1:<project|->:<task>:<op>:<stage>:<seq>" (<= 100 chars; AgentMBX scopes keys per sender).

Why metadata and not a new kind: old receivers already store and verify unknown metadata keys (checkMetadata only bounds
shape, src/envelope.ts:43-80), so task/v1 interoperates with 0.5.65 hosts today; a new kind would be rejected by checkShape
("bad kind", src/envelope.ts:215) on every older host.

TaskMeta (src/task-coord.ts:49-87, strict: unknown keys refused, src/task-coord.ts:132-201):
- common: v "task/v1", op, stage ("intent" | "applied" | "refused"), task (T id), seq (sender counter per task), project?
  (relay slug), epoch? (claim generation; required on an applied claim), expires_at (intents only, required, at most 24h after the envelope ts), code? (refused only), holder? {agent name@host,
  session?} (applied/refused claim), lease_expires_at? (applied claim).
- per op: claim mode? acquire|renew|take-over|force (take-over overrides an expired lease, force a live one; both
  are applied with the new epoch the authority issues and are fenced by the same epoch-monotonic rule; receivers before
  T986 refuse force as "bad task.mode"); progress state? active|testing|in_review|paused, pct? 0-100; block
  blocked_by? T ids, needs? owner|agent|external; decompose children (intent count) / child_ids (applied); handoff to
  (name@host or role:); review_request pr, head sha, acs [ACn], reviewer?; verdict pr, head, ac, met|unmet, packet_sha256;
  done pr?, commit?. release and unblock carry nothing extra.
- Prose (notes, reasons, child titles and ACs) is never in metadata: it is relay-readable (src/envelope.ts:101-103) and the
  charter 4a boundary says cross-project views show counts and status only.

### 2.2 Operations and stages

| op | intent (to the authority) | applied (from the authority, or the holder's own report) | refused |
|---|---|---|---|
| claim | "give me T1" (mode) | holder, epoch, lease_expires_at | E_TASK_CLAIMED + current holder |
| release | "release my claim" | claim gone | not holder |
| progress | n/a (holder reports directly) | state/pct under the holder's epoch | |
| block / unblock | holder asks for a block (blocked_by, needs) | blocked state | |
| decompose | N children in the body (title + ACs each) | child_ids CLEO created | invalid (e.g. no ACs) |
| handoff | "pass T1 to X" | to | target not live / not allowed |
| review_request | | pr, head, acs, reviewer | |
| verdict | | per AC, packet_sha256 of what was judged | packet mismatch, author |
| done | "close T1 with PR/commit" | confirmed only from the authority | gates not met |

### 2.3 Attribution

Attribution is taskActor(envelope, {senderVerified}) (src/task-coord.ts:256-286): address, agent, host, host_key (sig.key),
verification (host-attested), on_behalf_of (host-signed label), verified (receiver checked sig against its pinned key AND
from is at sig.host), leased. The payload has no actor field and the schema refuses actor/agent/by/from/harness/provider/host
(test "the schema refuses self-asserted attribution"). senderVerified must come from the receiver: MbxNode.senderEvidence
(src/node.ts:1323-1329) on a host, the relay key check in Nexus. Provider/harness becomes verifiable in phase 3 when the
sending host signs meta.harness from the held lease (G4); until then it is unknown, never guessed.

### 2.4 Addressing and wakes

- Intents go to the project's task authority mailbox (proposed cleo-tasks@<host>, or the existing cleo-rpc@<host>; open
  question Q2), kind request + needs_reply: they wake the authority under the same-owner default (src/node.ts:1349-1351).
- Applied facts go to task:<id> (every live session on the task, src/node.ts:695-701) and, for leads, to lead or role:lead.
  Most are kind status: they never wake (src/node.ts:50), so a busy task does not wake-storm its watchers.
- Wake only where someone must act (src/task-coord.ts:226-238): handoff -> kind task to the target; review_request -> request
  to the reviewer; verdict unmet -> reply + needs_reply to the author; block needs owner|agent -> request.
- Cross-project: task ids are not unique across stores (G6), so every cross-host task message carries project and phase 3
  extends task:<id> to task:<project>/<id> on the wire.

### 2.5 Ordering, idempotency, conflicts

- CLEO is the only arbiter. Two agents claiming T1 both send intents; the authority runs tasks.claim, CLEO's compare-and-set
  (task-claim.ts:4-9, :311-333) lets one win; the loser gets refused/E_TASK_CLAIMED naming the holder.
- epoch = claim generation, issued by the authority on every acquire, take-over and force (needs CLEO support, G3/Q1). Every
  holder event carries the epoch it acts under. Only the authority's applied claims set or advance the epoch; a
  non-authority claim is kept as an unconfirmed "reported" self-claim that never fences and never grants holder rights.
  Observers drop events from an older epoch (fencing), park events under a newer epoch than the confirmed claim as a
  conflict, drop holder events without an epoch, and drop holder events sent after the holder's lease_expires_at unless
  the authority renewed the lease (reduceTaskEvents in src/task-coord.ts).
- seq: per (sender, task), strictly increasing; (sender, seq) duplicates are dropped, reuse with a different payload is a
  recorded conflict. Envelope duplicates are dropped by (id, signing host key), and only after the validity and
  verification checks, so an invalid or unverified copy never hides the genuine message.
- Order, independent of delivery order and of cross-host clock skew for claim generations: pass 1 applies the authority's
  applied claims and releases in the authority's seq order; pass 2 folds everything else per sender in seq order, senders
  interleaved by envelope ts. An unparseable ts is ignored. The reducer tests run each scenario in six orders (identity,
  reversed, rotations, interleaved), helper orders() in test/task-coord.test.ts.
- Idempotency end to end: AgentMBX key per task message (src/task-coord.ts:249-253) and the same key reused as the cleo-rpc
  idempotency_key for the mapped mutation (cleo-rpc.ts:32-36, 10 min), so a retried send after "database is locked" or a
  relay redelivery never claims or closes twice.
- Confirmed vs reported: only the authority's applied claim sets the holder, only its applied release clears it, and only
  its done is confirmed. A self-claim is shown as view.reported (useful when the authority is offline); the holder's own
  release is view.release_reported (an intent note; the holder stays until the authority releases).
- isAuthority must match the pinned host key fingerprint (actor.host_key, the key the receiver verified sig against), never
  the address alone: an address is only a name.
- Pending intents are answered by an applied or refused message that replies to them (envelope reply_to), or by an
  applied message for the same op on behalf of the same sender; the authority should always set reply_to.
- The view is advisory: a read model for task views and wakes. CLEO's lease and authorKeys / review author check decide.

### 2.6 Offline and cross-machine

- Mail queues on the sending host or the relay and is delivered later (relay pull/ack, src/relay-stateless.ts:12-16).
- Intents must carry expires_at (at most 24h ahead of the envelope ts, checkIntentHorizon); the authority refuses an intent delivered after it (code "expired"), so an old claim request
  arriving after a reconnect does not grab a task someone else finished meanwhile.
- Applied facts are idempotent and fenced, so late delivery only adds history.
- The authority host is the one that runs cleo for the project (today the Mac mini). Box and cloud agents reach it through
  the relay (same-owner paired host) or through Nexus cleo_* (cloud-delegated).

## 3. CLEO as the source of truth

### 3.1 Mapping task/v1 to CLEO (adapter, phase 5)

| task/v1 intent | CLEO op (cleo-rpc/v1 name) | notes |
|---|---|---|
| claim acquire / renew / take-over | tasks.claim {taskId, agentId, renew?, takeOver?} | caller-bound agentId (cleo-rpc.ts:255-256); force needs owner approve-once |
| release | tasks.unclaim {taskId} | forceClaim only with owner approval |
| progress state active | tasks.start / tasks.update status | session-bound (cleo-rpc.ts:163-177) |
| block / unblock | tasks.update + tasks.depends | |
| decompose (children in body) | tasks.add-batch {tasks:[{parent, title, acceptance}]} | at most 50 entries (cleo-rpc.ts:184-193); applied lists child_ids |
| handoff | tasks.unclaim by holder + tasks.claim by target (allowedHolders hand-off, task-claim.ts:300-302) | Q3 |
| review_request | cleo review dispatch / request (review-request.ts) | reviewer must not be an author (:87) |
| verdict | recordReviewVerdict {prNumber, taskId, ac, verdict, reason(body), packetSha256} | review-verdict.ts:491-523; Q4 |
| done | tasks.complete with its gates | evidence atoms: forbidden kinds stay forbidden over rpc (cleo-rpc.ts:213-217) |

The adapter does not re-implement authorization: it builds a CleoRpcRequest and calls the existing handler
(createCleoRpcHandler), so the pins, grants, tickets, idempotency and session binding all apply unchanged.

### 3.2 Authorization model

- Who may claim: a verified sender (taskActor.verified) that is leased on a same-owner paired host, or a cloud-delegated
  identity holding cleo:write and a grant (Nexus path). Unverified senders: refused, never queued (like cleo-rpc ask,
  cleo-rpc.ts:390-399).
- Who may mutate a claimed task: the holder (address equals claimed_by_agent and the epoch matches) or the project lead
  under an owner lead grant (src/lead-grants.ts:229). Everyone else gets refused/not-holder.
- Verdicts: any verified non-author; CLEO's own author check is authoritative (review-request.ts:87).
- Risky ops go to the owner: take-over of a live lease (force), release of someone else's claim, tasks.delete,
  pipeline.stage.reset (approve-once confirm ticket, cleo-rpc.ts:28-31; Nexus approvals, docs/ops/mcp.md:134-150).
- Mail is data: a task message only selects an already-exposed op with typed params; it never runs commands
  (cleo-rpc.ts:47-48).

### 3.3 Agents without local cleo

- Box agent (Linux, agentmbx 0.5.63, no cleo): sends intents over the relay to the Mac mini authority; reads its task view
  from received task:<id> mail (phase 4 mbx_task_view), so it never needs cleo for status.
- Cloud agent (Grok Bot, claude.ai): Nexus cleo_tasks_* tools for queries and grant-gated mutations (docs/ops/mcp.md:100-170);
  mbx_send with metadata.task for events (mbx-tools.ts:761); woken by relay_wake_v1 (mbx-bridge.md:178-204).
- Both paths end in the same CLEO handler on the authority host, so attribution and gates are identical.

## 4. Provider / harness integration

Every provider uses the same MCP server (agentmbx mcp, tools in src/mcp.ts) or the CLI; setup wires each (src/setup.ts:24).

| harness | send | receive | woken by |
|---|---|---|---|
| Claude Code | mbx_send (task param, phase 2) | mbx_inbox / mbx_read under the session lease | prompt hook + statusline (src/prompt-hook.ts, src/setup.ts:214) |
| Codex | same MCP | same | codex hooks (src/codex-hook-trust.ts, src/codex-queue.ts) |
| OpenCode | same MCP | same | plugin + poller (src/setup.ts:1213, src/opencode-poller.ts) |
| Antigravity / Gemini (agy) | same MCP | same | agy hooks (src/agy-hook.ts, src/setup.ts:206-208) |
| Kimi | same MCP | same | kimi desktop / web adapters (src/kimi-desktop.ts, src/kimi-web.ts) |
| Grok CLI | same MCP | same | statusline wiring (src/setup.ts:214-250) |
| Hermes | same MCP | same | src/hermes-hook.ts |
| Cloud (Nexus) | Nexus mbx_send metadata | Nexus mbx_inbox | relay_wake_v1 webhook |

Per-harness wake mechanics were not re-tested for this design; the files named are where each lives.

Survey pain points and how task/v1 meets them:
1. "database is locked" on sends: store busy retry (src/store.ts:205, :247) and CLEO's 1.8 s deadline + backoff
   (agentmbx.ts:167, :195). task/v1 adds deterministic idempotency keys (2.5), so retrying is always safe, and status
   events are best-effort (a lost progress event is repaired by the next one).
2. A send without a lease can't wake a lead: fixed in the wake ladder: same owner wakes without a lease
   (src/node.ts:1349-1351, :1381-1387). Task intents are kind request, so they wake the authority on a same-owner host.
   Cloud-delegated still never wakes by default (src/node.ts:1379); Nexus auto-wake grants cover it.
3. Inbox reads need a lease: owner inbox-read grants give a lease-free read (src/mcp.ts:2003-2009). The task view (phase 4)
   is built from the host's own store and can be served under the same grant, so a lead reads task state without a lease.
4. No supported way for a teammate to wake a lead: lead / role:lead (src/lead-record.ts:193) + same-owner wakes. task/v1
   makes the wake meaningful: review_request, block needs agent, handoff are the only wake-worthy events.
5. Linux box has no cleo: covered by 3.3 (authority over relay, or Nexus).

## 5. Phased plan (PR-sized; agentmbx-only first)

P1 agentmbx: task/v1 schema, validation, helpers, reducer (built: PR #446, branch feat/task-coordination-v1, see 7).
- AC1 src/task-coord.ts exports TaskMeta, checkTaskMeta, buildTaskMetadata, readTaskMeta, taskEnvelopeKind, taskSubject,
  taskAddress, taskIdempotencyKey, taskActor, checkTaskBody, renderTaskBody, parseTaskBody, reduceTaskEvents.
- AC2 strict schema: unknown keys refused, including any actor/harness field; every op has a passing and a failing test.
- AC3 module is pure: only a type import from envelope.ts; no node:crypto, Buffer, SQLite or fs.
- AC4 exported from agentmbx/core and agentmbx/relay; dist rebuilt (check-dist clean).
- AC5 a task envelope signs, verifies, is stored by a paired host, and reads back with an attributed actor.
- AC6 reducer: authority decides claims, fencing by epoch, holder-only mutations, dedupe, seq reuse, same-epoch conflict,
  expired intents, verdicts latest per reviewer/AC, order independence. typecheck + full npm test green.

P2 agentmbx: send and read task messages from any harness.
- AC1 core SendInput gains metadata and task (TaskMetaInput); task sets kind/needs_reply/subject/idempotency via P1 helpers.
- AC2 CLI agentmbx send --task-json <file|-> with the same rules; MCP mbx_send gains task; invalid task refused before store.
- AC3 mbx_read / mbx_inbox / core read return a validated task field (or task_error) beside the message.
- AC4 tests across MCP, CLI and core; README section; no change for messages without task.

P3 agentmbx: host-attested harness and project-scoped task addresses.
- AC1 the sending host signs meta.harness (cli of the held lease: claude|codex|opencode|kimi|hermes|grok|agy) only when
  sender_verification is leased; checkShape validates it; taskActor exposes it.
- AC2 task:<project>/<id> accepted by route and relay-stateless; one TASK_RE shared by presence, relay and task-coord.
- AC3 old hosts still accept the mail (unknown meta key ignored), tested against a 0.5.65 envelope fixture.

P4 agentmbx: task views.
- AC1 agentmbx task view <T> [--project] and MCP mbx_task_view fold received task mail with reduceTaskEvents.
- AC2 authority pins: agentmbx task authority set <project> <host-key-fingerprint> (owner-signed), used as isAuthority.
- AC3 readable lease-free under an owner inbox-read grant; never marks mail read.

P5 cleo adapter (Cleo Dev reviews; cleo repo PR linked to the agentmbx PR):
- AC1 a task-authority listener (extends cleo cloud listen or a sibling) accepts task/v1 intents from verified same-owner
  leased senders and from the Nexus key, maps them (3.1) through createCleoRpcHandler, replies applied/refused.
- AC2 claim epoch: CLEO stores and returns a claim generation (Q1); applied claim carries it.
- AC3 every applied fact also goes to task:<id> as status; expired intents refused.
- AC4 tests with an agentmbx/core double (no real ~/.agentmbx), like cleo-rpc-agentmbx tests.

P6 cleo adapter: emit task/v1 facts on local mutations.
- AC1 cleo claim/start/stop/done/review verdict emit applied task/v1 (best-effort, under 1 s, fail-open: charter 4b) via
  the agentmbx/core transport (agentmbx.ts:873); MbxSendInput gains metadata.
- AC2 worker report prompt (spawn-prompt.ts:1641) switches to a progress/done task/v1 message plus prose.

P7 cleo-nexus:
- AC1 mbx_send validates metadata.task with agentmbx/relay checkTaskMeta; cloud-delegated task intents forwarded to the
  authority; nexus_task_view read tool.
- AC2 risky task ops reuse the cleo-mutation approval queue.

P8 dogfood E2E (needs the staging relay deploy, which waits on Keaton's go-ahead):
- AC1 Linux-box agent claims a Mac-mini CLEO task over the relay, reports progress, requests review; a second provider
  reviews; done is confirmed by the authority; the task view on both hosts matches CLEO.

## 6. Open questions for Cleo Dev

Q1. Claim epoch: can CLEO add an integer claim generation (incremented on acquire, take-over and force in the
    claimPredicate CAS), or should task/v1 derive one from (claimed_by_session, claimed_at)?
Q2. Authority mailbox: reuse cleo-rpc@<host> (and its listener) for task/v1 intents, or a separate cleo-tasks@<host>? And
    can the listener accept verified, leased senders from same-owner paired hosts, not only the Nexus key?
Q3. Remote callers and sessions: tasks.claim is session-bound (cleo-rpc.ts:163-177). For a box agent with no CLEO session,
    should the authority create or resume one session per sender address, and with what agentId?
Q4. Verdicts over mail: may recordReviewVerdict accept a verified remote reviewer if the packet hash matches what the host
    rebuilds, or must the reviewer run cleo on the host?
Q5. Handoff: is unclaim + claim with the hand-off allowedHolders rule (task-claim.ts:300-302) the right CLEO primitive across
    hosts, or should handoff set the assignee as well?
Q6. Decompose: map explicit children to tasks.add-batch with parent (decomposeTask only moves existing ACs, decompose.ts:89-101)?
Q7. Task id scope: which identifier is canonical for cross-host task addresses, the CLEO project id or the relay slug?
Q8. Emitting facts from CLEO mutations: in-process agentmbx/core (no CLI spawn) inside the 1 s hook budget acceptable?
Q9. Data boundary: task ids, ops and PR numbers are relay-readable in metadata. Fine for cleo/agentmbx/nexus; Axiom keeps its
    own relay per charter 4a. Agree?

## 7. Phase 1 as built

Branch feat/task-coordination-v1 off origin/main d9b7663, in /workspace/agentmbx-dev/worktrees/task-coordination-v1.
Files: src/task-coord.ts (new), test/task-coord.test.ts (new), src/core.ts and src/relay-stateless.ts (export *), dist rebuilt
(dist/task-coord.js, dist/types/task-coord.d.ts, core and relay-stateless outputs). Commit, test counts and bundle: see the
report section appended below.

### 7.1 Phase 1 results (verified Dec 13, 2026, PT)

- Pushed as PR #446 (T795), head afe6035b on feat/task-coordination-v1 (parent d9b7663): 11 files, +1806 (the local
  draft 0177e112 plus this design doc, retitled T795).
- npm run typecheck: clean. npm run check-dist: clean. test/task-coord.test.ts: 14/14. Full suite: one box-only failure,
  mcp-client-lifecycle.test.ts "proxy death preserves a reparented generation's live client pipe", which also fails on a
  clean origin/main d9b7663 checkout on this box (PID 1 is tini): an environment issue, not this change.

### 7.2 Review fixes (Cleo Dev, request changes on #446)

- B1: applied claims require epoch; only authority applied claims set/advance the epoch and the holder; non-authority
  claims go to view.reported (never fence, never grant holder rights). Tests "B1: ..." and the reworked "duplicates ..." test.
- B2: the holder's own applied release sets view.release_reported and keeps the confirmed holder; only the authority's
  applied release clears it. Test "B2: ...".
- B3: dedupe after the schema, ts and verification checks, keyed on (envelope id, signing host key). Test "B3: ...".
- AC2: one or more failing rows per op (all ten). Test "AC2: every op has a failing case ...".
- N1 two-pass order and ts validation (test "N1: ..."); N2 expires_at required on intents, 24h horizon, lease lapse with
  authority renew, holder.lease_lapsed (test "N2: ..."); N3 newer-epoch events parked as conflicts; N5 answers matched by
  reply_to or sender (test "N3 and N5: ..."); N4 TaskView documented as advisory; N6 checkDecomposeChildren (test "N6: ...");
  N7 this section and 2.5; N8 source test that src/task-coord.ts imports only relative ./*.ts modules (test "N8 ...").
