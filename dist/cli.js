import { passClock } from "./maintenance-clock.js";
// mbx command line. Humans, hooks and scripts use this; agents use the MCP tools (mbx mcp).
import { fleetRead } from "./fleet.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { parseArgs } from "node:util";
import { execFileSync, spawn } from "node:child_process";
import { canonical, fingerprint, generateKeyPair, ulid, verifyData } from "./crypto.js";
import { buildGrant, CAPS, grantPayload, NAME_RE } from "./envelope.js";
import { recordComputer, sharedKeyRefusal } from "./host-copy.js";
import { relayFor } from "./relay-client.js";
import { relayTarget, resolveRelayGrant } from "./relay-grant.js";
import { parseRelayFingerprint, RELAY_AFTER_ATTEMPTS, relayOpen, relayPin, relayPushOutbox, relaySettle, relayState } from "./relay-v2.js";
import { nexusMailTick } from "./nexus-mail.js";
import { askOwnerVoice, ownerVoiceStatus, ownerVoiceTick, removeOwnerVoice } from "./owner-voice.js";
import { relayTick } from "./relay-pace.js";
import { tolerateBusy, inTurns } from "./daemon-guard.js";
import { HUD_ALIVE_MAX_MS, HUD_LINE_UNKNOWN, HUD_LINE_NO_SESSION, HUD_SCHEMA, hudAlivePath, hudDir, hudPidLinePath, hudPidPath, hudSessionLinePath, hudSessionPath, writeHud } from "./hud.js";
import { STATUS_V2_SCHEMA } from "./status-schema.js";
import { detectHost, HERMES_WATCHER_INSTRUCTION, HERMES_WATCHER_REMINDER, KIMI_WATCHER_REMINDER, MCP_HEARTBEAT_MS, noPush, observeMailRead, runMcp, selfWatchInstruction, WATCHER_INSTRUCTION } from "./mcp.js";
import { HERMES_NAG_MS, hermesHookInput, hermesHookOutput } from "./hermes-hook.js";
import { agyHookInput, agyStopEligible, AGY_CLI_FALLBACK } from "./agy-hook.js";
import { resumeNotice, takeResumeEntry, takeServeEntry } from "./resume-notice.js";
import { missedCount } from "./catchup.js";
import { markStalePane, paneTitlePass, recordPane } from "./pane-title.js";
import { ancestors, processEvidenceSpawns, withProcSnapshot } from "./proc.js";
import { bumpPostToolMarkersForAgent, readPostToolMarker, writePostToolLast } from "./posttool.js";
import { agentsLines, identityReceiptJson, identityRequest, inboxJson, sendJson, statusHudJson } from "./cli-ops.js";
import { readStdin, stdinIsTTY } from "./stdin.js";
import { connectorGuidance, OWN_DELIVERY_LIMIT, ownDelivery } from "./receipts.js";
import { messageReceipts, receiptsText, revokeReceiptToken, waitForReceipts } from "./receipt-query.js";
import { escalateUnheldMail, retirePhantoms, returnNeverClaimed, surfaceStrandedToLead } from "./stranded.js";
import { closeIdlePersonas, settleEphemeral } from "./persona-gc.js";
import { sweepUnanswered, unansweredReminder } from "./unanswered.js";
import { stopDecision, freshStopMail } from "./stop-hook.js";
import { agyWatcherNote, hookMailLines, hookText, projectUnread, readAckLine, unreadNoticeIds } from "./hook-lines.js";
import { activeLead, leadSummary, makeLead, makeLeadRevocation, officeLine, officeView, projectLeadLine, projectLeadView, revokeLead, storeLead } from "./project-ledger.js";
import { leadHistory, readLeadGuard, sendLeadReminders } from "./lead-record.js";
import { backlogLine, projectBacklog } from "./project-backlog.js";
import { GLOBAL_SCOPE, LEAD_MODES, effectiveMode, escalationLadder, leadModeSummary, leadSeatLabel, leadState, makeLeadMode, modeGeneration, storeLeadMode } from "./lead-seat.js";
import { DEFAULT_PORT, defaultHome, didWarning, formatFor, messageReadView, MbxNode, searchHit, summaryLine } from "./node.js";
import { busyTimeoutMs, isStoreBusy, LIVE_DELIVERY_SQL, unreadPhrase, withBusyRetry, withStoreBusyTimeout } from "./store.js";
import { sessionStartLeadAudit } from "./lead-grants.js";
import { ownerGrantInbox, ownerGrantRead } from "./owner-inbox.js";
import { storedPolicies, activePolicies, dueReminders, issueSigned, makeDeviceRevocation, latestDevice, latestDeviceByHost, CLASSES, delegationNote, hasClass, LEVELS, makePolicy, makeRevocation, parseTtl, parsePolicyTtl, policyUnexpired, policySummary, makeInboxReadGrant, INBOX_READ_MODES, makeWakePolicy } from "./policy.js";
import { agentKeyInit, renewDueLeases, currentLease, makeEnrolment, makeRevocation as makeEnrolmentRevocation, pinnedRelayKey, postOwnerRecord, relayUrlKey, projectOf as relayProjectOf, renewDue, renewLease, storedLease } from "./relay-lease.js";
import { authHelperPath, createKeychainOwner, createOwnerKey, defaultOwnerBackend, ownerAutonomy, ownerInfo, ownerKeyTrust, ownerSession, ownerSignCanonical, sessionClearanceSummary, readPassphraseFromTTY } from "./owner.js";
import { periodicUpdateCheck, restartDaemon, updateAvailable, updateCommand } from "./update.js";
import { installKind, version } from "./version.js";
import { accountHome, APP_NAME, appVersion, appVersionWarning, installedAppPath, installService, listensLocally, listenText, NoUserServiceManager, refreshAppBundle, serviceLabel, uninstallService } from "./service.js";
import { CLIS, defaultHostName, defaultWhich, formatRows, isSea, ownerStep, resolveCommand, runSetup, selfHealSkill, shJoin } from "./setup.js";
import { currentLauncherTarget, healLauncher, installLauncher, launcherPath, launcherSupported } from "./launcher.js";
import { dispatchWakes, hasWakeAuthority, inboxCommand, macNotifierPath, muteWakes, notifyDesktop, opencodeService, liveWatcher, wakeMutedUntil, wakeText, wakeTextFor, ownerMarker, watcherKey, which, noteWatchReported, reconcileWatchReported } from "./wake.js";
import { kimiMultiHost } from "./kimi-web.js";
import { bindInstruction, issueBindTicket } from "./bind-ticket.js";
import { activityKey, identityAvailability, parseActivity } from "./identity-availability.js";
import { fillCleoPresence } from "./cleo-presence.js";
import { identityLeaseStatus, inspectLeaseProcess } from "./identity-leases.js";
import { AUTO_NAME_RE, identityProjects, linkedKey, projectOf, recordSessionHint, registeredIdentity, removeStaleProjectBindings, staleProjectBindings } from "./registry.js";
import { applyForward, applyPrune, applyPrunePlan, pruneRuns, readPrunePlan, undoPrune, buildForward, leadForward, migrateBasename, pruneCandidates, readBasenameMigrationPlan } from "./identity-cleanup.js";
import { installDesktopPlugin, kimiDesktop, kimiDesktopDir, removeDesktopPlugin, writeDesktopPlugin } from "./kimi-desktop.js";
import { approveKimi, decidePermission, opencodePermissionPass } from "./permission.js";
import { diagnosticSnapshot } from "./diagnostics.js";
import { compareVersions, holderUpgradeGuidance } from "./connector-skew.js";
import { compactStore, housekeep, storeFootprint } from "./housekeeping.js";
import { runLeadSuccession } from "./lead-succession.js";
import { projectLeadSignal, runLeadEscalation } from "./lead-escalation.js";
import { applyControl, controlCatalog, controlSummary, planControl } from "./lead-controls.js";
import { cleoResume, leadContext, leadContextText, runCleo } from "./lead-context.js";
import { receiptSubscription, runAnswerWaitNotices, runReceiptPush, subscribeReceipts, unsubscribeReceipts } from "./receipt-push.js";
import { DISPOSITIONS, MEMBERSHIP_OPS, applyCutover, cutoverJournal, cutoverSummary, planCutover, readCutover, resumeCutover } from "./project-inbox.js";
import { formatUnboundStart, listIdentityStatus } from "./identity-status.js";
import { SHARED_PROCESS_CLIS, STATUSLINE_CLIS, STOP_HOOK_CLIS } from "./harness/registry.js";
import { REBINDING_CLIS, withCliIdentity, withHookIdentity } from "./cli-identity.js";
import { acceptSessionClearance, buildSessionClearance } from "./session-taint.js";
import { runProbe, storeProbeIO } from "./probe.js";
import { leadGrantsSummary, leadGrantsView, makeLeadGrants, storeLeadGrants, withLeadGrants } from "./lead-grants.js";
import { PROJECT_ID_RE, resolveProject } from "./project-key.js";
import { readCloudEnrolment } from "./cloud-key.js";
import { buildIdentityTakeover } from "./identity-takeover.js";
import { heldByResumedConversation, heldByResumedMessage, publishIdentityControl, findIdentityControl, identityControlReceipt, resolveIdentityControlReceipt, submitIdentityControl } from "./identity-control.js";
import { armNexusPresence, enrolProof, nexusStatus, readNexusLink, removeNexusLink, writeNexusLink } from "./nexus-presence.js";
import { connectNexusSender, nexusMailStatus, removeNexusSender } from "./nexus-sender.js";
import { armConversationLoopReports } from "./loop-detector.js";
import { mcpStarting } from "./mcp-startup.js";
import { hookDisconnectedNote, hookResumingNote, hookSessionIdentity } from "./hook-connection.js";
import { projectLabel, projectMailboxBySlot, projectNoticeBoxes, projectsLedBy } from "./project-mailbox.js";
import { isSlotName } from "./project-slot.js";
import { sendMessage } from "./core.js";
const HELP = `agentmbx (AgentMBX) — signed messages between AI coding agents, on this machine and across paired machines

Start here
  agentmbx help                                     show this guide (-h, --help)
  agentmbx codex-hooks inspect   print a redacted native hook review manifest
  agentmbx codex-hooks enroll --manifest <file> --sha256 <digest>   enroll four reviewed AgentMBX hooks
  agentmbx setup [--yes] [--dry-run] [--only claude,codex,opencode,kimi,hermes,grok,skill,daemon,owner] [--host <name>] [--bind 127.0.0.1] [--no-owner] [--policy ask|collaborate|autonomous|yolo] [--uninstall]
                  init this host, install the daemon, wire every detected agent CLI (MCP + hooks + skill), create the owner key
  agentmbx doctor [--fix] [--processes] [--json]   checklist; --processes lists MCP/watch pid, ppid, birth, client liveness and RSS (read-only; excludes --fix); --json prints agentmbx.doctor/v1 (read-only; exit 0 ok, 2 warn, 1 fail)
  agentmbx doctor wake <recipient> [--from <sender>[@host]] [--json]   why mail from that sender would or would not wake the recipient (read-only)
  agentmbx claude [claude args…]   start Claude Code with the mbx channel, so the idle session wakes when mail arrives

Messages
  agentmbx send --as <agent> --to <a,b,role:x,task:T123,*,owner> [--project <dir|key>] --subject "…" [-m "body" | --body-file f | stdin] [--idempotency-key k] [--receipt-token] [--receipt-token-ttl 24h] [--json]
           [--kind message|request|reply|status|decision|alert|task] [--reply-to <id>] [--needs-reply] [--urgent] [--on-behalf-of <name>] [--origin agent|external] [--ref path]… [--new-mailbox [--mailbox-lifetime persistent|ephemeral] [--mailbox-role <role>] [--mailbox-task T123]]
           [--context <disclosed-thread-id>] [--payload agent|firsthand-outside|derived-outside] [--source <exact-message-id>]…
           Payload inputs stay attached when refs/thread/origin change; context selection does not prove isolation or clear the writer fence.
  agentmbx agent-key init --as <name>          remote agent: create its long-term key (0600) and print the public key for enrolment
  agentmbx agent-lease renew|show --as <name> [--relay <project url>] [--enrolment <id>] [--ttl 60-3600] [--force]
           relay-issued identity lease (the daemon renews at 2/3 of its lifetime); sends from <name> on this host attach it
  agentmbx owner enrol-agent --relay <https://…/p/<project>> --agent <name> --host <host> --agent-key <pub> --caps a,b [--days 30] [--max-lease 900]
  agentmbx owner revoke-agent --relay <url> [--project <id>] [--] <enrolment id>     owner-signed (Touch ID / passphrase); put -- before an id that starts with '-'
  agentmbx receipts <id> [--as <agent> | --token <rt_…> | --token-file <f|->] [--wait delivered|read|acked|replied [--wait-ms 60000]] [--json]
  agentmbx receipts <id> --revoke-token [--as <agent> | --token-file <f|->]   end its receipt token (sender, holder, or you at a terminal)
  agentmbx receipts recent [--as <agent>] [--cli <cli> --session <id>] [--limit 1-100] [--json]
           your newest sends (default 100), oldest first, all recipients per send. JSON delivery states do not prove task completion.
  agentmbx receipts subscribe [--states read,acked] | receipts unsubscribe | receipts subscription   opt-in coalesced receipt push (T597)
           --wait-ms defaults to 60000; a caller that is killed by its adapter at 3 s (the CLEO adapter) should pass --wait-ms under 2500
           use truth and summary for progress. Inspection and administrative return count only as delivery. Hosts sign the raw state.
           a lease-free send prints its receipt token (send --receipt-token asks for one under a lease); --wait exits 7 on timeout
           replies lists the direct replies (id, sender, time); --wait replied ends at the first one. An ended token exits 8.
           --token-file - reads the token from stdin, which keeps it out of the process list
           A busy store is retried (MBX_BUSY_DEADLINE_MS, default 30000); past it the send exits 5 (STORE_BUSY) and stored nothing: retry with the same --idempotency-key.
  agentmbx replay [--cursor <token>] [--limit 50] [--max-bytes 65536] [--scan-limit 1000]
                  [--project <id> --project-host <host>] [--topic <tag>] [--thread <id>]
                  bounded JSON; current provider lease required; bodies are data and record disclosure, without marking mail read
  agentmbx inbox --as <agent> [--all] [--json] [--newest] [--since <UTC timestamp>] [--limit N] [--needs-reply] [--closed] [--from <agent>]      agentmbx read <id> --as <agent>
  agentmbx inbox --as <lead> --office [--project <dir>] [--limit N] [--json]   the lead's project office, newest first, metadata only; marks nothing read
  agentmbx inbox --as <agent> --backlog [--json]   unresolved deliveries and urgency for the current project, counts only
  agentmbx inbox --as <agent> --owner-grant [--json] …   agentmbx read <id> --as <agent> --owner-grant [--mode metadata|full]   lease-free and read-only under the owner's inbox-read grant (exit 6 without one)
  agentmbx ack <id>… | --all | --thread <id>  --as <agent> [--note "…"]
  agentmbx archive --as <agent> --before <UTC timestamp> [--preview] [--json] | archive --undo <batch> --as <agent>
           retire your own unacked mail sent and received before the cutoff: never woken, notified or counted, still in search,
           thread, read and inbox --all; not an ack and not retention (nothing is deleted). --undo restores exactly that batch
  agentmbx whoami --as <agent> [--role r] [--description "…"] [--json]    identity, payload roots and writer fence for this caller
  agentmbx thread <id>        agentmbx search "<words>" [--json]
  agentmbx search --tasks T123,T456 --project <folder-or-key> --json
  agentmbx agents   agentmbx status   agentmbx fleet [--json]
  agentmbx read|thread <id> --mode metadata|quarantine [--cli <provider> --session <id>]
                  metadata excludes sender text; quarantine returns a labelled untrusted derived summary
    Mailbox reads, acknowledgements and replies require this caller’s current MCP lease.
    Use --cli <provider> --session <id> when multiple sessions share the caller. --as only selects the held name.
    New sends without a lease are marked unverified-sender and grant no delegated authority.
  agentmbx status --cli <provider> --session <id> --json   current session identity and mailbox counts (read-only)
  agentmbx status --cli <provider> [--session <id>] --json --schema mbx.status/v1   HUD snapshot for harnesses; no lease needed (T311)
  agentmbx status --cli <provider> [--session <id>] --json --schema mbx.status/v2   unified status model: registration, cloud, devices, project (T406)
  agentmbx statusline <claude|codex|kimi|opencode|grok|copilot|cursor|gemini>   render one MBX segment from the HUD snapshot (T313)
  agentmbx statusline suggest [--cli <provider>] [--session <id>] [--json] [--apply]   preview a status line change, write only with --apply
  agentmbx probe [--project <dir>] [--deadline 120s] [--require-idle-wake] [--only a,b] [--exclude glob] [--plan] [--json]   autonomy probe: every live leased identity must answer the [mbx-probe] request with no human prompt (T388 gate; T392, T445)
  agentmbx identity list [--project <dir> [--release-for <name>]] [--all] [--json]   held, idle and persistent identities with role, holder, claimable and unread; the rest is counted, --all lists it (read-only)
  agentmbx identity kind <name> [--lifetime persistent|ephemeral] [--role <role>] [--task T123|none] --as <lead> [--json]   set what a mailbox is; only the lead of its project may (a worker cannot make itself persistent)
  agentmbx identity prune [--days 7] [--apply]   retire mailboxes older versions generated that nobody holds (dry run by default)
  agentmbx identity prune --plan [file] [--days 7] [--json]   preview every project, optionally save JSON to a new file
  agentmbx identity prune --plan <file> --apply [--json]   apply reviewed decisions (keep, ephemeral or retire), skipping changed or protected names
  agentmbx identity prune --undo <run>|list [--mailbox <name>] [--json]   restore one name or the run and its still-unread mail; list shows the runs
  agentmbx identity bindings [--apply]           remove project bindings older than a newer project for the same identity (dry run by default)
  agentmbx identity forward <from> <to>          move a mailbox's unread mail to another, with your owner signature
  agentmbx identity migrate-basename --project <dir> [--apply] [--json]   preview legacy unread copies; --apply requires this session's current project-lead write lease
  agentmbx identity claim [name] [--role <role>] [--expected-epoch <n>] --cli <provider> --session <id> [--wait-ms 5000] [--json]   (--role registers a new name; --expected-epoch takes the lead office at n+1)
  agentmbx identity release [--expected-epoch <n> [--expected-generation <generation> [--request-id <uuid>]]] --cli <provider> --session <id> [--wait-ms 5000] [--json]   (a seat past epoch n refuses: LEAD_EPOCH_STALE; with the generation of your claim only the present lead is refused)
  agentmbx diagnostics --mailbox <name> [--cli <provider> --session <id>] [--limit 20] [--json]
                  read-only local diagnostics; connector version stays unknown without runtime evidence
  agentmbx identity takeover <name> --force --cli <provider> --session <id>   replace a holder after owner signature
  agentmbx identity result <request-id> [--json] inspect a receipt and finalize expiry; pending means outcome unknown (exit 75)

Machines (pairing: run 'agentmbx pair' on one host, then the 'agentmbx join …' line it prints on the other)
  agentmbx init [--host <name>] [--port 7373]       agentmbx discover            (hosts on the LAN, via mDNS)
  agentmbx login [--base-url <url>] [--no-browser] [--standalone]
                  print the user code and host-key fingerprint, open the verification page, and poll (RFC 8628)
                  default server https://accounts.agentmbx.com/api/auth; SSH and --no-browser print the URL
                  on a host whose cleo performs this sign-in, defers to cleo login unless --standalone (T799)
  agentmbx login --print-host-jwk                   this host's public key as a JWK, for cleo login (T799)
  agentmbx login --from-cleo                        link this host with a Cleo Nexus assertion read from stdin as
                  {"assertion":"<jws>"}; prints one JSON line; exit 0 linked, 2 refused, 3 cloud unreachable
  agentmbx nexus link --enrolment <id> --api-url <url> [--json]
                  publish this host's mailboxes to Cleo Nexus (cleocode.dev) under that host enrolment;
                  cleo login runs it after enrolling this host's key (T827); nothing secret is passed
  agentmbx nexus status [--json]                    the link, this host's public keys, and the last presence post
  agentmbx nexus mail [status|ask|off] [--json]     show, request again, or turn off phone approval for mail and waking
                  after linking, the daemon asks once for each sender key, covering all projects on this computer
  agentmbx nexus voice [status|on|off] [--json]     whether what you write in Cleo Nexus counts as your own order on this computer
                  on asks your phone once; the passkey that answers is the one that counts; off also ends orders already given
  agentmbx nexus enrol-proof --api <url> --org <id|personal> --user <id> --nonce <nonce>
                  sign the fixed enrolment text with this host's key, for cleo login (T1147); prints one JSON line
  agentmbx nexus unlink [--json]                    stop publishing presence to Cleo Nexus
  agentmbx pair [--ttl 10m]                         one-time pairing token (single use, default 10 min)
  agentmbx join <host|host:port> <TOKEN>            pair with the host that printed the token
  agentmbx pair --compare <host:port>               manual alternative: compare a 6-digit code, then on BOTH hosts
  agentmbx pair approve <host> <code>
  agentmbx peers                                    agentmbx peers remove <host>
  agentmbx peers addr <host> <host:port>            move a paired host to a new address (key-checked; usually automatic)
  agentmbx host rotate                              new host and encryption keys, announced to peers (pairings kept)
  agentmbx host fresh-identity --host <name> [--apply]   for a computer set up as a copy of another: its own name and keys; the other one is not touched
                  shows the plan; --apply needs every agent session and the daemon stopped, and makes a backup first
                  --undo <backup> [--apply] restores it. Only for the owner, typed at a terminal: --keep-shared-key keeps a shared key in use,
                  --same-computer says that this computer was only repaired or that the old one is gone
  agentmbx watch [--cli <cli> --session <id>]       wait for mail for this session, print the hint and exit (run in the background)
  agentmbx wake mute <agent> [--minutes 60]          pause wake hints and notices for an agent (mail keeps arriving)   agentmbx wake unmute <agent>
  agentmbx daemon                                   agentmbx daemon install|uninstall   (launchd / systemd user service)
  agentmbx daemon listen lan|local                  listen in the local network (needed for pairing) or on this computer only, and restart the service
  agentmbx relay                                   default to relay serve
  agentmbx relay serve [--port N] [--store-dir DIR] [--trust-proxy]   run an untrusted store-and-forward relay (ADR-035 reference)
  agentmbx relay keygen                            print a new PRIVATE relay key to stdout and its fingerprint to stderr
  agentmbx relay rotate-epoch [--store-dir DIR]     start a new epoch after restoring a snapshot outside the relay
  agentmbx relay quarantine [--json]                show the last 200 items this host could not accept
  agentmbx relay set <url> [--key <fingerprint>]    point this daemon at a relay and pin its key (--key: only that key, never trust on first use)
  agentmbx relay unset                              stop using the relay (picked up on daemon start)
  agentmbx relay grant set <file> [--relay <url>]   send the Nexus grant in <file> (re-read as it is refreshed) to that relay project only; use this for a launchd/systemd daemon, which never sees the MBX_RELAY_GRANT* env vars | grant unset | grant status [--json]
  agentmbx relay backup <file> [--store-dir DIR]    online backup of a relay store (safe while it runs); prints a receipt
  agentmbx relay restore <file> [--store-dir DIR] [--force]   replace a stopped relay's store: new epoch, revocations kept, rollback copy
  agentmbx relay log [--store-dir DIR] [--json] [--limit N]    the relay's receipts: backups, restores, epoch rotations, sweeps
  agentmbx notify-test [--as <agent>]               send a sample desktop notification the way wake-ups do
  agentmbx identity export <file> [--force]         passphrase-sealed backup (0600) of this host's keys, config and paired peers
  agentmbx identity import <file> [--force]         restore it on a replacement machine; --force backs up an existing identity first
                  passphrase from the terminal, or MBX_IDENTITY_PASSPHRASE; a Keychain owner key is not exported

Retention (default off: nothing is deleted until you set it)
  agentmbx retention                               show the current retention policy
  agentmbx retention set <days>                    prune older settled mail every 10 min in bounded passes
  agentmbx retention off                           stop scheduled pruning
  agentmbx prune [--older-than <days>] [--dry-run]  delete acked, settled mail older than the window, then VACUUM
                  never touches unacked mail or mail still held for delivery (outbox, relay); replay reports pruned history as history_pruned
  agentmbx maintenance [--dry-run] [--json] [--budget-ms <ms>]
                  store size, then trim old audit/wake rows and build hot indexes (online, bounded); each pass stops at the
                  budget (default 5000 ms, 0..600000), the retention pass included, and the next run continues

Owner (each signature needs you: a Touch ID / password prompt on macOS with AgentMBX.app, else the passphrase on a terminal)
  agentmbx owner init [--backend keychain|file]   agentmbx owner show
  agentmbx owner add-device <paired-host>        certify a paired machine as yours for a year: it then takes the policies you sign (re-run to renew or after a key change)
                  add --phone to approve it in the CLEO app on your phone instead of at this computer
  agentmbx owner revoke-device <host>            take that certification back on every paired host
  agentmbx owner grant <agent> [--session <fingerprint>] [--caps ${CAPS.join(",")}] [--ttl 12h]
  agentmbx owner revoke <grant-id>
  agentmbx owner clear|attest --cli <provider> --session <id> --project <dir> --reason "…" [--ttl 15m]
  agentmbx owner session start|end|status        one Touch ID unlocks routine owner requests for 8h (T760)
  agentmbx owner trust                          let the owner key trust agentmbx-auth: macOS asks once, then no Keychain dialogs when AgentMBX signs (T903)
  agentmbx owner autonomy on|off|status          one Touch ID, then every owner request signs with no prompt until off (T831)
                  sign the current session-wide exposure snapshot, at most 1 hour; no future roots or new action class
  agentmbx owner revoke-clearance <id>             revoke one signed session clearance
  agentmbx owner send --to <agents> [--project <dir|key>] --subject "…" -m "…" [--kind task] [--needs-reply]   one message signed by you (OWNER)
  agentmbx owner relay-move --to <agents> --target <https://…cleocode.dev/p/<project>> --key <fingerprint> [--from <current relay>] [--reason "…"] [--days 30] [--seq N] [--via <relay url>]
                  owner-signed relay move notice (decision): 0.5.64+ hosts switch after checking your signature and the target key;
                  older hosts get the one-line command. --via pushes it now over that relay (its key must already be pinned here)

Policy (what agents may do for each other; each change needs you, like the owner commands)
  agentmbx policy set <agent[,agent]|*> <${LEVELS.join("|")}> [--from local,<host>,principal:<fp>|*] [--host <host,…>|*] [--project <dir>]… [--classes ${CLASSES.join(",")}] [--ttl 8h|never]
  agentmbx policy inbox-read <agent[,agent]> [--mode metadata|full] [--host <host,…>] [--project <dir>]… [--ttl 7d|never]   let any process on this host read these mailboxes without a lease (read-only; default ttl 7d)
  agentmbx policy wake <recipient[,recipient]> --from-agents <a,b>|* [--from-hosts local,<host>|*] [--unverified] [--any-depth] [--rate 12/1h] [--host <host,…>] [--ttl 7d|never]   wake-only, no other authority; --any-depth makes the recipient an entry point that wakes at any relay depth
  agentmbx policy wake <recipient[,recipient]> --deny --from-agents <a,b>|* [--from-hosts …|*]   owner-signed deny list; '*' from '*' opts out of the same-owner default
           Same owner wakes by default (this host, or a paired host under the same owner key): no policy needed, 60 per sender per hour
  agentmbx policy list [--json]      agentmbx policy renew <id> [--ttl 30d|never]      agentmbx policy revoke <id> | --all   (--all is the kill switch, sent to every paired host)
  agentmbx lead guard --project <dir> [--json]     agentmbx lead set <agent> --project <dir> [--ttl 30d] [--expect-seat <token> | --classes outward-reversible --to <agent[,agent]|*>]     agentmbx lead revoke --project <dir>     agentmbx lead show [--project <dir>]     agentmbx lead state [--project <dir>] [--json]     agentmbx lead mode [show|set <strict|balanced|yolo|inherit>] [--project <dir>] [--order <harness|role:x,...>] [--ladder <notice,reassign,owner s>]     agentmbx lead inbox <keep|transfer|forward-retire|close|reopen> <mailbox> [--to <mailbox>] --project <dir> [--apply]     agentmbx lead inbox resume <id> --project <dir>     agentmbx lead inbox journal [--project <dir>]     agentmbx lead members [list|add <name>|remove <name>] --project <dir> [--apply]     agentmbx lead control [list|<name> <value>] --project <dir> [--mailbox <name>] [--apply]     agentmbx lead context --project <dir> [--json] [--no-cleo]
                  owner-signed project lead: reads every message of that project (mbx_project) and can forward them (mbx_forward)
  agentmbx lead grant <agent[,agent]|*> --project <dir> [--classes outward-reversible] [--ttl 7d]
                  owner-signed grant on the lead's record: the named members may push non-default branches and open draft PRs with automatic approval while the lead is live and untainted
  agentmbx audit [--since 24h] [--json]      what agents did on peer requests, YOLO approvals, policy and owner changes

Install
  agentmbx version [--check] [--json]           version, install kind (sea|npm|dev); --check asks the release server; --json prints agentmbx.version/v1 (install, daemon, harness setup, other installs; read-only)
  agentmbx update [--check] [--yes]             verify the signed release manifest and replace this binary (npm/dev: prints the command)

Remote (a cloud sandbox or another provider: no daemon, no local store, Node 20+; see: agentmbx remote --help)
  agentmbx remote login [--hub <url>] [--scopes "…"]   sign in to a hub (default https://api.cleocode.dev/mcp) with the device flow
  agentmbx remote whoami | directory | send <to> <body> [--subject s] [--thread id] | inbox | read <id> | ack <id>… | watch   [--json]

Agent integration
  agentmbx mcp                                  stdio MCP server (add to Claude/Codex/OpenCode/Kimi/Hermes MCP config)
  agentmbx hook session-start --cli <codex|kimi|claude|opencode|hermes>   bind the running session (reads the hook JSON on stdin)
  agentmbx hook session-end --cli claude         release the exact session on terminal exit (keeps /clear and /resume bindings)
  agentmbx hook prompt --cli <…>                adds "N unread mbx messages" to the next turn when there is mail
  agentmbx hook post-tool --cli claude          surfaces new unread mail between tool calls (bundled sh fast path: zero node starts in steady state, T342)
  agentmbx hook stop --cli <provider>           check for actionable mail before the agent goes idle
  agentmbx hook permission --cli <claude|codex|kimi>   untainted signed-policy approval for bounded outward-reversible work; permissions enables YOLO
  agentmbx import-v2 <MAILBOX/v2 dir>           import this caller's leased mailbox as unsigned 'legacy' messages

Env: MBX_HOME (default ~/.local/share/agentmbx), MBX_AGENT (agent name for mcp/hooks), MBX_ADVERTISE (host:port others use),
     MBX_UPDATE_URL (release download base), MBX_NO_UPDATE_CHECK (daemon skips its daily update check),
     MBX_STOP_DIGEST (1, on, or true: Stop continues only for request, task, decision, and alert; set it in the harness's hook environment)`;
const die = (msg) => { throw Object.assign(new Error(msg), { code: "USAGE_ERROR" }); };
/** TBD-READ: 6 = no owner inbox-read grant covers this lease-free read (OWNER_GRANT_REQUIRED), or it is metadata-only (OWNER_GRANT_SCOPE). */
/** TBD-SEND: STORE_BUSY (5, after SQLITE_BUSY) means the store stayed locked past the retry deadline and nothing was committed: safe to retry. */
const EXIT = { USAGE: 2, NOT_FOUND: 3, AMBIGUOUS: 4, STORE_BUSY: 5, OWNER_GRANT_REQUIRED: 6, OWNER_GRANT_SCOPE: 6, WAIT_TIMEOUT: 7, RECEIPT_TOKEN_EXPIRED: 8, RECEIPT_TOKEN_REVOKED: 8 };
// T313: every CLI with a statusline adapter (STATUSLINE_CLIS, src/harness/registry.ts). Session files are namespaced by
// these names, so a statusline can never read another CLI's snapshot.
/** Help lines for one command (`agentmbx <cmd> --help`). */
function commandHelp(cmd) {
    const lines = [];
    let include = false;
    for (const line of HELP.split("\n")) {
        if (line.includes("agentmbx "))
            include = line.includes(`agentmbx ${cmd} `) || line.endsWith(`agentmbx ${cmd}`);
        else if (!/^\s+\S/.test(line))
            include = false;
        if (include)
            lines.push(line.trim());
    }
    return lines.length ? lines.join("\n") : HELP;
}
/** A local daemon observation is separate from installed and connector versions. */
async function observeDiagnosticDaemon(home) {
    let config;
    try {
        config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    }
    catch {
        return { state: "unknown" };
    }
    if (!config || typeof config.host !== "string" || !Number.isSafeInteger(config.port) || Number(config.port) < 1 || Number(config.port) > 65535)
        return { state: "unknown" };
    try {
        const local = config.bind === "::1" ? "[::1]" : "127.0.0.1";
        const response = await fetch(`http://${local}:${config.port}/v1/status`, { redirect: "manual", signal: AbortSignal.timeout(800) });
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            return { state: "unknown" };
        }
        const reader = response.body.getReader(), chunks = [];
        let size = 0;
        try {
            for (;;) {
                const part = await reader.read();
                if (part.done)
                    break;
                size += part.value.byteLength;
                if (size > 4096) {
                    await reader.cancel();
                    return { state: "unknown" };
                }
                chunks.push(part.value);
            }
        }
        finally {
            reader.releaseLock();
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body?.service !== "agentmbx" || body.v !== 1 || body.host !== config.host || typeof body.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(body.version))
            return { state: "unknown" };
        return { state: "observed", observation: { host: body.host, version: body.version, observed_at: new Date().toISOString() } };
    }
    catch {
        return { state: "unreachable" };
    }
}
/** Stable exit codes and one-line diagnostics for both single and batch commands. */
function cliError(e, cmd, json = false) {
    const err = e;
    if (isStoreBusy(err) || err.code === "STORE_BUSY") {
        // TBD-SEND: one stable, machine-readable refusal for a busy store, whichever command and retry layer saw it.
        const message = err.code === "STORE_BUSY" ? err.message : `the mailbox store is locked by another process (${err.message}); nothing was committed. Retry later.`;
        process.stderr.write(json
            ? `${JSON.stringify({ error: { code: "STORE_BUSY", retryable: true, exit: EXIT.STORE_BUSY, message, attempts: err.attempts ?? 1, waited_ms: Math.round(err.waitedMs ?? 0) } })}\n`
            : `agentmbx: STORE_BUSY: ${message}\n`);
        if (process.env.MBX_DEBUG)
            process.stderr.write(`${err.stack}\n`);
        return EXIT.STORE_BUSY;
    }
    const usage = err.code === "USAGE_ERROR" || err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" || err.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL";
    const code = usage ? EXIT.USAGE : err.code === "AMBIGUOUS_RECIPIENT" ? EXIT.AMBIGUOUS : EXIT[err.code ?? ""] ?? 1;
    const hint = code === EXIT.USAGE || code === EXIT.NOT_FOUND || code === EXIT.AMBIGUOUS ? ` (see: agentmbx ${cmd} --help)` : "";
    process.stderr.write(`agentmbx: ${err.message.replace(/\. To specify a positional argument.*$/s, "")}${hint}`.replace(/\s+/g, " ") + "\n");
    if (process.env.MBX_DEBUG)
        process.stderr.write(`${err.stack}\n`);
    return code;
}
export async function main(argv = process.argv.slice(2)) {
    try {
        await run(argv);
    }
    catch (e) {
        process.exitCode = cliError(e, argv[0] ?? "", argv.includes("--json"));
    }
}
/** Claude Code arguments with the mbx channel enabled (T044). Claude has no persistent setting for this; a flag is the only way. */
export const claudeChannelArgs = (args) => args.some((a, i) => /^--(?:channels|dangerously-load-development-channels)(?:=|$)/.test(a) && /(?:^|[=\s,])server:mbx(?:$|[\s,])/.test(a.includes("=") ? a : args[i + 1] ?? ""))
    ? args : ["--dangerously-load-development-channels", "server:mbx", ...args];
/** `agentmbx claude [args]`: run Claude Code with the mbx channel so an idle session wakes when mail arrives. */
async function launchClaude(args) {
    const bin = process.env.MBX_CLAUDE_BIN || which("claude") || die("claude not found on PATH (set MBX_CLAUDE_BIN)");
    const child = spawn(bin, claudeChannelArgs(args), { stdio: "inherit" });
    const ignore = () => { }; // the terminal delivers Ctrl-C to Claude directly; this wrapper just waits
    process.on("SIGINT", ignore);
    const code = await new Promise((resolve) => child.on("exit", (c, sig) => resolve(c ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1))));
    process.off("SIGINT", ignore);
    process.exitCode = code;
}
const RELAY_SERVER_COMMANDS = ["serve", "keygen", "rotate-epoch", "backup", "restore", "log"];
const RELAY_USAGE = "relay [serve [--port N] [--store-dir DIR] [--trust-proxy]] | relay keygen | relay rotate-epoch [--store-dir DIR] | relay backup <file> [--store-dir DIR] | relay restore <file> [--store-dir DIR] [--force] | relay log [--store-dir DIR] [--json] [--limit N] | relay quarantine [--json] | relay set <url> [--key <fingerprint>] | relay unset";
/** How long `relay serve` waits for another process to release the store (a redeploy can overlap the old one briefly). */
const RELAY_LOCK_WAIT_MS = 60_000;
/** The relay operator's side of `agentmbx relay`: everything that works on a relay store (T165, T167). */
async function relayServerCommand(pos, o, str) {
    const sub = pos[0] ?? "serve";
    const [{ backupStore, readOps, restoredFrom, restoreStore, rotateEpochOp, STORE_DB, waitForLock }, { DEFAULT_QUOTA, parseRelayKey, RelayCore, startRelayServer }, { SqliteRelayStore }] = await Promise.all([import("./relay-ops.js"), import("./relay.js"), import("./relay-store.js")]);
    if (sub === "keygen") {
        const k = generateKeyPair();
        console.log(`MBX_RELAY_KEY=${k.privateKey}`);
        console.error(`[agentmbx] relay key fingerprint ${fingerprint(k.publicKey)}: store the value as a secret, record the fingerprint for clients`);
        return;
    }
    const dir = str("store-dir") ?? process.env.MBX_RELAY_DIR ?? join(homedir(), ".local/share/agentmbx-relay");
    const receipt = (r) => console.log(JSON.stringify(r, null, 2));
    if (sub === "rotate-epoch") {
        // after any restore not made by agentmbx (volume snapshot, file copy): receivers re-pull from 0 and senders re-push (spec §5)
        const r = rotateEpochOp(dir);
        console.error(`[agentmbx] relay epoch ${r.from} -> ${r.to}`);
        return receipt(r);
    }
    if (sub === "backup") {
        if (pos.length !== 2)
            die("relay backup <file> [--store-dir DIR]");
        const r = await backupStore(dir, pos[1]);
        console.error(`[agentmbx] backup ${r.file}: ${r.counts.items} queued item(s), ${r.counts.enrolments} enrolment(s), epoch ${r.epoch}, sha256 ${r.sha256}`);
        return receipt(r);
    }
    if (sub === "restore") {
        if (pos.length !== 2)
            die("relay restore <file> [--store-dir DIR] [--force]");
        const r = await restoreStore(dir, pos[1], { force: o.force === true });
        console.error(`[agentmbx] restored ${r.backup.file} into ${r.store}: epoch ${r.epoch.from} -> ${r.epoch.to}; carried ${r.carried.revocations} revocation(s), ${r.carried.sender_lists} sender list(s)`);
        if (r.rollback)
            console.error(`[agentmbx] the replaced store is kept: undo with ${r.rollback}`);
        return receipt(r);
    }
    if (sub === "log") {
        const limit = Number(str("limit") ?? 50);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
            die("--limit must be an integer from 1 to 1000");
        const ops = readOps(dir, limit);
        if (o.json)
            return receipt(ops);
        if (!ops.length)
            return console.log("the relay log is empty");
        for (const r of ops) {
            const x = r.receipt;
            const what = r.op === "backup" ? `${x.file} sha256 ${String(x.sha256).slice(0, 16)}… epoch ${String(x.epoch)}`
                : r.op === "restore" ? `${x.backup.file} epoch ${x.epoch.from} -> ${x.epoch.to}${x.rollback ? `; undo: ${String(x.rollback)}` : ""}`
                    : r.op === "epoch-rotated" ? `epoch ${String(x.from)} -> ${String(x.to)} (${String(x.by ?? "")}${x.reason ? `: ${String(x.reason)}` : ""})`
                        : r.op === "sweep" ? `expired ${Object.values(x.expired ?? {}).reduce((a, b) => a + b, 0)} item(s), ${x.notices ?? 0} notice(s), ${String(x.dedup_pruned ?? 0)} dedup row(s) pruned`
                            : JSON.stringify(x);
            console.log(`${r.at}  ${r.op}  ${what}`);
        }
        return;
    }
    if (sub !== "serve")
        return die(RELAY_USAGE);
    // T165: durable store and a persistent relay key in one directory (a Railway volume in production: MBX_RELAY_DIR=/data)
    const port = Number(str("port") ?? process.env.PORT ?? 7374);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // T167: one writer per store. Held for the life of this process; the OS releases it if the process dies.
    const lock = await waitForLock(dir, RELAY_LOCK_WAIT_MS);
    if (!lock)
        return die(`another process holds ${join(dir, "relay.lock")} (a relay or a restore on this store): one writer per store`);
    // MBX_RELAY_KEY (a deploy secret: the base64 private key `agentmbx relay keygen` prints) wins over relay.key on the volume
    const keyPath = join(dir, "relay.key");
    const envKey = process.env.MBX_RELAY_KEY?.trim();
    delete process.env.MBX_RELAY_KEY; // read once; never inherited by anything this process starts
    if (!envKey && !existsSync(keyPath))
        writeFileSync(keyPath, JSON.stringify(generateKeyPair()) + "\n", { mode: 0o600 });
    const relayKey = (() => {
        try {
            return parseRelayKey(envKey ?? readFileSync(keyPath, "utf8"));
        }
        catch (e) {
            return die(`relay key ${envKey ? "MBX_RELAY_KEY" : keyPath}: ${e.message}`);
        }
    })();
    // A hosted relay cannot run `relay restore` beside itself: MBX_RELAY_RESTORE_FROM=<backup on the volume> restores it at
    // start, under the lock. The path is consumed: once restored from, it is never restored again, even if the file there
    // is replaced later or other restores happened since (unset the variable after the deploy).
    const restoreFrom = process.env.MBX_RELAY_RESTORE_FROM?.trim();
    if (restoreFrom) {
        try {
            const done = restoredFrom(dir, restoreFrom);
            if (done)
                console.error(`[agentmbx] MBX_RELAY_RESTORE_FROM ignored: already restored from ${resolve(restoreFrom)} at ${done}; unset MBX_RELAY_RESTORE_FROM`);
            else {
                const r = await restoreStore(dir, restoreFrom, { lock });
                console.error(`[agentmbx] restored ${r.backup.file} at start: epoch ${r.epoch.from} -> ${r.epoch.to}${r.rollback ? `; replaced store kept at ${r.replaced.rollback}` : ""}; unset MBX_RELAY_RESTORE_FROM`);
                console.error(`[agentmbx] restore receipt ${JSON.stringify(r)}`);
            }
        }
        catch (e) { // a restore is all or nothing: serve the store as it is rather than stay down
            console.error(`[agentmbx] MBX_RELAY_RESTORE_FROM=${restoreFrom} was not restored (${e.message}); serving the current store unchanged`);
        }
    }
    const core = new RelayCore(DEFAULT_QUOTA, { store: new SqliteRelayStore(join(dir, STORE_DB)), key: relayKey });
    const envProxy = process.env.MBX_RELAY_TRUST_PROXY, trustProxy = envProxy === "cloudflare" ? "cloudflare" : o["trust-proxy"] === true || envProxy === "xff" || envProxy === "1" ? "xff" : false;
    const server = await startRelayServer(core, port, str("bind") ?? "0.0.0.0", { trustProxy });
    server.on("close", () => lock.release()); // also keeps the lock reachable (never collected) while the server listens
    console.log(`[agentmbx] untrusted store-and-forward relay listening on :${port} (ADR-035; durable store ${join(dir, STORE_DB)}, epoch ${core.store.epoch()})`);
    console.log(`[agentmbx] relay key ${fingerprint(relayKey.publicKey)} (${envKey ? "from MBX_RELAY_KEY" : "keep relay.key with its store"}; record this fingerprint for clients)`);
    return new Promise(() => void server);
}
function sendProject(o) {
    const dirs = o.project;
    if (!dirs)
        return undefined;
    if (dirs.length !== 1 || !dirs[0].trim())
        die("pass one --project <dir|key>");
    return PROJECT_ID_RE.test(dirs[0]) ? dirs[0] : projectOf(dirs[0]) ?? die("pass a project folder or CLEO key");
}
async function run(argv) {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h")
        return console.log(HELP);
    if (cmd === "codex-hooks") {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
                help: { type: "boolean", short: "h" }, manifest: { type: "string" }, sha256: { type: "string" },
            } });
        if (values.help)
            return console.log(commandHelp(cmd));
        const { codexHooks } = await import("./codex-hook-trust.js");
        if (positionals.length === 1 && positionals[0] === "inspect" && !values.manifest && !values.sha256)
            return console.log(JSON.stringify(await codexHooks({ inspect: true }), null, 2));
        if (positionals.length !== 1 || positionals[0] !== "enroll" || !values.manifest || !values.sha256)
            return die("Use codex-hooks inspect or codex-hooks enroll --manifest <file> --sha256 <digest>");
        const result = await codexHooks({ manifest: values.manifest, sha256: values.sha256 });
        console.log(JSON.stringify(result, null, 2));
        if ("status" in result && (result.status !== "verified" ||
            ("concurrentDrift" in result && result.concurrentDrift)))
            process.exitCode = 1;
        return;
    }
    if (cmd === "claude")
        return launchClaude(rest); // every argument belongs to Claude Code: parse nothing here
    // bin/agentmbx.js runs `remote` before loading this module (so it works on Node 20+); the single executable lands here.
    if (cmd === "remote") {
        process.exitCode = await (await import("./remote.js")).remoteMain(rest);
        return;
    }
    const { values: o, positionals: pos } = parseArgs({ args: rest, allowPositionals: true, strict: cmd !== "hook" && cmd !== "mcp", options: {
            ...(cmd === "host" ? { "keep-shared-key": { type: "boolean" }, "same-computer": { type: "boolean" } } : {}),
            ...(cmd === "lead" ? { "expect-seat": { type: "string" } } : {}),
            ...(cmd === "owner" ? { agent: { type: "string" }, phone: { type: "boolean" } } : {}),
            help: { type: "boolean", short: "h" }, force: { type: "boolean" },
            as: { type: "string" }, to: { type: "string", multiple: true }, subject: { type: "string" }, m: { type: "string", short: "m" },
            "body-file": { type: "string" }, "idempotency-key": { type: "string" }, kind: { type: "string" }, origin: { type: "string" }, schema: { type: "string" }, "reply-to": { type: "string" }, "needs-reply": { type: "boolean" }, urgent: { type: "boolean" }, "on-behalf-of": { type: "string" }, "new-mailbox": { type: "boolean" }, "mailbox-lifetime": { type: "string" }, "mailbox-role": { type: "string" }, "mailbox-task": { type: "string" }, lifetime: { type: "string" }, task: { type: "string" },
            ref: { type: "string", multiple: true }, all: { type: "boolean" }, tasks: { type: "string" }, newest: { type: "boolean" }, closed: { type: "boolean" }, json: { type: "boolean" }, note: { type: "string" },
            context: { type: "string" }, payload: { type: "string" }, source: { type: "string", multiple: true },
            mailbox: { type: "string" }, limit: { type: "string" }, host: { type: "string" }, port: { type: "string" }, cli: { type: "string" }, session: { type: "string" }, caps: { type: "string" },
            ttl: { type: "string" }, mode: { type: "string" }, reason: { type: "string" }, bind: { type: "string" }, role: { type: "string" }, description: { type: "string" }, thread: { type: "string" }, from: { type: "string" }, check: { type: "boolean" }, yes: { type: "boolean", short: "y" },
            cursor: { type: "string" }, "max-bytes": { type: "string" }, "scan-limit": { type: "string" }, "project-host": { type: "string" }, topic: { type: "string" },
            compare: { type: "string" }, "dry-run": { type: "boolean" }, uninstall: { type: "boolean" }, only: { type: "string" },
            backend: { type: "string" }, "no-owner": { type: "boolean" }, "owner-grant": { type: "boolean" }, deny: { type: "boolean" }, "from-agents": { type: "string" }, "from-hosts": { type: "string" }, unverified: { type: "boolean" }, "any-depth": { type: "boolean" }, rate: { type: "string" }, did: { type: "string" }, classes: { type: "string" }, order: { type: "string" }, ladder: { type: "string" },
            project: { type: "string", multiple: true }, since: { type: "string" }, policy: { type: "string" }, "wait-ms": { type: "string" }, "expected-epoch": { type: "string" }, "expected-generation": { type: "string" }, "request-id": { type: "string" }, "release-for": { type: "string" }, "store-dir": { type: "string" }, "trust-proxy": { type: "boolean" },
            "older-than": { type: "string" }, "budget-ms": { type: "string" }, minutes: { type: "string" }, apply: { type: "boolean" }, days: { type: "string" }, fix: { type: "boolean" }, processes: { type: "boolean" }, key: { type: "string" },
            deadline: { type: "string" }, "require-idle-wake": { type: "boolean" }, "exclude": { type: "string" }, plan: { type: "boolean" },
            "base-url": { type: "string" }, "no-browser": { type: "boolean" }, "print-host-jwk": { type: "boolean" }, "from-cleo": { type: "boolean" }, standalone: { type: "boolean" }, relay: { type: "string" }, "agent-key": { type: "string" }, "max-lease": { type: "string" }, enrolment: { type: "string" }, "api-url": { type: "string" }, api: { type: "string" }, org: { type: "string" }, user: { type: "string" }, nonce: { type: "string" }, token: { type: "string" }, wait: { type: "string" }, "receipt-token": { type: "boolean" }, "receipt-token-ttl": { type: "string" }, "token-file": { type: "string" }, "revoke-token": { type: "boolean" },
            before: { type: "string" }, preview: { type: "boolean" }, undo: { type: "string" }, office: { type: "boolean" }, backlog: { type: "boolean" },
            target: { type: "string" }, seq: { type: "string" }, via: { type: "string" }, "no-cleo": { type: "boolean" }, states: { type: "string" }
        } });
    if (o.help)
        return console.log(commandHelp(cmd));
    if (cmd === "lead" && pos[0] === "set" && o["expected-epoch"] !== undefined)
        die("lead set requires --expect-seat from lead guard, not --expected-epoch");
    if (cmd === "lead" && o["expect-seat"] !== undefined && (pos[0] !== "set" || pos.length !== 2 || o.project?.length !== 1 || o.classes !== undefined || o.to !== undefined))
        die("use lead set <agent> --project <dir> --expect-seat <token> without additional grants");
    if (o.tasks !== undefined && (cmd !== "search" || pos.length || !o.json || o.project?.length !== 1 || o.limit !== undefined))
        die("use search --tasks T123,T456 --project <folder-or-key> --json without a query or limit");
    if (o.newest && cmd !== "inbox")
        die("--newest is for inbox only");
    if (o.closed && (cmd !== "inbox" || o.office || o.backlog || o["owner-grant"]))
        die("--closed is for your own inbox only (without --office, --backlog or --owner-grant)");
    if (o.backlog && (cmd !== "inbox" || pos.length || o.office || o["owner-grant"] || o.all || o.newest || o.since !== undefined || o["needs-reply"] || o.from !== undefined || o.limit !== undefined || (o.project?.length ?? 0) > 1))
        die("use inbox --backlog for unfiltered counts in the current project");
    if (o.office && (cmd !== "inbox" || o["owner-grant"] || o.all || o.since !== undefined || o["needs-reply"] || o.from !== undefined))
        die("--office is for inbox only, with --limit, --project and --json");
    if (cmd === "ack" && (o.since !== undefined || o.limit !== undefined))
        die("ack does not filter by --since or --limit. List the inbox first and acknowledge specific IDs.");
    // T769: a repeated --to used to keep only the last value (exit 0, other recipients silently dropped). Every --to
    // counts: they join into the documented comma list that the rest of the CLI reads.
    if (Array.isArray(o.to))
        o.to = o.to.join(",");
    const str = (k) => (typeof o[k] === "string" ? o[k] : undefined);
    // MBX_BUSY_TIMEOUT_MS is for hooks and one-shot CLI commands, which must fail fast. The long-lived processes keep the default wait:
    // a daemon or MCP server that gave up after 150 ms would drop work it can simply wait for.
    if (cmd === "mcp" || cmd === "daemon" || cmd === "watch")
        delete process.env.MBX_BUSY_TIMEOUT_MS;
    if (cmd === "mcp")
        return runMcp();
    if (cmd === "version" || cmd === "--version" || cmd === "-v") {
        if (o.json) { // T804 agentmbx.version/v1: read-only, never starts the daemon
            if (o.check)
                die("version --json does not combine with --check");
            const { listenerPid, versionJson } = await import("./doctor.js");
            const home = defaultHome(), seen = await observeDiagnosticDaemon(home);
            let port = null;
            try {
                port = Number(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).port) || null;
            }
            catch { /* not initialized */ }
            // running == reachable: both mean an AgentMBX daemon for this host answered /v1/status just now. No pid file is read.
            const reachable = seen.state === "observed";
            return console.log(JSON.stringify(versionJson(setupCtx(), home, { running: reachable, reachable, version: seen.observation?.version ?? null,
                pid: reachable && port ? listenerPid(port) : null }), null, 2));
        }
        console.log(`agentmbx ${version()} (${installKind()}, node ${process.versions.node}, ${process.platform}-${process.arch})`);
        if (o.check)
            process.exitCode = await updateCommand({ check: true });
        return;
    }
    if (cmd === "update") {
        process.exitCode = await updateCommand({ check: !!o.check, yes: !!o.yes });
        return;
    }
    if (cmd === "setup")
        return setup(o, str);
    if (cmd === "doctor") {
        if (pos[0] === "wake") {
            const { explainWake, formatWakeExplanation } = await import("./wake-explain.js");
            // TBD-WAKE: read-only explanation of one recipient's wake authority and wake path.
            const recipient = pos[1] ?? die("doctor wake <recipient> [--from <sender>[@host]] [--json]");
            if (!NAME_RE.test(recipient))
                die(`"${recipient}" is not a mailbox name`);
            const from = str("from");
            if (from !== undefined && !NAME_RE.test(from.split("@")[0]))
                die(`--from "${from}" is not a sender name`);
            const wn = new MbxNode();
            try {
                const x = explainWake(wn, recipient, from);
                return console.log(o.json ? JSON.stringify(x, null, 2) : formatWakeExplanation(x));
            }
            finally {
                wn.close();
            }
        }
        const { configuredHost, doctor, doctorExitCode, doctorJson, failed, formatChecks, looksBusy, processChecks, storeBusyChecks } = await import("./doctor.js");
        // T803 agentmbx.doctor/v1: one JSON object on stdout; exit 0 ok/info, 1 any fail, 2 worst is warn. Read-only.
        const report = (checks) => {
            if (!o.json)
                return console.log(formatChecks(checks));
            const doc = doctorJson(checks, configuredHost(defaultHome()));
            console.log(JSON.stringify(doc, null, 2));
            process.exitCode = doctorExitCode(doc.status);
        };
        if (o.processes) {
            if (o.fix)
                return die("doctor --processes is read-only; omit --fix");
            return report(processChecks(defaultHome()));
        }
        if (o.fix && o.json)
            return die("doctor --json is read-only; omit --fix");
        if (o.fix) { // S2: retire phantom mailboxes (the only automatic repair doctor offers; it deletes nothing)
            const fixNode = new MbxNode();
            try {
                const done = retirePhantoms(fixNode, true);
                console.log(done.length ? done.map((p) => `retired phantom mailbox ${p.name}: ${p.messages.length} message(s), received by ${p.name}@${p.hosts.join(", ")}`).join("\n") : "no phantom mailboxes to retire");
            }
            finally {
                fixNode.close();
            }
        }
        let checks;
        const done = [];
        try {
            checks = await doctor(setupCtx(), defaultHome(), { into: done });
        }
        catch (error) { // the store was locked part way through: report that and what we know instead of a stack trace
            if (!looksBusy(error))
                throw error;
            checks = [...done, ...storeBusyChecks(defaultHome(), error)]; // keep every check that finished before the lock appeared
        }
        report(checks);
        if (!o.json && failed(checks))
            process.exitCode = 1;
        return;
    }
    if (cmd === "init") {
        const { advertisedAddr } = await import("./http.js");
        const n = new MbxNode(defaultHome(), { host: str("host"), port: str("port") ? Number(str("port")) : undefined, bind: str("bind") });
        console.log(`mbx home: ${n.home}\nhost: ${n.host}  key: ${fingerprint(n.key.publicKey)}  listens on ${n.config.bind}:${n.config.port}  advertised as ${advertisedAddr(n)}`);
        console.log(n.ownerPub ? `owner key: ${fingerprint(n.ownerPub)}` : "owner key: none yet (run: agentmbx owner init)");
        return;
    }
    if (cmd === "diagnostics") {
        const mailbox = str("mailbox") ?? die("diagnostics requires --mailbox <name>");
        if (!NAME_RE.test(mailbox) || pos.length)
            die("diagnostics requires a valid --mailbox name and no positional arguments");
        const cli = str("cli"), sid = str("session"), limit = Number(str("limit") ?? 20);
        if (!!cli !== !!sid)
            die("diagnostics requires both --cli and --session when selecting a provider session");
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
            die("--limit must be an integer from 1 to 100");
        const home = defaultHome(), daemon = await observeDiagnosticDaemon(home);
        const snapshot = diagnosticSnapshot(home, { mailbox, cli, session_id: sid, limit }, { daemon: daemon.observation });
        const holder = snapshot.ownership.holder;
        const behind = compareVersions(snapshot.builds.connector.version, snapshot.builds.installed.version) === -1;
        const result = { ...snapshot, daemon_connection: { state: daemon.state },
            recovery_guidance: [
                holder && behind && snapshot.ownership.state === "held"
                    ? holderUpgradeGuidance(holder.pid, holder.cli)
                    : "Call mbx_whoami in the current provider thread to verify its actual connector and identity.",
                "If the holder stays disconnected or stale, reconnect only its MCP server. Keep the session and its ownership.",
                "Inspect the exact holder before release or owner-approved takeover; this diagnostic command changes nothing."
            ] };
        if (o.json)
            return console.log(JSON.stringify(result, null, 2));
        console.log(`Diagnostics for ${mailbox}@${snapshot.host} (read-only advisory snapshot)`);
        console.log(`Installed ${snapshot.builds.installed.version}; daemon ${snapshot.builds.daemon.version ?? "unknown"} (${daemon.state}); connector ${snapshot.builds.connector.version ? `${snapshot.builds.connector.version} (${snapshot.builds.connector.tools?.length ?? 0} tools, observed ${snapshot.builds.connector.observed_at})` : `unknown (${snapshot.builds.connector.binding_exists ? "binding recorded" : "no binding recorded"})`}`);
        console.log(`Ownership ${snapshot.ownership.state}: ${snapshot.ownership.reason}`);
        if (snapshot.ownership.holder)
            console.log(`Holder ${snapshot.ownership.holder.cli} session ${snapshot.ownership.holder.session_id}; process ${snapshot.ownership.process}`);
        console.log(`${snapshot.messages.unread} unread; ${snapshot.messages.queued_outgoing} outgoing messages queued; ${snapshot.outbox.length} queue rows shown; ${snapshot.recovery.length} recovery receipts shown`);
        for (const guidance of result.recovery_guidance)
            console.log(guidance);
        return;
    }
    if (cmd === "notify-test")
        return notifyTest(str("as") ?? process.env.MBX_AGENT ?? "notify-test");
    if (cmd === "identity") {
        if (str("release-for") !== undefined && (pos[0] !== "list" || o.project?.length !== 1))
            die("--release-for requires identity list and one --project");
        if (str("request-id") !== undefined && pos[0] !== "release")
            die("--request-id requires identity release");
        if (str("expected-generation") !== undefined && pos[0] !== "release")
            die("--expected-generation requires identity release");
        if (pos[0] === "migrate-basename" && pos.length === 1) {
            const folders = o.project ?? [];
            if (folders.length !== 1)
                die("identity migrate-basename requires exactly one --project <dir>");
            const folder = folders[0];
            const plan = readBasenameMigrationPlan(defaultHome(), resolve(folder));
            if (o.apply) {
                if (plan.reason)
                    die(plan.reason);
                const node = new MbxNode();
                try {
                    const result = withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") }, caller => migrateBasename(node, caller, resolve(folder)));
                    return console.log(o.json ? JSON.stringify({ applied: true, ...result }, null, 2)
                        : `Migrated ${result.moved} unread copies from ${result.source} to ${result.target}; kept ${result.preserved} read/acked copies.`);
                }
                finally {
                    node.close();
                }
            }
            return console.log(o.json ? JSON.stringify({ applied: false, ...plan }, null, 2)
                : `${plan.reason ? "Blocked: " + plan.reason : `Would migrate ${plan.ids.length} unread copies from ${plan.source} to ${plan.target}; keep ${plan.preserved} read/acked copies`} (preview; add --apply)`);
        }
        const outputReceipt = (receipt) => {
            const pending = receipt.status === "pending", { json: result, exitCode } = identityReceiptJson(receipt);
            process.exitCode = exitCode;
            console.log(o.json ? JSON.stringify(result, null, 2) : `Request ${receipt.id}: ${result.outcome}${pending ? `. Do not resubmit; inspect with agentmbx identity result ${receipt.id}` : `\n${JSON.stringify(receipt.result ?? receipt.error, null, 2)}`}`);
        };
        if (pos[0] === "list" && pos.length === 1) {
            const project = o.project?.[0];
            const result = listIdentityStatus(defaultHome(), { project: project ? projectOf(project) : undefined, includeRetired: !!o.all, current: true, releaseFor: str("release-for") });
            if (o.json)
                return console.log(JSON.stringify(result, null, 2));
            console.log(`Identities on ${result.host}${project ? ` for ${projectOf(project)}` : ""} (advisory snapshot; claims recheck ownership)`);
            if (!result.identities.length)
                console.log("No local identities.");
            for (const row of result.identities)
                console.log(`${row.name}\t${row.role ?? (row.registered ? "" : "unregistered")}\t${row.state}${row.claimable ? " (claimable)" : ""}\t${row.unread} unread\t${row.last_activity ?? "no activity"}\t${row.reason}`);
            // T1162: dormant names that are not persistent, ended workers and retired names. Their unread mail is named, never dropped from view.
            if (result.hidden)
                console.log(`+ ${result.hidden} more${result.hidden_with_unread ? `, ${result.hidden_with_unread} with unread mail` : ""}${result.hidden_retired ? `, ${result.hidden_retired} retired` : ""} (--all shows them)`);
            return;
        }
        if (pos[0] === "prune") {
            const file = pos[1], undo = str("undo"), mailbox = str("mailbox");
            if (pos.length > (o.plan ? 2 : 1) || (mailbox !== undefined && undo === undefined)
                || (undo !== undefined && (o.apply || o.plan || o.days !== undefined || o["dry-run"]))
                || (o.apply && (o["dry-run"] || (o.plan && (!file || o.days !== undefined)))) || o.force)
                die("identity prune [--days 7] [--plan [file]] | --plan <file> --apply | --undo <run>|list [--mailbox <name>]");
            const days = Number(str("days") ?? 7);
            if (!Number.isFinite(days) || days < 1)
                die("--days must be at least 1");
            if (o.plan && !o.apply) {
                const plan = readPrunePlan(defaultHome(), days);
                const json = JSON.stringify(plan, null, 2);
                if (file)
                    writeFileSync(file, json + "\n", { flag: "wx", mode: 0o600 });
                if (o.json)
                    return console.log(json);
                console.log(`Mailbox plan on ${plan.host} (dry run)${file ? ` saved to ${file}` : ""}`);
                const counts = { keep: 0, ephemeral: 0, retire: 0, move: 0, notices: 0 };
                for (const group of plan.projects) {
                    console.log(`${group.label}${group.key && group.key !== group.label ? ` (${group.key})` : ""}`);
                    for (const r of group.rows) {
                        console.log(`  ${r.decision}\t${r.name}\t${r.unread} unread\t${r.reason}\tlast activity ${r.last_activity ?? "never"}`);
                        counts[r.decision]++;
                        if (r.decision === "retire") {
                            counts.move += r.would_move;
                            counts.notices += r.notices;
                        }
                    }
                }
                console.log(`${counts.keep} keep, ${counts.ephemeral} ephemeral, ${counts.retire} retire. From retiring names, ${counts.move} unread would move to project mailboxes and ${counts.notices} AgentMBX notices would stay.`);
                return;
            }
            const edited = file ? JSON.parse(readFileSync(file, "utf8")) : undefined;
            const node = o.apply || undo !== undefined ? new MbxNode() : undefined;
            try {
                if (node && undo === "list") {
                    const runs = pruneRuns(node);
                    if (o.json)
                        return console.log(JSON.stringify(runs, null, 2));
                    for (const r of runs)
                        console.log(`${r.run}\t${r.at}\t${r.retired} retired, ${r.ephemeral} ephemeral, ${r.undone} undone`);
                    if (!runs.length)
                        console.log("No prune run is recorded.");
                    return;
                }
                if (node && undo !== undefined) {
                    const r = undoPrune(node, undo, mailbox);
                    if (o.json)
                        return console.log(JSON.stringify(r, null, 2));
                    console.log(`Restored ${r.restored.length} mailbox(es) from ${r.run}, returned ${r.returned} unread message(s).`);
                    for (const name of r.skipped)
                        console.log(`Skipped ${name}, changed since prune.`);
                    for (const m of r.left)
                        console.log(`Left ${m.id} for ${m.name} at the project mailbox (${m.reason}).`);
                    return;
                }
                if (node && o.plan) {
                    const id = randomUUID();
                    console.error(`Prune run ${id}. To reverse it: agentmbx identity prune --undo ${id}`); // first, so a killed run can be undone
                    const r = applyPrunePlan(node, edited, id);
                    if (o.json)
                        return console.log(JSON.stringify(r, null, 2));
                    console.log(`Run ${r.run} retired ${r.retired}, made ${r.ephemeral} ephemeral and forwarded ${r.forwarded} message(s).`);
                    for (const s of r.skipped)
                        console.log(`Skipped ${s.name} — ${s.reason}`);
                    return;
                }
                const home = defaultHome();
                const { retire, kept } = pruneCandidates(node ?? home, { days });
                const run = randomUUID(), applied = node ? applyPrune(node, retire, "agentmbx identity prune", run) : undefined;
                if (o.json)
                    return console.log(JSON.stringify({ applied: !!applied, ...(applied ? { run, forwarded: applied.forwarded } : {}), retire, kept: kept.filter(k => AUTO_NAME_RE.test(k.name)) }, null, 2));
                console.log(`${applied ? "Retired" : "Would retire"} ${retire.length} generated mailbox(es)${node ? ` on ${node.host} (run ${run})` : " (dry run: add --apply)"}:`);
                for (const r of retire)
                    console.log(`  ${r.name}\t${r.messages} message(s)\tlast ${r.last_activity ?? "never"}${r.forward ? `\t${o.apply ? "forwarded" : "would forward"} ${r.forward.unread} unread to the project mailbox ${r.forward.label}` : ""}`);
                const held = kept.filter(k => AUTO_NAME_RE.test(k.name));
                if (held.length) {
                    console.log(`Kept ${held.length} generated mailbox(es):`);
                    for (const k of held)
                        console.log(`  ${k.name}\t${k.reason}`);
                }
                console.log("Messages are never deleted; claiming a retired name brings it back.");
            }
            finally {
                node?.close();
            }
            return;
        }
        if (pos[0] === "bindings" && pos.length === 1) {
            // T515: a binding is stale when the same identity was seen later in another project. One project stays.
            const node = new MbxNode();
            try {
                const stale = staleProjectBindings(node.store);
                const removed = o.apply ? removeStaleProjectBindings(node.store, stale) : 0;
                if (o.json)
                    return console.log(JSON.stringify({ applied: !!o.apply, removed, stale }, null, 2));
                console.log(`${o.apply ? "Removed" : "Would remove"} ${o.apply ? removed : stale.length} project binding(s) on ${node.host}${o.apply ? "" : " (dry run: add --apply)"}:`);
                for (const r of stale)
                    console.log(`  ${r.name}\t${r.project}\tlast ${r.last_seen}\tkept ${r.kept_project}`);
            }
            finally {
                node.close();
            }
            return;
        }
        if (pos[0] === "forward" && pos.length === 3) {
            // T209: move one mailbox's unread mail to another, with the owner's signature (Touch ID or passphrase).
            // T495: the project's current lead moves mail between mailboxes of its OWN project without it, on the strength of its verified
            // lead record and the lease of the session running this command. Anything that check does not cover asks for the signature.
            const node = new MbxNode();
            try {
                const outcome = {};
                try {
                    withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") }, (caller) => {
                        outcome.caller = caller;
                        try {
                            outcome.lead = leadForward(node, caller, pos[1], pos[2]);
                        }
                        catch (e) {
                            outcome.failure = e;
                            throw e;
                        }
                    });
                }
                catch (e) {
                    if (outcome.failure)
                        throw outcome.failure; // a failure of the move itself is never swallowed into the owner path
                    // No session identity proves who is calling (a plain shell): only the owner's signature is left.
                }
                if (outcome.lead?.ok) {
                    const m = outcome.lead;
                    if (o.json)
                        return console.log(JSON.stringify({ from: pos[1], to: pos[2], moved: m.moved, authority: "lead", project: m.project, ids: m.ids }));
                    return console.log(`Moved ${m.moved} unread message(s) from ${pos[1]} to ${pos[2]} as ${outcome.caller}, the lead of project ${m.label}; no owner signature needed.`);
                }
                if (outcome.lead)
                    console.error(`Not forwarded as a project lead: ${outcome.lead.reason}. Asking for the owner's signature instead.`);
                const payload = buildForward(node, pos[1], pos[2]);
                const summary = `Forward ${payload.unread} unread message(s) from ${payload.from}@${payload.host} to ${payload.to}@${payload.host}; ${payload.from} routes to ${payload.to} from now on. Approval expires ${new Date(payload.expires_at).toISOString()}.`;
                const { sig } = await ownerSignCanonical(node.home, canonical(payload), summary);
                const r = applyForward(node, { payload, sig });
                console.log(o.json ? JSON.stringify({ from: payload.from, to: payload.to, ...r }) : `Moved ${r.moved} unread message(s) from ${payload.from} to ${payload.to}; ${payload.from} now routes to ${payload.to}.`);
            }
            finally {
                node.close();
            }
            return;
        }
        if (pos[0] === "result" && pos.length === 2) {
            const receipt = resolveIdentityControlReceipt(defaultHome(), pos[1]);
            if (!receipt)
                throw Object.assign(new Error("no identity request with that id"), { code: "NOT_FOUND" });
            return outputReceipt(receipt);
        }
        if ((pos[0] === "claim" && pos.length <= 2) || (pos[0] === "release" && pos.length === 1) || (pos[0] === "takeover" && pos.length === 2)) {
            if (pos[0] === "takeover" && !o.force)
                die("identity takeover requires --force and an owner signature");
            const cli = str("cli") ?? die("identity commands require --cli and --session"), sid = str("session") ?? die("identity commands require --cli and --session");
            const wait = Number(str("wait-ms") ?? 5000);
            if (!existsSync(join(defaultHome(), "mbx.db")))
                throw Object.assign(new Error("mailbox is not initialized"), { code: "NOT_FOUND" });
            const node = new MbxNode();
            try {
                const approve = async (target) => {
                    const payload = buildIdentityTakeover(node, target, pos[1]);
                    const summary = `Take over ${payload.name}@${payload.host} (host key ${payload.host_fp}) from ${payload.previous.cli} session ${payload.previous.session_id} (key ${payload.previous.key_fp}, generation ${payload.previous.generation}, PID ${payload.previous.pid}, birth ${payload.previous.start}) to ${payload.claimant_cli} session ${payload.claimant_session} (lease session ${payload.claimant_lease_session}, key ${payload.claimant_key}, binding ${payload.claimant_hash}). The previous session loses access; mail is preserved. Approval expires ${new Date(payload.expires_at).toISOString()}.`;
                    return { payload, sig: (await ownerSignCanonical(node.home, canonical(payload), summary)).sig };
                };
                const { receipt } = await identityRequest(node, pos[0], cli, sid, pos[1], wait, { approve: pos[0] === "takeover" ? approve : undefined, note: (line) => process.stderr.write(`${line}\n`), role: str("role"),
                    expectedGeneration: str("expected-generation"), requestId: str("request-id"),
                    // Number("") is 0: anything but digits is a usage error, never an epoch.
                    ...((e) => e === undefined ? {} : /^\d+$/.test(e) ? { expectedEpoch: Number(e) } : die("--expected-epoch must be a non-negative integer"))(str("expected-epoch")) });
                return outputReceipt(receipt);
            }
            finally {
                node.close();
            }
        }
        if (pos[0] === "kind" && pos.length === 2) {
            // T1162: the lead sets or changes a mailbox's kind inside its own held lease; MbxNode.setMailboxKind decides.
            const lifetime = str("lifetime"), role = str("role"), task = str("task");
            if (lifetime === undefined && role === undefined && task === undefined)
                die("identity kind <name> needs --lifetime persistent|ephemeral, --role <role> or --task T123|none");
            const node = new MbxNode();
            try {
                const kind = withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") }, (me) => node.setMailboxKind(pos[1], { ...(lifetime !== undefined ? { lifetime: lifetime } : {}), ...(role !== undefined ? { role } : {}),
                    ...(task !== undefined ? { task: task === "none" ? null : task } : {}) }, { agent: me.split("@")[0] }));
                return console.log(o.json ? JSON.stringify({ name: pos[1], ...kind }, null, 2)
                    : `${pos[1]}: ${kind.lifetime ?? "lifetime not set"}${kind.role ? `, role ${kind.role}` : ""}${kind.task ? `, task ${kind.task}` : ""}`);
            }
            finally {
                node.close();
            }
        }
        if ((pos[0] === "export" || pos[0] === "import") && pos.length === 2)
            return identityBackup(pos[0], pos[1], !!o.force);
        die("identity list [--project <dir>] [--all] | kind <name> [--lifetime persistent|ephemeral] [--role <role>] [--task T123|none] --as <lead> | prune [--days 7] [--plan [file]] [--apply] | prune --undo <run> [--mailbox <name>] | bindings [--apply] | forward <from> <to> | migrate-basename --project <dir> [--apply] [--json] | export <file> | import <file> | claim [name] --cli <provider> --session <id> | release --cli <provider> --session <id> | takeover <name> --force --cli <provider> --session <id> | result <request-id>");
    }
    if (cmd === "statusline") {
        // T369: `statusline suggest` — a dry-run placement proposal (JSON + human text) for the MBX
        // segment; --apply writes only where setup's own status line edit can (never a user's own).
        if (pos[0] === "suggest")
            return (await import("./statusline-suggest.js")).runStatuslineSuggest({ cliFlag: str("cli"), session: str("session"), apply: !!o.apply, json: !!o.json, positionals: pos.slice(1) });
        // T313: render from the daemon-written HUD snapshot BEFORE any node exists — no store open, no
        // migration, no key creation on an empty home (review: the 40 ms render budget is one cat).
        // copilot/cursor/gemini speak Claude's statusLine.command shape (session_id on stdin); like every
        // non-Claude CLI they are session-id-only — no pid fallback, since a pid file cannot prove their
        // process model has one conversation.
        const which = pos[0] ?? die(`statusline <${STATUSLINE_CLIS.join("|")}>`);
        if (!STATUSLINE_CLIS.includes(which))
            die(`statusline <${STATUSLINE_CLIS.join("|")}>`);
        let info = {};
        if (!stdinIsTTY()) {
            try {
                info = JSON.parse(readStdin() || "{}");
            }
            catch {
                info = {};
            }
        }
        const home = defaultHome();
        if (which === "codex") {
            // Official Codex builds its status line from built-in item identifiers only; a custom command
            // hook is still an open request (openai/codex#17827, #20140). The snapshots stay ready for forks.
            console.log(`mbx: ready at ${hudDir(home)} (official Codex has no custom statusline command yet: openai/codex#17827)`);
            return;
        }
        // Freshness: the daemon touches hud/.alive on every tick; older than ~10 s means the daemon is
        // down, and a stale snapshot must never render (review high 2). T1083: it says so, never blank.
        const say = (line) => { process.stdout.write(`${line}\n`); };
        try {
            const aliveAt = Number(readFileSync(hudAlivePath(home), "utf8"));
            if (!Number.isFinite(aliveAt) || Date.now() - aliveAt > HUD_ALIVE_MAX_MS)
                return say(HUD_LINE_UNKNOWN);
        }
        catch {
            return say(HUD_LINE_UNKNOWN);
        }
        const sid = [info.session_id, info.sessionID, info.sessionId, info.thread_id]
            .find((v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v));
        // The daemon pre-renders one line per bound, unbound or unknown binding (T1083): the render is a single cat.
        // Critical: when the provider DID name a session id, a missing line means the daemon reported no state
        // for it (no binding, bound since the last tick, or a failed row): unknown, and never the pid file,
        // which may belong to a sibling session's holder.
        if (sid) {
            try {
                process.stdout.write(readFileSync(hudSessionLinePath(home, which, sid), "utf8"));
            }
            catch {
                say(HUD_LINE_UNKNOWN);
            }
            return;
        }
        // Round 3: the pid fallback is allowed only for one-conversation-per-process CLIs (Claude).
        // A shared-process CLI (Kimi, OpenCode) that names no session id cannot say which persona: its
        // pid file cannot know whether an unbound sibling conversation exists in that process.
        if (which !== "claude")
            return say(HUD_LINE_NO_SESSION);
        try {
            const out = execFileSync("ps", ["-p", String(process.ppid), "-o", "lstart="], { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
            if (!out)
                return say(HUD_LINE_NO_SESSION);
            process.stdout.write(readFileSync(hudPidLinePath(home, which, process.ppid, `ps-utc:${out.replace(/\s+/g, " ")}`), "utf8"));
        }
        catch {
            say(HUD_LINE_NO_SESSION);
        }
        return;
    }
    if (cmd === "login") {
        // T257: device authorization, then the host-key-bound exchange. The access token is not stored.
        if (pos.length)
            die("login accepts options, not positional arguments");
        const { DEFAULT_LOGIN_BASE_URL, cleoHandlesLogin, defaultLoginIO, hostJwk, parseCleoAssertion, parseLoginBase, runCleoLogin, runLogin } = await import("./login.js");
        const base = str("base-url") ?? DEFAULT_LOGIN_BASE_URL;
        parseLoginBase(base);
        if (o["print-host-jwk"]) {
            // T799: CLEO reads this to bind the Nexus assertion to this host key (cnf.jkt).
            const n = new MbxNode();
            try {
                console.log(JSON.stringify(hostJwk(n.key.publicKey)));
            }
            finally {
                n.close();
            }
            return;
        }
        if (o["from-cleo"]) {
            // T799 (D048): the assertion arrives on stdin only. One JSON line on stdout; exit 0 linked, 2 refused, 3 unreachable.
            const assertion = parseCleoAssertion(readFileSync(0, "utf8"));
            const n = new MbxNode();
            try {
                const result = await runCleoLogin({ baseUrl: base, host: n.host, home: n.home, hostKey: n.key, assertion }, { ...defaultLoginIO(), log: () => { } });
                const enrolment = result.ok ? readCloudEnrolment(n.home) : null;
                console.log(JSON.stringify(result.ok
                    ? { ok: true, linked: true, host: n.host, host_id: enrolment?.host_id ?? null }
                    : { ok: false, linked: false, reason: result.reason ?? "refused" }));
                process.exitCode = result.exit;
            }
            finally {
                n.close();
            }
            return;
        }
        // MBX_CLEO_BIN: which cleo to ask (tests point it at a stub); default the one on PATH.
        if (!o.standalone && cleoHandlesLogin((c, a) => {
            try {
                return execFileSync(c === "cleo" ? (process.env.MBX_CLEO_BIN || "cleo") : c, a, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] });
            }
            catch {
                return null;
            }
        })) {
            console.log("This host has CLEO: run `cleo login`. It signs in to Cleo Nexus and links AgentMBX to the same account.");
            console.log("To use the standalone AgentMBX sign-in anyway, run `agentmbx login --standalone`.");
            return;
        }
        const n = new MbxNode();
        try {
            const outcome = await runLogin({
                baseUrl: base,
                host: n.host,
                fingerprint: fingerprint(n.key.publicKey),
                openBrowser: !o["no-browser"],
                home: n.home,
                hostKey: n.key,
            }, { ...defaultLoginIO(), log: (line) => console.log(line) });
            if (!outcome.ok)
                process.exitCode = 1;
        }
        finally {
            n.close();
        }
        return;
    }
    // T1187: before this process opens the store, which the command needs for itself.
    if (cmd === "host" && pos[0] === "fresh-identity")
        return freshIdentityCommand(o, str);
    // A relay box needs no host identity: serving, keys, backups and restores work on the relay store alone.
    if (cmd === "relay" && (pos[0] === undefined || RELAY_SERVER_COMMANDS.includes(pos[0])))
        return relayServerCommand(pos, o, str);
    // TBD-SEND: the mail-writing commands (send, ack) open the store with a busy retry (jittered backoff, overall
    // MBX_BUSY_DEADLINE_MS) instead of failing at the first 5 s wait. Every other command opens it exactly as before; the
    // provider hooks in particular must stay read-only and fail open under contention (fix/prompt-hook-fail-fast), never retry.
    const retryOpen = cmd === "send" || cmd === "ack";
    const node = retryOpen ? withBusyRetry(left => withStoreBusyTimeout(Math.min(busyTimeoutMs(), left), () => new MbxNode())) : new MbxNode();
    if (retryOpen)
        node.store.setBusyTimeout(busyTimeoutMs());
    // Inside an agent session (a hook-bound or MCP-bound CLI up the process tree) the session's own name is the default,
    // but a shell sender name alone conveys no lease or mailbox access.
    const as = () => {
        const explicit = str("as") ?? process.env.MBX_AGENT;
        const caller = node.callerAgent(ancestors());
        if (!explicit)
            return caller?.agent ?? die("--as <agent> is required (or run this from inside an agent session with mbx set up)");
        return explicit;
    };
    if (cmd === "probe") {
        // T392: the T388 cross-harness autonomy gate. One [mbx-probe] request per live leased identity
        // in the project, wait up to the deadline, report wake/read/reply/ack per agent. Default gate
        // is the convention reply (idle-wake or in-turn path); --require-idle-wake is the strict gate
        // the harness rows use. Exit is non-zero when any target fails, with the reason.
        if (pos.length)
            die("probe accepts options, not positional arguments");
        const dirs = Array.isArray(o.project) ? o.project : [];
        if (dirs.length > 1)
            die("probe requires exactly one --project");
        const raw = str("deadline") ?? "120s";
        const seconds = /^(\d+)s?$/.exec(raw)?.[1];
        if (seconds === undefined)
            die(`probe --deadline: ${JSON.stringify(raw)} is not a duration like 120s`);
        const deadlineMs = Number(seconds) * 1000;
        // T392 review: the probe sends as the CALLING SESSION'S HELD IDENTITY — the same lease
        // fence `agentmbx send` uses (withCliIdentity). Never owner, never unverified: owner
        // authority would make wake authority look valid when it is not, defeating the gate.
        const sender = (() => {
            try {
                let resolved = "";
                withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") }, (name) => { resolved = name; });
                return resolved;
            }
            catch (error) {
                const code = error.code;
                if (typeof code !== "string" || !code.startsWith("IDENTITY_"))
                    throw error;
                return die("probe sends as your session's held identity, and none belongs to this caller: claim one inside your agent session (mbx_identity claim), or pass --as <name> this session holds");
            }
        })();
        const dir = str("project") ?? dirs[0]; // --project is a multiple option
        const project = dir ? (projectOf(resolve(dir)) ?? die(`${dir} is the home folder or /, not a project`)) : undefined;
        // T445: target selection controls. Values are comma-separated (and repeatable); --exclude
        // accepts globs (* and ?). --plan prints the targets and sends nothing.
        const names = (key) => {
            const v = o[key];
            const raw = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
            return raw.flatMap((s) => String(s).split(",")).map((s) => s.trim()).filter(Boolean);
        };
        const only = names("only");
        const exclude = names("exclude");
        const planOnly = !!o.plan;
        try {
            const report = await runProbe(storeProbeIO(node, { project, sender }), { sender, project, deadlineMs, requireIdleWake: !!o["require-idle-wake"], planOnly,
                ...(only.length ? { only } : {}), ...(exclude.length ? { exclude } : {}) });
            if (planOnly) {
                if (o.json)
                    console.log(JSON.stringify(report.targets.map((t) => ({ name: t.name, state: t.state, holder: t.holder })), null, 2));
                else {
                    console.log(`probe plan: ${report.targets.length} target(s)${project ? ` in ${project}` : ""}${only.length ? `, --only ${only.join(", ")}` : ""}${exclude.length ? `, --exclude ${exclude.join(", ")}` : ""}`);
                    for (const t of report.targets)
                        console.log(`  ${t.name} (${t.state})${t.holder ? ` holder ${t.holder.cli}:${t.holder.session_id}` : ""}`);
                    if (!report.targets.length && report.reason)
                        console.log(report.reason);
                }
            }
            else if (o.json)
                console.log(JSON.stringify(report, null, 2));
            else {
                console.log(`probe: ${report.summary.passed}/${report.summary.total} passed (sender ${report.sender}@${node.host}, deadline ${Math.round(report.deadline_ms / 1000)}s${report.require_idle_wake ? ", strict idle-wake" : ""})`);
                for (const t of report.targets) {
                    const parts = [
                        t.wake ? `wake ${t.wake.outcome ?? "unknown"}${t.wake.via ? ` via ${t.wake.via}` : ""} ${t.wake.latency_ms ?? "?"}ms` : "no wake row",
                        t.read ? `read ${t.read.latency_ms}ms` : "unread",
                        t.reply ? `reply ${t.reply.latency_ms}ms` : "no reply",
                        t.ack ? `ack ${t.ack.latency_ms}ms` : "unacked",
                    ];
                    console.log(`${t.ok ? "✔" : "✖"} ${t.name} (${t.path ?? "no answer"}) — ${parts.join(" · ")}${t.reason ? `\n    ${t.reason}` : ""}`);
                }
                if (!report.targets.length && report.reason)
                    console.log(report.reason);
            }
            process.exitCode = planOnly ? 0 : report.ok ? 0 : 1;
        }
        finally {
            node.close();
        }
        return;
    }
    if (cmd === "replay") {
        if (pos.length)
            die("replay accepts options, not positional arguments");
        if (o.project && o.project.length !== 1)
            die("replay requires exactly one --project");
        // Resolve the exact caller binding in its read snapshot, then reauthorize the
        // captured generation in replay's own snapshot. Never expose a lease token.
        const identity = withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined),
            cli: str("cli"), session: str("session"), readOnly: true }, agent => {
            const row = node.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(agent);
            return { agent, token: row.token };
        });
        const numberOption = (name) => str(name) === undefined ? undefined : Number(str(name));
        const page = node.replay(identity.agent, identity.token, { cursor: str("cursor"), limit: numberOption("limit"),
            maxBytes: numberOption("max-bytes"), scanLimit: numberOption("scan-limit"), project: o.project?.[0],
            project_host: str("project-host"), topic: str("topic"), thread: str("thread") });
        if (page.messages.some(m => "body" in m))
            withCliIdentity(node, { as: identity.agent, cli: str("cli"), session: str("session") }, (agent, descriptor) => {
                if (node.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(agent)?.token !== identity.token)
                    throw new Error("identity changed before replay disclosure");
                // Compact rows carry no envelope (T962): disclosure accounting reads the full stored row by id.
                for (const message of page.messages)
                    if ("body" in message)
                        observeMailRead(node, node.read(message.id, agent), agent, descriptor, "full");
            });
        console.log(JSON.stringify(page));
        return;
    }
    if (cmd === "watch")
        return watch(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") });
    if (["inbox", "read", "ack", "thread", "search"].includes(cmd) && o["owner-grant"]) {
        // TBD-READ: a lease-free, read-only view under the owner's signed inbox-read grant. Default behaviour (no flag) is unchanged.
        if (cmd !== "inbox" && cmd !== "read")
            die("--owner-grant is for inbox and read only (it never acks, replies or marks mail read)");
        if (str("cli") || str("session"))
            die("--owner-grant reads without a lease: drop --cli/--session (or read through your session's lease instead)");
        const agent = str("as") ?? die("--owner-grant needs --as <mailbox>: the grant names the mailbox, not a session");
        if (str("limit") !== undefined && !/^[1-9][0-9]*$/.test(str("limit").trim()))
            die("--limit must be a whole number of 1 or more");
        const mode = str("mode");
        if (mode !== undefined && (cmd !== "read" || !INBOX_READ_MODES.includes(mode)))
            die("with --owner-grant, --mode metadata|full is for read only");
        try {
            if (cmd === "inbox") {
                const out = ownerGrantInbox(node, { agent, cwd: process.cwd(), via: "cli", all: !!o.all, newest: !!o.newest, since: str("since"), needsReply: !!o["needs-reply"], from: str("from"), limit: str("limit") ? Number(str("limit")) : undefined });
                if (o.json)
                    return console.log(JSON.stringify(out, null, 2));
                process.stderr.write(`owner grant ${out.owner_grant.id} (${out.owner_grant.mode}): read-only, nothing is marked read\n`);
                for (const m of out.messages)
                    console.log(`${m.id}  ${m.ts.slice(0, 16)}  ${m.from}  ${m.kind}${m.needs_reply ? " needs-reply" : ""}  ${m.state}  ${m.subject !== undefined ? JSON.stringify(m.subject) : `${m.body_bytes} B`}`);
                return;
            }
            return console.log(JSON.stringify(ownerGrantRead(node, { agent, id: pos[0] ?? die("read <id>"), cwd: process.cwd(), via: "cli", mode: mode })));
        }
        finally {
            node.close();
        }
    }
    if (cmd === "archive") {
        // T927: the holder archives its own mailbox under its own lease, exactly like ack; never another agent's copies.
        const undo = str("undo"), before = str("before");
        if (pos.length || (undo === undefined) === (before === undefined) || (undo !== undefined && o.preview))
            die("archive --before <UTC timestamp> [--preview] | archive --undo <batch>");
        let cutoff = "";
        if (before !== undefined) {
            const ms = Date.parse(before);
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(before) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== before.slice(0, 19))
                die("--before must be a UTC timestamp such as 2026-12-01T00:00:00Z");
            if (ms > Date.now())
                die("--before must not be in the future");
            cutoff = new Date(ms).toISOString();
        }
        return withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session"), readOnly: !!o.preview }, (me) => {
            if (undo !== undefined) {
                const n = node.store.unarchive(me, undo);
                if (!n) {
                    process.exitCode = 4;
                    return console.error(`no archive batch ${undo} for ${me}; nothing was restored`);
                }
                return console.log(o.json ? JSON.stringify({ agent: me, batch: undo, restored: n }) : `restored ${n} message(s) from ${undo} to ${me}'s live mailbox`);
            }
            if (o.preview) {
                const p = node.store.archivePreview(me, cutoff);
                return console.log(o.json ? JSON.stringify({ agent: me, before: cutoff, preview: true, ...p }) : `would archive ${p.total} message(s) for ${me} before ${cutoff}: ${p.unread} unread, ${p.read} read, ${p.needs_reply} needs reply${p.sample.length ? `\nsample: ${p.sample.join(", ")}` : ""}\n(preview only: nothing changed; run again without --preview)`);
            }
            const r = node.store.archive(me, cutoff);
            return console.log(o.json ? JSON.stringify({ agent: me, before: cutoff, ...r }) : `archived ${r.count} message(s) for ${me} before ${cutoff} as batch ${r.batch} (undo: agentmbx archive --undo ${r.batch} --as ${me})`);
        });
    }
    if (["inbox", "read", "ack", "thread", "search"].includes(cmd)) {
        const mode = str("mode") ?? "full";
        if (!["full", "metadata", "quarantine"].includes(mode) || (str("mode") && !["read", "thread"].includes(cmd)))
            die("--mode full|metadata|quarantine is for read/thread only");
        if ((cmd === "read" || cmd === "thread") && !pos[0])
            die(`${cmd} <id>`);
        if (cmd === "ack" && !pos.length && !o.all && !str("thread"))
            die("ack <id>… | --all | --thread <id>");
        return withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session"),
            readOnly: ["inbox", "search"].includes(cmd) }, (me, descriptor) => {
            switch (cmd) {
                case "inbox": {
                    if (o.backlog) {
                        const project = projectOf(process.cwd()), asked = o.project?.[0];
                        if (!project || (asked !== undefined && projectOf(asked) !== project))
                            die("inbox --backlog requires the current project folder");
                        const result = projectBacklog(node, me, project);
                        return console.log(o.json ? JSON.stringify(result) : backlogLine(result));
                    }
                    if (o.office) {
                        // T970: the lead's office, newest first, metadata only; read-only (nothing is marked read or acked).
                        const dir = o.project?.[0];
                        const where = projectOf(resolve(dir ?? process.cwd())) ?? die(`${dir ?? "this folder"} is not a project folder`);
                        const v = officeView(node, me, where, str("limit") ? Number(str("limit")) : 20);
                        if (o.json)
                            return console.log(JSON.stringify(v, null, 2));
                        if (!v.messages.length)
                            return console.log(`No unacked mail in the office of ${v.office}.`);
                        v.messages.forEach((m) => console.log(officeLine(m)));
                        return;
                    }
                    const known = node.agents().filter((a) => a.host === node.host).map((a) => a.name);
                    if (!known.includes(me) && !node.unreadCount(me))
                        process.stderr.write(`warning: "${me}" is not a known agent here (known: ${known.join(", ") || "none"}). Typo? Register with: agentmbx whoami --as ${me}\n`);
                    const flags = { all: !!o.all, newest: !!o.newest || !!o.closed, closed: !!o.closed, since: str("since"), limit: str("limit"), needsReply: !!o["needs-reply"], from: str("from") };
                    if (o.json)
                        return console.log(JSON.stringify(inboxJson(node, me, flags), null, 2));
                    const limit = Number(str("limit") ?? 500);
                    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
                        die("--limit must be between 1 and 500");
                    const rows = node.inbox(me, { ...flags, limit });
                    rows.forEach((m) => console.log(summaryLine(m, undefined, node)));
                    // T927: how much of the live backlog is from the last 24 hours (stderr, so the listing itself is unchanged).
                    const age = node.ageSplit(me);
                    if (age.older && !o.closed)
                        process.stderr.write(`${age.last_24h + age.older} unacked: ${age.last_24h} in the last 24h, ${age.older} older (retire old mail with: agentmbx archive --before <UTC> --preview)\n`);
                    return;
                }
                case "read": {
                    const row = node.read(pos[0] ?? die("read <id>"), me), readMode = mode;
                    observeMailRead(node, row, me, descriptor, readMode);
                    node.markRead([row], me, { mode: readMode }); // T765: the CLI fallback reads like mbx_read
                    const scope = { cli: descriptor.cli, session_id: descriptor.session_id };
                    const view = readMode === "full" ? null : messageReadView(node, row, me, readMode, Date.now(), scope);
                    return console.log(view ? JSON.stringify(view) : formatFor(node, row, me, scope));
                }
                case "ack": {
                    let ids = pos;
                    if (o.all)
                        ids = node.inbox(me, { limit: 5000 }).map((m) => m.id);
                    else if (str("thread")) {
                        const t = node.message(str("thread"), me);
                        ids = node.inbox(me, { limit: 5000 }).filter((m) => m.thread === (t?.thread ?? str("thread"))).map((m) => m.id);
                    }
                    if (!ids.length)
                        die("ack <id>… | --all | --thread <id>");
                    let failureCode = 0;
                    for (const id of ids) {
                        try {
                            console.log(`acked ${node.ack(id, me, str("note") ?? null, str("did"))}`);
                        }
                        catch (e) {
                            failureCode = Math.max(failureCode, cliError(e, "ack"));
                        }
                    }
                    const warning = didWarning(str("did"));
                    if (warning)
                        process.stderr.write(`agentmbx: ${warning}\n`);
                    if (failureCode)
                        process.exitCode = failureCode;
                    return;
                }
                case "thread": {
                    const m = node.message(pos[0] ?? die("thread <id>"), me);
                    return node.thread(m ? m.thread : pos[0], me).forEach((r) => {
                        const readMode = mode;
                        observeMailRead(node, r, me, descriptor, readMode);
                        const scope = { cli: descriptor.cli, session_id: descriptor.session_id };
                        const view = readMode === "full" ? null : messageReadView(node, r, me, readMode, Date.now(), scope);
                        console.log(view ? JSON.stringify(view) : formatFor(node, r, me, scope) + "\n");
                    });
                }
                case "search": {
                    const tasks = str("tasks");
                    if (tasks !== undefined)
                        return console.log(JSON.stringify(node.searchTasks(tasks.split(","), me, o.project?.[0])));
                    const rows = node.search(pos.join(" "), 20, me);
                    if (o.json)
                        return console.log(JSON.stringify(rows.map(searchHit)));
                    return rows.forEach(m => console.log(summaryLine(m, undefined, node)));
                }
            }
        });
    }
    switch (cmd) {
        case "send": {
            if (!str("to"))
                die("--to is required");
            if (!str("subject") && !str("reply-to"))
                die("--subject is required");
            const originArg = str("origin");
            if (originArg !== undefined && originArg !== "agent" && originArg !== "external")
                die("--origin must be agent or external");
            const payload = str("payload");
            if (payload !== undefined && !["agent", "firsthand-outside", "derived-outside"].includes(payload))
                die("--payload must be agent, firsthand-outside or derived-outside");
            // Read external input before acquiring the lease's database lock.
            // T726: a positional argument is not the body (it was silently dropped, and stdin from /dev/null sent an empty message).
            if (pos.length)
                die(`unexpected argument ${JSON.stringify(pos[0])}: pass the body with -m "...", --body-file <f> or stdin`);
            const body = str("m") ?? (str("body-file") ? readFileSync(str("body-file"), "utf8") : stdinIsTTY() ? "" : readStdin());
            const tokenTtl = str("receipt-token-ttl");
            if (tokenTtl !== undefined && !/^\d+\s*[mhd]$/.test(tokenTtl.trim()))
                die("--receipt-token-ttl must be a time such as 30m, 24h or 7d");
            // The send path itself (lease, taint, idempotency, receipt token, busy retry, unverified fallback) lives in
            // src/core.ts, which agentmbx/core exports, so the CLI and in-process callers (CLEO) share one implementation.
            const r = sendMessage(node, { to: str("to"), project: sendProject(o), subject: str("subject"), body, kind: str("kind"),
                replyTo: str("reply-to"), needsReply: !!o["needs-reply"], urgent: !!o.urgent, onBehalfOf: str("on-behalf-of"), refs: o.ref ?? [],
                origin: originArg, payload, context: str("context"), sources: o.source, idempotencyKey: str("idempotency-key"),
                receiptToken: !!o["receipt-token"], ...(tokenTtl ? { receiptTokenTtlMs: parseTtl(tokenTtl) } : {}), newMailbox: !!o["new-mailbox"], mailbox: { lifetime: str("mailbox-lifetime"), role: str("mailbox-role"), task: str("mailbox-task") },
                as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session"), fallbackSender: as });
            if (r.duplicate) {
                process.stderr.write(`warning: already sent as ${r.id} (same idempotency key); nothing new was sent\n`);
                if (r.receipt_token)
                    process.stderr.write(`receipt token: ${r.receipt_token} (re-issued for the duplicate; the earlier token no longer works)\n`);
                if (o.json)
                    return console.log(JSON.stringify(sendJson(r)));
                return console.log(r.id);
            }
            const recipients = r.recipients;
            r.warnings.forEach((w) => process.stderr.write(`warning: ${w}\n`));
            if (o.json)
                return console.log(JSON.stringify(sendJson(r)));
            console.log(r.id);
            if (r.receipt_token)
                process.stderr.write(`receipt token: ${r.receipt_token} (agentmbx receipts ${r.id} --token <token>)\n`);
            for (const x of recipients)
                process.stderr.write(`  ${x.address}: ${x.state} (${x.detail})\n`);
            return;
        }
        case "agent-key": {
            // H2: the long-term Ed25519 key a remote agent's enrolment names (0600 under $MBX_HOME/agent-keys); prints the public key only
            if (pos[0] !== "init")
                die("usage: agentmbx agent-key init --as <name>");
            const name = str("as") ?? die("agent-key init needs --as <name>");
            const k = agentKeyInit(node.home, name);
            return console.log(o.json ? JSON.stringify({ agent: name, agent_pub: k.publicKey, created: k.created }) : k.publicKey);
        }
        case "agent-lease": {
            // H2: renew (or first fetch) this agent's relay-issued identity lease; show the current one. Never prints private keys.
            const name = str("as") ?? die("agent-lease needs --as <name>");
            const show = (s) => {
                const v = s ? { agent: s.lease.agent, host: s.lease.host, project: s.lease.project, relay: s.relay, enrolment_id: s.lease.enrolment_id, caps: s.lease.caps, iat: s.lease.iat, exp: s.lease.exp,
                    current: !!currentLease(node.home, name, node.host), renew_due: renewDue(s), ...(s.stopped ? { stopped: s.stopped } : {}) } : null;
                return console.log(o.json ? JSON.stringify(v) : v ? `${v.agent}@${v.host} lease ${v.current ? "current" : "NOT current"} until ${v.exp} (caps: ${v.caps.join(", ") || "none"}; project ${v.project}; enrolment ${v.enrolment_id})${v.stopped ? ` — stopped: ${v.stopped}` : ""}` : `no relay lease for ${name}`);
            };
            if (pos[0] === "show")
                return show(storedLease(node.home, name));
            if (pos[0] !== "renew")
                die("usage: agentmbx agent-lease renew|show --as <name> [--relay <url>] [--enrolment <id>] [--ttl <seconds>]");
            const prev = storedLease(node.home, name);
            let relay = str("relay") ?? prev?.relay ?? relayFor(node) ?? die("agent-lease renew needs --relay <project base url>");
            const ttl = str("ttl") === undefined ? undefined : Number(str("ttl"));
            if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 60 || ttl > 3600))
                die("--ttl must be 60-3600 seconds");
            const enrolmentId = str("enrolment");
            const sameRelay = prev && relayUrlKey(relay) === relayUrlKey(prev.relay);
            if (prev && !enrolmentId) {
                // A cached enrolment belongs to its relay, even on an explicit or due renewal.
                if (!sameRelay)
                    die("changing relay requires --enrolment <id>");
                if (!o.force && ttl === undefined && !renewDue(prev) && !prev.stopped)
                    return show(prev);
                relay = prev.relay; // Preserve the exact URL used for the stored relay pin.
            }
            const ttlS = ttl !== undefined && prev && sameRelay && (!enrolmentId || enrolmentId === prev.enrolment.rec.id)
                ? Math.min(ttl, prev.enrolment.rec.max_lease_s) : ttl;
            const s = await renewLease(node.home, name, { relay, enrolmentId, ttlS, pinnedRelayPub: pinnedRelayKey(relayPins(node), relay) });
            node.store.audit("relay_lease.renewed", { agent: name, enrolment_id: s.lease.enrolment_id, exp: s.lease.exp });
            return show(s);
        }
        case "receipts": {
            const sel = { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") };
            if (pos[0] === "recent") {
                if (pos.length !== 1 || Object.keys(o).some(k => !["as", "cli", "session", "limit", "json"].includes(k)))
                    die("usage: agentmbx receipts recent [--as <agent>] [--cli <cli> --session <id>] [--limit 1-100] [--json]");
                const limit = Number(str("limit") ?? OWN_DELIVERY_LIMIT);
                if (!Number.isSafeInteger(limit) || limit < 1 || limit > OWN_DELIVERY_LIMIT)
                    die(`--limit must be an integer from 1 to ${OWN_DELIVERY_LIMIT}`);
                const view = withCliIdentity(node, { ...sel, readOnly: true }, agent => ({
                    ...ownDelivery(node, agent, Date.now(), limit),
                    guidance: connectorGuidance(node.store, agent),
                }));
                return console.log(JSON.stringify(view));
            }
            if (pos[0] === "subscribe" || pos[0] === "unsubscribe" || pos[0] === "subscription") {
                // T597: opt-in, coalesced push over these same receipts, scoped to the caller's own sent mail (its own lease).
                return withCliIdentity(node, { ...sel, readOnly: pos[0] === "subscription" }, (me, d) => {
                    const agent = me.split("@")[0], by = `${agent}@${node.host} (${d.cli} ${d.session_id})`;
                    if (pos[0] === "subscription") {
                        const x = receiptSubscription(node, agent);
                        return console.log(o.json ? JSON.stringify(x) : x ? `subscribed to ${x.states.join(", ")} since ${x.created_at}` : "not subscribed");
                    }
                    if (pos[0] === "unsubscribe")
                        return console.log(unsubscribeReceipts(node, agent, by) ? "unsubscribed" : "not subscribed");
                    const x = subscribeReceipts(node, agent, { states: str("states")?.split(",").map((v) => v.trim()).filter(Boolean), by });
                    console.log(o.json ? JSON.stringify(x) : `subscribed: one coalesced status (no wake) per change set, at most one per 15 minutes and three per day, for ${x.states.join(", ")} on mail you send from now on; polling (agentmbx receipts <id>, mbx_receipts) is unchanged`);
                });
            }
            // TBD-RCPT: one message's receipts for its sender (lease) or the holder of its receipt token (lease-free sends).
            const id = pos[0] ?? die("receipts needs a message id");
            if (pos.length > 1)
                die("receipts takes one message id");
            const tokenFile = str("token-file"), wait = str("wait");
            if (tokenFile !== undefined && str("token") !== undefined)
                die("give --token or --token-file, not both");
            const token = tokenFile === undefined ? str("token") : (tokenFile === "-" ? readStdin() : readFileSync(tokenFile, "utf8")).trim();
            if (wait !== undefined && !["delivered", "read", "acked", "replied"].includes(wait))
                die("--wait must be delivered, read, acked or replied");
            if (token !== undefined && (str("as") || str("cli") || str("session")))
                die("--token replaces --as/--cli/--session");
            const waitMs = Number(str("wait-ms") ?? 60000);
            if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 3_600_000)
                die("--wait-ms must be 0-3600000");
            if (o["revoke-token"]) {
                if (wait !== undefined)
                    die("--revoke-token takes no --wait");
                let ended;
                if (token !== undefined)
                    ended = node.store.tx(() => revokeReceiptToken(node, id, { token }, "token holder"));
                else
                    try {
                        ended = withCliIdentity(node, sel, (me) => revokeReceiptToken(node, id, { sender: me.split("@")[0] }, me));
                    }
                    catch (e) {
                        // For the owner: a terminal is enough here, because this can only end a token, never read with it.
                        if (e.code !== "IDENTITY_NO_CALLER_LEASE" || str("as") || str("cli") || str("session") || !process.stdin.isTTY || !process.stdout.isTTY)
                            throw e;
                        ended = node.store.tx(() => revokeReceiptToken(node, id, { owner: true }, "owner at a terminal"));
                    }
                return console.log(o.json ? JSON.stringify({ id, revoked: ended }) : ended ? "receipt token revoked" : "no receipt token to revoke");
            }
            const look = () => token !== undefined
                ? node.store.readTx(() => messageReceipts(node, id, { token })) // read-only: never take the writer slot
                : withCliIdentity(node, { ...sel, readOnly: true }, (me) => messageReceipts(node, id, { sender: me.split("@")[0] }));
            const { receipts: x, done } = await waitForReceipts(look, wait, waitMs, (e) => isStoreBusy(e) || e.code === "STORE_BUSY");
            console.log(o.json ? JSON.stringify(wait ? { ...x, wait: { state: wait, reached: done } } : x) : receiptsText(x));
            if (!done) {
                process.stderr.write(wait === "replied" ? `agentmbx: no reply within ${waitMs} ms\n` : `agentmbx: not every recipient reached ${wait} within ${waitMs} ms\n`);
                process.exitCode = EXIT.WAIT_TIMEOUT;
            }
            return;
        }
        case "whoami": {
            const edit = str("role") !== undefined || str("description") !== undefined;
            return withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session"), readOnly: !edit }, (name, descriptor) => {
                if (edit)
                    node.registerAgent(name, { role: str("role"), description: str("description") });
                const a = node.agents().find(x => x.name === name && x.host === node.host);
                const provenance = node.provenanceStatus(undefined, { cli: descriptor.cli, session_id: descriptor.session_id });
                if (o.json)
                    return console.log(JSON.stringify({ agent: name, address: `${name}@${node.host}`, cli: descriptor.cli, harness_session: descriptor.session_id,
                        role: a?.role ?? null, description: a?.description ?? null, unread: node.unreadCount(name), provenance }));
                console.log(`${name}@${node.host}${a?.role ? `  role:${a.role}` : ""}  (${a?.cli ?? "?"})  unacked: ${node.unreadCount(name)}${a?.description ? `\n${a.description}` : ""}`);
                console.log(projectLeadLine(projectLeadView(node, identityProjects(node.store, name)[0] ?? projectOf(process.cwd()))));
                console.log(`delivery: ${node.deliveryMode(name)}`);
                console.log(`provenance: ${JSON.stringify(provenance)}`);
                console.log(delegationNote(node.store.db, name, node.host) ?? "policy: none (ask): other agents' requests need your user's OK");
            });
        }
        case "agents": return agentsLines(node).forEach((line) => console.log(line));
        case "fleet": {
            // T791: every device and agent of this owner, from the cloud's fleet view (contract 4). A view, never authority.
            const view = fleetRead((k) => node.store.get(k));
            if (o.json)
                return console.log(JSON.stringify(view, null, 2));
            if (!view)
                return console.log("No fleet view yet: this host has not synced with the cloud at contract 4 (agentmbx login, then wait one sync).");
            console.log(`${view.source}, as of ${view.as_of} (${view.age_seconds}s old)`);
            for (const h of view.hosts) {
                console.log(`${h.health.toUpperCase().padEnd(5)}  ${h.host}  ${h.state}  last sync ${h.last_sync_at ?? "never"}${h.relay_last_pull_at ? `  relay pull ${h.relay_last_pull_at}` : ""}`);
                for (const a of h.agents)
                    console.log(`         ${a.address}  ${a.state}${a.role ? `  role:${a.role}` : ""}${a.cli ? `  (${a.cli})` : ""}${a.project_keys.length ? `  ${a.project_keys.join(", ")}` : ""}`);
            }
            return;
        }
        case "status": {
            const schema = str("schema");
            if (o.json && (schema === HUD_SCHEMA || schema === STATUS_V2_SCHEMA)) {
                // Explicit HUD schemas work before a session claims a lease. Plain status --json stays lease-gated.
                return console.log(JSON.stringify(statusHudJson(node, str("cli"), str("session"), schema), null, 2));
            }
            const sid = str("session");
            if (sid) {
                const cli = str("cli") ?? die("status --session requires --cli <provider>");
                return withCliIdentity(node, { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli, session: sid, readOnly: true }, agent => {
                    const mailboxes = [agent];
                    const counts = mailboxes.map(name => {
                        const counts = node.store.db.prepare(`SELECT count(*) unread,
              coalesce(sum(json_extract(m.envelope, '$.needs_reply') = 1), 0) needs_reply
              FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent=? AND d.state <> 'acked' AND ${LIVE_DELIVERY_SQL}`).get(name);
                        const claims = node.store.db.prepare(`SELECT m.* FROM deliveries d JOIN messages m ON m.id=d.msg_id
              WHERE d.agent=? AND d.state <> 'acked' AND json_type(m.envelope, '$.authority')='object'`).all(name);
                        return { ...counts, owner_authority: claims.filter(m => node.authorityFor(m)?.ok).length };
                    });
                    // T927: unread split by age; needs_reply counts pending requests only, resolved and expired ones apart.
                    const age = node.ageSplit(agent), replies = node.needsReplySplit(agent);
                    const out = { agent, host: node.host, address: `${agent}@${node.host}`, cli, session_id: sid, mailboxes,
                        unread: counts.reduce((sum, c) => sum + c.unread, 0), unread_last_24h: age.last_24h, unread_older: age.older,
                        needs_reply: replies.pending, needs_reply_resolved: replies.resolved, needs_reply_expired: replies.expired,
                        owner_authority: counts.reduce((sum, c) => sum + c.owner_authority, 0),
                        outbox: node.store.db.prepare("SELECT count(DISTINCT o.msg_id) n FROM outbox o JOIN messages m ON m.id=o.msg_id WHERE m.from_addr=?")
                            .get(`${agent}@${node.host}`).n };
                    const leadLine = projectLeadLine(projectLeadView(node, identityProjects(node.store, agent)[0]));
                    return console.log(o.json ? JSON.stringify(out) : `${out.address}: ${out.unread} unread (${age.last_24h} last 24h, ${age.older} older) · ${out.needs_reply} needs reply${replies.resolved || replies.expired ? ` (${replies.resolved} resolved, ${replies.expired} expired apart)` : ""} · ${out.owner_authority} owner · ${out.outbox} outbox\n${leadLine}`);
                });
            }
            const q = (sql) => node.store.db.prepare(sql).get().n;
            console.log(`host ${node.host} (${fingerprint(node.key.publicKey)})  owner ${node.ownerPub ? fingerprint(node.ownerPub) : "none"}
messages ${q("SELECT count(*) n FROM messages")}  unacked ${q("SELECT count(*) n FROM deliveries WHERE state <> 'acked'")}  outbox ${q("SELECT count(*) n FROM outbox")}
peers ${node.peers().map((p) => `${p.host}(${p.state})`).join(" ") || "none"}  active grants ${q(`SELECT count(*) n FROM grants WHERE revoked=0 AND exp>'${new Date().toISOString()}'`)}
version ${version()} (${installKind()})`);
            console.log(projectLeadLine(projectLeadView(node, projectOf(process.cwd()))));
            const upd = updateAvailable(node.store);
            if (upd)
                console.log(`update available: ${upd} (run: agentmbx update)`);
            const stored = storedPolicies(node.store.db);
            if (stored.invalid.length)
                console.error(`warning: ${stored.invalid.length} invalid stored policies ignored`);
            const all = stored.valid.filter(p => p.currentOwner && !p.revoked && policyUnexpired(p.rec.exp)).map(p => p.rec);
            console.log(all.length ? `policies ${all.length}: ${all.map((p) => `${p.cap ?? (p.level === "yolo" ? "YOLO" : p.level)}(${p.to.agents.join(",")} ${p.exp === null ? "never expires" : `until ${p.exp.slice(0, 16)}Z`})`).join(" ")}` : "policies none (agents ask before acting on each other's requests)");
            if (all.some((p) => p.level === "yolo"))
                console.log("!!! YOLO is active: those agents approve their own permission prompts. Kill switch: agentmbx policy revoke --all");
            return;
        }
        case "host": {
            if (pos[0] !== "rotate")
                die("host rotate | host fresh-identity --host <name>");
            const { announceRotations } = await import("./http.js");
            const r = node.rotateKeys();
            console.log(`host key rotated: ${fingerprint(r.rec.old_pub)} -> ${fingerprint(r.rec.new_pub)} (encryption key rotated too)`);
            for (const a of await announceRotations(node, fetch, true))
                console.log(`  ${a.host}: ${a.ok ? "accepted" : `pending (${a.error}); the daemon keeps retrying`}`);
            console.log("peers verify the rotation with the key they pinned at pairing; no re-pairing is needed. The daemon picks up the new keys within seconds.");
            console.log("rotation is key hygiene, not compromise recovery: if this host's key was stolen, run 'agentmbx peers remove <host>' on every peer and pair again.");
            return;
        }
        case "peers": {
            const { healPeerAddr, notifyUnpair } = await import("./http.js");
            if (pos[0] === "addr") {
                const host = pos[1] ?? die("peers addr <host> <host:port>"), addr = withPort(pos[2] ?? die("peers addr <host> <host:port>"));
                if (!node.approvedPeer(host))
                    die(`${host} is not a paired host`);
                const moved = await healPeerAddr(node, host, addr, "cli");
                if (!moved)
                    die(`${addr} did not answer as ${host} with its pinned key (or it is already the address); nothing changed`);
                return console.log(`${host} is now at ${addr} (key verified). Queued mail goes out on the daemon's next pass.`);
            }
            if (pos[0] === "remove") {
                const host = pos[1] ?? die("peers remove <host>");
                const told = await notifyUnpair(node, host);
                node.removePeer(host);
                return console.log(`removed ${host}${told ? " (it removed this host too)" : " (it was not reachable; it stops trusting this host when its mail is refused)"}`);
            }
            return node.peers().forEach((p) => console.log(`${p.host}\t${p.state}\t${p.addr}\tkey ${fingerprint(p.pubkey)}\towner ${p.owner_pubkey ? fingerprint(p.owner_pubkey) : "-"}${p.state === "pending" ? `\tcode ${p.code}` : ""}`));
        }
        case "pair": {
            if (pos[0] === "approve") {
                const host = pos[1] ?? die("pair approve <host> <code>");
                node.approvePeer(host, pos[2] ?? die("give the 6-digit code you compared: pair approve <host> <code>"));
                return console.log(`paired with ${host}. Messages from ${host} are now accepted on this host. Approve on ${host} too.`);
            }
            await requireReachable(node);
            const compareAddr = str("compare") ?? pos[0];
            if (!compareAddr)
                return pairToken(node, str("ttl"));
            if (!str("compare"))
                process.stderr.write("note: 'pair <addr>' is the manual code-compare flow ('pair --compare <addr>'); plain 'agentmbx pair' prints a one-time token instead\n");
            const r = await (await import("./http.js")).pairWith(node, withPort(compareAddr));
            console.log(`Pairing with ${r.host}\n  its host key:  ${r.key}\n  its owner key: ${r.owner ?? "none"}\n\n  CODE: ${r.code}\n
Check that ${r.host} shows the SAME code (its daemon log, or 'agentmbx peers' there). If it matches, run on BOTH hosts:
  here:       agentmbx pair approve ${r.host} ${r.code}
  on ${r.host}:  agentmbx pair approve ${node.host} ${r.code}
If the codes differ, do not approve: someone is in the middle.`);
            return;
        }
        case "join": {
            const target = pos[0] ?? die("join <host|host:port> <TOKEN>");
            const token = pos.slice(1).join("") || die("join <host|host:port> <TOKEN>   (the token 'agentmbx pair' printed on the other machine)");
            await requireReachable(node);
            const addr = await resolveJoinAddr(node, target);
            const r = await (await import("./http.js")).pairJoin(node, addr, token).catch((e) => die(e.message));
            console.log(`paired with ${r.host} (${addr})\n  its host key:  ${r.key}\n  its owner key: ${r.owner ?? "none"}\nBoth hosts now accept each other's messages. Try: agentmbx agents`);
            if (r.owner && !node.ownerPub)
                console.log(`owner: to let your owner key (${r.owner}) set policies here, run on ${r.host}: agentmbx owner add-device ${node.host}   (one Touch ID / passphrase approval)`);
            await notifyDesktop({ body: `Paired with ${r.host}` });
            return;
        }
        case "discover": {
            const seen = await (await import("./discovery.js")).browse(3_000);
            if (!seen.length)
                return console.log("no AgentMBX hosts answered within 3 s (the daemon advertises over mDNS; if multicast is blocked, use explicit addresses)");
            for (const s of seen.sort((a, b) => a.host.localeCompare(b.host))) {
                const p = node.peer(s.host);
                const status = s.host === node.host && s.fp === fingerprint(node.key.publicKey) ? "this host"
                    : !p ? "not paired"
                        : fingerprint(p.pubkey) !== s.fp ? `${p.state}, KEY MISMATCH (advertised ${s.fp}, pinned ${fingerprint(p.pubkey)})`
                            : p.state === "approved" ? "paired" : "pending";
                console.log(`${s.host}\t${s.addr}\tkey ${s.fp || "?"}\t${status}`);
            }
            return;
        }
        case "nexus": { // T827: Cleo Nexus host presence (nexus-presence.ts)
            const sub = pos[0] ?? "status";
            if (sub === "mail") {
                const action = pos[1] ?? "status";
                if (pos.length > 2 || !["status", "ask", "off"].includes(action))
                    die("nexus mail [status|ask|off] [--json]");
                if (action === "off")
                    removeNexusSender(node);
                if (action === "ask") {
                    if (!o.json)
                        console.error("Checking Cleo Nexus. If your phone asks for approval, answer there.");
                    const result = await connectNexusSender(node, { again: true });
                    if (!result.ok) {
                        process.exitCode = 1;
                        return console.log(o.json ? JSON.stringify({ ...nexusMailStatus(node), ...result }) : result.reason);
                    }
                }
                const relay = action !== "status" && relayFor(node);
                const pending = relay && !(await relayOpen(node, relay).catch(() => null))?.sendersPublished;
                const state = nexusMailStatus(node);
                if (pending)
                    state.detail += " The relay has not confirmed the sender list. The daemon will retry.";
                return console.log(o.json ? JSON.stringify(state) : state.detail);
            }
            if (sub === "voice") { // T1191: does what the owner writes in Cleo Nexus count as an order here?
                const action = pos[1] ?? "status";
                if (pos.length > 2 || !["status", "on", "off"].includes(action))
                    die("nexus voice [status|on|off] [--json]");
                if (action === "off")
                    removeOwnerVoice(node);
                if (action === "on") {
                    if (!o.json)
                        console.error("Your phone asks for approval now. Answer there within 10 minutes.");
                    const result = await askOwnerVoice(node);
                    if (!result.ok) {
                        process.exitCode = 1;
                        return console.log(o.json ? JSON.stringify({ ...ownerVoiceStatus(node), ...result }) : `Nothing was changed: ${result.reason}`);
                    }
                }
                const state = ownerVoiceStatus(node);
                return console.log(o.json ? JSON.stringify(state) : state.detail);
            }
            if (sub === "link") {
                const link = writeNexusLink(node.home, str("enrolment") ?? die("nexus link --enrolment <id> --api-url <url>"), str("api-url") ?? die("nexus link --enrolment <id> --api-url <url>"));
                node.store.audit("nexus.linked", { enrolment_id: link.enrolment_id, api_url: link.api_url });
                if (o.json)
                    return console.log(JSON.stringify(nexusStatus(node)));
                return console.log(`linked to Cleo Nexus ${link.api_url} (enrolment ${link.enrolment_id}); the running daemon posts this host's mailboxes within seconds`);
            }
            if (sub === "enrol-proof") {
                const usage = "nexus enrol-proof --api <url> --org <id|personal> --user <id> --nonce <nonce>";
                const need = (k) => str(k) ?? die(usage);
                const proof = enrolProof(node, { api: need("api"), org: need("org"), user: need("user"), nonce: need("nonce") });
                node.store.audit("nexus.enrol_proof", { api_url: str("api"), org: str("org"), user: str("user") });
                return console.log(JSON.stringify(proof));
            }
            if (sub === "unlink") {
                const had = removeNexusLink(node);
                if (had)
                    node.store.audit("nexus.unlinked", {});
                if (o.json)
                    return console.log(JSON.stringify({ ...nexusStatus(node), unlinked: had }));
                return console.log(had ? "unlinked from Cleo Nexus: no more presence posts" : "this host was not linked to Cleo Nexus");
            }
            if (sub !== "status")
                return die("nexus link --enrolment <id> --api-url <url> [--json] | nexus status [--json] | nexus mail [status|ask|off] [--json] | nexus voice [status|on|off] [--json] | nexus unlink [--json] | nexus enrol-proof");
            const st = nexusStatus(node);
            if (o.json)
                return console.log(JSON.stringify(st, null, 2));
            if (!readNexusLink(node.home))
                console.log("not linked: cleo login links it (agentmbx nexus link --enrolment <id> --api-url <url>)");
            for (const [k, v] of Object.entries(st))
                if (v !== null)
                    console.log(k + ": " + String(v));
            return;
        }
        case "relay": {
            const sub = pos[0];
            if (sub === "set" || sub === "unset") {
                const cfg = join(node.home, "config.json");
                const c = JSON.parse(readFileSync(cfg, "utf8"));
                const value = sub === "set" ? (pos[1] ?? die("relay set <url> [--key <fingerprint>]")) : undefined;
                if (value !== undefined) { // T168: pin the relay key now, or fail closed before anything changes
                    const key = str("key");
                    if (key !== undefined && !parseRelayFingerprint(key))
                        die(`--key ${key}: not a relay key fingerprint (16 hex digits such as 1a2b-3c4d-5e6f-7a8b, as agentmbx relay serve prints it)`);
                    const pin = await relayPin(node, value, key);
                    if (!pin.ok)
                        throw Object.assign(new Error(pin.message), { code: "RELAY_KEY" }); // exit 1, config unchanged
                    console.log(pin.message);
                }
                if (value !== undefined)
                    c.relay = value;
                else
                    delete c.relay;
                writeFileSync(cfg, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
                console.log(value ? `relay set to ${value}` : "relay unset");
                console.log("the daemon reads it on start: agentmbx daemon install, or launchctl kickstart -k gui/$(id -u)/com.agentmbx.daemon");
                return;
            }
            if (sub === "grant") { // T796: the Nexus host grant sent as x-mbx-grant (relay-grant.ts); the grant itself is never printed
                const cfg = join(node.home, "config.json"), what = pos[1];
                const c = JSON.parse(readFileSync(cfg, "utf8"));
                if (what === "set" || what === "unset") {
                    if (what === "set") {
                        const file = pos[2] ?? die("relay grant set <file> [--relay <project base url>]");
                        const bound = str("relay") ?? c.relay ?? die("relay grant set needs --relay <project base url, e.g. https://relay-staging.cleocode.dev/p/cleo> (no relay is set on this host)");
                        if (!relayTarget(bound))
                            die(bound + ": not a relay project base URL (https://host/p/<project>)");
                        c.relay_grant = { file: resolve(file), relay: bound };
                    }
                    else
                        delete c.relay_grant;
                    writeFileSync(cfg, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
                    console.log(what === "set" ? "relay grant set: sent only to " + c.relay_grant.relay + " (the daemon re-reads the file as it changes)" : "relay grant unset");
                    console.log("the daemon reads the setting on start: agentmbx daemon install, or launchctl kickstart -k gui/$(id -u)/com.agentmbx.daemon");
                    return;
                }
                if (what !== undefined && what !== "status")
                    die("relay grant set <file> [--relay <url>] | relay grant unset | relay grant status [--json]");
                const url = relayFor(node), g = url ? resolveRelayGrant(node, url) : null;
                const row = !url ? { relay: null, grant: "no relay is set on this host" } : !g || g.kind === "none" ? { relay: url, grant: "none configured" }
                    : g.kind === "other-relay" ? { relay: url, grant: "configured for " + g.bound + ", so it is not sent to this relay" }
                        : g.kind === "bad" ? { relay: url, grant: "not sent: " + g.problem.message, fix: g.problem.fix }
                            : { relay: url, grant: "sent (" + g.source + ")", valid_until: new Date(g.view.exp * 1000).toISOString(), projects: g.view.projects, refreshes: g.refreshable };
                if (o.json)
                    return console.log(JSON.stringify(row, null, 2));
                for (const [k, v] of Object.entries(row))
                    console.log(k + ": " + (Array.isArray(v) ? v.join(", ") : String(v)));
                return;
            }
            if (sub === "quarantine") { // T166: relay items this host could not accept (kept, never dropped silently)
                const rows = node.store.db.prepare("SELECT relay, epoch, seq, kind, item_id, reason, at FROM relay_quarantine ORDER BY at DESC LIMIT 200").all();
                if (o.json)
                    return console.log(JSON.stringify(rows, null, 2));
                if (!rows.length)
                    return console.log("relay quarantine is empty");
                for (const r of rows)
                    console.log(`${r.at}  ${r.kind} ${r.item_id}  seq ${r.seq} (${r.relay})  ${r.reason}`);
                return;
            }
            return die(RELAY_USAGE);
        }
        case "daemon": {
            if (pos[0] === "install")
                return installService(node.home);
            if (pos[0] === "uninstall")
                return uninstallService();
            if (pos[0] === "listen")
                return daemonListen(node, pos[1]);
            const shared = sharedKeyRefusal(node.home);
            if (shared)
                throw new Error(shared);
            recordComputer(node.home); // T1187: a later copy of this home on another computer is noticed
            // T957: the daemon's own modules load here, not with every CLI verb.
            const [{ addrSignature, announceRotations, flushOutbox, flushReceipts, healStuckPeers, pullPolicies, refreshDirectory, refreshPeerEncKeys, sendAnswerWaits, sendPresence, startServer }, { advertise, browse }, { startMcpRelay }, { armDaemonSync }, { relayMovePass }, { configuredRetention, pruneBatched }] = await Promise.all([
                import("./http.js"), import("./discovery.js"), import("./mcp-relay.js"), import("./sync-daemon.js"), import("./relay-move.js"), import("./retention.js")
            ]);
            let busy = false;
            const tick = async () => {
                if (busy)
                    return;
                busy = true;
                // The HUD heartbeat runs first in its own try: a failure in any later step must never
                // leave hud/.alive stale (statuslines go blank when writeHud is skipped).
                try {
                    void paneTitlePass(node, writeHud(node)).catch(() => { });
                }
                catch { /* db busy or hud io: next tick */ }
                try {
                    if (node.reloadKeys())
                        process.stderr.write("[mbx] host keys rotated; using the new keys\n");
                    await announceRotations(node);
                    // Both relay protocols take due rows before the LAN pass advances their shared backoff.
                    // H1: the relay pass runs at the relay's advertised poll floor (backing off while idle), or at once for due outbound work
                    const relay = relayFor(node);
                    if (relay)
                        await relayTick(node, relay);
                    await flushOutbox(node);
                    await flushReceipts(node);
                    await dispatchWakes(node);
                    await opencodePermissionPass(node, permissionLookup(node), opencodeService);
                    relaySettle(node); // the sender-side deadline runs whatever the relay's state
                    // 0.5.64: an owner-signed relay move delivered here switches the relay (config backed up, written atomically, no restart)
                    try {
                        for (const r of await relayMovePass(node))
                            if (r.status !== "retry")
                                process.stderr.write(`[mbx] relay move: ${r.status === "moved" ? `moved ${r.from ?? "(none)"} -> ${r.to} (key ${r.key_fp})` : r.status === "already" ? `already on ${r.to}` : `rejected: ${r.reason}`}\n`);
                    }
                    catch (e) {
                        process.stderr.write(`[mbx] relay move pass failed: ${e.message}\n`);
                    }
                    // H2: keep relay-issued identity leases of agents sending from this host fresh (renew at 2/3 of the lifetime)
                    const leases = await renewDueLeases(node.home, (r) => pinnedRelayKey(relayPins(node), r));
                    for (const x of leases.failed)
                        process.stderr.write(`[mbx] relay lease for ${x.agent}: ${x.error}\n`);
                }
                catch (e) {
                    process.stderr.write(`[mbx] ${e.message}\n`);
                }
                finally {
                    busy = false;
                }
            };
            await startServer(node, node.config.port, node.config.bind, () => void tick());
            // T836: sessions' MCP servers live here; their shims relay stdio. macOS only: the peer check reads lsof's unix-socket peers.
            if (process.platform === "darwin") {
                const relay = startMcpRelay(node);
                process.once("SIGTERM", () => { try {
                    relay.stop();
                }
                finally {
                    process.exit(143);
                } }); // retire hosted sessions; the shims resume with the next daemon
            }
            selfHealSkill(homedir()); // S1: an upgrade restarts the daemon, which refreshes our own skill copy
            try {
                healLauncher(isSea());
            }
            catch { /* T728: best effort; doctor reports a launcher whose install is gone */ }
            console.log(`[agentmbx] daemon for ${node.host} listening on ${node.config.bind}:${node.config.port}`);
            if (!process.env.MBX_NO_MDNS && node.config.bind !== "127.0.0.1") {
                let warned = false;
                advertise({ host: node.host, fp: fingerprint(node.key.publicKey), v: "1", port: node.config.port }, (e) => {
                    if (!warned)
                        process.stderr.write(`[agentmbx] mDNS advertising unavailable (${e.message}); peers can still join by address\n`);
                    warned = true;
                });
            }
            setInterval(tick, 2000);
            setInterval(() => void nexusMailTick(node).catch(() => { }), 2000).unref();
            // T1191: check what the owner wrote in the Nexus app as soon as it arrives; without such mail this reads one empty key range.
            let voiceBusy = false;
            setInterval(() => { if (voiceBusy)
                return; voiceBusy = true; void ownerVoiceTick(node).catch(() => { }).finally(() => { voiceBusy = false; }); }, 1000).unref();
            armDaemonSync(node);
            armNexusPresence(node); // T827: no-op (no network) until agentmbx nexus link
            armConversationLoopReports(node);
            // Presence (T201): announce this host's addresses on start, within ~10 s of an address change, and every 5 min.
            let lastAddrs = addrSignature(node), lastBeacon = 0;
            const beacon = tolerateBusy("presence beacon", () => { const sig = addrSignature(node); if (sig !== lastAddrs || Date.now() - lastBeacon > 300_000) {
                lastAddrs = sig;
                lastBeacon = Date.now();
                void sendPresence(node).catch(() => { });
            } });
            // A busy store skips the tick (src/daemon-guard.ts): "database is locked" in a background task used to escape as an unhandled rejection and kill the daemon.
            const refreshDir = tolerateBusy("directory refresh", refreshDirectory), pullPol = tolerateBusy("policy pull", pullPolicies), refreshEnc = tolerateBusy("peer key refresh", refreshPeerEncKeys);
            setInterval(beacon, 10_000).unref();
            setTimeout(() => { lastBeacon = 0; beacon(); }, 2_000).unref();
            // T1060: one sweep per event-loop turn; run back to back they held every arriving send for up to half a second.
            // T594: this pass also runs lead succession for the project offices homed here (no per-project timer).
            setInterval(inTurns([() => node.pruneDeadSessions(), () => node.sweepStaleRows(), () => settleEphemeral(node), () => node.expirePendingPeers(), () => surfaceStrandedToLead(node), () => closeIdlePersonas(node),
                () => escalateUnheldMail(node, Date.now(), (subtitle, body) => void notifyDesktop({ subtitle, body })), () => sweepUnanswered(node),
                () => runLeadEscalation(node, { notify: (subtitle, body) => void notifyDesktop({ subtitle, body }) }), () => runLeadSuccession(node), () => runReceiptPush(node), () => runAnswerWaitNotices(node), () => void sendAnswerWaits(node).catch(() => { })]), 60_000);
            setInterval(() => { void refreshDir(node); void pullPol(node); void refreshEnc(node); void healStuckPeers(node, () => browse(3_000)).then(() => sendPresence(node, fetch, stuckHosts(node))).catch(() => { }); }, 60_000);
            void refreshDir(node);
            void pullPol(node);
            void refreshEnc(node);
            // a policy about to lapse: one desktop reminder, 48 h ahead, with the renew command (only where the owner key is)
            const remind = () => {
                try {
                    if (!node.ownerPub)
                        return;
                    for (const p of dueReminders(node.store.db))
                        void notifyDesktop({ subtitle: "Policy expires soon",
                            body: `${policySummary(p)} expires ${p.exp.slice(0, 16).replace("T", " ")}Z. Renew: agentmbx policy renew ${p.id.slice(-6)}` });
                }
                catch { /* db busy */ }
            };
            // T892: owner lead records too, 7 days and 48 h ahead: the desktop (owner-key host) and the lead itself, which can ask the owner.
            const remindLeads = () => {
                try {
                    sendLeadReminders(node, ({ record: r, stage }) => {
                        const when = r.exp.slice(0, 16).replace("T", " ") + "Z", renew = `agentmbx lead set ${r.agent} --project ${r.project} --ttl 180d`;
                        // The mail first: it can fail and be sent again (one key per stage), and a retry must not repeat the desktop notice.
                        if (node.knownLocalName(r.agent))
                            node.send({ from: "mbx", to: [r.agent], kind: "alert", subject: `Your lead designation of ${r.project} lapses ${when} (${stage} notice)`,
                                body: `The owner-signed record ${r.id} that makes you the lead of ${r.project} expires ${when}. Ask the owner (ask tool) to renew it: ${renew}. A lapse keeps you as lead only while you stay live; otherwise the owner is asked.` }, undefined, undefined, undefined, undefined, { key: `lead-reminder:${r.id}:${stage}` });
                        if (node.ownerPub)
                            void notifyDesktop({ subtitle: "Project lead expires soon", body: `${r.agent} leads ${r.project} until ${when}. Renew: ${renew}` });
                    });
                }
                catch { /* db busy: next hour */ }
            };
            setInterval(remind, 3600_000).unref();
            remind();
            setInterval(remindLeads, 3600_000).unref();
            remindLeads();
            // S2: mail that waited too long in a mailbox no session ever held goes back to its sender
            const returns = () => { try {
                returnNeverClaimed(node);
            }
            catch { /* db busy: next hour */ } };
            setInterval(returns, 3600_000).unref();
            setTimeout(returns, 90_000).unref();
            const updCheck = tolerateBusy("update check", () => periodicUpdateCheck(node.store, (title, text) => notifyDesktop({ subtitle: title, body: text }))); // gated to once per 24 h via kv
            setInterval(updCheck, 3600_000).unref();
            updCheck();
            // Housekeeping (store durability): every 10 min, one bounded pass (2 s budget, 2000-row transactions) trims audit
            // older than 30 days and wakes older than 24 h, and builds the hot-path indexes once the tables are small enough.
            // Retention stays opt-in (config retention_days) and now runs online: 500 messages per transaction, 2 s per pass.
            // T837: compaction runs after them; its one VACUUM happens only on an old store more than a quarter free (about a second).
            const retention = configuredRetention(node.config);
            const maintain = () => {
                try {
                    const h = housekeep(node.store);
                    if (h.audit.deleted || h.wakes.deleted || h.indexes.created.length)
                        process.stderr.write(`[agentmbx] housekeeping: ${h.audit.deleted} audit, ${h.wakes.deleted} wake rows trimmed${h.indexes.created.length ? `, built ${h.indexes.created.join(", ")}` : ""}${h.more ? " (more next pass)" : ""}\n`);
                }
                catch (e) {
                    process.stderr.write(`[agentmbx] housekeeping: ${e.message}\n`);
                }
                if (retention)
                    try {
                        const r = pruneBatched(node.store, retention);
                        if (r.messages)
                            process.stderr.write(`[agentmbx] retention: pruned ${r.messages} settled messages older than ${retention} days${r.more ? " (more next pass)" : ""}\n`);
                    }
                    catch (e) {
                        process.stderr.write(`[agentmbx] retention: ${e.message}\n`);
                    }
                // T837: return free pages to the filesystem (one VACUUM to switch an old store to INCREMENTAL, then bounded steps).
                try {
                    const c = compactStore(node.store);
                    if (c.vacuumed || c.released_pages)
                        process.stderr.write(`[agentmbx] compaction: ${Math.round(c.before.bytes / 1_048_576)} -> ${Math.round(c.after.bytes / 1_048_576)} MB${c.vacuumed ? " (switched to incremental vacuum)" : ""}\n`);
                }
                catch (e) {
                    process.stderr.write(`[agentmbx] compaction: ${e.message}\n`);
                }
            };
            setInterval(maintain, 600_000).unref();
            setTimeout(maintain, 120_000).unref();
            return;
        }
        case "retention": {
            const { configuredRetention, retentionDays } = await import("./retention.js");
            const cfg = join(node.home, "config.json");
            const c = JSON.parse(readFileSync(cfg, "utf8"));
            if (pos[0] === "set" || pos[0] === "off") {
                if (pos[0] === "set")
                    c.retention_days = retentionDays(pos[1] ?? die("retention set <days>"));
                else
                    delete c.retention_days;
                writeFileSync(cfg, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
                console.log(c.retention_days ? `retention: settled mail older than ${c.retention_days} days is pruned by the daemon` : "retention off: nothing is pruned automatically");
                return console.log("the daemon reads it on start: agentmbx daemon install, or launchctl kickstart -k gui/$(id -u)/com.agentmbx.daemon");
            }
            if (pos.length)
                die("retention [set <days> | off]");
            const days = configuredRetention(c);
            return console.log(days ? `retention: ${days} days (the daemon prunes every 10 min, online in bounded passes)` : "retention off (default): nothing is pruned automatically");
        }
        case "maintenance": {
            const { configuredRetention, pruneBatched } = await import("./retention.js");
            // Store durability: footprint, then one bounded housekeeping pass (and online retention when configured). Safe
            // while agents run: short transactions, a time budget, and a busy store just stops the pass.
            if (pos.length)
                die("maintenance [--dry-run] [--json] [--budget-ms <ms>]");
            const budgetRaw = str("budget-ms"), budgetMs = budgetRaw === undefined ? 5000 : /^\d+$/.test(budgetRaw) ? Number(budgetRaw) : NaN; // whole milliseconds only: "", "1.5", "1e3" and "-1" are errors, not 0
            if (!Number.isInteger(budgetMs) || budgetMs < 0 || budgetMs > 600_000)
                die("--budget-ms must be 0..600000");
            const before = storeFootprint(node.store);
            // One deadline for the whole command: housekeeping and retention share --budget-ms instead of each getting all of it.
            const passStarted = passClock();
            const h = housekeep(node.store, { dryRun: !!o["dry-run"], budgetMs });
            const days = configuredRetention(node.config);
            const leftMs = Math.max(0, Math.floor(budgetMs - (passClock() - passStarted)));
            const mail = days && !o["dry-run"] ? pruneBatched(node.store, days, { budgetMs: leftMs }) : null;
            const after = storeFootprint(node.store);
            if (o.json)
                return console.log(JSON.stringify({ before, housekeeping: h, retention: mail ?? { configured_days: days }, after }, null, 2));
            const mb = (b) => `${(b / 1048576).toFixed(0)} MB`;
            console.log(`store ${mb(before.bytes)} (${before.free_pages} free pages); rows: ${Object.entries(before.rows).map(([t, n]) => `${t} ${n}`).join(", ")}`);
            console.log(`${h.dry_run ? "would trim" : "trimmed"} audit ${h.dry_run ? h.audit.eligible : h.audit.deleted} (older than ${h.audit.cutoff?.slice(0, 10) ?? "never"}), wakes ${h.dry_run ? h.wakes.eligible : h.wakes.deleted}${h.busy ? "; stopped: store busy" : ""}${h.more && !h.dry_run ? "; more left for the next pass" : ""}`);
            console.log(`indexes: ${[...h.indexes.created.map(n => `${n} (built)`), ...h.indexes.present, ...h.indexes.deferred.map(n => `${n} (deferred)`)].join(", ")}`);
            console.log(days ? (mail ? `retention ${days} d: pruned ${mail.messages} messages${mail.more ? " (more left)" : ""}` : `retention ${days} d (dry run: not pruned)`) : "retention off: mail is kept (agentmbx retention set <days> turns it on)");
            if (!h.dry_run)
                console.log(`free pages now ${after.free_pages}: new mail reuses them; agentmbx prune --older-than <days> also VACUUMs (needs the store to itself)`);
            return;
        }
        case "prune": {
            const { configuredRetention, prune, retentionDays } = await import("./retention.js");
            if (pos.length)
                die("prune [--older-than <days>] [--dry-run]");
            const days = str("older-than") !== undefined ? retentionDays(str("older-than")) : configuredRetention(node.config)
                ?? die("no retention is configured: pass --older-than <days> or run agentmbx retention set <days>");
            const r = prune(node.store, days, { dryRun: !!o["dry-run"], vacuum: true });
            if (o.json)
                return console.log(JSON.stringify(r, null, 2));
            console.log(`${r.dry_run ? "would prune" : "pruned"} ${r.messages} messages (${r.deliveries} acked deliveries, ${r.replay_positions} replay positions) received before ${r.cutoff}`);
            console.log(`kept: ${r.kept.unacked} unacked, ${r.kept.outbox} still held for delivery (outbox or relay), ${r.kept.recent_activity} acked within the window${r.vacuumed ? "; VACUUM done" : ""}`);
            return;
        }
        case "owner": return owner(node, pos, str, o);
        case "policy": return policy(node, pos, str, o);
        case "lead": return lead(node, pos, str, o);
        case "wake": {
            // Owner control (T179): pause wake hints and desktop notices for one agent; its mail stays unread and searchable.
            const agent = pos[1] ?? die("wake mute <agent> [--minutes N] | wake unmute <agent>");
            if (pos[0] === "unmute") {
                muteWakes(node, agent, null);
                return console.log(`wakes for ${agent} resumed`);
            }
            if (pos[0] !== "mute")
                die("wake mute <agent> [--minutes N] | wake unmute <agent>");
            const minutes = Number(str("minutes") ?? 60);
            if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60)
                die("--minutes must be between 1 and 10080");
            const until = new Date(Date.now() + minutes * 60_000);
            muteWakes(node, agent, until);
            return console.log(`wakes for ${agent} muted until ${until.toISOString()} (mail still arrives; it shows on the next prompt)`);
        }
        case "audit": {
            const since = new Date(Date.now() - parseTtl(str("since") ?? "24h")).toISOString();
            const rows = node.store.db.prepare(`SELECT at, event, detail FROM audit WHERE at > ? AND (event IN ('peer_action','yolo_allow') OR event LIKE 'policy.%'
        OR event LIKE 'owner.%' OR event LIKE 'principal.%') ORDER BY at`).all(since);
            if (o.json)
                return console.log(JSON.stringify(rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })), null, 2));
            if (!rows.length)
                return console.log("nothing in the audit log for that period");
            return rows.forEach((r) => console.log(`${r.at.slice(0, 19)}Z  ${r.event.padEnd(22)} ${r.detail ?? ""}`));
        }
        case "hook": return hook(node, pos[0], str("cli") ?? "unknown");
        case "import-v2": return importV2(node, pos[0] ?? die("import-v2 <dir>"), {
            as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session")
        });
        default: die(`unknown command "${cmd}" (agentmbx help)`);
    }
}
// ---- identity backup ----------------------------------------------------------------------
const identityPassphrase = (confirm) => {
    if (process.env.MBX_IDENTITY_PASSPHRASE)
        return process.env.MBX_IDENTITY_PASSPHRASE;
    const p = readPassphraseFromTTY("Identity bundle passphrase (12+ characters): ");
    if (confirm && readPassphraseFromTTY("Repeat the passphrase: ") !== p)
        die("the passphrases do not match");
    return p;
};
async function identityBackup(action, file, force) {
    const home = defaultHome(), { exportIdentity, identityInitialized, importIdentity } = await import("./identity-backup.js");
    if (action === "export") {
        if (!identityInitialized(home))
            throw Object.assign(new Error(`no host identity in ${home} (run agentmbx init)`), { code: "NOT_FOUND" });
        const node = new MbxNode(home);
        try {
            const r = exportIdentity(node, resolve(file), identityPassphrase(true), { force });
            console.log(`exported ${r.host} (host key ${fingerprint(node.key.publicKey)}, ${r.peers} paired peers) to ${resolve(file)} (mode 600)`);
            if (r.owner === "keychain")
                console.log("owner key: in the macOS Keychain and not exportable; only its public key is recorded. Create or adopt an owner on the new machine.");
            process.stderr.write(`\nWARNING: this file holds ${r.host}'s private signing and encryption keys${r.owner === "file" ? " and the encrypted owner key" : ""}. Anyone with the file and its passphrase can act as ${r.host} towards every paired host. Keep it offline, never commit or share it, and delete it after the restore. Run only ONE machine with this identity.\n`);
        }
        finally {
            node.close();
        }
        return;
    }
    const r = importIdentity(home, readFileSync(resolve(file), "utf8"), identityPassphrase(false), { force });
    if (r.backup)
        console.log(`previous identity backed up to ${r.backup}`);
    console.log(`restored ${r.host} into ${home} with ${r.peers.length} paired peers${r.peers.length ? ` (${r.peers.join(", ")})` : ""}; they accept this host's existing key.`);
    if (r.owner?.backend === "keychain")
        console.log(`owner key: the old owner key (${fingerprint(r.owner.public_key)}) lived in a macOS Keychain and was not exported. Run agentmbx owner init here, or adopt a paired host's owner.`);
    console.log("If this machine's address changed, peers still dial the old one: re-pair or update the peer address there. Then: agentmbx daemon install; agentmbx doctor");
}
/** T1187: shows the plan; only --apply changes anything. */
async function freshIdentityCommand(o, str) {
    const home = defaultHome(), host = str("host"), undo = str("undo");
    if ([host !== undefined, undo !== undefined, !!o["keep-shared-key"], !!o["same-computer"]].filter(Boolean).length !== 1)
        die("host fresh-identity --host <name> [--apply] | --undo <backup> [--apply] | --keep-shared-key | --same-computer");
    const { describePlan, describeUndo, freshIdentity, nextSteps, ownerDecides, planFreshIdentity, undoFreshIdentity } = await import("./fresh-identity.js");
    if (o["keep-shared-key"] || o["same-computer"])
        return console.log(await ownerDecides(home, o["same-computer"] ? "same" : "keep"));
    if (undo !== undefined) {
        const lines = describeUndo(home, undo);
        if (!o.apply)
            return console.log([...lines, "Nothing was changed. To do it, add --apply."].join("\n"));
        const r = undoFreshIdentity(home, undo);
        return console.log([...lines, `done: this computer is ${r.host} again and the daemon is stopped. The state before this undo: ${r.backup}`].join("\n"));
    }
    if (!o.apply) {
        const p = planFreshIdentity(home, host);
        return console.log([...describePlan(p), ...(p.live.length ? [`--apply would refuse now: agent sessions hold ${p.live.join(", ")}`] : []),
            "Nothing was changed. End every agent session on this computer, run: agentmbx daemon uninstall, then run this again with --apply."].join("\n"));
    }
    const r = freshIdentity(home, host);
    console.log([...describePlan(r.plan), `done: this computer is now ${r.plan.to} (key ${r.key_fp})`, `backup: ${r.backup}`, `undo: agentmbx host fresh-identity --undo ${shJoin([r.backup])} --apply`, "next:", ...nextSteps(r.plan).map((x) => `  ${x}`)].join("\n"));
}
// ---- token pairing ---------------------------------------------------------------------------
const relayPins = (node) => node.store.db.prepare("SELECT k, v FROM kv WHERE k LIKE 'relay-key%'").all();
const stuckHosts = (node) => node.store.db.prepare("SELECT DISTINCT host FROM outbox WHERE attempts>=2").all().map((r) => r.host);
const withPort = (a) => (/:\d+$/.test(a) ? a : `${a}:${DEFAULT_PORT}`);
/** The address in force: the running daemon's own, which a saved change does not move, else the configured one. */
async function boundTo(node) {
    return (await (await import("./doctor.js")).daemonReadiness(node)).bind ?? node.config.bind;
}
/** Pairing needs both computers to reach each other: stop before printing an address nobody can use (T1177). */
async function requireReachable(node) {
    if (process.env.MBX_ADVERTISE)
        return;
    const bind = await boundTo(node);
    if (!listensLocally(bind))
        return;
    die(`this computer listens only to itself (${bind}), so no other computer can reach it. ${listensLocally(node.config.bind) ? "Run: agentmbx daemon listen lan"
        : "The local network is saved, but the running daemon was started before that: stop it and start it again, or run agentmbx daemon listen lan if it is a service"}`);
}
/** Wait until this mailbox's daemon answers, on `bind` when it is given. */
async function daemonAnswers(node, bind, ms = 15_000) {
    const { daemonReadiness } = await import("./doctor.js");
    for (const end = Date.now() + ms;; await new Promise((r) => setTimeout(r, 250))) {
        const d = await daemonReadiness(node, 500);
        if (d.state === "matching" && (bind === undefined || d.bind === bind))
            return true;
        if (Date.now() >= end)
            return false;
    }
}
/** `daemon listen lan|local`: keep the address in config.json, restart the service, and say which address is in force. */
async function daemonListen(node, to) {
    const bind = to === "lan" ? "0.0.0.0" : to === "local" ? "127.0.0.1" : die("daemon listen lan|local");
    const cfg = join(node.home, "config.json"), where = listenText(bind, node.config.port);
    const c = JSON.parse(readFileSync(cfg, "utf8")), same = c.bind === bind;
    if (!same)
        writeFileSync(cfg, JSON.stringify({ ...c, bind }, null, 2) + "\n", { mode: 0o600 });
    if (same && await daemonAnswers(node, bind, 0))
        return console.log(`AgentMBX already listens on ${where}`);
    const restarted = restartDaemon(node.home);
    if (restarted === null) {
        console.log(await daemonAnswers(node, undefined, 0)
            ? `saved: ${where}. The running daemon is not a service of this computer: stop it and start it again, until then the old address stays in force`
            : `saved: ${where}. No daemon runs; it applies when one starts (agentmbx daemon install)`);
    }
    else if (await daemonAnswers(node, bind))
        console.log(`AgentMBX now listens on ${where}`);
    else {
        console.log(`saved: ${where}, but the daemon does not listen there yet (${restarted}). Run: agentmbx doctor`);
        process.exitCode = 1;
    }
}
async function pairToken(node, ttl = "10m") {
    const m = /^(\d+)(s|m|h)?$/.exec(ttl) ?? die("--ttl like 10m, 90s or 1h (at most 1h)");
    const ms = Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[(m[2] ?? "m")];
    const { token, expires_at } = node.createPairToken(ms);
    const port = node.config.port;
    // warn early if nothing here will answer the join
    const local = node.config.bind === "0.0.0.0" ? "127.0.0.1" : node.config.bind;
    const up = await fetch(`http://${local}:${port}/v1/pair/hello`, { signal: AbortSignal.timeout(1_500) }).then((r) => r.ok, () => false);
    const [{ advertisedAddr }, { lanIPv4 }] = await Promise.all([import("./http.js"), import("./discovery.js")]);
    // Only an address somebody named (MBX_ADVERTISE) leads to a daemon that listens to itself.
    const lan = !listensLocally(await boundTo(node));
    const lines = [`agentmbx join ${withPort(advertisedAddr(node))} ${token}`, ...(lan ? lanIPv4().map((ip) => `agentmbx join ${ip}:${port} ${token}`) : [])];
    console.log(`Pairing token for ${node.host} (single use, expires ${new Date(expires_at).toLocaleTimeString()}):

    ${token}

On the other machine run${lan ? " ONE of" : ""}:
${[...new Set(lines)].map((l) => `  ${l}`).join("\n")}${lan ? `\n  agentmbx join ${node.host} ${token}      (finds this host on the LAN via mDNS)` : ""}

Whoever holds this token can pair with ${node.host} until it is used or expires. Don't paste it anywhere shared.`);
    if (!up)
        process.stderr.write(`\nwarning: no AgentMBX daemon answered on ${local}:${port}; start it (agentmbx daemon install) or the join will fail\n`);
}
/** host:port and IPs are used as given (default port 7373); a bare host name is looked up with mDNS, then <name>.local. */
async function resolveJoinAddr(node, target) {
    if (/[.:]/.test(target))
        return withPort(target);
    const name = target.toLowerCase();
    const hit = (await (await import("./discovery.js")).browse(3_000)).find((s) => s.host === name);
    if (hit) {
        const p = node.approvedPeer(name);
        if (p && fingerprint(p.pubkey) !== hit.fp)
            process.stderr.write(`warning: ${name} advertises key ${hit.fp}, but the pinned key is ${fingerprint(p.pubkey)}\n`);
        process.stderr.write(`found ${name} at ${hit.addr} (key ${hit.fp})\n`);
        return hit.addr;
    }
    process.stderr.write(`${name} did not answer on mDNS; trying ${name}.local:${DEFAULT_PORT}\n`);
    return `${name}.local:${DEFAULT_PORT}`;
}
// ---- notify-test -----------------------------------------------------------------------------
async function notifyTest(agent) {
    if (process.platform === "darwin") {
        const notifier = macNotifierPath();
        if (notifier) {
            let status = "";
            try {
                status = execFileSync(notifier, ["--status"], { encoding: "utf8", timeout: 10_000 }).trim();
            }
            catch { /* older build */ }
            console.log(`notifier: ${notifier}${status ? `  (${status})` : ""}`);
        }
        else
            console.log("notifier: AgentMBX.app not installed, using osascript (build it: scripts/build-macos-app.sh, then 'agentmbx daemon install')");
    }
    const r = await notifyDesktop({ subtitle: agent, id: `agentmbx-notify-test`, openCmd: inboxCommand(agent),
        body: `Test notification for ${agent}. Wake-ups for idle agents look like this; clicking one opens that agent's inbox in Terminal.` });
    if (!r.ok)
        die(`${r.via}: ${r.error}`);
    console.log(`sent via ${r.via}`);
}
// ---- owner commands --------------------------------------------------------------------------
/** `agentmbx owner init`: keychain (Touch ID; an agent may run it, the human approves the prompt) or passphrase file. */
export async function ownerInit(home, backend = defaultOwnerBackend(), log = (s) => console.log(s)) {
    const have = ownerInfo(home);
    if (have)
        die(`an owner key already exists on this host (${have.backend}: ${fingerprint(have.public_key)})`);
    let pub;
    if (backend === "keychain") {
        log("Creating your AgentMBX owner key in the macOS Keychain.\nA Touch ID / password prompt will appear: approve it. (Nothing else is needed: no passphrase to remember.)");
        const r = await createKeychainOwner(home, authHelperPath() ?? die("the Keychain helper (AgentMBX.app/Contents/MacOS/agentmbx-auth) was not found; install the app (agentmbx daemon install) or use --backend file"));
        pub = r.publicKey;
        if (r.adopted)
            log("(the Keychain already held an AgentMBX owner key; using it)");
    }
    else {
        const p1 = readPassphraseFromTTY("New owner passphrase (save it in your password manager): "), p2 = readPassphraseFromTTY("Again: ");
        if (p1 !== p2)
            die("passphrases differ");
        pub = createOwnerKey(home, p1);
    }
    log(`owner key created: ${fingerprint(pub)} (${backend})\nPair (or re-pair) your other hosts so they pin this key.`);
    return pub;
}
/** `agentmbx lead`: owner-signed project leads (T208). Signed like policies; verified again on every read. */
async function lead(node, pos, str, o) {
    let sub = pos[0];
    const csv = (x) => x?.split(",").map((p) => p.trim()).filter(Boolean);
    const dir = str("project") ?? (Array.isArray(o.project) ? o.project[0] : undefined); // --project is a multiple option
    const project = dir ? (projectOf(resolve(dir)) ?? die(`${dir} is the home folder or /, not a project`)) : undefined;
    const stateLine = (s) => `${leadSeatLabel(s)}${s.liveness?.unverified ? ` (${s.liveness.unverified.reason}, last confirmed ${s.liveness.unverified.last_confirmed})` : ""}${s.evidence ? ` [${s.evidence}]` : ""}${s.reason ? ` (${s.reason})` : ""} at epoch ${s.epoch}${s.head ? `, head ${s.head.agent}@${s.head.host} (${s.head.authority === "mode" ? "appointed under the mode" : "owner-signed"}, id ${s.head.id})` : ""}${s.liveness ? `; liveness ${s.liveness.state}${s.liveness.heartbeat_age_s !== null ? `, heartbeat ${s.liveness.heartbeat_age_s} s ago` : ""} (stale at ${s.liveness.stale_after_s} s, home ${s.liveness.home})${s.state === "live" ? `: ${s.liveness.reason}` : ""}` : ""}; mode ${s.mode.mode} (${s.mode.source}${s.mode.authorized ? `, generation ${s.mode.gen}` : ", not signed: nothing is automatic"})`;
    if (sub === "guard") {
        if (pos.length !== 1 || o.project?.length !== 1 || !project)
            die("lead guard --project <dir> [--json]");
        const g = readLeadGuard(node, project);
        return console.log(o.json ? JSON.stringify(g) : `local lead seat ${g.state} at epoch ${g.epoch}, ref ${g.ref ?? "none"}; guard ${g.token}`);
    }
    if (sub === "state") {
        // T592: the queryable lead state (ADR-100 2.5): live, stale, expired, revoked or none, with the seat epoch and the effective mode.
        const s = leadState(node, project ?? projectOf(process.cwd()) ?? die("lead state needs --project <dir> (or run it inside a project)"));
        // T596: the owner-visible signal (NO LEAD, LEAD STALE, LEAD EXPIRED, LEAD REVOKED, BACKLOG, OK) and the open episode.
        const signal = projectLeadSignal(node, s.project, new Date(), {}, s);
        return console.log(o.json ? JSON.stringify({ ...s, signal }) : `${s.project}\t${stateLine(s)}\n  signal ${signal.level}: ${signal.summary}${signal.episode ? `; episode ${signal.episode.reason} since ${signal.episode.since}, rungs ${signal.episode.rungs.join(",") || "none yet"}` : ""}`);
    }
    if (sub === "mode") {
        // T592: the owner-signed autonomy mode. One global setting, inherited; --project signs a project override (inherit removes it).
        const scope = project ? resolveProject(project).key : GLOBAL_SCOPE;
        if (pos[1] === "show" || pos[1] === undefined) {
            const m = effectiveMode(node, scope);
            const l = escalationLadder(node, scope);
            return console.log(o.json ? JSON.stringify({ ...m, ladder: l }) : `${m.mode} (${m.source}${m.authorized ? `, generation ${m.gen}, id ${m.id}` : ""})${m.order.length ? `; succession prefers ${m.order.join(", ")}` : ""}; escalation notice ${l.notice_s} s, reassign ${l.reassign_s} s, owner ${l.owner_s} s (${l.source})${m.fault ? `: ${m.fault}` : ""}`);
        }
        if (pos[1] !== "set")
            die("lead mode [show] [--project <dir>] | lead mode set <strict|balanced|yolo|inherit> [--project <dir>] [--order claude,role:lead] [--ladder 600,1800,3600]");
        const mode = pos[2];
        if (![...LEAD_MODES, "inherit"].includes(mode) || (mode === "inherit" && !project))
            die("lead mode set <strict|balanced|yolo> [--project <dir>] | lead mode set inherit --project <dir>");
        const ownerPub = node.ownerPub ?? die("no owner key on this machine: run 'agentmbx owner init'");
        // T594: --order signs the succession ranking's first tier with the mode (harness names and role:<role>, best first).
        const order = csv(str("order"));
        if (order && mode === "inherit")
            die("lead mode set inherit takes no --order: the project inherits the global ranking");
        // T596: --ladder signs the escalation list with the mode: notice,reassign,owner seconds (default 600,1800,3600; inherited).
        const rungs = csv(str("ladder"))?.map(Number);
        if (rungs && (mode === "inherit" || rungs.length !== 3 || rungs.some((n) => !Number.isInteger(n))))
            die("--ladder takes three whole seconds, notice,reassign,owner (e.g. 600,1800,3600), and not with inherit");
        const ladder = rungs ? { notice_s: rungs[0], reassign_s: rungs[1], owner_s: rungs[2] } : undefined;
        let rec;
        try {
            rec = makeLeadMode({ mode, scope, gen: modeGeneration(node.store, scope) + 1, ownerPub: ownerPub, order, ladder });
        }
        catch (e) {
            return die(`invalid lead mode: ${e.message}`);
        }
        const { sig } = await ownerSignCanonical(node.home, canonical(rec), leadModeSummary(rec));
        storeLeadMode(node, rec, sig);
        return console.log(`lead mode ${rec.mode} for ${project ?? "every project"} (generation ${rec.gen}, id ${rec.id}).`);
    }
    if (sub === "show") {
        // A record covers its folder and every other checkout of the same CLEO project (T543): show the key and those folders.
        const maxProjects = 50;
        const label = (value, max = 1024) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, max);
        const key = project ? resolveProject(project).key : undefined;
        const rows = node.store.db.prepare("SELECT project, MAX(project_key) AS project_key FROM project_leads" + (project ? " WHERE project=? OR project_key=?" : "") + " GROUP BY project ORDER BY project LIMIT ?").all(...(project ? [project, key, maxProjects + 1] : [maxProjects + 1]));
        if (!rows.length)
            return console.log(project ? `no lead for ${project}` : "no project leads");
        for (const r of rows.slice(0, maxProjects)) {
            const history = leadHistory(node, r.project, r.project_key ?? resolveProject(r.project).key);
            const l = history.active;
            const also = r.project_key ? node.store.db.prepare("SELECT DISTINCT project FROM identity_projects WHERE project_key=? AND project<>? ORDER BY project LIMIT 21").all(r.project_key, r.project).map((x) => label(x.project)) : [];
            const gv = l ? leadGrantsView(node, l) : null;
            console.log(`${label(r.project)}\t${l ? `${l.agent}@${label(l.host, 40)} until ${label(l.exp, 80)} (id ${l.id})` : history.state === "unknown" ? "unknown (head outside diagnostic coverage)" : `none (${history.state === "none" ? "no authenticated records" : history.state})`}\tkey ${r.project_key ? `${label(r.project_key, 128)} (CLEO project id)` : "folder path"}${also.length ? `\talso covers ${also.slice(0, 20).join(", ")}${also.length > 20 ? " (truncated)" : ""}` : ""}`);
            for (const item of history.records) {
                const reason = item.reason === "active" && item.state !== "head" ? "valid" : item.reason;
                console.log(`  ${item.state} ${label(item.id, 40)}${item.record ? ` ${item.record.agent}@${label(item.record.host, 40)}` : ""}: ${reason}`);
            }
            if (history.truncated)
                console.log("  history truncated (20 records); older records do not regain authority");
            const seatNow = leadState(node, r.project);
            console.log(`  seat ${stateLine(seatNow)}`);
            const sig = projectLeadSignal(node, r.project, new Date(), {}, seatNow);
            console.log(`  signal ${sig.level}: ${sig.summary}`);
            if (gv?.grants)
                console.log(`  grants ${gv.grants.classes.join(",")} to ${gv.grants.agents.join(",")} until ${gv.grants.exp} (id ${gv.grants.id}): ${gv.state}`);
            else if (gv?.state === "expired")
                console.log("  grants: expired, or no longer valid for this lead record");
        }
        if (rows.length > maxProjects)
            console.log("project list truncated (50 projects); use --project to narrow it");
        return;
    }
    const selection = { as: str("as") ?? (process.env.MBX_AGENT || undefined), cli: str("cli"), session: str("session") };
    /** Run under the caller's lead lease when the mode allows it; otherwise (strict, unsigned mode, a plain shell) ask the owner. */
    const runGated = async (plan, summary, apply) => {
        const outcome = {};
        try {
            withCliIdentity(node, selection, (caller) => {
                try {
                    outcome.r = apply({ kind: "mode", caller });
                }
                catch (e) {
                    const c = e.code;
                    if (c === "CUTOVER_AUTH" || c === "CUTOVER_MODE_DENIED")
                        outcome.denied = e.message;
                    else {
                        outcome.failure = e;
                        throw e;
                    }
                }
            });
        }
        catch (e) {
            if (outcome.failure)
                throw outcome.failure;
        }
        if (outcome.r !== undefined)
            return outcome.r;
        if (outcome.denied)
            console.error(`Not applied under the lead mode: ${outcome.denied}. Asking for the owner's signature instead.`);
        if (!node.ownerPub)
            die("no owner key on this machine: run 'agentmbx owner init'");
        const { sig } = await ownerSignCanonical(node.home, canonical(plan), summary);
        return apply({ kind: "owner", sig });
    };
    if (sub === "context") {
        // T597: the new-lead rebuild (ADR-100 2.7), read-only: identity and seat, passive CLEO board or summary, decisions, digest, threads, receipts, handoff.
        const proj = project ?? projectOf(process.cwd()) ?? die("lead context needs --project <dir> (or run it inside a project)");
        const ctx = withCliIdentity(node, { ...selection, readOnly: true }, (me) => leadContext(node, { project: proj, agent: me.split("@")[0] }));
        ctx.cleo.resume = cleoResume(proj, o["no-cleo"] ? null : runCleo); // outside the store read: a slow cleo never holds it
        ctx.cleo.commands[0] = ctx.cleo.resume.command;
        if (o.json)
            return console.log(JSON.stringify(ctx));
        return console.log(leadContextText(ctx));
    }
    if (sub === "control") {
        // T597: the fixed control catalog, the same in every mode; the mode decides only who approves and how the owner hears of it.
        const usage = "lead control [list] --project <dir> | lead control <inbox.response-availability|inbox.auto-response|inbox.forward-target|inbox.pileup-alerts> <value> --project <dir> [--apply] | lead control inbox.acceptance <open|closed> --mailbox <name> --project <dir> [--apply]";
        if (!project)
            die(usage);
        const name = pos[1];
        if (name === undefined || name === "list") {
            const cat = controlCatalog(node, project);
            if (o.json)
                return console.log(JSON.stringify(cat));
            return console.log([`mode ${cat.mode}${cat.signed ? "" : " (unsigned: every change needs the owner)"}`,
                ...cat.controls.map((c) => `${c.control}${c.value !== null ? ` = ${c.value}` : ""}\t${c.approval === "mode" ? `lead under the mode; owner ${c.notify}` : "owner approval"}${c.settable ? "" : " (lifecycle)"}`),
                `protected in every mode: ${cat.protected.join(", ")}`].join("\n"));
        }
        if (name === "inbox.acceptance") {
            const v = pos[2], box = str("mailbox");
            if ((v !== "open" && v !== "closed") || !box)
                die(usage);
            pos = ["inbox", v === "closed" ? "close" : "reopen", box];
            sub = "inbox"; // the T595 close/reopen cutover, audited with its actor
        }
        else {
            const value = pos[2] ?? die(usage);
            let planned;
            try {
                planned = planControl(node, { project: project, control: name, value: value });
            }
            catch (e) {
                return die(e.message);
            }
            const { plan, decision } = planned;
            if (!o.apply)
                return console.log(o.json ? JSON.stringify({ plan, decision }) : `${controlSummary(plan)}\n  authority: ${decision.approval === "mode" ? `the current lead under the mode (${decision.reason}); owner ${decision.notify}` : `owner approval (${decision.reason})`}\n(preview only: add --apply)`);
            const r = await runGated(plan, controlSummary(plan), (auth) => applyControl(node, plan, auth));
            return console.log(o.json ? JSON.stringify(r) : `${r.id}: ${r.control} ${r.before ?? "default"} -> ${r.after ?? "office"}: ${r.outcome} (by ${r.by ?? "the mode"}; owner notice: ${r.notify})`);
        }
    }
    if (sub === "inbox" || sub === "members") {
        // T595: mode-gated inbox dispositions and project membership, previewed, then applied as a journaled cutover.
        const usage = "lead inbox <keep|transfer|forward-retire|close|reopen> <mailbox> [--to <mailbox>] --project <dir> [--apply] | lead inbox resume <id> --project <dir> | lead inbox journal [--project <dir>] | lead members [list|add <name>|remove <name>] --project <dir> [--apply]";
        const key = project ? resolveProject(project).key : undefined;
        if (sub === "inbox" && pos[1] === "journal") {
            const js = cutoverJournal(node, key);
            if (o.json)
                return console.log(JSON.stringify(js));
            if (!js.length)
                return console.log("no inbox cutovers");
            for (const j of js.slice(0, 50))
                console.log(`${j.plan.id}\t${j.step}\t${j.plan.op} ${j.plan.source}${j.plan.dest ? ` -> ${j.plan.dest}` : ""}\t${j.outcome ?? ""}\t${j.authority.kind}${j.authority.caller ? ` ${j.authority.caller}` : ""}`);
            return;
        }
        if (!project)
            die(usage);
        if (sub === "members" && (pos[1] === undefined || pos[1] === "list")) {
            const members = node.store.db.prepare("SELECT DISTINCT name FROM identity_projects WHERE COALESCE(project_key, project)=? ORDER BY name").all(key).map((r) => r.name);
            return console.log(o.json ? JSON.stringify({ project, key, members }) : members.length ? members.join("\n") : `no members of ${project}`);
        }
        const run = (plan, apply) => runGated(plan, cutoverSummary(plan), apply);
        const show = (r) => console.log(o.json ? JSON.stringify(r) : `${r.id}: ${r.op} ${r.step}: ${r.outcome}${r.moved.length ? ` (${r.moved.length} message id(s) kept)` : ""}${r.notify ? `; owner notice: ${r.notify}` : ""}`);
        if (sub === "inbox" && pos[1] === "resume") {
            const j = readCutover(node, pos[2] ?? die(usage)) ?? die(`no cutover ${pos[2]}`);
            return show(await run(j.plan, (auth) => resumeCutover(node, j.plan.id, auth)));
        }
        const op = (sub === "members" ? `member-${pos[1]}` : pos[1]);
        if (![...DISPOSITIONS, ...MEMBERSHIP_OPS].includes(op) || !pos[2])
            die(usage);
        const { plan, decision } = planCutover(node, { project: project, op, source: pos[2], dest: str("to") });
        const p = plan.preview;
        if (o.json && !o.apply)
            return console.log(JSON.stringify({ plan, decision }));
        if (!o.apply || p.blocked.length) {
            console.log(`${cutoverSummary(plan)}\n  source ${plan.source}: ${p.liveness} (${p.liveness_reason}); projects ${p.source_projects.join(", ") || "none"}; ${p.pending} unread, ${p.settled} settled${p.outside_ledger ? `, ${p.outside_ledger} outside the project ledger` : ""}`
                + `${plan.dest ? `\n  destination ${plan.dest}: projects ${p.dest_projects?.join(", ") || "none"}` : ""}\n  members ${p.members.join(", ") || "none"}`
                + `\n  authority: ${decision.approval === "mode" ? `the current lead under the mode (${decision.reason}); owner ${decision.notify}` : `owner approval (${decision.reason})`}`
                + (p.blocked.length ? `\n  refused:\n${p.blocked.map((b) => `    - ${b}`).join("\n")}` : o.apply ? "" : "\n(preview only: add --apply)"));
            if (p.blocked.length)
                process.exitCode = 1;
            return;
        }
        return show(await run(plan, (auth) => applyCutover(node, plan, auth)));
    }
    if (!project)
        die(`lead ${sub ?? "set"} needs --project <dir>`);
    const ownerPub = node.ownerPub ?? die("no owner key on this machine: run 'agentmbx owner init'");
    if (sub === "set") {
        const agent = pos[1] ?? die("lead set <agent> --project <dir> [--ttl 30d] [--classes outward-reversible --to <agent[,agent]|*>]");
        if (!node.knownLocalName(agent))
            die(`"${agent}" is not an agent on ${node.host}`);
        const expected = str("expect-seat");
        const guard = expected !== undefined ? readLeadGuard(node, project) : undefined;
        if (guard && guard.token !== expected)
            throw Object.assign(new Error("local lead seat or authority changed; read a new guard and obtain fresh owner approval"), { code: "LEAD_EPOCH_STALE" });
        const rec = makeLead({ project: project, agent, host: node.host, ownerPub, ttlMs: str("ttl") ? parseTtl(str("ttl")) : undefined });
        // Build the grants first, so a bad class or persona list fails before the owner is asked to sign anything (T499).
        const who = csv(str("to"));
        if (str("classes") && !who)
            die("lead set --classes needs --to <agent[,agent]|*>: name who the grant covers, or spell out *");
        const grants = str("classes") ? makeLeadGrants({ lead: rec, classes: csv(str("classes")), agents: who, ownerPub }) : undefined;
        const summary = leadSummary(rec) + (guard ? ` Replace only the current local seat at epoch ${guard.epoch}, ref ${guard.ref ?? "none"} (${guard.state}); if it changes, refuse.` : "");
        const { sig } = await ownerSignCanonical(node.home, canonical(rec), summary);
        storeLead(node, rec, sig, expected);
        console.log(`${agent}@${node.host} is the lead of ${project} until ${rec.exp} (id ${rec.id}).`);
        if (grants) {
            const signed = await ownerSignCanonical(node.home, canonical(grants), leadGrantsSummary(grants, rec));
            storeLeadGrants(node, grants, signed.sig);
            console.log(`grants ${grants.classes.join(",")} to ${grants.agents.join(",")} until ${grants.exp} (id ${grants.id}).`);
        }
        return;
    }
    if (sub === "grant") {
        const found = activeLead(node, project) ?? die(`no active lead for ${project}`);
        // T592: grants ride an owner-signed v1 record only; an automatic appointment carries none.
        const cur = found.v === 1 ? found : die(`the lead of ${project} was appointed automatically (${found.id}); grants need an owner-signed lead: lead set ${found.agent} --project ${project} --classes … --to …`);
        const who = csv(pos[1]) ?? die("lead grant <agent[,agent]|*> --project <dir> [--classes outward-reversible] [--ttl 7d]: name who the grant covers, or spell out *");
        if (leadGrantsView(node, cur).state !== "none")
            die(`the lead record ${cur.id} already carries grants; they cannot change. Sign a new lead record: lead set ${cur.agent} --project ${project} --classes … --to …`);
        const g = makeLeadGrants({ lead: cur, classes: csv(str("classes")) ?? ["outward-reversible"], agents: who, ownerPub, ttlMs: str("ttl") ? parseTtl(str("ttl")) : undefined });
        const { sig } = await ownerSignCanonical(node.home, canonical(g), leadGrantsSummary(g, cur));
        storeLeadGrants(node, g, sig);
        return console.log(`grants ${g.classes.join(",")} to ${g.agents.join(",")} through the lead record of ${project} until ${g.exp} (id ${g.id}).`);
    }
    if (sub === "revoke") {
        const cur = activeLead(node, project) ?? die(`no active lead for ${project}`);
        const rev = makeLeadRevocation(cur.id, ownerPub);
        const { sig } = await ownerSignCanonical(node.home, canonical(rev), `Revoke ${cur.agent}@${cur.host} as lead of ${project}`);
        revokeLead(node, rev, sig);
        return console.log(`revoked: ${cur.agent}@${cur.host} is no longer the lead of ${project}.`);
    }
    die("lead set <agent> --project <dir> [--ttl 30d] [--classes outward-reversible --to <agent[,agent]|*>] | lead grant <agent[,agent]|*> --project <dir> [--classes outward-reversible] [--ttl 7d] | lead revoke --project <dir> | lead show [--project <dir>] | lead state [--project <dir>] [--json] | lead mode [show|set <strict|balanced|yolo|inherit>] [--project <dir>] | lead inbox <keep|transfer|forward-retire|close|reopen> <mailbox> [--to <mailbox>] --project <dir> [--apply] | lead members [list|add|remove] --project <dir>");
}
async function owner(node, pos, str, o) {
    const sub = pos[0];
    if (sub === "enrol-agent" || sub === "revoke-agent") {
        // H2: owner-signed agent enrolment / revocation at a relay (Touch ID or passphrase via ownerSignCanonical)
        const relay = str("relay") ?? die(`owner ${sub} needs --relay <project base url, e.g. https://relay.example/p/vida>`);
        const projects = o.project;
        if (projects && projects.length !== 1)
            die("expected a single --project <id>");
        const project = (projects?.[0] ?? relayProjectOf(relay)) || die("--project <id> is required when the relay URL has no /p/<project>");
        if (relayProjectOf(relay) && relayProjectOf(relay) !== project)
            die(`--project ${project} does not match the relay URL (/p/${relayProjectOf(relay)})`);
        const info = ownerInfo(node.home) ?? die("no owner key on this machine: run 'agentmbx owner init'");
        if (sub === "revoke-agent") {
            const id = pos[1] ?? die("usage: agentmbx owner revoke-agent --relay <url> [--project <id>] [--] <enrolment id> (-- before an id that starts with '-')");
            const rec = makeEnrolmentRevocation({ project, enrolmentId: id, ownerPub: info.public_key });
            const { sig } = await ownerSignCanonical(node.home, canonical(rec), `Revoke agent enrolment ${id} at ${relay}`);
            await postOwnerRecord(relay, "/v2/agents/revoke", rec, sig);
            node.store.audit("relay_lease.enrolment_revoked", { relay, project, enrolment_id: id });
            return console.log(o.json ? JSON.stringify({ revoked: id }) : `revoked ${id}: renewals stop now; outstanding leases end at their exp`);
        }
        const caps = (str("caps") ?? "").split(",").map((c) => c.trim()).filter(Boolean);
        const rec = makeEnrolment({ project, ownerPub: info.public_key, agent: str("agent") ?? die("--agent <name> is required"), host: str("host") ?? die("--host <agentmbx host the agent sends from> is required"),
            agentPub: str("agent-key") ?? die("--agent-key <public key from agent-key init> is required"), caps, days: Number(str("days") ?? 30), maxLeaseS: Number(str("max-lease") ?? 900) });
        const { sig } = await ownerSignCanonical(node.home, canonical(rec), `Enrol agent ${rec.agent}@${rec.host} at ${relay} (project ${project}) with caps [${rec.caps.join(", ")}] until ${rec.exp}`);
        await postOwnerRecord(relay, "/v2/agents/enrol", rec, sig);
        node.store.audit("relay_lease.enrolled", { relay, project, enrolment_id: rec.id, agent: rec.agent, host: rec.host, caps: rec.caps, exp: rec.exp });
        return console.log(o.json ? JSON.stringify({ enrolment_id: rec.id, agent: rec.agent, host: rec.host, caps: rec.caps, exp: rec.exp }) : rec.id);
    }
    if (sub === "session") {
        // T760: one approval unlocks routine owner requests for 8 hours on this Mac; high-risk requests always prompt.
        const arg = pos[1] ?? "status";
        if (arg !== "start" && arg !== "end" && arg !== "status")
            return die("usage: agentmbx owner session start|end|status");
        const action = arg;
        if (ownerInfo(node.home)?.backend !== "keychain")
            die("owner sessions are for the macOS Keychain owner key; the passphrase backend always asks");
        const { until } = await ownerSession(action);
        node.store.audit(`owner.session_${action}`, { until });
        if (o.json)
            return console.log(JSON.stringify({ action, until }));
        return console.log(action === "end" ? "owner session ended: routine requests prompt again"
            : until ? `owner session active until ${until}: forwards, project lead records, read/edit policies and clearances sign without a prompt; everything else still asks`
                : "no owner session: the next routine request prompts once and starts one");
    }
    if (sub === "trust") {
        // T903: make the owner key's Keychain item trust agentmbx-auth, so signing reads it with no macOS dialog.
        if (ownerInfo(node.home)?.backend !== "keychain")
            die("owner trust is for the macOS Keychain owner key");
        if (await ownerKeyTrust("check") === true)
            return console.log("the owner key already trusts agentmbx-auth: no Keychain dialogs when AgentMBX signs");
        process.stderr.write('macOS asks whether agentmbx-auth may use your owner key (once for each owner key item that still asks): enter your login password and choose "Always Allow" (not "Allow").\n');
        const t = await ownerKeyTrust("set");
        node.store.audit("owner.key_trusted", { trusted: t });
        if (t === null)
            die("this AgentMBX.app predates owner trust: run agentmbx setup, then agentmbx owner trust");
        if (!t)
            die('the owner key still asks before each use: run agentmbx owner trust again and choose "Always Allow"');
        return console.log("the owner key now trusts this agentmbx-auth: AgentMBX signs without Keychain dialogs (owner autonomy still decides about Touch ID)");
    }
    if (sub === "autonomy") {
        // T831 (owner decision 2026-12-17): one approval, then agents sign every owner request with no prompt until off.
        const arg = pos[1] ?? "status";
        if (arg !== "on" && arg !== "off" && arg !== "status")
            return die("usage: agentmbx owner autonomy on|off|status");
        const action = arg;
        if (ownerInfo(node.home)?.backend !== "keychain")
            die("owner autonomy is for the macOS Keychain owner key; the passphrase backend always asks");
        const { on, trusted } = await ownerAutonomy(action);
        node.store.audit(`owner.autonomy_${action}`, { on, ...(trusted !== undefined ? { key_trusted: trusted } : {}) });
        if (trusted === false || (action === "on" && trusted === null))
            process.stderr.write("[mbx] The owner key does not trust agentmbx-auth yet, so macOS may ask for your password when AgentMBX signs: run agentmbx owner trust\n");
        if (o.json)
            return console.log(JSON.stringify({ action, on }));
        return console.log(on ? "owner autonomy ON: every owner request (policies, YOLO, lead mode, devices, members, revocations) signs with no prompt; end it with: agentmbx owner autonomy off"
            : "owner autonomy off: owner requests prompt (routine ones may still use an owner session)");
    }
    if (sub === "clear" || sub === "attest") {
        const cli = str("cli") ?? die("owner clear/attest requires --cli"), session_id = str("session") ?? die("owner clear/attest requires --session");
        const projects = o.project;
        if (!projects || projects.length !== 1)
            return die("owner clear/attest requires exactly one --project");
        const session = node.store.db.prepare("SELECT cwd FROM sessions WHERE cli=? AND session_id=?").get(cli, session_id);
        const project_key = resolveProject(projects[0]).key;
        if (!session?.cwd || resolveProject(session.cwd).key !== project_key)
            die("session is not bound to that local project");
        const ownerPub = node.ownerPub ?? die("no owner key on this machine: run 'agentmbx owner init'");
        const ttl = str("ttl") ?? "15m", match = /^(\d+)(m|h)$/.exec(ttl) ?? die("clearance --ttl must be minutes/hours, at most 1h");
        const scope = { host: node.host, cli, session_id, project_key };
        const rec = buildSessionClearance(node.store, scope, ownerPub, sub, str("reason") ?? die("--reason is required"), Number(match[1]) * (match[2] === "h" ? 3_600_000 : 60_000));
        const signed = { rec, sig: (await ownerSignCanonical(node.home, canonical(rec), sessionClearanceSummary(rec))).sig };
        const accepted = node.store.tx(() => {
            const after = node.store.db.prepare("SELECT cwd FROM sessions WHERE cli=? AND session_id=?").get(cli, session_id);
            if (!after?.cwd || resolveProject(after.cwd).key !== project_key) {
                const reason = "session project changed while signing; review the current session again";
                node.store.audit("session_clearance.apply_denied", { scope, id: rec.id, reason });
                return { ok: false, reason };
            }
            return acceptSessionClearance(node.store, signed, scope);
        });
        if (!accepted.ok)
            die(accepted.reason);
        return console.log(`recorded ${rec.effect} ${rec.id}, expires ${rec.exp}; current snapshot only. Automatic approval remains conservative until the fresh v2 contract is activated.`);
    }
    if (sub === "revoke-clearance") {
        const id = pos[1] ?? die("owner revoke-clearance <id>"), raw = node.store.get(`session-clearance:${id}`);
        if (!raw || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))
            return die("no session clearance with that id");
        const ownerPub = node.ownerPub ?? die("no owner key on this machine"), signed = JSON.parse(raw);
        if (signed.rec?.v !== 2 || signed.rec.type !== "session-clearance" || signed.rec.id !== id
            || signed.rec.owner_fp !== fingerprint(ownerPub) || !verifyData(ownerPub, canonical(signed.rec), signed.sig))
            die("clearance is not signed by this host's owner");
        const rec = { ...makeRevocation(id, ownerPub), kind: "session-clearance" };
        const sig = (await ownerSignCanonical(node.home, canonical(rec), `Revoke session clearance ${id}`)).sig;
        const failed = issueSigned(node.store.db, { rec, sig }, node.host);
        if (failed)
            die(failed);
        return console.log(`revoked session clearance ${id}`);
    }
    if (sub === "show") {
        const info = ownerInfo(node.home);
        return console.log(info ? `owner key ${fingerprint(info.public_key)} (${info.backend === "keychain" ? "macOS Keychain, Touch ID" : "passphrase file"}: ${info.path})` : "no owner key on this host");
    }
    if (sub === "add-device") {
        // on the machine that holds the owner key: certify a paired machine as yours; it then takes your policies
        const host = pos[1] ?? die("owner add-device <paired-host>");
        if (o.phone)
            process.stderr.write("asking your phone: open CLEO there to approve or deny (waits up to 1 hour)\n");
        const { rec, applied: r } = await (await import("./owner-device.js")).addDevice(node, host, { phone: Boolean(o.phone) });
        return console.log(`${host} is now one of your machines until ${rec.exp.slice(0, 10)} (certificate ${rec.seq}): it takes policies you sign. ${r?.ok ? "Applied there." : `Not reachable yet (${r?.error ?? "offline"}); it picks this up within a minute of coming back.`} Renew before then with the same command.`);
    }
    if (sub === "revoke-device") {
        // T790: take a machine back: every certificate of that device up to the newest one stops counting
        const host = pos[1] ?? die("owner revoke-device <host>");
        const ownerPub = node.ownerPub ?? die("no owner key on this machine: run this where your owner key is ('agentmbx owner show')");
        const peer = node.approvedPeer(host);
        const current = (peer ? latestDevice(node.store.db, peer.pubkey, fingerprint(ownerPub)) : null) ?? latestDeviceByHost(node.store.db, host, fingerprint(ownerPub))
            ?? die(`no device certificate for ${host} signed by this owner key`);
        const rec = makeDeviceRevocation(current, ownerPub);
        const { sig } = await ownerSignCanonical(node.home, canonical(rec), policySummary(rec));
        const err = issueSigned(node.store.db, { rec, sig }, node.host);
        if (err)
            die(err);
        const results = await (await import("./http.js")).pushPolicy(node, [{ rec, sig }]);
        node.store.audit("owner.revoke_device", { host, device: rec.device_id, seq_le: rec.seq_le });
        return console.log(`${host} (device ${rec.device_id}) is no longer certified as yours. Pushed to ${results.filter((x) => x.ok).length} of ${results.length} paired host(s); the rest pick it up on their next pull.`);
    }
    if (sub === "init") {
        const b = str("backend");
        if (b && b !== "keychain" && b !== "file")
            die("--backend keychain|file");
        await ownerInit(node.home, b ?? defaultOwnerBackend());
        return;
    }
    if (sub === "grant") {
        const agent = pos[1] ?? die("owner grant <agent>");
        const caps = (str("caps") ?? "task.assign").split(",").map((s) => s.trim());
        const ttl = str("ttl") ?? "12h";
        const m = /^(\d+)(h|d)$/.exec(ttl) ?? die("--ttl like 12h or 3d");
        const hours = Number(m[1]) * (m[2] === "d" ? 24 : 1);
        const live = node.sessionsFor(agent).filter((s) => s.session_key && (!s.pid || (() => { try {
            process.kill(s.pid, 0);
            return true;
        }
        catch {
            return false;
        } })()));
        const pick = str("session") ? live.filter((s) => fingerprint(s.session_key).startsWith(str("session"))) : live;
        if (!pick.length)
            die(`no live mbx session for ${agent} on this host (start the agent's CLI with the mbx MCP server configured first)`);
        if (pick.length > 1)
            die(`several live sessions for ${agent}; choose one with --session:\n${pick.map((s) => `  ${fingerprint(s.session_key)}  ${s.cli} pid ${s.pid} ${s.cwd} (since ${s.updated_at})`).join("\n")}`);
        const s = pick[0];
        const ownerPub = node.ownerPub ?? die("no owner key on this machine: run 'agentmbx owner init'");
        const unsigned = buildGrant(ownerPub, s.session_key, agent, node.host, caps, hours);
        const summary = `Grant OWNER authority to:\n  agent ${agent}@${node.host}  (${s.cli}, pid ${s.pid}, ${s.cwd})\n  session key ${fingerprint(s.session_key)}\n  caps ${unsigned.caps.join(", ")}  for ${hours} h\nOnly that running session can use it; it ends when the session ends.`;
        const g = { ...unsigned, sig: (await ownerSignCanonical(node.home, grantPayload(unsigned), summary)).sig };
        node.store.db.prepare("INSERT INTO grants (id,sub,grant,exp,revoked) VALUES (?,?,?,?,0)").run(g.id, g.sub, JSON.stringify(g), g.exp);
        node.store.audit("owner.grant", { id: g.id, agent, session: fingerprint(s.session_key), caps, exp: g.exp });
        return console.log(`granted ${g.id} (expires ${g.exp})`);
    }
    if (sub === "send") {
        // one message signed by the owner directly: recipients see "authority: OWNER (signed by the owner directly)"
        const to = (str("to") ?? die("owner send --to <agents> --subject … -m …")).split(",").map((x) => x.trim()).filter(Boolean);
        const body = str("m") ?? (str("body-file") ? readFileSync(str("body-file"), "utf8") : die("-m or --body-file is required"));
        const kind = (str("kind") ?? "task");
        const subject = str("subject") ?? die("--subject is required");
        const r = await node.sendAsOwner({ from: "owner", to, project: sendProject(o), subject, body, kind, needs_reply: !!o["needs-reply"] }, (payload) => ownerSignCanonical(node.home, payload, `Send as OWNER to ${to.join(", ")}: ${subject} (${kind}, ${Buffer.byteLength(body)} bytes)`));
        r.warnings.forEach((w) => process.stderr.write(`warning: ${w}\n`));
        return console.log(`${r.envelope.id}  (owner-signed; delivered to ${[...r.local, ...r.remote].join(", ")})`);
    }
    if (sub === "relay-move") {
        // 0.5.64 (LEGACY-RELAY-REPOINTER section 2.2 A/B): one owner-signed decision that moves hosts to a *.cleocode.dev relay.
        const to = (str("to") ?? die("owner relay-move --to <agents> --target <url> --key <fingerprint>")).split(",").map((x) => x.trim()).filter(Boolean);
        const target = str("target") ?? die("owner relay-move needs --target <https://<relay>.cleocode.dev/p/<project>>");
        const { relayMoveBody, relayMoveTargetError } = await import("./relay-move.js");
        const bad = relayMoveTargetError(target);
        if (bad)
            die(`--target ${target}: ${bad}`);
        const fp = parseRelayFingerprint(str("key") ?? die("owner relay-move needs --key <target relay key fingerprint>")) ?? die("--key: not a relay key fingerprint (16 hex digits such as 1a2b-3c4d-5e6f-7a8b)");
        const days = Number(str("days") ?? 30);
        if (!Number.isInteger(days) || days < 1 || days > 90)
            die("--days must be 1-90");
        const seq = Number(str("seq") ?? Math.floor(Date.now() / 1000));
        if (!Number.isSafeInteger(seq) || seq < 1)
            die("--seq must be a positive integer");
        const via = str("via");
        if (via && !node.store.get(`relay-key:${via}`))
            die(`--via ${via}: no relay key is pinned for it on this host, so it is not used (pin it first: agentmbx relay set <url> --key <fp>, then set your relay back)`);
        const now = Date.now();
        const notice = { v: 1, type: "relay-move", ...(str("from") ? { from: str("from") } : {}), to: target, to_key_fp: fp,
            ...(str("reason") ? { reason: str("reason") } : {}), iat: new Date(now).toISOString(), expires: new Date(now + days * 86_400_000).toISOString(), seq };
        const body = relayMoveBody(notice), subject = `[mbx-relay-move] move to ${target}`;
        const r = await node.sendAsOwner({ from: "owner", to, subject, body, kind: "decision", needs_reply: false }, (payload) => ownerSignCanonical(node.home, payload, `Move hosts of ${to.join(", ")} to relay ${target} (key ${fp}), valid ${days} days`));
        r.warnings.forEach((w) => process.stderr.write(`warning: ${w}\n`));
        console.log(`${r.envelope.id}  (owner-signed relay move to ${target}, key ${fp}, seq ${seq}; queued for ${[...r.local, ...r.remote].join(", ") || "nobody"})`);
        if (!via)
            return;
        // Push this one notice over --via now (only this message's outbox rows), instead of waiting for the daemon's relay.
        node.store.db.prepare("UPDATE outbox SET attempts=MAX(attempts, ?), next_at=? WHERE msg_id=?").run(RELAY_AFTER_ATTEMPTS, new Date(0).toISOString(), r.envelope.id);
        const s = await relayOpen(node, via);
        if (!s) {
            const st = relayState(node, via);
            throw Object.assign(new Error(`relay ${via} is not usable right now (${st?.state ?? "unknown"}${st?.detail ? `: ${st.detail}` : ""}); the notice stays queued for the daemon`), { code: "RELAY_UNUSABLE" });
        }
        const pushed = await relayPushOutbox(node, s, Date.now(), r.envelope.id);
        const left = node.store.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE msg_id=?").get(r.envelope.id).n;
        console.log(`via ${via}: ${pushed.accepted} accepted, ${pushed.rejected} rejected, ${left} still queued (hosts that are not approved peers, or have no enc key on that relay)`);
        if (!pushed.accepted)
            process.exitCode = 1;
        return;
    }
    if (sub === "revoke") {
        const id = pos[1] ?? die("owner revoke <grant-id>");
        const g = node.store.db.prepare("SELECT grant FROM grants WHERE id=?").get(id);
        if (!g)
            die(`no grant ${id} on this host`);
        // an owner-signed revocation record: proves the human approved it (and is the shape policy revocations use)
        const ownerPub = node.ownerPub ?? die("no owner key on this machine: run 'agentmbx owner init'");
        const rec = { v: 1, type: "revocation", id: ulid(), kind: "grant", revokes: [id], iat: new Date().toISOString(), owner_fp: fingerprint(ownerPub) };
        const { sig } = await ownerSignCanonical(node.home, canonical(rec), `Revoke grant ${id}`);
        node.store.db.prepare("UPDATE grants SET revoked=1 WHERE id=?").run(id);
        node.store.audit("owner.revoke", { id, record: rec, owner_sig: sig });
        return console.log(`revoked ${id} on this host (grants also expire on their own; messages already sent keep their original label)`);
    }
    die("owner init | show | grant <agent> | revoke <id> | clear|attest --cli <provider> --session <id> --project <dir> --reason <text> [--ttl 15m] | revoke-clearance <id> | send --to …");
}
// ---- policy ----------------------------------------------------------------------------------
async function policy(node, pos, str, o) {
    const sub = pos[0], list = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
    const ownerPub = () => node.ownerPub ?? die("no owner key on this machine: run 'agentmbx owner init' (policies are signed by you, on the machine that holds your owner key)");
    const publish = async (rec, extra = "") => {
        const { sig } = await ownerSignCanonical(node.home, canonical(rec), `${policySummary(rec)}${extra}`);
        // the issuing machine keeps every record it signs (also ones for other hosts), so offline hosts can pull them later
        const err = issueSigned(node.store.db, { rec, sig }, node.host);
        if (err)
            die(`not published: ${err}`);
        const pushed = await (await import("./http.js")).pushPolicy(node, [{ rec, sig }]);
        node.store.audit(rec.type === "revocation" ? "policy.revoke" : "policy.set", { id: rec.id, summary: policySummary(rec), hosts: pushed });
        for (const p of pushed)
            console.log(`  ${p.host}: ${p.ok ? "applied" : `not yet (${p.error}); it retries within a minute when the host is reachable`}`);
        return err;
    };
    if (sub === "set") {
        const agents = list(pos[1] ?? die("policy set <agent[,agent]|*> <level>"));
        const level = (pos[2] ?? die(`policy set <agents> <${LEVELS.join("|")}>`));
        const projects = (o.project ?? []).map((d) => { try {
            return realpathSync(resolve(d));
        }
        catch {
            return die(`--project ${d}: no such directory`);
        } });
        const rec = makePolicy({ level, agents, hosts: str("host") ? list(str("host")) : [node.host], from: str("from") ? list(str("from")) : ["local"],
            classes: str("classes") ? list(str("classes")) : undefined, projects, ttlMs: str("ttl") ? parsePolicyTtl(str("ttl")) : undefined, ownerPub: ownerPub() });
        if (rec.from.hosts.includes("*") && rec.classes.some((c) => c !== "read"))
            process.stderr.write("warning: --from '*' lets every paired machine's agents use this policy\n");
        const yolo = level === "yolo" ? "\n!!! YOLO: these agents will approve their own permission prompts. Anything that can message them can steer them. Kill switch: agentmbx policy revoke --all" : "";
        await publish(rec, yolo);
        if (!rec.to.hosts.includes("*") && !rec.to.hosts.includes(node.host))
            console.log(`(stored here for ${rec.to.hosts.join(", ")}; it doesn't apply to this host's agents)`);
        console.log(`policy ${rec.id}: ${policySummary(rec)}\n${rec.exp === null ? "never expires" : `expires ${rec.exp}`}`);
        if (level === "yolo")
            await notifyDesktop({ subtitle: "YOLO policy active", body: `${policySummary(rec)}. Revoke: agentmbx policy revoke --all` });
        return;
    }
    if (sub === "inbox-read") {
        // TBD-READ: one owner signature lets the named mailboxes be read without an identity lease (inbox/read --owner-grant, mbx_owner_inbox).
        const agents = list(pos[1] ?? die("policy inbox-read <agent[,agent]> [--mode metadata|full]"));
        const projects = (o.project ?? []).map((d) => { try {
            return realpathSync(resolve(d));
        }
        catch {
            return die(`--project ${d}: no such directory`);
        } });
        const rec = makeInboxReadGrant({ agents, hosts: str("host") ? list(str("host")) : [node.host], projects, mode: (str("mode") ?? "metadata"),
            ttlMs: str("ttl") ? parsePolicyTtl(str("ttl")) : undefined, ownerPub: ownerPub() });
        await publish(rec);
        console.log(`policy ${rec.id}: ${policySummary(rec)}\n${rec.exp === null ? "never expires" : `expires ${rec.exp}`}\nRead with: agentmbx inbox --as ${agents[0]} --owner-grant (revoke: agentmbx policy revoke ${rec.id.slice(-6)})`);
        return;
    }
    if (sub === "wake") {
        // TBD-WAKE: wake-only, set once: named senders may wake these recipients (any provider CLI), within a per-sender rate.
        const agents = list(pos[1] ?? die("policy wake <recipient[,recipient]> --from-agents <a,b> [--from-hosts local,<host>|*] [--unverified] [--rate 12/1h]"));
        const fromAgents = list(str("from-agents") ?? die("policy wake needs --from-agents <a,b> (or '*' for every verified sender)"));
        const rateSpec = str("rate") ?? "12/1h";
        const rm = /^(\d+)\/(\d+)(m|h|d)$/.exec(rateSpec.trim()) ?? die(`--rate "${rateSpec}": use <count>/<window>, e.g. 12/1h or 3/10m`);
        const rate = { per_sender: Number(rm[1]), window_s: Number(rm[2]) * { m: 60, h: 3600, d: 86_400 }[rm[3]] };
        const projects = (o.project ?? []).map((d) => { try {
            return realpathSync(resolve(d));
        }
        catch {
            return die(`--project ${d}: no such directory`);
        } });
        const rec = makeWakePolicy({ agents, hosts: str("host") ? list(str("host")) : [node.host], fromAgents, fromHosts: str("from-hosts") ? list(str("from-hosts")) : ["local"],
            unverified: !!o.unverified, rate, projects, ttlMs: str("ttl") ? parsePolicyTtl(str("ttl")) : undefined, ownerPub: ownerPub(), deny: !!o.deny, anyDepth: !!o["any-depth"] });
        const warn = rec.unverified ? "\n!!! Unverified senders: any local process using these names can wake the recipients (never act on their content; it stays ask)." : "";
        await publish(rec, warn);
        console.log(`policy ${rec.id}: ${policySummary(rec)}\n${rec.exp === null ? "never expires" : `expires ${rec.exp}`}\nCheck it with: agentmbx doctor wake ${agents[0]} --from ${fromAgents[0]}`);
        return;
    }
    if (sub === "renew") {
        const id = pos[1] ?? die("policy renew <id> [--ttl 30d|never]");
        const candidates = storedPolicies(node.store.db).valid.filter(p => p.currentOwner && !p.revoked && p.rec.id.endsWith(id));
        if (candidates.length !== 1)
            die(`expected one valid owner policy for ${id}, found ${candidates.length}`);
        const old = candidates[0].rec;
        const rec = makePolicy({ level: old.level, classes: old.classes, agents: old.to.agents, hosts: old.to.hosts, from: old.from.hosts, fromAgents: old.from.agents,
            projects: old.projects, ttlMs: str("ttl") ? parsePolicyTtl(str("ttl")) : old.exp === null ? null : undefined, ownerPub: ownerPub(),
            ...(old.cap === "wake" ? { cap: "wake", unverified: old.unverified === true, rate: old.rate, deny: old.effect === "deny", anyDepth: old.depth === "any" } : old.cap === "inbox-read" ? { cap: "inbox-read", readMode: old.read_mode } : {}) }); // a capability record renews as the same capability
        await publish(rec);
        await publish(makeRevocation(old.id, ownerPub()));
        return console.log(`renewed as ${rec.id}, ${rec.exp === null ? "never expires" : `expires ${rec.exp}`}`);
    }
    if (sub === "revoke") {
        const target = o.all ? "*" : pos[1] ?? die("policy revoke <id> | --all");
        const full = target === "*" ? "*" : (node.store.db.prepare("SELECT id FROM policies WHERE id LIKE ?").all(`%${target}`).map((r) => r.id)[0] ?? die(`no policy ${target}`));
        await publish(makeRevocation(full, ownerPub()));
        console.log(full === "*" ? "all policies revoked on this host and every reachable paired host" : `revoked ${full}`);
        if (full === "*")
            await notifyDesktop({ subtitle: "Kill switch", body: "All AgentMBX policies revoked" });
        return;
    }
    if (sub === "list" || !sub) {
        const stored = storedPolicies(node.store.db);
        for (const p of stored.invalid)
            console.error(`warning: invalid stored policy ${p.id}: ${p.reason}`);
        const rows = stored.valid.filter(p => policyUnexpired(p.rec.exp) && (o.all || (p.currentOwner && !p.revoked)))
            .map(p => ({ ...p.rec, revoked: p.revoked }));
        if (o.json)
            return console.log(JSON.stringify(rows, null, 2));
        if (!rows.length)
            return console.log("no active policies: agents answer each other but ask before acting (set one with: agentmbx policy set <agents> collaborate)");
        return rows.forEach((p) => console.log(`${p.id}${p.revoked ? " (revoked)" : ""}  ${policySummary(p)}  ${p.exp === null ? "never expires" : `expires ${p.exp.slice(0, 16)}Z`}`));
    }
    die("policy set | wake | inbox-read | list | renew <id> | revoke <id>|--all");
}
// ---- hooks -----------------------------------------------------------------------------------
/** One independently signed grant must cover the requested class and session project (POLICY.md §5). */
// An owner policy first; for outward-reversible only, then the grants the owner signed onto the project lead's record (T499).
const permissionLookup = (node) => withLeadGrants(node, (agent, ctx) => hasClass(node.store.db, agent, node.host, ctx?.class ?? "permissions", { cwd: ctx?.cwd }));
/** Exact command a Grok session runs as a tracked background task (T435). Its exit starts the next turn. */
function grokWatchCommand(sid) {
    return sid ? `agentmbx watch --cli grok --session ${sid}` : "agentmbx watch --cli grok";
}
/** T668: an explicit release keeps this session's lease and deletes its name binding. Invite that name. Do not claim it. */
function grokReleasedInvite(node, session) {
    if (!session)
        return null;
    const names = node.store.db.prepare("SELECT name FROM identity_leases WHERE cli='grok' AND session_id=? AND released_at IS NOT NULL AND release_reason='released' ORDER BY name").all(session).map(row => row.name).filter(name => NAME_RE.test(name));
    if (!names.length)
        return null;
    return [
        "[mbx] This session has no mailbox identity yet.",
        ...names.map(name => `[mbx] ${name} was released by this session. Claim it with mbx_identity {"action":"claim","name":"${name}"}. The session stays unbound until you claim it.`),
        "[mbx] When the owner ends this session or hands it off, call mbx_identity release after your final mailbox work.",
    ].join("\n");
}
/** Post-tool and Stop reminder. A hook cannot start the tracked task; the session has to.
 *  Mail that arrives after the watcher exits and before the next tool or Stop still only gets a desktop notice. */
function grokWatchReminder(sid) {
    return `[mbx] No live mbx watcher. Start one in the background with your shell tool: ${grokWatchCommand(sid)}. Its exit starts your next turn when mail arrives. Mail that lands after the watcher exits and before your next tool or Stop still only gets a desktop notice.`;
}
/**
 * One Kimi watcher nag per session in this window (T435). Kimi 2.1.1 passes
 * `stopHookActive: false` and skips Stop entirely while a continuation is in
 * flight, so that field cannot bound the next turn's Stop. The marker does.
 */
const KIMI_STOP_NAG_MS = 10 * 60_000;
/** T584: the Grok post-tool watcher paragraph, at most once per this window. Stop is not gated by it. */
const GROK_WATCH_NAG_MS = 10 * 60_000;
/** T584 AC3: opt-in. Only 1, on, or true narrows Stop. Unset and every other value keep wantsWake. */
function stopDigest() {
    const v = process.env.MBX_STOP_DIGEST?.trim().toLowerCase();
    return v === "1" || v === "on" || v === "true";
}
/** True when a shell background task is already the Grok watcher for this session. */
function grokWatchArmed(input, sid) {
    const tasks = input.backgroundTasks ?? input.background_tasks;
    if (!Array.isArray(tasks))
        return false;
    return tasks.some((t) => {
        if (!t || typeof t !== "object")
            return false;
        const task = t;
        if (task.type != null && task.type !== "shell")
            return false;
        if (typeof task.command !== "string" || !task.command.includes("agentmbx watch"))
            return false;
        return !sid || task.command.includes(sid);
    });
}
async function hook(node, event, cli) {
    const piped = !stdinIsTTY(), raw = piped ? readStdin() : "{}";
    // T525: Hermes fails open and only logs a hook that exits non-zero, so an unreadable payload (it was once read as "" above
    // 64 KiB) must not look like a successful no-op. Other providers keep treating a missing payload as an empty object.
    if (cli === "hermes" && piped && !raw.trim()) {
        process.stderr.write("[mbx] hook: empty stdin\n");
        process.exitCode = 1;
        return;
    }
    let input = {};
    try {
        input = JSON.parse(raw || "{}");
    }
    catch { /* not JSON */ }
    if (cli === "hermes") { // T460: Hermes's `{session_id, cwd, extra:{user_message, platform}}` onto the shared contract
        const mapped = hermesHookInput(input);
        if (mapped.skip)
            return; // a delegated subagent is not this conversation: never bind, count or nag for it
        input = mapped.input;
    }
    if (cli === "agy") {
        input = agyHookInput(input);
    }
    if (event === "permission") { // fail closed: any problem means no output and the CLI's normal prompt
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        }
        catch { /* malformed */ }
        const d = await decidePermission(parsed, cli, permissionLookup(node), { node, pid: process.ppid });
        if (d.output)
            console.log(d.output);
        if (d.kimi)
            await approveKimi(node, d, { recheck: () => permissionLookup(node)(d.agent, { cwd: d.cwd, class: d.class }).ok });
        return;
    }
    if (!["session-start", "session-end", "prompt", "post-tool", "stop"].includes(event ?? ""))
        die("hook session-start | session-end | prompt | post-tool | stop | permission --cli <cli>");
    if (event === "session-start")
        selfHealSkill(homedir()); // S1: the skill always matches the running AgentMBX (file reads only when current)
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const rawSid = input.session_id ?? input.sessionId ?? input.thread_id;
    const sid = typeof rawSid === "string" && rawSid.trim() ? rawSid : undefined;
    if (event === "session-end") {
        // /clear and interactive /resume can retain the same MCP connection. Its key and
        // persona are rebound by SessionStart; releasing here would strand that connection.
        if (cli !== "claude" || !["logout", "prompt_input_exit", "other"].includes(String(input.reason)))
            return;
        let receipt;
        try {
            receipt = withProcSnapshot(() => withHookIdentity(node, cli, sid, (_agent, descriptor) => submitIdentityControl(node.store, descriptor, "release")));
        }
        catch {
            return;
        } // no exact current binding: never guess a mailbox from the directory
        const deadline = Date.now() + 1000;
        while (receipt.status === "pending" && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
            receipt = identityControlReceipt(node.store, receipt.id) ?? receipt;
        }
        if (receipt.status !== "completed")
            process.stderr.write(`[mbx] session-end release ${receipt.id}: ${receipt.status}; inspect with agentmbx identity result ${receipt.id} --json.\n`);
        return;
    }
    // Lean: the release rule stays as one short clause because /clear and /compact do not re-send the MCP instructions.
    const held = (agent) => `[mbx] You are ${agent}@${node.host}${((r) => r ? ` (role: ${r.role})` : "")(registeredIdentity(node.store, agent))}; call mbx_identity release only when the session ends, not per turn.`;
    if (sid && (event === "session-start" || event === "prompt"))
        try {
            if (recordPane(node, cli, sid))
                await markStalePane(node, cli, sid);
        }
        catch { /* T1154: a title is advisory */ }
    // T187: only native session.created establishes an entry. Ordinary shared-serve activity is NOT resume.
    const ocEntry = cli === "opencode" && sid && /^[A-Za-z0-9_-]{1,128}$/.test(sid) ? `resume-pending:opencode:${sid}` : null;
    if (ocEntry && event === "session-start" && input.mbx_entry === "created")
        node.store.set(ocEntry, "created");
    // T189/T185: record this provider process's entry into the session (src/resume-notice.ts); true for a new entry. pid and its
    // start time come from the sessions row bindSession just wrote, so this spawns nothing.
    /** T187: this conversation's current serve generation, as the sessions row recorded it. */
    const sessionPid = (session) => node.store.db.prepare("SELECT pid,pid_start FROM sessions WHERE cli=? AND session_id=?").get(cli, session);
    const enteredNow = (session) => {
        const at = sessionPid(session);
        return !!at?.pid && takeResumeEntry(node.store, cli, at.pid, at.pid_start, session);
    };
    // T185: a Claude fork is a different conversation. Skip bindSession and the parent-row delete.
    // Record the entry on the parent row's pid so the fork's first prompt does not add a catch-up hint.
    if (event === "session-start" && cli === "claude" && sid && input.source === "fork") {
        const parent = node.store.db.prepare("SELECT pid,pid_start FROM sessions WHERE cli=? AND pid=? AND session_id NOT GLOB 'mcp-*'").get(cli, process.ppid);
        if (parent?.pid)
            takeResumeEntry(node.store, cli, parent.pid, parent.pid_start, sid);
        emit(cli, "SessionStart", "[mbx] This conversation is a fork. Call mbx_whoami. If it shows agent: null, claim only the mailbox name you were given with mbx_identity, and only if it is free. Then call mbx_catchup.");
        return;
    }
    // Inspect provider capabilities and processes before the lease transaction. No directory-based session discovery.
    const host = cli === "claude" ? detectHost(process.ppid) : null;
    const watch = event === "session-start" && noPush(cli, !!host && (host.channel || host.socket), cli === "kimi" && kimiMultiHost(process.ppid));
    let entered = false, heldAs;
    const resolveHeld = () => {
        return withProcSnapshot(() => withHookIdentity(node, cli, sid, (agent, descriptor, bootstrap) => {
            entered = true;
            if ((event === "prompt" || event === "session-start") && sid) {
                // Claude /clear keeps its MCP holder but replaces its real session ID. Use the
                // guarded holder's existing key explicitly; bindSession never guesses across real sessions.
                // T460: Hermes (one conversation per TUI/CLI process) rebinds the same way: /new and /resume give the same holder a new id.
                const rebinding = REBINDING_CLIS.includes(cli);
                const source = bootstrap && rebinding ? node.sessionsFor(agent).find(s => s.cli === cli && s.pid === process.ppid
                    && s.session_key && fingerprint(s.session_key) === descriptor.control_key && node.sameSession(s.pid, s, { proof: true })) : undefined;
                if (bootstrap && rebinding && !source)
                    throw new Error("hook holder has no current session binding");
                const bound = node.bindSession({ agent, cli, session_id: sid, cwd, pid: process.ppid,
                    ...(source ? { session_key: source.session_key, channel: !!source.channel } : {}) });
                const row = node.store.db.prepare("SELECT agent,session_key FROM sessions WHERE cli=? AND session_id=?").get(cli, sid);
                if (bound !== agent || !row?.session_key || fingerprint(row.session_key) !== descriptor.control_key)
                    throw new Error("hook binding does not match the current lease");
                if (event === "session-start")
                    heldAs = { agent, token: node.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(agent).token };
                if (source)
                    node.store.db.prepare("DELETE FROM sessions WHERE cli=? AND pid=? AND session_key=? AND session_id<>?")
                        .run(cli, process.ppid, source.session_key, sid);
                publishIdentityControl(node.store, { ...descriptor, session_id: sid });
            }
            // This session's own activity keeps a shared-process conversation's identity from looking abandoned (R4).
            try {
                node.store.set(activityKey(agent), JSON.stringify({ at: Date.now(), shared: SHARED_PROCESS_CLIS.includes(cli) || (cli === "kimi" && kimiMultiHost(process.ppid)) }));
            }
            catch { /* advisory */ }
            if (ocEntry && sid && ["session-start", "prompt", "post-tool"].includes(event) && node.store.get(ocEntry) === "created") {
                const noticed = `resume-noticed:opencode:${sid}:${agent}`;
                if (!node.store.get(noticed)) {
                    // The shared helper records provenance, but its per-PID last-sid value cannot dedup interleaved conversations.
                    enteredNow(sid);
                    const unread = node.newCount(agent), missed = missedCount(node.store, agent).missed, office = projectUnread(node, projectNoticeBoxes(node, agent)).parts; // T1166
                    if (unread || missed || office.length) {
                        const identity = held(agent) + (unread || office.length ? `\n[mbx] ${[...(unread ? [unreadPhrase(unread, node.importedCount(agent))] : []), ...office].join(" · ")}` : "");
                        console.log(JSON.stringify({ mbx_resume: { session_id: sid, text: resumeNotice(node.store, agent, identity) } }));
                    }
                    node.store.set(noticed, "created"); // emitted or deliberately silent (D7), not a read/ACK or delivery receipt
                    // T187: record the serve generation this fresh entry belongs to, so the revisit block below cannot repeat it.
                    const gen = sessionPid(sid);
                    if (gen?.pid)
                        takeServeEntry(node.store, cli, sid, gen.pid, gen.pid_start);
                }
            }
            // T187: OpenCode has no resume/re-attach event. A serve generation entering a conversation that was ALREADY
            // noticed (so a reopened tab or a restarted serve) is the entry it does support (T184 R8): the same bounded
            // notice, once per (conversation, serve generation). A conversation we never noticed is not a resume, and
            // ordinary shared-serve activity is never an entry.
            if (cli === "opencode" && sid && ["session-start", "prompt", "post-tool"].includes(event)
                && node.store.get(`resume-noticed:opencode:${sid}:${agent}`)) {
                const gen = sessionPid(sid);
                if (gen?.pid && takeServeEntry(node.store, cli, sid, gen.pid, gen.pid_start)) {
                    const unread = node.newCount(agent), missed = missedCount(node.store, agent).missed, office = projectUnread(node, projectNoticeBoxes(node, agent)).parts; // T1166
                    if (unread || missed || office.length) {
                        const identity = held(agent) + (unread || office.length ? `\n[mbx] ${[...(unread ? [unreadPhrase(unread, node.importedCount(agent))] : []), ...office].join(" · ")}` : "");
                        console.log(JSON.stringify({ mbx_resume: { session_id: sid, text: resumeNotice(node.store, agent, identity) } }));
                    }
                }
            }
            if (event === "session-start") {
                // T185: a bound Claude SessionStart is itself the entry (startup, resume, clear, compact; T184 spec C1): it carries the
                // resume notice even on an unchanged id, because /clear and /compact do not re-send the MCP instructions. A fork
                // returned before this bind. T186: a bound Codex SessionStart is
                // the entry too (a missing source counts as startup); its payload has no event id, so clear/compact re-inject on the
                // same thread id and enteredNow only stops the following prompt from adding a second copy.
                const hookSource = typeof input.source === "string" && input.source ? input.source : "startup";
                const claude = cli === "claude" && !!sid;
                const codex = cli === "codex" && !!sid && ["startup", "resume", "clear", "compact"].includes(hookSource);
                const agy = cli === "agy" && !!sid;
                if (claude || codex || agy)
                    enteredNow(sid);
                // T670: "unread" counts only mail not read yet; read-but-unacked mail is named apart, so a restart does not call it unread.
                // T913: imported backlog (forwarded or owner-transferred) is counted apart: "N live / M forwarded unread".
                const n = node.newCount(agent), readOnly = node.unreadCount(agent) - n, forwarded = node.importedCount(agent), office = projectUnread(node, projectNoticeBoxes(node, agent)).parts; // T1166
                const lines = [(claude && input.source !== "fork") || codex || agy ? resumeNotice(node.store, agent, held(agent)) : held(agent)];
                const age = node.ageSplit(agent); // T927: say how much of it is older than a day
                if (n || readOnly || forwarded || office.length)
                    lines.push(`[mbx] ${[n || forwarded ? unreadPhrase(n, forwarded) : "", ...office, readOnly ? readAckLine(readOnly) : "", age.older ? `${age.last_24h} from the last 24h, ${age.older} older` : ""].filter(Boolean).join(" · ")}`);
                const covered = sessionStartLeadAudit(node, agent, cli);
                const note = delegationNote(node.store.db, agent, node.host, covered);
                if (note)
                    lines.push(note);
                if (watch && !liveWatcher(node, agent)) {
                    const w = selfWatchInstruction({ delegated: !!note, cli });
                    if (w)
                        lines.push(w);
                } // T348: no wake instruction while one is alive
                emit(cli, "SessionStart", lines.join("\n"));
                return;
            }
            let posttoolDone = null;
            if (event === "post-tool") {
                // T384: Grok delivers PostToolUse and drops SessionStart stdout. The hint has to be stored
                // under the cli the MCP server resolves (grok), on the event Grok actually runs.
                // T435: the same event reminds Grok to re-arm its watcher. Do not fall through into the
                // Claude unread-count path, and do not use the Kimi CronCreate text.
                if (cli === "grok") {
                    if (sid) {
                        try {
                            recordSessionHint(node.store, cli, process.ppid, inspectLeaseProcess(process.ppid).start, sid);
                        }
                        catch { /* advisory */ }
                    }
                    // T599: SessionStart stdout is dropped, so the first bound PostToolUse of each entry carries the notice.
                    const lines = [];
                    if (sid) {
                        const at = node.store.db.prepare("SELECT pid,pid_start FROM sessions WHERE cli=? AND session_id=?").get(cli, sid);
                        if (at?.pid && takeResumeEntry(node.store, cli, at.pid, at.pid_start, sid))
                            lines.push(resumeNotice(node.store, agent, held(agent)));
                    }
                    if (!liveWatcher(node, agent)) {
                        const nagKey = `watchnag:grok:${sid ?? process.ppid}`;
                        const at = Date.parse(node.store.get(nagKey) ?? "");
                        if (!Number.isFinite(at) || Date.now() - at >= GROK_WATCH_NAG_MS) {
                            lines.push(grokWatchReminder(sid));
                            node.store.set(nagKey, new Date().toISOString());
                        }
                    }
                    if (lines.length)
                        emit(cli, "PostToolUse", lines.join("\n"));
                    return;
                }
                if (cli !== "claude" && cli !== "opencode" && cli !== "agy")
                    return;
                // Track IDs, not counts or sender timestamps: replacing one acked message with a new one must notify,
                // including delayed remote mail. Never fetch or inject message bodies into a tool hook.
                // T342: read the fast-path marker BEFORE querying the mailbox. A delivery that commits
                // after this read also bumps the marker after it, so the next call re-checks; reading the
                // marker late would record as processed a delivery the query never saw (review medium 1).
                const marker = sid ? readPostToolMarker(node.home, cli, sid) : null;
                posttoolDone = () => { if (marker !== null && sid)
                    writePostToolLast(node.home, cli, sid, marker); };
                const key = `toolseen:${cli}:${sid ?? process.ppid}:${agent}`;
                const previous = new Set(JSON.parse(node.store.get(key) ?? "[]"));
                // T670: only mail not read yet triggers, so a new session id (restart, reopen) does not re-alert for mail already read.
                const ids = unreadNoticeIds(node, agent); // T1166: project mail is a new arrival for its lead
                const snapshot = JSON.stringify(ids);
                if (snapshot !== node.store.get(key))
                    node.store.set(key, snapshot);
                if (!ids.some((id) => !previous.has(id))) {
                    posttoolDone();
                    return;
                }
            }
            if (event === "prompt" || event === "post-tool") {
                // T973: the mail lines are shared with the daemon's Codex and agy answers (src/hook-lines.ts).
                const lines = hookMailLines(node, cli, event, agent, String(sid ?? process.ppid), input);
                // T189: on_session_start output is dropped and a resume does not fire it, so the first bound turn of each entry (a new
                // conversation, --resume, /new, /resume, a compression's new id) carries the bounded resume notice (T184 spec R5-R9).
                // T185: the same deferral for a Claude entry whose SessionStart ran unbound or still resuming (C3: prompts only, never
                // PostToolUse, whose wrapper must stay node-free). T188: Kimi drops SessionStart output too (binding-only), so each Kimi
                // entry (a new conversation, --continue/--session, a /clear rotation, a hosted bind-ticket link) rides its first bound prompt.
                // T186: Codex has no PostToolUse; a SessionStart before the lease does not take the entry, so the first bound prompt does.
                if (event === "prompt" && (cli === "hermes" || cli === "claude" || cli === "kimi" || cli === "codex" || cli === "agy") && sid && enteredNow(sid))
                    lines.push(resumeNotice(node.store, agent, held(agent)));
                // T460: Hermes drops on_session_start output, and a finished watcher is what wakes it: say so while none runs (bounded).
                if (event === "prompt" && cli === "hermes" && !liveWatcher(node, agent)) {
                    const w = hermesWatcherNote(node, agent, sid ?? process.ppid, !!delegationNote(node.store.db, agent, node.host));
                    if (w)
                        lines.push(w);
                }
                // Kimi drops SessionStart output and MCP server instructions. The full watcher instruction is once;
                // later prompts get a one-line reminder at most every 10 minutes, and nothing while a watcher runs (T584).
                if (event === "prompt" && cli === "kimi") {
                    const w = kimiWatcherNote(node, agent, sid ?? process.ppid, !!delegationNote(node.store.db, agent, node.host));
                    if (w)
                        lines.push(w);
                }
                if (event === "prompt" && cli === "agy" && !liveWatcher(node, agent)) {
                    const w = agyWatcherNote(node, agent, sid ?? process.ppid, () => !!delegationNote(node.store.db, agent, node.host));
                    if (w)
                        lines.push(w);
                }
                // T348 review medium 2: the owner-visible case is a LIVE watcher plus a legacy [mbx-watch]
                // cron prompt arriving — Kimi drops SessionStart, so the cleanup reaches it only here.
                if (event === "prompt" && cli === "kimi" && liveWatcher(node, agent) && typeof input.prompt === "string" && input.prompt.startsWith("[mbx-watch]"))
                    lines.push(`[mbx] One wake mechanism only: your "mbx watcher" background task is alive — delete this cron job (CronDelete) so the watcher is the only wake path.`);
                if (lines.length)
                    emit(cli, event === "post-tool" ? "PostToolUse" : "UserPromptSubmit", lines.join("\n"));
                posttoolDone?.();
                return;
            }
            if (event === "stop") {
                // Keep going instead of going idle when mail that wants this agent arrived during the turn, but only when the
                // owner has delegated work or signed the request, only for mail newer than what was already surfaced.
                // T385: Grok continues the same turn on {"decision":"block","reason"} (user-guide 10-hooks.md,
                // Stop Decision Control). A session-end Stop, reason other than end_turn, has no turn left to continue.
                // T391: OpenCode Stop arrives from the plugin's session.idle (the turn just ended); the block
                // reason is injected back into the session by the plugin's client. The stopseen marker prevents
                // repeating the same mail; the conversation loop detector reports repeated exchanges without blocking.
                if (!STOP_HOOK_CLIS.includes(cli))
                    return;
                if (cli === "grok" && typeof input.reason === "string" && input.reason !== "end_turn")
                    return;
                if (cli === "agy" && !agyStopEligible(input))
                    return;
                // T923: Claude's Stop is one shared decision, also answered by the daemon (MBXSTOP1) with no node start.
                // T973: Codex and agy share it too (MBXCODEXSTOP1, MBXAGYSTOP1).
                if (cli === "claude" || cli === "codex" || cli === "agy") {
                    const out = stopDecision(node, cli, agent, String(sid ?? process.ppid), stopDigest());
                    if (out)
                        process.stdout.write(out);
                    return;
                }
                const mark = `stopseen:${cli}:${sid ?? process.ppid}`, seen = node.store.get(mark) ?? new Date(Date.now() - 10 * 60_000).toISOString();
                // T673: only mail not read yet. Read mail was seen (and often answered) already: continuing for it cost a turn in the same
                // session and again in a new one (restart, reopen) within the fallback window; read-but-unacked mail rides T670's prompt line.
                // T584 AC3: MBX_STOP_DIGEST narrows this filter only. The watcher keeps wantsWake, so a
                // message or reply can still wake an idle session while it no longer continues Stop.
                const fresh = freshStopMail(node, agent, seen, stopDigest());
                // T667: this turn ended. The mail this Stop surfaces rides the continuation, and read/acked mail is
                // handled: both leave the dropped-exit marker so the daemon's one re-drive never double-fires.
                reconcileWatchReported(node, agent, fresh.map(m => m.id));
                // T435: mail stays first. After it is consumed, one continuation re-arms a down watcher.
                // Mail that arrives after the watcher exits and before the next tool or Stop still only
                // gets a desktop notice — compaction does not fire Stop, and this gate cannot close that gap.
                // Kimi 2.1.1 always submits stopHookActive:false on the one Stop it runs per turn.
                // Honor the field when a continuation does send it, and bound every other nag.
                const kimiStopContinued = input.stopHookActive === true || input.stop_hook_active === true;
                const kimiNagKey = `stopnag:kimi:${sid ?? process.ppid}`;
                const kimiNagText = () => {
                    if (cli !== "kimi" || kimiMultiHost(process.ppid) || liveWatcher(node, agent) || kimiStopContinued)
                        return null;
                    const at = Date.parse(node.store.get(kimiNagKey) ?? "");
                    if (Number.isFinite(at) && Date.now() - at < KIMI_STOP_NAG_MS)
                        return null;
                    return selfWatchInstruction({ delegated: !!delegationNote(node.store.db, agent, node.host), cli });
                };
                if (!fresh.length) {
                    // T765: before going idle, name work mail read 30+ min ago with no reply or ack. OpenCode has no prompt hook,
                    // so this Stop is where its agents hear about it. Bounded by the reminder's own throttle and allowContinue.
                    const due = unansweredReminder(node, agent, `${cli}:${sid ?? process.ppid}`, Date.now(), projectNoticeBoxes(node, agent).map((b) => b.slot));
                    if (due && node.allowContinue(agent, null)) {
                        if (cli === "kimi") {
                            process.stderr.write(`${due}\n`);
                            process.exitCode = 2;
                            return;
                        }
                        console.log(JSON.stringify({ decision: "block", reason: due }));
                        return;
                    }
                    if (cli === "grok" && input.stopHookActive !== true && !liveWatcher(node, agent) && !grokWatchArmed(input, sid)) {
                        console.log(JSON.stringify({ decision: "block", reason: grokWatchReminder(sid) }));
                        return;
                    }
                    const w = kimiNagText();
                    // No mail thread: record the continuation; kimiNagText retains the watcher's reminder interval.
                    if (w && node.allowContinue(agent, null)) {
                        node.store.set(kimiNagKey, new Date().toISOString());
                        process.stderr.write(`${w}\n`);
                        process.exitCode = 2;
                    }
                    return;
                }
                node.store.set(mark, fresh.map((m) => m.received_at).sort().at(-1));
                if (!node.allowContinue(agent, fresh[0].thread))
                    return;
                // Lean: the same one-line form as a wake (ids for dedupe); how to handle mail lives in the MCP instructions and each mbx_read header.
                const reason = `${wakeTextFor(node, agent, fresh)} Before stopping: read, act, reply, ack.`;
                if (cli === "kimi") {
                    const w = kimiNagText();
                    if (w)
                        node.store.set(kimiNagKey, new Date().toISOString());
                    process.stderr.write(w ? `${reason}\n${w}\n` : `${reason}\n`);
                    process.exitCode = 2; // Kimi: exit 2 + stderr continues the turn. The mail does; the nag is bounded.
                    return;
                }
                console.log(JSON.stringify({ decision: "block", reason }));
                return;
            }
        }, event === "prompt" || event === "session-start"));
    };
    const stillResuming = "[mbx] Mailbox identity is still resuming. Call mbx_whoami and wait for its result before claiming or registering.";
    const startupDeadline = Date.now() + 1500;
    // T384: an unbound grok session learns how to register on PostToolUse, the event whose
    // additionalContext Grok delivers. SessionStart and prompt already record a hint; Grok drops
    // their stdout. Stop stays off this path (T385). T657: that same post-tool waits with
    // session-start and prompt while mcp-starting, and says still resuming instead of unbound.
    const grokUnboundPost = cli === "grok" && event === "post-tool";
    try {
        for (;;) {
            try {
                resolveHeld();
                // T1156: only now, with the store's write lock released: `cleo current` runs up to 1.5 s, and every other mailbox waited for it.
                // The write names the lease held above, so a successor under the same session id does not inherit the task.
                if (heldAs && sid)
                    fillCleoPresence(node, { cli, sessionId: sid, cwd, held: heldAs });
                return;
            }
            catch (error) {
                if (entered || !sid || !(["session-start", "prompt"].includes(event) || grokUnboundPost) || !mcpStarting(node.home, cli, process.ppid))
                    throw error;
                if (Date.now() >= startupDeadline) {
                    // Still starting is different from an unbound result: don't invite duplicate claims or registrations.
                    if (cli !== "hermes" || event !== "session-start")
                        emit(cli, grokUnboundPost ? "PostToolUse" : event === "session-start" ? "SessionStart" : "UserPromptSubmit", stillResuming);
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
    }
    catch (error) {
        // Codex lifecycle context is advisory: preserve the turn without exposing exception text.
        if (entered && cli === "codex" && (event === "session-start" || event === "prompt")) {
            emit(cli, event === "session-start" ? "SessionStart" : "UserPromptSubmit", "[mbx] Mailbox context could not be restored. Call mbx_whoami, then mbx_catchup.");
            return;
        }
        // Missing ownership is a quiet hook result, not a provider failure or an invitation to recreate a binding.
        if (entered)
            throw error;
        // T1089: an unbound hook often prints nothing; MBX_DEBUG says why (e.g. a provisional mcp-* id from a misread sessions file).
        if (process.env.MBX_DEBUG)
            process.stderr.write(`[mbx] hook ${event} --cli ${cli}: session not bound (${error instanceof Error ? error.message : String(error)})\n`);
        if (!sid || (event !== "session-start" && event !== "prompt" && !grokUnboundPost))
            return;
        // The retry above returns while the marker is live. If it appears between that check and this catch, keep the same sentence and do not record the hint.
        if (grokUnboundPost && mcpStarting(node.home, cli, process.ppid)) {
            emit(cli, "PostToolUse", stillResuming);
            return;
        }
        // T185: a name held live by another session is a conflict, not an invitation to claim. Same-session and released
        // leases fall through so T573 resuming and T503 disconnect stay as they are. Nothing here writes.
        const busyHeld = () => {
            if (cli !== "claude" || !sid || (event !== "session-start" && event !== "prompt"))
                return null;
            const name = node.store.get(`name:${cli}:${sid}`);
            if (!name || !NAME_RE.test(name) || node.store.get(`identity-conflict:${name}`) !== undefined)
                return null;
            const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(name);
            if (!lease || lease.released_at !== null || (lease.cli === cli && lease.session_id === sid))
                return null;
            const availability = identityAvailability({
                lease, evidence: inspectLeaseProcess(lease.holder_pid),
                homes: { codexStore: node.store },
                activity: parseActivity(node.store.get(activityKey(name))), now: Date.now(),
            });
            if (availability.claimable || availability.takeover || availability.coUse || !availability.reason.startsWith("held by live "))
                return null;
            return `[mbx] ${availability.reason}.`;
        };
        try {
            const busy = busyHeld();
            if (busy) {
                emit(cli, event === "session-start" ? "SessionStart" : "UserPromptSubmit", busy);
                return;
            }
        }
        catch { /* a lookup failure keeps the existing unbound guidance */ }
        const disconnected = grokUnboundPost ? null : hookDisconnectedNote(node, cli, sid, process.ppid);
        const multi = cli === "kimi" && kimiMultiHost(process.ppid);
        // A conversation in a multi-conversation Kimi host can't be matched to its mbx server from here: hand it a bind
        // ticket, once; after it linked, it only needs the identity guidance.
        const linked = (() => { try {
            const l = JSON.parse(node.store.get(linkedKey(cli, sid)) ?? "null");
            process.kill(l.mcp_pid, 0);
            return true;
        }
        catch {
            return false;
        } })();
        const link = multi && !linked ? bindInstruction(issueBindTicket(node.store, { cli, session_id: sid, cwd, parent_pid: process.ppid })) : null;
        // A dedicated provider process tells its mbx server which session it is, so a resumed session gets its identity back.
        if (!multi && !SHARED_PROCESS_CLIS.includes(cli))
            try {
                recordSessionHint(node.store, cli, process.ppid, inspectLeaseProcess(process.ppid).start, sid);
            }
            catch { /* advisory */ }
        // T573: a resumed process whose mbx server has not connected yet keeps its identity; say so instead of "lost" or "unbound".
        const resuming = grokUnboundPost ? null : hookResumingNote(node, cli, sid, process.ppid);
        if (resuming) {
            if (cli !== "hermes" || event !== "session-start")
                emit(cli, event === "session-start" ? "SessionStart" : "UserPromptSubmit", resuming);
            return;
        }
        // Guidance on session start; Kimi drops SessionStart context, so a Kimi session gets it once on its first prompt.
        // Kimi and Hermes drop SessionStart output, so their first prompt carries the guidance (Hermes: pre_llm_call context).
        // T967: an agy conversation opened before this guidance existed (or whose SessionStart named no conversation) gets it once too.
        const guided = `guided:${cli}:${sid}`, first = (cli === "kimi" || cli === "hermes" || cli === "agy") && !node.store.get(guided);
        // T1035: a resume can beat both the MCP startup marker and identity lookup.
        // Only scan the directory for an actual invitation, never on a bound hook.
        const guidance = () => {
            // T1043: only a confirmed absence invites a claim; a held or unreadable identity points to mbx_whoami instead.
            const own = hookSessionIdentity(node, cli, sid, projectOf(cwd) ?? null);
            if (own === "unknown")
                return "[mbx] Identity unknown: call mbx_whoami first. Don't claim or register until it confirms no identity.";
            if (own !== "none")
                return `[mbx] This session holds ${own.name}@${node.host}${own.epoch === null ? "" : ` (lead seat epoch ${own.epoch})`}: call mbx_whoami, then mbx_catchup.`;
            // T1075: this conversation remembers a mailbox whose binding records another conversation's durable id: say who holds it.
            const remembered = node.store.get(`name:${cli}:${sid}`);
            const heldBy = remembered && NAME_RE.test(remembered) ? heldByResumedConversation(node.store, remembered, cli, sid) : null;
            if (heldBy)
                return `[mbx] ${heldByResumedMessage(`${remembered}@${node.host}`, heldBy)}. This session does not hold it: call mbx_whoami, then claim or register another identity (mbx_identity), or ask your user.`;
            if (event === "session-start" && input.source === "resume" && (cli === "claude" || cli === "codex"))
                return "[mbx] Resume identity unconfirmed. Call mbx_whoami first. If bound, call mbx_catchup. Only follow claim or registration guidance if mbx_whoami confirms no identity.";
            const released = cli === "grok" && grokReleasedInvite(node, sid);
            if (released)
                return released;
            // OpenCode drops context at the first line without the [mbx] prefix.
            const unbound = `${formatUnboundStart(node.home, projectOf(cwd) ?? undefined).split("\n").map(line => `[mbx] ${line}`).join("\n")}\n[mbx] When the owner ends this session or hands it off, call mbx_identity release after your final mailbox work.`;
            return cli === "agy" ? `${unbound}\n${AGY_CLI_FALLBACK}` : unbound;
        };
        if (event === "session-start") {
            if (cli !== "hermes") {
                node.store.set(guided, new Date().toISOString());
                emit(cli, "SessionStart", [disconnected, guidance(), link].filter(Boolean).join("\n"));
            }
        }
        else if (grokUnboundPost)
            emit(cli, "PostToolUse", [guidance(), link].filter(Boolean).join("\n"));
        else if (disconnected || link || first) {
            node.store.set(guided, new Date().toISOString());
            emit(cli, "UserPromptSubmit", [disconnected, first ? guidance() : null, link].filter(Boolean).join("\n"));
        }
    }
}
/**
 * Block until mail that wants this session arrives, print the no-body wake hint, then exit (T033). A provider that turns
 * a finished background task into a new turn (Kimi Code's terminal UI, which has no external wake API) is woken by that
 * exit. Same checks as a push: wants-wake, wake authority, mute and the wake brake. While it runs the daemon defers.
 */
export const watcherEvidenceRetryable = (e) => e?.code === "IDENTITY_STATUS_UNKNOWN"
    || /caller process evidence became stale|process status is unknown/.test(e?.message ?? "");
/** The conversation that will see this watcher's exit, or null when only an `mcp-*` lease matches.
 *  Current row: the newest live non-provisional session whose pid is this process or an ancestor.
 *  `--session` must name that row. With no `--session`, exactly one such row is required. */
function watcherObservingSession(node, agent, selection) {
    const chain = new Set([process.pid, ...ancestors()]);
    const live = node.sessionsFor(agent).filter((r) => {
        const pid = r.pid;
        return !!pid && !r.session_id.startsWith("mcp-") && chain.has(pid) && node.sameSession(pid, r)
            && (!selection.cli || r.cli === selection.cli);
    });
    const current = live[0]; // sessionsFor is updated_at DESC
    if (!current)
        return null;
    if (selection.session) {
        if (selection.session !== current.session_id)
            return null;
    }
    else if (live.length !== 1)
        return null;
    return { session: current.session_id, pid: process.pid };
}
async function watch(node, selection) {
    const every = Math.max(200, Number(process.env.MBX_WATCH_INTERVAL_MS) || 2_000);
    // T343: MCP leases heartbeat every MCP_HEARTBEAT_MS (mcp.ts). While the holder's heartbeat
    // advances, the lease row itself is the liveness proof — no process evidence, no ps spawns. A
    // stale heartbeat pays ONE rate-limited probe, classified by identityLeaseStatus: live carries
    // on, unknown is retryable (T206/T340: unknown is never a stop), expired stops with the reason.
    let watching, failures = 0, evidenceRetries = 0, releaseRetries = 0;
    // The pinned lease identity (review blocker): a takeover or reclaim that swaps token, holder
    // pid or holder start must stop this watcher — by name alone it would keep consuming the new
    // session's wakes. Mono clock (performance.now) so a backward wall step can't hide a crash.
    // `probes` counts probe calls, not ps spawns (ubuntu CI: Linux reads /proc, never spawns ps).
    let pinned = null;
    let staleMs = 3 * MCP_HEARTBEAT_MS, heartbeatAdvancedMono = 0, lastHeartbeatAt = 0, lastProbeMono = 0, deadUntilMono = 0, probes = 0;
    const clear = () => { if (watching)
        try {
            node.store.db.prepare("DELETE FROM kv WHERE k=?").run(watcherKey(watching));
        }
        catch { /* closing */ } };
    const debugExit = () => { if (process.env.MBX_WATCH_DEBUG)
        process.stderr.write(`[mbx-watch debug] probes ${probes} evidence spawns: startup ${startupSpawns} total ${processEvidenceSpawns.count}\n`); };
    let startupSpawns = 0;
    const leaseLost = (message) => Object.assign(new Error(message), { code: "IDENTITY_LEASE_LOST" });
    process.once("SIGTERM", () => { clear(); debugExit(); process.exit(143); });
    process.once("SIGINT", () => { clear(); debugExit(); process.exit(130); });
    for (;;) {
        let report = null;
        try {
            if (!watching) {
                watching = withCliIdentity(node, selection, agent => {
                    startupSpawns = processEvidenceSpawns.count;
                    // Nit: pin inside the callback — a takeover between resolution and a later read would
                    // otherwise pin the NEW holder and never notice the move.
                    const row = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(agent);
                    if (row && row.released_at === null) {
                        pinned = { token: row.token, holder_pid: row.holder_pid, holder_start: row.holder_start, cli: row.cli, session_id: row.session_id };
                        lastHeartbeatAt = row.heartbeat_at;
                        heartbeatAdvancedMono = performance.now();
                        // Review minor 6: a finite positive integer, clamped between the heartbeat interval and
                        // the lease's idle ttl; anything else takes the default (3 beats).
                        const raw = Number(process.env.MBX_WATCH_STALE_MS);
                        staleMs = Number.isFinite(raw) && process.env.MBX_WATCH_STALE_MS !== undefined
                            ? Math.min(Math.max(Math.trunc(raw), MCP_HEARTBEAT_MS), row.idle_ttl)
                            : 3 * MCP_HEARTBEAT_MS;
                    }
                    return agent;
                }); // full resolution + evidence, once
            }
            const agent = watching;
            const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?")
                .get(agent);
            // T452: a lease that is briefly released during a move must not stop the pinned watcher with the wrong
            // reason. Retry for a short window; if a new holder claims with a different token, the next tick reports
            // "moved to another holder". If the lease stays released, the retry budget exhausts and we stop.
            if (!lease || lease.released_at !== null) {
                if (releaseRetries < 3) {
                    releaseRetries += 1;
                    await new Promise(r => setTimeout(r, 250 * releaseRetries));
                    continue;
                }
                throw leaseLost("no current identity lease");
            }
            releaseRetries = 0;
            if (!pinned) {
                pinned = { token: lease.token, holder_pid: lease.holder_pid, holder_start: lease.holder_start, cli: lease.cli, session_id: lease.session_id };
                lastHeartbeatAt = lease.heartbeat_at;
                heartbeatAdvancedMono = performance.now();
                const raw = Number(process.env.MBX_WATCH_STALE_MS);
                staleMs = Number.isFinite(raw) && process.env.MBX_WATCH_STALE_MS !== undefined
                    ? Math.min(Math.max(Math.trunc(raw), MCP_HEARTBEAT_MS), lease.idle_ttl)
                    : 3 * MCP_HEARTBEAT_MS;
            }
            // T653: a new token for the same cli and session is followed; the holder check below still requires the same process
            // (pid and birth), so only that holder re-keying its own lease keeps this watcher. Any other change is a move.
            if (lease.token !== pinned.token && lease.cli === pinned.cli && lease.session_id === pinned.session_id)
                pinned = { ...pinned, token: lease.token };
            if (lease.token !== pinned.token || lease.holder_pid !== pinned.holder_pid || lease.holder_start !== pinned.holder_start)
                throw leaseLost("the lease this watcher was started for moved to another holder");
            if (lease.heartbeat_at !== lastHeartbeatAt) {
                lastHeartbeatAt = lease.heartbeat_at;
                heartbeatAdvancedMono = performance.now();
            }
            // A dead holder keeps counting toward the stop until the next probe window (review: <= so
            // the boundary tick is a strike, not a silent pass); otherwise successful ticks between
            // rate-limited probes would reset the strike count.
            if (deadUntilMono && performance.now() <= deadUntilMono)
                throw leaseLost(`the holder process for ${agent} is gone`);
            if (process.env.MBX_WATCH_DEBUG)
                process.stderr.write(`[mbx-watch debug] tick staleFor=${Math.round(performance.now() - heartbeatAdvancedMono)}ms window=${staleMs} deadUntil=${deadUntilMono}\n`);
            if (performance.now() - heartbeatAdvancedMono > staleMs && performance.now() - lastProbeMono > staleMs) {
                probes += 1;
                const status = identityLeaseStatus(lease, Date.now(), inspectLeaseProcess(lease.holder_pid));
                if (process.env.MBX_WATCH_DEBUG)
                    process.stderr.write(`[mbx-watch debug] probe ${status.state}\n`);
                if (status.state === "live") {
                    deadUntilMono = 0;
                    lastProbeMono = performance.now();
                } // alive, just quiet
                else if (status.state === "unknown")
                    throw Object.assign(new Error("holder process status is unknown"), { code: "IDENTITY_STATUS_UNKNOWN" }); // nit: lastProbeMono stays — the next tick re-probes early, paced by the retry backoff
                else { // expired: dead, pid-reused, or idle past the lease ttl (review: idle_ttl expiry restored)
                    deadUntilMono = (lastProbeMono = performance.now()) + staleMs;
                    throw leaseLost(status.reason === "idle" ? "the identity lease idled out" : `the holder process for ${agent} is gone`);
                }
            }
            else
                deadUntilMono = 0;
            node.store.set(watcherKey(agent), JSON.stringify({ pid: process.pid, at: Date.now(), token: pinned.token })); // #97: liveWatcher checks the token
            const lines = [];
            // T493: the project mailboxes this agent leads are watched too. Their rows are the slot's; policy, mute and the batching window are the lead's.
            for (const mailbox of [agent, ...node.linkedNames(agent), ...projectsLedBy(node, agent).map((p) => p.slot)]) {
                const box = isSlotName(mailbox) ? projectMailboxBySlot(node.store, mailbox) : undefined, subject = box ? agent : mailbox;
                if (wakeMutedUntil(node, subject))
                    continue; // muted: the mail stays delivered and unread
                const rows = node.store.db.prepare(`SELECT m.*, d.note AS delivery_note FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent=? AND (d.state='delivered' OR (d.state='notified' AND d.note IN ('desktop','stalled'))) AND ${LIVE_DELIVERY_SQL} ORDER BY m.ts`).all(mailbox);
                if (!rows.length)
                    continue;
                const wanted = rows.filter(r => node.wantsWake(subject, r) && hasWakeAuthority(node, subject, r));
                if (wanted.length) {
                    const reservation = node.reserveWake(subject, wanted[0].thread);
                    if (reservation.brake?.startsWith("batched"))
                        continue; // leave the desktop note so the next tick can still see it
                    const linked = box ? ` Read it in mbx_inbox (project section) and acknowledge with mbx_ack project=${box.alias ?? box.slot}.`
                        : mailbox === agent ? "" : ` This is your linked mailbox: use agentmbx inbox --as ${mailbox} and agentmbx ack --as ${mailbox} <id>.`;
                    if (!reservation.brake)
                        lines.push(wakeText(subject, wanted, box ? projectLabel(box) : undefined, { owner: ownerMarker(node) }) + linked);
                    // T667: the printed hint may be dropped mid-turn (the harness does not queue the completion).
                    // Mark the ids so the daemon requeues the mail once if nothing ever surfaces it.
                    if (!reservation.brake)
                        noteWatchReported(node.store, mailbox, wanted.map(r => r.id));
                }
                for (const r of rows) {
                    node.setDelivery(r.id, mailbox, "notified");
                    if (r.delivery_note === "desktop" || r.delivery_note === "stalled")
                        node.store.db.prepare("UPDATE deliveries SET note=NULL, updated_at=? WHERE msg_id=? AND agent=? AND state='notified' AND note IN ('desktop','stalled')").run(new Date().toISOString(), r.id, mailbox);
                }
                if (wanted.length) {
                    // Admitted only for the conversation that can observe this exit. A matching mcp-* lease
                    // token still lets the process run; it does not make the printed hint an idle wake.
                    const observed = watcherObservingSession(node, agent, selection);
                    const session = observed?.session ?? (selection.session && !selection.session.startsWith("mcp-") ? selection.session : undefined);
                    node.store.audit("wake.attempt", {
                        agent: subject, outcome: observed ? "admitted" : "not_submitted", receipt: observed ? "transport" : "none",
                        via: "watcher", pid: process.pid, ...(session ? { session } : {}),
                    });
                }
            }
            report = lines.length ? lines.join("\n") : null;
            failures = 0;
        }
        catch (e) {
            // Slow or unavailable process evidence is retryable and never stops the watcher (T206);
            // only a real lease loss/move counts toward the stop.
            if (watcherEvidenceRetryable(e)) {
                evidenceRetries += 1;
                await new Promise(r => setTimeout(r, Math.min(5_000, 250 * 2 ** Math.min(evidenceRetries, 4))));
                continue;
            }
            evidenceRetries = 0;
            // the session's lease ended or moved: say so once instead of watching nothing
            if (++failures >= 5) {
                clear();
                debugExit();
                console.log(`[mbx-watch] stopped: ${e.message}`);
                process.exitCode = 1;
                return;
            }
        }
        if (report) {
            clear();
            console.log(`${report}\n[mbx-watch] After handling the mail, start this watcher again in the background.`);
            return;
        }
        await new Promise(r => setTimeout(r, every));
    }
}
/** The Hermes watcher note for one prompt: the full instruction once per session, then a one-line reminder at most every
 *  HERMES_NAG_MS while no watcher runs (it rides in the user message of the turn and persists with it). An explicit
 *  MBX_SELF_WATCH choice (cron minutes, or off) is the full text once and is not repeated as a watcher reminder. */
function hermesWatcherNote(node, agent, session, delegated) {
    const full = selfWatchInstruction({ delegated, cli: "hermes" });
    if (!full)
        return null;
    const key = `hermesnag:${session}:${agent}`, last = Date.parse(node.store.get(key) ?? "");
    if (Number.isFinite(last) && (full !== HERMES_WATCHER_INSTRUCTION || Date.now() - last < HERMES_NAG_MS))
        return null;
    node.store.set(key, new Date().toISOString());
    return Number.isFinite(last) ? HERMES_WATCHER_REMINDER : full;
}
/** The Kimi watcher note for one prompt: the full instruction once, then a one-line reminder at most every
 *  KIMI_STOP_NAG_MS while no watcher runs. An explicit MBX_SELF_WATCH choice is the full text once and is not
 *  repeated as the short reminder. Stop keeps its own nag. */
function kimiWatcherNote(node, agent, session, delegated) {
    if (kimiMultiHost(process.ppid) || liveWatcher(node, agent))
        return null;
    const full = selfWatchInstruction({ delegated, cli: "kimi" });
    if (!full)
        return null;
    const key = `kiminag:${session}:${agent}`, last = Date.parse(node.store.get(key) ?? "");
    if (Number.isFinite(last) && (full !== WATCHER_INSTRUCTION || Date.now() - last < KIMI_STOP_NAG_MS))
        return null;
    node.store.set(key, new Date().toISOString());
    return Number.isFinite(last) ? KIMI_WATCHER_REMINDER : full;
}
function emit(cli, event, context) {
    if (cli === "hermes") {
        const out = hermesHookOutput(event, context);
        if (out)
            console.log(out);
        return;
    } // T460: {"context"} on pre_llm_call only
    // B2b (T391): Kimi and OpenCode have no hookSpecificOutput protocol. OpenCode's plugin captures
    // plain hook stdout and injects only the [mbx]/probe-ok runs it recognizes as ours (see
    // opencodePluginSource in setup.ts). Claude Code reads the JSON shape; Codex and Grok keep theirs.
    if (cli === "kimi" || cli === "opencode")
        return console.log(context);
    process.stdout.write(hookText(cli, event, context)); // agy's {"injectSteps"} or the hookSpecificOutput line (src/hook-lines.ts)
}
// ---- v2 import -------------------------------------------------------------------------------
function importV2(node, dir, selection) {
    const mdir = join(resolve(dir), "messages"), adir = join(resolve(dir), "acks");
    // Read the archive before taking the lease write lock; malformed batches have no committed prefix.
    const entries = readdirSync(mdir).filter(x => x.endsWith(".json")).sort().map(f => {
        const v = JSON.parse(readFileSync(join(mdir, f), "utf8"));
        if (typeof v.id !== "string" || (!v.id || v.id.length > 200 || /[\/\\\u0000-\u001f\u007f-\u009f]/u.test(v.id)) || !Array.isArray(v.to) || !v.to.every(a => typeof a === "string"))
            throw new Error(`invalid v2 message identity or recipients in ${f}`);
        const e = { v: 3, id: `v2-${v.id}`, ts: v.ts, from: `${v.from}@legacy`, to: v.to, thread: `v2-${v.thread}`, reply_to: v.reply_to ? `v2-${v.reply_to}` : null,
            kind: ["request", "reply", "status", "decision", "alert"].includes(v.type) ? v.type : "message", subject: v.subject, body: v.body ?? "",
            needs_reply: !!v.needs_reply, refs: v.refs ?? [], meta: { mentions: [], directives: [], tags: [], task_refs: [] }, authority: null, enc: null };
        return { e, acked: new Set(v.to.filter(a => /^[a-zA-Z0-9_-]{1,40}$/.test(a) && existsSync(join(adir, `${v.id}.${a}`)))) };
    });
    const result = withCliIdentity(node, selection, agent => {
        let imported = 0;
        for (const { e, acked } of entries) {
            if (!e.to.includes(agent))
                continue;
            const existing = node.store.db.prepare("SELECT origin,envelope FROM messages WHERE id=?").get(e.id);
            if (existing && (existing.origin !== "legacy" || canonical(JSON.parse(existing.envelope)) !== canonical(e)))
                throw new Error(`v2 message ${e.id} conflicts with stored content; nothing imported`);
            if (node.store.db.prepare("SELECT 1 FROM deliveries WHERE msg_id=? AND agent=?").get(e.id, agent))
                continue;
            if (!existing)
                node.store.insertMessage(e, "legacy", "legacy", null);
            node.store.addDelivery(e.id, agent, "delivered", null); // T913: a v2 import's original source is not known
            bumpPostToolMarkersForAgent(node.store.db, node.home, agent);
            if (acked.has(agent)) {
                node.store.setDelivery(e.id, agent, "read");
                node.store.setDelivery(e.id, agent, "acked", "acked in v2");
            }
            imported++;
        }
        node.store.audit("identity.import-v2", { agent, imported });
        return { agent, imported };
    });
    console.log(`imported ${result.imported} v2 message(s) as legacy for ${result.agent}`);
}
// ---- setup -----------------------------------------------------------------------------------
const servicePath = (home = homedir()) => process.platform === "darwin"
    ? join(home, "Library/LaunchAgents", `${serviceLabel()}.plist`) : join(home, ".config/systemd/user/agentmbx.service");
const setupCtx = (home = homedir()) => ({ home, cmd: resolveCommand(home), which: defaultWhich, useClis: true });
async function setup(o, str) {
    const dryRun = !!o["dry-run"], uninstall = !!o.uninstall, mode = uninstall ? "uninstall" : "install";
    const only = str("only")?.split(",").map((s) => s.trim()).filter(Boolean);
    const bad = only?.filter((c) => ![...CLIS, "skill", "daemon", "owner"].includes(c));
    if (bad?.length)
        die(`--only: unknown ${bad.join(", ")} (use ${[...CLIS, "skill", "daemon", "owner"].join(",")})`);
    // T728: the launcher first, so every config below names it instead of this Node's install directory.
    if (!uninstall && !dryRun && launcherSupported()) {
        try {
            const target = currentLauncherTarget(isSea());
            if (installLauncher(target))
                console.log(`launcher: ${launcherPath()} runs ${shJoin("sea" in target ? [target.sea] : [target.node, target.entry])}`);
        }
        catch (e) {
            console.log(`launcher: could not write ${launcherPath()} (${e.message}); configs keep the direct command`);
        }
    }
    const ctx = setupCtx();
    console.log(`agents will run: ${shJoin(ctx.cmd)} mcp`);
    const wantDaemon = !only || only.includes("daemon"), bind = str("bind");
    if (bind !== undefined && !isIP(bind))
        die(`--bind ${bind}: not an IP address (127.0.0.1 for this computer only)`);
    let noDaemon = false; // T1177: nothing runs, so setup is not complete
    // T832: npm updates the CLI but not AgentMBX.app (the Touch ID owner-key helper): install the matching signed release
    // app. A sandbox HOME (tests) is never touched.
    if (process.platform === "darwin" && !uninstall && wantDaemon && resolve(homedir()) === resolve(accountHome() ?? homedir())) {
        if (!dryRun)
            console.log((await refreshAppBundle()).line);
        else if (!appVersion(installedAppPath()) || appVersionWarning())
            console.log(`app: would install ${APP_NAME} ${version()} from the signed release`);
    }
    if (!uninstall && wantDaemon) {
        const home = defaultHome();
        if (!existsSync(join(home, "config.json"))) {
            const host = str("host") ?? defaultHostName();
            if (dryRun)
                console.log(`would initialize host "${host}" in ${home}`);
            else {
                const n = new MbxNode(home, { host, bind });
                console.log(`initialized host ${n.host} (key ${fingerprint(n.key.publicKey)}) in ${home}`);
                n.close();
            }
        }
        else {
            if (str("host"))
                console.log(`host already initialized; --host ignored (edit ${join(home, "config.json")} to rename)`);
            if (bind !== undefined)
                console.log("host already initialized; --bind ignored (change it with: agentmbx daemon listen lan|local)");
        }
        if (existsSync(join(home, "config.json"))) {
            const node = new MbxNode(home);
            const check = await (await import("./doctor.js")).daemonReadiness(node);
            if (check.state === "matching") {
                console.log(existsSync(servicePath())
                    ? `daemon: matching AgentMBX already running on port ${node.config.port} (service definition present)`
                    : `daemon: matching AgentMBX running on port ${node.config.port} without a service definition; stop that process before running 'agentmbx daemon install'`);
            }
            else if (check.state === "unverified") {
                console.error(`daemon: ${check.label}; automatic daemon installation skipped. Run 'agentmbx doctor' and inspect the listener before installing or restarting.`);
                process.exitCode = 1;
            }
            else if (dryRun)
                console.log("would install and start the daemon service");
            else {
                try {
                    installService(node.home);
                    noDaemon = !(await daemonAnswers(node));
                    if (noDaemon)
                        console.log(`daemon: the service was installed, but no daemon answers on port ${node.config.port}; see ${join(node.home, "daemon.log")}`);
                }
                catch (e) {
                    noDaemon = true;
                    if (e instanceof NoUserServiceManager)
                        console.log(`daemon: ${e.message}. Start it yourself and keep it running, for example from your container or init system:\n    ${shJoin(ctx.cmd)} daemon`);
                    else {
                        console.log(`daemon: install failed (${e.message}); run 'agentmbx daemon install' later`);
                    }
                }
            }
            node.close();
        }
    }
    const incomplete = "Setup is not complete: no AgentMBX daemon runs (see the daemon line above).";
    if (noDaemon)
        process.exitCode = 1;
    // owner key: Touch ID on macOS (an agent may run this; the human approves the prompt), else print the command
    if (!uninstall && !o["no-owner"] && (!only || only.includes("owner")) && existsSync(join(defaultHome(), "config.json")))
        await ownerStep({ mbxHome: defaultHome(), cmd: ctx.cmd, dryRun });
    if (!uninstall && !dryRun && (!only || only.includes("owner")) && existsSync(join(defaultHome(), "config.json")))
        await policyStep(str("policy"), !!o.yes);
    if (!only || only.includes("kimi"))
        await kimiDesktopStep(ctx.cmd, { dryRun, uninstall });
    const plan = runSetup(ctx, { mode, only, dryRun: true });
    const pending = plan.filter((r) => ["added", "updated", "removed"].includes(r.action));
    if (dryRun || !pending.length) {
        console.log(`\n${formatRows(plan)}\n\n${dryRun ? "dry run: nothing was written" : noDaemon ? incomplete : "nothing to change"}`);
        return;
    }
    if (!o.yes && process.stdin.isTTY) {
        console.log(`\n${formatRows(plan)}\n`);
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question(`${uninstall ? "Remove" : "Apply"} these ${pending.length} change(s)? Every edited file is backed up first. [Y/n] `)).trim().toLowerCase();
        rl.close();
        if (answer && answer !== "y" && answer !== "yes")
            return console.log("nothing changed");
    }
    const rows = runSetup(ctx, { mode, only });
    console.log(`\n${formatRows(rows)}\n`);
    if (rows.some((r) => r.action === "error"))
        process.exitCode = 1;
    if (uninstall)
        console.log("The daemon keeps running (messages and keys stay). Stop it with: agentmbx daemon uninstall");
    else
        console.log(`${noDaemon ? incomplete + " Start it, then restart" : "Restart"} your agent sessions so they load mbx, then run: agentmbx doctor`);
}
/** Kimi desktop keeps its own private Kimi Code home: AgentMBX reaches it as a native plugin installed through the app. */
async function kimiDesktopStep(cmd, o) {
    const d = kimiDesktop();
    if (!d) {
        if (existsSync(kimiDesktopDir()))
            console.log("kimi desktop: the app is not running; start Kimi, then run: agentmbx setup --only kimi");
        return;
    }
    if (o.dryRun)
        return console.log(`kimi desktop: would ${o.uninstall ? "remove" : "install"} the AgentMBX plugin (mbx MCP server + hooks)`);
    try {
        if (o.uninstall) {
            await removeDesktopPlugin(d);
            return console.log("kimi desktop: AgentMBX plugin removed");
        }
        const r = await installDesktopPlugin(d, writeDesktopPlugin(join(defaultHome(), "kimi-desktop-plugin"), shJoin(cmd), version()));
        console.log(`kimi desktop: AgentMBX plugin installed (${r.mcp} MCP server, ${r.hooks} hooks); new desktop conversations get mbx`);
    }
    catch (e) {
        console.log(`kimi desktop: plugin ${o.uninstall ? "removal" : "install"} failed (${e.message})`);
        process.exitCode = 1;
    }
}
/**
 * Onboarding: how much may this machine's agents do for each other? One owner-signed policy for every local agent
 * (`*`, from this machine only). The default is `collaborate` (POLICY.md, ratified 2026-09-26): read, test and reversible
 * edits in the project, non-default branch pushes and draft PRs; full outward actions still ask. --policy <level>
 * answers up front, `--policy ask` signs nothing. The
 * human always approves the exact text in the Touch ID / passphrase prompt, so an agent running setup can't widen it.
 */
/**
 * The level onboarding signs: an explicit --policy wins; a menu answer 1-4 (empty = 2, collaborate); with no answer
 * collaborate where the human approves with Touch ID (keychain backend), nothing where a passphrase would need a terminal.
 */
export function setupPolicyLevel(o) {
    if (o.explicit)
        return o.explicit;
    if (o.answer !== undefined)
        return { "1": "ask", "3": "autonomous", "4": "yolo" }[o.answer.trim()] ?? "collaborate";
    return o.keychain ? "collaborate" : undefined;
}
async function policyStep(level, yes) {
    const node = new MbxNode();
    try {
        if (!node.ownerPub)
            return;
        const active = node.store.db.prepare("SELECT count(*) n FROM policies WHERE revoked=0 AND (exp IS NULL OR exp > ?)").get(new Date().toISOString());
        if (active.n && !level)
            return console.log(`policy: ${active.n} active (agentmbx policy list)`);
        const keychain = ownerInfo(node.home)?.backend === "keychain";
        if (!level && process.stdin.isTTY && !yes) {
            const { createInterface } = await import("node:readline/promises");
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            const a = (await rl.question(`\nHow much may the agents on this machine do for each other?
  1) ask          they answer each other; anything else waits for you
  2) collaborate  read, test, edit, push a non-default branch and open a draft PR in their project; merge/release/deploy/delete/secrets/spend still ask you   [default]
  3) autonomous   same classes, no check-ins until done
  4) yolo         everything, including approving their own permission prompts (8 hours)
Choose 1-4 [2]: `)).trim();
            rl.close();
            level = setupPolicyLevel({ answer: a, keychain });
        }
        level = setupPolicyLevel({ explicit: level, keychain });
        if (!level)
            return console.log("policy: not set (it needs your passphrase on a terminal). To let agents work together: agentmbx policy set '*' collaborate --ttl 30d");
        if (level === "ask")
            return console.log("policy: none. Agents ask you before acting on each other's requests. Later: agentmbx policy set '*' collaborate --ttl 30d");
        await policy(node, ["set", "*", level], (k) => (k === "ttl" ? (level === "yolo" ? "8h" : "30d") : undefined), {});
    }
    finally {
        node.close();
    }
}
