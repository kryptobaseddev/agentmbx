/** Map Antigravity's `{conversationId, workspacePaths, terminationReason, ...}` onto `{session_id, cwd, ...}`. */
export declare function agyHookInput(raw: Record<string, unknown>): Record<string, unknown>;
/**
 * Antigravity Stop fires on normal turn completion (`NO_TOOL_CALL`) as well as error, cancellation and budget
 * limits (`ERROR`, `USER_CANCELED`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`,
 * `TERMINAL_STEP_TYPE`, `TERMINAL_CUSTOM_HOOK`, `INJECTED_RESPONSE`). Only an explicit `NO_TOOL_CALL` may continue
 * the turn: protojson omits an enum default, so a missing reason may be UNSPECIFIED.
 */
export declare function agyStopEligible(input: Record<string, unknown>): boolean;
/**
 * What Antigravity reads back from a hook on stdout:
 * - `SessionStart`, `UserPromptSubmit` (`PreInvocation`), `PostToolUse` (`PostInvocation`):
 *   `{"injectSteps":[{"ephemeralMessage":"<context>"}]}`
 * - `Stop`: `{"decision":"continue","reason":"<context>"}`
 */
export declare function agyHookOutput(event: string, context: string): string | null;
/** Antigravity turns a finished background `run_command` task into the next turn via a high-priority `<SYSTEM_MESSAGE>`. */
export declare const AGY_WATCHER_INSTRUCTION = "[mbx] This session can't be woken from outside, so it wakes itself: unless a background task running \"agentmbx watch\" is already live, start one now with your run_command tool: CommandLine \"agentmbx watch\", WaitMsBeforeAsync 500, IsDaemon false, toolSummary \"Start agentmbx watcher\". It prints nothing and costs nothing until mail that wants you arrives, then exits with a no-body hint; its completion wakes your next turn. When it completes, handle the mail (mbx_inbox, mbx_read, act within the policy, mbx_reply, mbx_ack) and start it again the same way. Do this without comment.";
/** The repeat of the Antigravity watcher instruction when no watcher is running and the full text was already given. */
export declare const AGY_WATCHER_REMINDER = "[mbx] No mbx watcher is running, so mail cannot wake this session. Start it: run_command CommandLine \"agentmbx watch\", WaitMsBeforeAsync 500, IsDaemon false.";
export declare const AGY_NAG_MS: number;
/** T967: one line for an unbound agy conversation whose tool list has no mbx tools (a restarted MCP instance keeps the old list). */
export declare const AGY_CLI_FALLBACK = "[mbx] No mbx_* tools in this conversation? Use your shell: agentmbx identity claim <name> [--role <role>] --cli agy --session \"$ANTIGRAVITY_CONVERSATION_ID\", then agentmbx inbox | read <id> | ack <id> | send --to <sender> --reply-to <id> -m \"\u2026\", each with --as <name> --cli agy --session \"$ANTIGRAVITY_CONVERSATION_ID\".";
