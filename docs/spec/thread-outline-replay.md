# Thread-outline replay with exact retrieval

Status: proposed for PR CI (T1136). Protocol, guide and the disclosure fix are committed at `34e6f147`; source review has no remaining blocker. Generated-dist rebuilding, focused regression execution, PR CI and real-harness savings claims are not yet approved.

## Goal

Add an additive, versioned `thread-outline-v1` replay view that reduces cl100k tokens sent to agents by at least 50% against current compact replay, including the cost of exact required-fact retrieval. Full replay remains available and unchanged as the lossless fallback.

## Non-goals

No LLM, generated summary, NATS dependency, provider-local memory, sender fact declaration, migration, or lossy compression is used. Unknown required facts cannot be inferred from an outline; recall is driven by the caller's task and exact queries.

## Invariants

- Full replay behavior, cursor semantics, and `CATCHUP_FILTER` do not change.
- Every elided message retains its stable ID and exact full body and envelope for later read and replay.
- Open or unacknowledged deliveries remain in the existing full compact-row form.
- Required facts are exact source substrings, never paraphrased or generated.
- Outline pages never advance the full-replay catch-up checkpoint.
- Exact body disclosure is recorded for the reading session without changing delivery read or acknowledgement state.
- A caller receives an exact match only after its disclosure transaction commits.
- Sender sealing, host private keys, mailbox ownership, visibility rules, and authorization are unchanged.

## Requirements

The protocol MUST preserve open deliveries and full replay, keep stable-ID exact retrieval for every elided message, return only exact source substrings for caller queries, include query and retrieval tokens in the token budget, and refuse missing, ambiguous or truncated matches. It MUST NOT claim recall for unknown directives or advance the full-replay checkpoint from outline pages. Exact retrieval MUST use the existing disclosure/provenance accounting on both MCP and CLI transports, while ordinary and task searches retain their read-only snapshots.

## Outline algorithm

For each visible message, first preserve every open or unacknowledged delivery in full. For every other message, return only its stable `id` with `content_omitted: true` and `reason: "THREAD_OUTLINE_V1"`; omit every other field only in this view. Full replay remains available for every message and returns all original compact-row fields and bodies; `mbx_read` returns the exact body and signed envelope by stable ID. Each elided row includes `open: {tool: "mbx_read", ids: [<id>]}` so the caller can open it.

The view carries no facts that the caller did not request. No recent-message full-body allowance is required by the model.

## Exact retrieval

A caller supplies exact task-relevant queries. Retrieval returns each matching stable message ID and the exact source substring for the query. A required fact query must produce exactly one match; zero, ambiguous or truncated matches fail and never silently shorten a result. Retrieval never returns a generated answer or a semantic approximation.

Exact body disclosure uses the same provenance accounting as replay and full reads, but does not mark the message read or acknowledged. The caller uses `mbx_read` for current trust and policy before acting on a returned request. CLI output is emitted only after the outer disclosure transaction commits, so a failed commit cannot produce a match whose disclosure was rolled back.

Queries and returned snippets count in the conformance token budget. A caller that cannot name a required query uses full replay. The protocol does not claim that arbitrary unknown directives can be recovered from outlines.

## Cursor and checkpoint behavior

The outline cursor filter includes `view: "thread-outline-v1"`, so it cannot be mixed with full replay or another view. Outline pages do not advance the full-replay checkpoint. Restart recomputes from durable mailbox state and never depends on harness-local memory.

## Conformance fixture

The executable fixture builds 10,000 messages where message `i` has body `required-fact-<i>:<1 KiB payload>`. It preserves 1,000 open messages in full and outlines the other 9,000.

The passing fixture proves:

- All 10,000 exact required facts are retrieved once by stable ID, with no prefix collision.
- Every elided row has a stable ID and `content_omitted: true` with `reason: "THREAD_OUTLINE_V1"`.
- Every open row retains its exact body.
- Full replay returns every exact body, and stable-ID read returns every exact body and envelope.
- The pre-`open`-parity fixture measured exact retrieval plus outline plus query tokens at 771,350 against 1,925,775 full replay tokens, a 59.94599576793759% reduction. This is historical until the corrected fixture runs with production `open` instructions included.
- Unknown views and ambiguous or missing exact matches are refused.
- A second independently implemented harness adapter returns identical outlines and recall results.
- Outline pages neither mix with nor commit the full-replay checkpoint.

## Break-even

The historical pre-`open`-parity fixture retained 59.94599576793759% net reduction at one open by ID per message. It fell below 50% at 1.5829338811534657 opens/message and below zero at 4.513429201856502 opens/message. Recompute these thresholds with the corrected fixture before using them as acceptance evidence.

The historical real-size model uses mean full-row cost 389.5852285601769 tokens plus the fixture's per-query cost. It falls below 50% at 10,749.463000631018 opens/message and below zero at 26,823.668439949168 opens/message. These are model thresholds, not a real-harness saving proof, and the real-mailbox model now also needs a permitted aggregate-only rerun with production `open` instructions. Real harness programs must demonstrate that they select the right message without being told its ID.

## Real-harness recall protocol

Run the same isolated 10,000-fact mailbox through two independently implemented agent harnesses. Each harness receives a task requiring a fixed set of facts and the outline view, but receives no message ID, thread ID, cursor, preselected body, or answer-key entry. Required query text may come only from the task itself. The harness must choose when to use outline, exact search, stable-ID read, and full-replay fallback without a test-supplied retrieval path.

A sealed answer key, hidden from the harness, records every required fact and its expected stable message ID. An independent judge compares the harness's selected IDs and exact source substrings with that key. The trial fails on a missing or wrong fact, a paraphrase substituted for an exact substring, an elided message that cannot be retrieved and replayed by stable ID, or a delivery-state change caused by retrieval. Repeat it with a task whose required fact has no exact query and require full-replay fallback rather than a guessed answer.

Measure the actual serialized prompt and tool I/O for outline, exact queries, stable-ID reads, and full-replay fallback, using cl100k for the locked comparison. Run the identical task with full replay as the control, on the same mailbox and harness. The acceptance result is the per-harness net token reduction including every retrieval query and body, with no loss of required facts. Provider-reported usage may supplement but must not replace this comparable I/O accounting. Preserve request/response logs, harness versions, cursor scopes, selected IDs, and the independent verdict without live-mailbox content.

## Real-mailbox upper bound

The aggregate-only estimate at source sha256 `9abef71db46594d91e107ab6086fd41478dfa47d73c904c4a17dc26e4783baf7` covered 33,011 messages and 16,414 threads with 12,524,546 full replay tokens. Preserving 2,438 messages with any unacknowledged delivery in full and using minimal stable-ID outlines modeled 2,074,441 tokens, an 83.437% reduction before exact retrieval. This historical pre-`open`-parity estimate is an upper bound, not a semantic recall or production token claim; rerun the corrected aggregate model before citing a new figure.

## Implementation and verification

The committed protocol preserves unacknowledged deliveries in full, omits acknowledged bodies by stable ID with `mbx_read` instructions, and refuses missing, ambiguous or truncated exact matches. Default replay bytes and cursor scopes are unchanged.

At `e44e9ebd`, verification passed replay 14/14, cli-replay 3/3, mcp-replay 7/7, search 6/6, typecheck and build. Commit `34e6f147` adds the source-reviewed disclosure fix and CLI/MCP regressions for session taint, unchanged delivery state, and no stdout when the disclosure commit fails. A later self-audit corrected the MCP search annotation because exact retrieval writes disclosure, and made both token models include production `open` instructions. Those corrections and the earlier focused tests have not executed, and generated dist has not been rebuilt while local heavy work is closed. These remain required before the single PR push; syntax and diff checks alone are not completion evidence.

## Out-of-Scope

This document does not migrate messages, generate summaries, authorize deployment, or claim recall for unknown directives. Subject-only elision without exact retrieval is rejected. No per-wait operating-system service or NATS runtime is introduced.

## Remaining acceptance work

Run the focused search regressions and rebuild generated dist in the Mac-free window, then make the single branch push and obtain PR CI and independent verdicts. Real harness programs must demonstrate selection of the correct message without an ID supplied by the test. Retain the view only if all recall checks pass and the measured reduction, including retrieval, is at least 50%.
