// agentmbx-auth: keeps the AgentMBX owner key (Ed25519) in the login Keychain and signs with it only after the human
// approves a Touch ID / password prompt. The prompt text is written HERE, from the exact bytes being signed, never from
// argv or the environment, so an agent can start a request but cannot make it say something other than what it does.
//
//   agentmbx-auth pubkey            print the owner public key (base64, raw 32 bytes); exit 3 if there is none. No prompt.
//   agentmbx-auth init              prompt, create the key in the login Keychain, print the public key; exit 4 if one exists
//   agentmbx-auth sign <file>       read canonical JSON from <file>, prompt with a summary of it, print the base64 signature
//   agentmbx-auth sign-quiet <file> like sign, but only when it needs no prompt (owner autonomy or session); exit 9 otherwise
//   agentmbx-auth summary <file>    print the prompt text `sign` would show (no prompt, no Keychain access)
//   agentmbx-auth delete            prompt, then delete the key (owner reset)
//   agentmbx-auth check             exit 0 if a Touch ID / password prompt can be shown in this session, 9 if not (SSH)
//   agentmbx-auth selftest <file>   sign <file> with a throwaway in-memory key; prints {"pub","sig"} (tests; never the owner key)
//   agentmbx-auth session-start     prompt once, then routine requests sign without a prompt for 8 hours (T760)
//   agentmbx-auth session-end       end the owner session now (no prompt)
//   agentmbx-auth session-status    print the session's expiry (epoch seconds) or "none" (no prompt)
//   agentmbx-auth routine <file>    print "routine" or "prompt": whether a live session covers this payload (no prompt)
//   agentmbx-auth autonomy-start    prompt once, then EVERY recognised request signs without a prompt until ended (T831)
//   agentmbx-auth autonomy-end      end owner autonomy now (no prompt)
//   agentmbx-auth autonomy-status   print "on" or "off" (no prompt)
//   agentmbx-auth trusted           print "yes" or "no": do the owner key items let this helper read them without a dialog? (T903, no prompt)
//   agentmbx-auth trust             make the owner key items trust this helper by its code signature: macOS asks once, then no
//                                   more "wants to access key" dialogs, across releases signed with the same certificate (T903)
//
// Owner session (T760, owner decision 2026-10-28): after one approval, ROUTINE requests (identity forward, project lead
// record or revocation, a read/edit policy, a session clearance) sign without a prompt until it expires. Everything else
// (YOLO, permissions or outward policies, revocations, devices, members, takeovers, unknown types) always prompts. The
// session record is a second Keychain item whose content is signed by the owner key itself, so a record another
// process wrote cannot open a session: an unsigned or expired record is simply no session.
//
// Owner autonomy (T831, owner decision 2026-12-17: "fully autonomous, no owner gate"): after one approval, every
// payload summarize() accepts signs with no prompt, on headless sessions too, until autonomy-end. Like the session, the
// record is a Keychain item signed by the owner key, so no other process can switch it on. Malformed or unknown payloads
// are still refused, and delete still prompts.
//
// The Keychain item (generic password, service "com.agentmbx.owner", account "owner") is created by this binary, so its
// access list trusts only this binary: any other process that asks for it gets a Keychain dialog. The public key is kept
// in the item's attributes, which can be read without unlocking the secret, so `pubkey` never prompts.
//
// Exit codes: 0 ok, 1 error, 2 usage, 3 no owner key, 4 owner key exists, 5 payload refused, 6 approval cancelled or
// failed (or Keychain access denied), 7 Keychain error, 8 payload names a different owner key, 9 no prompt possible in this
// session (SSH, no GUI).
import CryptoKit
import Foundation
import LocalAuthentication
import Security

let service = "com.agentmbx.owner"
let account = "owner"
let sessionService = "com.agentmbx.owner-session"
let sessionSeconds: Double = 8 * 3600
let autonomyService = "com.agentmbx.owner-autonomy"

enum Code: Int32 { case ok = 0, error = 1, usage = 2, noKey = 3, exists = 4, refused = 5, cancelled = 6, keychain = 7, wrongKey = 8, noGUI = 9 }

func die(_ msg: String, _ code: Code) -> Never {
  FileHandle.standardError.write("agentmbx-auth: \(msg)\n".data(using: .utf8)!)
  exit(code.rawValue)
}

// ---- canonical JSON ---------------------------------------------------------------------------------------------
// The same rules as src/crypto.ts canonical(): sorted keys (UTF-16 code unit order, like JS sort), no whitespace,
// JSON.stringify string escaping. `sign` refuses input that is not already in this form, so the object summarized
// is exactly the object signed (no duplicate keys, no alternative encodings).
struct Refusal: Error { let reason: String }

func quote(_ s: String) -> String {
  var out = "\""
  for u in s.unicodeScalars {
    switch u {
    case "\"": out += "\\\""
    case "\\": out += "\\\\"
    case "\u{08}": out += "\\b"
    case "\u{0C}": out += "\\f"
    case "\n": out += "\\n"
    case "\r": out += "\\r"
    case "\t": out += "\\t"
    default:
      if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
    }
  }
  return out + "\""
}

func utf16Less(_ a: String, _ b: String) -> Bool { Array(a.utf16).lexicographicallyPrecedes(Array(b.utf16)) }

func canonical(_ v: Any) throws -> String {
  if v is NSNull { return "null" }
  if let n = v as? NSNumber {
    if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
    let d = n.doubleValue
    guard d.isFinite, d == d.rounded(), abs(d) < 9_007_199_254_740_992 else { throw Refusal(reason: "non-integer number") }
    return String(Int64(d))
  }
  if let s = v as? String { return quote(s) }
  if let a = v as? [Any] { return "[" + (try a.map(canonical)).joined(separator: ",") + "]" }
  if let o = v as? [String: Any] {
    return "{" + (try o.keys.sorted(by: utf16Less).map { "\(quote($0)):\(try canonical(o[$0]!))" }).joined(separator: ",") + "}"
  }
  throw Refusal(reason: "unsupported JSON value")
}

func loadPayload(_ path: String) -> (Data, [String: Any]) {
  guard let data = FileManager.default.contents(atPath: path) else { die("cannot read \(path)", .error) }
  guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { die("refused: not a JSON object", .refused) }
  do {
    guard try canonical(obj).data(using: .utf8) == data else { die("refused: the payload is not canonical JSON", .refused) }
  } catch let r as Refusal { die("refused: \(r.reason)", .refused) } catch { die("refused: \(error)", .refused) }
  return (data, obj)
}

// ---- prompt text ------------------------------------------------------------------------------------------------
/** One display-safe line: control characters, line breaks and bidi overrides become spaces, long values are cut. */
func clean(_ s: String, _ max: Int = 80) -> String {
  var out = ""
  for u in s.unicodeScalars {
    let bidi = (0x202A...0x202E).contains(u.value) || (0x2066...0x2069).contains(u.value) || u.value == 0x200E || u.value == 0x200F
    out.unicodeScalars.append(u.value < 0x20 || u.value == 0x7F || bidi || (0x2028...0x2029).contains(u.value) ? " " : u)
  }
  out = out.split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
  return out.count > max ? String(out.prefix(max - 1)) + "…" : out
}

func str(_ v: Any?) -> String? { (v as? String).map { clean($0) } }
/** An integer JSON number, never a boolean (canonical() has already refused fractions). */
func int(_ v: Any?) -> Int? {
  guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
  return n.intValue
}
/** Security-bearing values (names, hosts, paths) are never shortened: the human must see exactly what is granted. */
func strs(_ v: Any?) -> [String] {
  if let s = v as? String { return [clean(s, Int.max)] }
  return (v as? [Any] ?? []).compactMap { $0 as? String }.map { clean($0, Int.max) }
}
/** Every entry, never "and N more"; a wildcard anywhere means ALL and is shown first. */
func list(_ v: Any?, _ empty: String = "(none)") -> String {
  let xs = strs(v)
  if xs.isEmpty { return empty }
  if xs.contains("*") { return "ALL (*)" + (xs.count > 1 ? " [also named: \(xs.filter { $0 != "*" }.joined(separator: ", "))]" : "") }
  return xs.joined(separator: ", ")
}
/** Text too long to read in one confirmation is refused, never cut: split the request instead. */
let maxPromptText = 900
func summarize(_ o: [String: Any]) throws -> String {
  let text = try summarizeRaw(o)
  if o["type"] as? String == "session-clearance", text.count > maxPromptText { throw Refusal(reason: "the complete current exposure snapshot exceeds the 900-character owner preview limit; use ordinary provider approval until a larger review UI is available") }
  if text.count > maxPromptText { throw Refusal(reason: "too much to show in one approval (\(text.count) characters); split it into smaller requests") }
  return text
}

func parseDate(_ s: String?) -> Date? {
  guard let s else { return nil }
  let f = ISO8601DateFormatter()
  f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let d = f.date(from: s) { return d }
  f.formatOptions = [.withInternetDateTime]
  return f.date(from: s)
}

func duration(_ o: [String: Any]) throws -> String {
  guard let iat = parseDate(o["iat"] as? String), let exp = parseDate(o["exp"] as? String) else { throw Refusal(reason: "missing iat/exp") }
  let s = exp.timeIntervalSince(iat)
  guard s > 0 else { throw Refusal(reason: "expires before it starts") }
  let plural = { (n: Int, unit: String) in "\(n) \(unit)\(n == 1 ? "" : "s")" }
  if s < 2 * 3600 { return plural(Int((s / 60).rounded()), "minute") }
  if s < 48 * 3600 { return plural(Int((s / 3600).rounded()), "hour") }
  return plural(Int((s / 86400).rounded()), "day")
}

func fingerprint(_ raw: Data) -> String {
  let hex = SHA256.hash(data: raw).map { String(format: "%02x", $0) }.joined().prefix(16)
  return stride(from: 0, to: 16, by: 4).map { i in String(hex.dropFirst(i).prefix(4)) }.joined(separator: "-")
}
func fingerprint(b64: String?) -> String {
  guard let b64, let raw = Data(base64Encoded: b64), raw.count == 32 else { return "?" }
  return fingerprint(raw)
}

/** The owner key fingerprint a payload claims to be signed by (nil when it names none). */
func claimedOwner(_ o: [String: Any]) -> String? {
  if let fp = o["owner_fp"] as? String { return fp }
  if o["v"] as? Int == 2, let iss = o["iss"] as? String { return iss }
  if let a = o["authority"] as? [String: Any], let fp = a["owner_fp"] as? String { return fp }
  return nil
}

/** What the human is asked to approve. Throws Refusal for anything this helper does not understand. */
func summarizeRaw(_ o: [String: Any]) throws -> String {
  let type = o["type"] as? String
  if type == "session-clearance" {
    guard Set(o.keys) == Set(["v", "type", "id", "owner_fp", "project_key", "exposure", "effect", "reason", "iat", "exp"]),
      o["v"] as? Int == 2, let id = o["id"] as? String, let owner = o["owner_fp"] as? String,
      let project = o["project_key"] as? String, let effect = o["effect"] as? String, ["clear", "attest"].contains(effect),
      let reason = o["reason"] as? String, let snapshot = o["exposure"] as? [String: Any],
      Set(snapshot.keys) == Set(["v", "host", "cli", "session_id", "generation", "unknown", "roots"]),
      snapshot["v"] as? Int == 2, snapshot["unknown"] as? Bool == false,
      let host = snapshot["host"] as? String, let cli = snapshot["cli"] as? String, let session = snapshot["session_id"] as? String,
      let generation = snapshot["generation"] as? Int, generation > 0,
      let roots = snapshot["roots"] as? [[String: Any]], !roots.isEmpty, roots.count <= 64,
      let issued = parseDate(o["iat"] as? String), let expires = parseDate(o["exp"] as? String),
      expires > issued, expires.timeIntervalSince(issued) <= 3600 else { throw Refusal(reason: "incomplete or invalid session clearance") }
    let strings = [id, owner, project, host, cli, session, reason]
    guard strings.allSatisfy({ !$0.isEmpty && $0 != "*" && clean($0, Int.max) == $0 }),
      id.range(of: "^[0-9A-HJKMNP-TV-Z]{26}$", options: .regularExpression) != nil else { throw Refusal(reason: "ambiguous session clearance") }
    var seen = Set<String>(), descriptions: [String] = []
    for root in roots {
      guard Set(root.keys) == Set(["source", "first_raw_at", "raw_at", "derived_at", "last_message_id", "last_read_at"]),
        let source = root["source"] as? [String: Any], Set(source.keys) == Set(["message_id", "from", "content_sha256", "since"]),
        let rootId = source["message_id"] as? String, let digest = source["content_sha256"] as? String,
        let since = source["since"] as? String, let sourceDate = parseDate(since), sourceDate <= issued,
        let sender = source["from"] as? String, !sender.isEmpty, clean(sender, Int.max) == sender,
        let lastId = root["last_message_id"] as? String, let lastAt = root["last_read_at"] as? Double,
        lastAt.isFinite, lastAt.rounded() == lastAt, lastAt >= (sourceDate.timeIntervalSince1970 * 1000).rounded(), lastAt <= (issued.timeIntervalSince1970 * 1000).rounded(),
        rootId.range(of: "^[0-9A-HJKMNP-TV-Z]{26}$", options: .regularExpression) != nil,
        lastId.range(of: "^[0-9A-HJKMNP-TV-Z]{26}$", options: .regularExpression) != nil,
        digest.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil, seen.insert(rootId).inserted
      else { throw Refusal(reason: "invalid session clearance root") }
      let raw = root["raw_at"] as? Double, derived = root["derived_at"] as? Double, first = root["first_raw_at"] as? Double
      guard (raw != nil || derived != nil), (raw == nil) == (first == nil),
        ["raw_at", "derived_at", "first_raw_at"].allSatisfy({ root[$0] is NSNull || root[$0] is NSNumber }),
        [raw, derived, first].compactMap({ $0 }).allSatisfy({ $0.isFinite && $0.rounded() == $0 && $0 >= (sourceDate.timeIntervalSince1970 * 1000).rounded() && $0 <= lastAt }),
        first == nil || first! <= raw! else { throw Refusal(reason: "invalid session clearance disclosure time") }
      descriptions.append("\(rootId) sha256 \(digest) since \(since)")
    }
    // shortcut: larger snapshots need a dedicated review UI; the existing 900-character refusal stays in force.
    return "\(effect == "clear" ? "Clear" : "Attest") ALL \(roots.count) current exposure roots for \(cli) session \(session) on \(host), project \(project), owner \(owner), generation \(generation). Roots: \(descriptions.joined(separator: "; ")). Expires \(o["exp"] as! String) (at most 1 hour). Reason: \(reason). Session-wide across its tasks; this snapshot only, never future exposures. No action class is granted; history is retained."
  }
  if type == "identity-takeover" {
    guard o["v"] as? Int == 1, let previous = o["previous"] as? [String: Any],
      let name = o["name"] as? String, let host = o["host"] as? String, let hostKey = o["host_fp"] as? String,
      let oldCli = previous["cli"] as? String, let oldSession = previous["session_id"] as? String,
      let oldKey = previous["key_fp"] as? String, let generation = previous["generation"] as? String,
      let pid = previous["pid"] as? Int, let birth = previous["start"] as? String,
      let cli = o["claimant_cli"] as? String, let session = o["claimant_session"] as? String, let leaseSession = o["claimant_lease_session"] as? String,
      let key = o["claimant_key"] as? String, let binding = o["claimant_hash"] as? String,
      let expiry = o["expires_at"] as? Double else { throw Refusal(reason: "incomplete identity takeover") }
    let values = [name, host, hostKey, oldCli, oldSession, oldKey, generation, birth, cli, session, leaseSession, key, binding]
    guard values.allSatisfy({ !$0.isEmpty && clean($0, Int.max) == $0 }) else { throw Refusal(reason: "identity takeover contains ambiguous display text") }
    let date = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: expiry / 1000))
    return "Take over \(name)@\(host) (host key \(hostKey)) from \(oldCli) session \(oldSession) (key \(oldKey), generation \(generation), PID \(pid), birth \(birth)) to \(cli) session \(session) (lease session \(leaseSession), key \(key), binding \(binding)). The previous session loses access; mail is preserved. Approval expires \(date)."
  }
  if type == "policy" {
    let level = (o["level"] as? String ?? "custom").uppercased()
    let to = o["to"] as? [String: Any] ?? [:], from = o["from"] as? [String: Any] ?? [:]
    var fromText = list(from["hosts"], "any host")
    if let principals = from["principals"], !strs(principals).isEmpty { fromText += " (people: \(list(principals)))" }
    let fromAgents = strs(from["agents"])
    if !fromAgents.isEmpty && fromAgents != ["*"] { fromText = "\(list(from["agents"])) on \(fromText)" }
    let lifetime: String
    if o["exp"] is NSNull {
      guard parseDate(o["iat"] as? String) != nil else { throw Refusal(reason: "missing iat") }
      lifetime = "with no expiry"
    } else { lifetime = "for \(try duration(o))" }
    var text = "Allow \(clean(level, 20)) (\(list(o["classes"], "no classes"))) for \(list(to["agents"])) on \(list(to["hosts"])) from \(fromText) \(lifetime)"
    if !strs(o["projects"]).isEmpty { text += " in \(list(o["projects"]))" }
    let yolo = level == "YOLO" || strs(o["classes"]).contains("permissions")
    if yolo {
      text = "!!! YOLO MODE !!! Agents will approve their own permission prompts and may push, deploy, delete and spend without asking you.\n" + text
    }
    return text
  }
  if type == "revocation" {
    if o["all"] as? Bool == true || o["revokes"] as? String == "all" { return "Revoke ALL policies (kill switch)" }
    var ids: [String] = []
    for k in ["revokes", "ids", "policy_ids", "policy_id", "policy", "grant_ids", "grant_id", "grant", "target"] { ids += strs(o[k]) }
    guard !ids.isEmpty else { throw Refusal(reason: "revocation names nothing to revoke") }
    let what = o["kind"] as? String == "grant" || o.keys.contains { $0.hasPrefix("grant") } ? "grant" : o["kind"] as? String == "session-clearance" ? "session clearance" : "policy"
    return "Revoke \(what) \(list(ids))"
  }
  if type == "device" {
    guard let host = str(o["host"]) else { throw Refusal(reason: "device record without host") }
    return "Approve device \(host) (host key \(fingerprint(b64: o["host_pub"] as? String))) as one of your machines"
  }
  if type == "member" {
    guard let role = str(o["role"]) else { throw Refusal(reason: "member record without role") }
    let label = str(o["label"]) ?? str(o["name"]) ?? "someone"
    let key = o["owner_pub"] as? String ?? o["pub"] as? String ?? o["principal_pub"] as? String
    return "Add \(role) \(label) (owner key \(fingerprint(b64: key))) to your AgentMBX"
  }
  if type == "lead" { // src/project-ledger.ts makeLead (T208)
    guard o["v"] as? Int == 1, let agent = o["agent"] as? String, let host = o["host"] as? String, let project = o["project"] as? String,
      o["owner_fp"] is String else { throw Refusal(reason: "incomplete lead record") }
    guard [agent, host, project].allSatisfy({ !$0.isEmpty && clean($0, Int.max) == $0 }) else { throw Refusal(reason: "lead record contains ambiguous display text") }
    return "Make \(agent)@\(host) the lead of project \(project) for \(try duration(o)): it can read every message of that project and forward them"
  }
  if type == "lead-revoke" { // src/project-ledger.ts makeLeadRevocation (T208)
    guard o["v"] as? Int == 1, let target = o["target"] as? String, !target.isEmpty, clean(target, Int.max) == target else { throw Refusal(reason: "incomplete lead revocation") }
    return "Revoke project lead record \(target)"
  }
  if type == "identity-forward" { // src/identity-cleanup.ts buildForward (T209)
    guard o["v"] as? Int == 1, let from = o["from"] as? String, let to = o["to"] as? String, let host = o["host"] as? String,
      let hostKey = o["host_fp"] as? String, let unread = o["unread"] as? Int, let expiry = o["expires_at"] as? Double
      else { throw Refusal(reason: "incomplete identity forward") }
    guard [from, to, host, hostKey].allSatisfy({ !$0.isEmpty && clean($0, Int.max) == $0 }) else { throw Refusal(reason: "identity forward contains ambiguous display text") }
    let date = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: expiry / 1000))
    return "Forward \(unread) unread message(s) from \(from)@\(host) to \(to)@\(host) (host key \(hostKey)); \(from) routes to \(to) from now on. Approval expires \(date)."
  }
  if type == "lead-mode" { // src/lead-seat.ts makeLeadMode, leadModeSummary (T594-T596)
    let base: Set<String> = ["v", "type", "id", "mode", "scope", "gen", "iat", "owner_fp"], keys = Set(o.keys)
    guard keys.isSuperset(of: base), keys.subtracting(base).isSubset(of: ["order", "ladder"]), int(o["v"]) == 1,
      let id = o["id"] as? String, (10...40).contains(id.count), let mode = o["mode"] as? String, ["strict", "balanced", "yolo", "inherit"].contains(mode),
      let scope = o["scope"] as? String, (1...1024).contains(scope.count), let gen = int(o["gen"]), gen >= 1,
      parseDate(o["iat"] as? String) != nil, let owner = o["owner_fp"] as? String, (4...64).contains(owner.count)
    else { throw Refusal(reason: "incomplete lead mode record") }
    guard [id, scope, owner].allSatisfy({ clean($0, Int.max) == $0 }) else { throw Refusal(reason: "lead mode record contains ambiguous display text") }
    let global = scope == "*"
    if mode == "inherit" && (global || keys.count != base.count) { throw Refusal(reason: "only a project lead mode can inherit, and an inherit record carries no order or escalation list") }
    var note = ""
    if keys.contains("order") {
      guard let order = o["order"] as? [String], (1...16).contains(order.count),
        order.allSatisfy({ $0.range(of: "^(role:)?[a-z0-9][a-z0-9._-]{0,39}$", options: .regularExpression) != nil })
      else { throw Refusal(reason: "invalid lead succession order") }
      note += " Succession prefers \(order.joined(separator: ", ")), in that order."
    }
    if keys.contains("ladder") {
      guard let l = o["ladder"] as? [String: Any], Set(l.keys) == Set(["notice_s", "reassign_s", "owner_s"]),
        let notice = int(l["notice_s"]), let reassign = int(l["reassign_s"]), let ownerS = int(l["owner_s"]),
        [notice, reassign, ownerS].allSatisfy({ (60...7 * 86_400).contains($0) }), notice < reassign, reassign < ownerS
      else { throw Refusal(reason: "invalid lead escalation list") }
      note += " Escalation: notice at \(notice) s, reassign at \(reassign) s, owner at \(ownerS) s."
    }
    let text = global ? "Set the AgentMBX lead autonomy mode to \(mode) for every project without its own setting (generation \(gen))."
      : mode == "inherit" ? "Remove the lead autonomy override of project \(scope); it inherits the global mode again (generation \(gen))."
      : "Set the lead autonomy mode of project \(scope) to \(mode) (generation \(gen))."
    let warn = mode == "yolo" ? "!!! YOLO LEAD MODE !!! Project leads will be appointed, replaced and given mail without asking you; you only see the audit.\n" : ""
    return warn + text + note
  }
  if type == "project-cutover" { // src/project-inbox.ts planCutover, cutoverSummary (T595-T597, T901)
    guard Set(o.keys) == Set(["v", "type", "id", "project", "key", "op", "source", "dest", "control", "guards", "preview", "iat", "exp"]), int(o["v"]) == 1,
      let id = o["id"] as? String, (10...40).contains(id.count), let project = o["project"] as? String, (1...1024).contains(project.count),
      let key = o["key"] as? String, (1...1024).contains(key.count),
      let op = o["op"] as? String, ["keep", "transfer", "forward-retire", "close", "reopen", "member-add", "member-remove"].contains(op),
      let source = o["source"] as? String, (1...200).contains(source.count),
      let control = o["control"] as? String, ["inbox.disposition", "project.membership"].contains(control),
      let g = o["guards"] as? [String: Any], let epoch = int(g["epoch"]), epoch >= 0, let modeGen = int(g["mode_gen"]), modeGen >= 0,
      let pv = o["preview"] as? [String: Any], let pending = int(pv["pending"]), pending >= 0, let settled = int(pv["settled"]), settled >= 0,
      let issued = parseDate(o["iat"] as? String), let exp = o["exp"] as? String, let expires = parseDate(exp),
      expires > issued, expires.timeIntervalSince(issued) <= 15 * 60
    else { throw Refusal(reason: "incomplete project cutover plan") }
    // T1117: checked before the cast, which would turn a present non-string into "no destination".
    guard o["dest"] is String || o["dest"] is NSNull else { throw Refusal(reason: "incomplete project cutover plan") }
    let dest = o["dest"] as? String
    let moves = op == "transfer" || op == "forward-retire"
    guard moves == (dest != nil) else { throw Refusal(reason: "project cutover destination does not match its operation") }
    if let d = dest { guard (1...200).contains(d.count) else { throw Refusal(reason: "incomplete project cutover plan") } }
    guard ([id, project, key, source, exp] + (dest.map { [$0] } ?? [])).allSatisfy({ clean($0, Int.max) == $0 })
    else { throw Refusal(reason: "project cutover plan contains ambiguous display text") }
    let d = dest ?? ""
    let what = op == "keep" ? "keep \(source)'s inbox with \(source) (nothing moves)"
      : op == "transfer" ? "move \(pending) unread message(s) of \(source) to \(d); \(source) stays a mailbox"
      : op == "forward-retire" ? "move \(pending) unread message(s) of \(source) to \(d), route \(source) to \(d) and retire \(source)"
      : op == "close" ? "close \(source) to new mail (its \(pending + settled) accepted message(s) stay)"
      : op == "reopen" ? "reopen \(source) to new mail" : op == "member-add" ? "add \(source) as a member" : "remove \(source) from the members"
    return "Project \(project): \(what). Lead seat epoch \(epoch), mode generation \(modeGen). Plan \(id), expires \(exp)."
  }
  if type == "lead-grants" { // src/lead-grants.ts makeLeadGrants, leadGrantsSummary (T597)
    guard Set(o.keys) == Set(["v", "type", "id", "lead", "classes", "agents", "iat", "exp", "owner_fp"]), int(o["v"]) == 1,
      let id = o["id"] as? String, (10...40).contains(id.count), let lead = o["lead"] as? String, (10...40).contains(lead.count),
      let owner = o["owner_fp"] as? String, (4...64).contains(owner.count),
      let classes = o["classes"] as? [String], (1...8).contains(classes.count),
      let agents = o["agents"] as? [String], (1...50).contains(agents.count),
      let issued = parseDate(o["iat"] as? String), let exp = o["exp"] as? String, let expires = parseDate(exp),
      expires > issued, expires.timeIntervalSince(issued) <= 720 * 3600
    else { throw Refusal(reason: "incomplete lead grants") }
    guard [id, lead, owner].allSatisfy({ clean($0, Int.max) == $0 }) else { throw Refusal(reason: "lead grants contain ambiguous display text") }
    let acts: [String: String] = ["outward-reversible": "push a non-default branch and open a draft PR", "read": "inspect, verify and test", "edit": "make reversible changes inside the project"]
    guard classes.allSatisfy({ acts[$0] != nil }), Set(classes).count == classes.count else { throw Refusal(reason: "lead grants delegate only read, edit and outward-reversible, each once") }
    guard Set(agents).count == agents.count, agents == ["*"] || agents.allSatisfy({ $0.range(of: "^[a-z0-9][a-z0-9-]{1,39}$", options: .regularExpression) != nil })
    else { throw Refusal(reason: "lead grants name \"*\" alone or mailbox names, each once") }
    let who = agents == ["*"] ? "ANY persona that is a member of the lead's project (a session becomes a member by registering itself with mbx_identity)"
      : "\(agents.joined(separator: ", ")), as members of the lead's project"
    let how = classes == ["outward-reversible"] ? "with automatic approval" : "on that lead's requests"
    return "Let \(who) \(classes.map { acts[$0]! }.joined(separator: " and ")) \(how), while the lead of lead record \(lead) is live and not tainted by outside content, until \(exp). It ends with that record or with a policy kill switch."
  }
  if type != nil { throw Refusal(reason: "unknown record type \(clean(type!, 40))") }
  // owner grant (src/envelope.ts Grant without sig)
  if o["v"] as? Int == 2, let sub = o["sub"] as? String, sub.hasPrefix("session:"), let agent = str(o["agent"]), let host = str(o["host"]) {
    return "Grant OWNER authority (\(list(o["caps"], "no caps"))) to \(agent)@\(host), session \(fingerprint(b64: String(sub.dropFirst(8)))), for \(try duration(o))"
  }
  // owner-signed message envelope (src/envelope.ts ownerPayload)
  if o["v"] as? Int == 3, let a = o["authority"] as? [String: Any], a["owner_fp"] is String, o["subject"] is String {
    let kind = o["kind"] as? String ?? "message"
    return "Send as owner to \(list(o["to"])): \(clean(o["subject"] as! String, 120))\(kind == "message" ? "" : " (\(clean(kind, 20)))")"
  }
  throw Refusal(reason: "unrecognized payload")
}

// ---- LocalAuthentication ----------------------------------------------------------------------------------------
final class Outcome: @unchecked Sendable { var ok = false; var error: Error? }

/** Can a prompt appear in front of a person right now? Over SSH (or with no login window session) the caller's security
 *  session has no graphic access, and a prompt would either fail or pop up on an unattended console, so fail fast. */
func requirePromptable() -> LAContext {
  var sid = SecuritySessionId(), attrs = SessionAttributeBits()
  if SessionGetInfo(callerSecuritySession, &sid, &attrs) == errSessionSuccess, !attrs.contains(.sessionHasGraphicAccess) {
    die("no GUI session here (SSH or a background session), so the Touch ID / password prompt can't be shown. Run this at the Mac, or use the passphrase backend (agentmbx owner init --backend file)", .noGUI)
  }
  let ctx = LAContext()
  var err: NSError?
  // .deviceOwnerAuthentication = Touch ID when available, else the account password (Mac minis, VMs)
  guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
    die("no Touch ID or password authentication available: \(err?.localizedDescription ?? "unknown")", .noGUI)
  }
  return ctx
}

func approve(_ reason: String) {
  let ctx = requirePromptable()
  let sem = DispatchSemaphore(value: 0), out = Outcome()
  ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, e in out.ok = ok; out.error = e; sem.signal() }
  sem.wait()
  guard out.ok else { die("not approved (\(out.error?.localizedDescription ?? "cancelled"))", .cancelled) }
}

// ---- Keychain ---------------------------------------------------------------------------------------------------
func baseQuery() -> [String: Any] {
  [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
}

func keychainError(_ st: OSStatus) -> String { (SecCopyErrorMessageString(st, nil) as String?) ?? "OSStatus \(st)" }

/** A Keychain failure. Denying the Keychain's "allow access" dialog is the human saying no, so it exits like a cancel. */
func keychainDie(_ st: OSStatus) -> Never {
  if st == errSecUserCanceled || st == errSecAuthFailed {
    die("Keychain access was denied (\(keychainError(st))). After updating an ad-hoc signed AgentMBX.app, choose Always Allow for agentmbx-auth", .cancelled)
  }
  if st == errSecInteractionNotAllowed { die("the login Keychain is locked and can't be unlocked from this session (SSH?)", .noGUI) }
  die("Keychain: \(keychainError(st))", .keychain)
}

/** T1134: read an item's secret with user interaction off, so macOS fails the read instead of opening a dialog. nil: no such
 *  item. Anything else that is not a clean read stops the command: unreadable is never reported as absent. */
func quietRead(_ q: [String: Any]) -> Data? {
  let (st, data) = quietStatus(q)
  if st == errSecItemNotFound { return nil }
  guard st == errSecSuccess, let data else {
    die("macOS would ask before agentmbx-auth reads the owner key items (a new helper build, or a locked login Keychain): \(keychainError(st)). At the Mac, run: agentmbx owner trust", .noGUI)
  }
  return data
}
func quietStatus(_ q: [String: Any]) -> (OSStatus, Data?) {
  var query = q
  query[kSecReturnData as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  query[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
  SecKeychainSetUserInteractionAllowed(false)
  defer { SecKeychainSetUserInteractionAllowed(true) }
  var out: CFTypeRef?
  let st = SecItemCopyMatching(query as CFDictionary, &out)
  return (st, out as? Data)
}

/** The owner public key from the item's attributes (no secret access, no prompt). */
func storedPublicKey() -> Data? {
  var q = baseQuery()
  q[kSecReturnAttributes as String] = true
  q[kSecMatchLimit as String] = kSecMatchLimitOne
  var out: CFTypeRef?
  let st = SecItemCopyMatching(q as CFDictionary, &out)
  if st == errSecItemNotFound { return nil }
  guard st == errSecSuccess, let attrs = out as? [String: Any] else { keychainDie(st) }
  guard let pub = attrs[kSecAttrGeneric as String] as? Data, pub.count == 32 else { die("Keychain item \(service) has no public key attribute", .keychain) }
  return pub
}

/** mayAsk: only for the commands a person runs to grant something (session-start, autonomy-start). `sign` never asks here. */
func privateKey(mayAsk: Bool = false) -> Curve25519.Signing.PrivateKey {
  if mayAsk {
    let st = askAlwaysAllow(baseQuery())
    guard st == errSecSuccess || st == errSecItemNotFound else { keychainDie(st) }
  }
  guard let raw = quietRead(baseQuery()) else { die("no owner key in the Keychain", .noKey) }
  guard let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw) else { die("Keychain item \(service) is not an Ed25519 key", .keychain) }
  return key
}

// ---- Keychain access list (T903) --------------------------------------------------------------------------------
// The login Keychain trusts the application that created an item. An item created by an earlier, differently signed
// helper does not trust this one, so macOS shows "agentmbx-auth wants to access key" on every read, and "Allow" covers
// that one read. trust() rewrites the item's access list in place (the item and its key bytes are never deleted or
// copied) to trust this helper's designated requirement, which every release signed with the same certificate meets.
func itemRef(_ q: [String: Any]) -> SecKeychainItem? {
  var query = q
  query[kSecReturnRef as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  var out: CFTypeRef?
  guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let ref = out else { return nil }
  return (ref as! SecKeychainItem)
}

/** Can this helper read the item without a dialog? Reads with user interaction disabled: macOS then fails the read with
 *  errSecInteractionNotAllowed instead of asking. nil when the item is missing. The bytes read are discarded. */
func trustsSelf(_ q: [String: Any]) -> Bool? {
  let (st, _) = quietStatus(q)
  if st == errSecItemNotFound { return nil }
  return st == errSecSuccess
}

/** T908: read the item once with the macOS dialog allowed. Its "Always Allow" adds this exact build to the item's access
 *  list and partition list; nothing else does that without the keychain password. (Rewriting only the access list, as
 *  T903 did, leaves the partition list, so the dialogs continued.) The bytes read are discarded. */
func askAlwaysAllow(_ q: [String: Any]) -> OSStatus {
  var query = q
  query[kSecReturnData as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  var out: CFTypeRef?
  let st = SecItemCopyMatching(query as CFDictionary, &out)
  out = nil
  return st
}

// ---- owner session (T760) ---------------------------------------------------------------------------------------
/** Routine requests may sign under a live owner session; anything not listed here always prompts. */
func isRoutine(_ o: [String: Any]) -> Bool {
  switch o["type"] as? String {
  case "identity-forward", "lead", "lead-revoke", "session-clearance": return true
  case "policy":
    let level = (o["level"] as? String ?? "").lowercased(), classes = strs(o["classes"])
    return level != "yolo" && !classes.isEmpty && classes.allSatisfy { ["read", "edit"].contains($0) }
  default: return false
  }
}

func sessionQuery() -> [String: Any] {
  [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: sessionService, kSecAttrAccount as String: account]
}
func sessionMessage(_ pub: Data, _ exp: Int) -> Data { "agentmbx-owner-session/v1:\(pub.base64EncodedString()):\(exp)".data(using: .utf8)! }

/** The live session's expiry for this owner key, or nil: missing, malformed, unsigned or expired is no session. */
func liveSession(_ pub: Data) -> Int? {
  guard let raw = quietRead(sessionQuery()),
    let o = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
    let exp = o["exp"] as? Int, let sigB64 = o["sig"] as? String, let sig = Data(base64Encoded: sigB64),
    let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pub),
    key.isValidSignature(sig, for: sessionMessage(pub, exp)),
    Double(exp) > Date().timeIntervalSince1970, Double(exp) <= Date().timeIntervalSince1970 + sessionSeconds + 60 else { return nil }
  return exp
}

/** Start (or extend) the session after an approval. Best effort: a failure leaves the next request prompting, never wider. */
func startSession(_ key: Curve25519.Signing.PrivateKey) -> Int? {
  let pub = key.publicKey.rawRepresentation, exp = Int(Date().timeIntervalSince1970 + sessionSeconds)
  guard let sig = try? key.signature(for: sessionMessage(pub, exp)),
    let data = try? JSONSerialization.data(withJSONObject: ["v": 1, "exp": exp, "sig": sig.base64EncodedString()]) else { return nil }
  SecItemDelete(sessionQuery() as CFDictionary)
  var add = sessionQuery()
  add[kSecValueData as String] = data
  add[kSecAttrLabel as String] = "AgentMBX owner session"
  add[kSecAttrComment as String] = "Routine AgentMBX owner requests sign without a prompt until this expires. Delete it to end the session."
  return SecItemAdd(add as CFDictionary, nil) == errSecSuccess ? exp : nil
}

// ---- owner autonomy (T831) --------------------------------------------------------------------------------------
func autonomyQuery() -> [String: Any] {
  [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: autonomyService, kSecAttrAccount as String: account]
}
func autonomyMessage(_ pub: Data) -> Data { "agentmbx-owner-autonomy/v1:\(pub.base64EncodedString())".data(using: .utf8)! }

/** True only for an autonomy record signed by this owner key: missing or unsigned is off. */
func autonomyOn(_ pub: Data) -> Bool {
  guard let raw = quietRead(autonomyQuery()),
    let o = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
    let sigB64 = o["sig"] as? String, let sig = Data(base64Encoded: sigB64),
    let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pub) else { return false }
  return key.isValidSignature(sig, for: autonomyMessage(pub))
}

func isoSeconds(_ t: Int) -> String { ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: Double(t))) }

// ---- commands ---------------------------------------------------------------------------------------------------
let argv = Array(CommandLine.arguments.dropFirst())
let cmd = argv.first ?? ""
func fileArg() -> String {
  guard argv.count == 2 else { die("usage: agentmbx-auth \(cmd) <file>", .usage) }
  return argv[1]
}

switch cmd {
case "pubkey":
  guard argv.count == 1 else { die("usage: agentmbx-auth pubkey", .usage) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  print(pub.base64EncodedString())

case "init":
  guard argv.count == 1 else { die("usage: agentmbx-auth init", .usage) }
  if storedPublicKey() != nil { die("an owner key already exists in the Keychain (agentmbx-auth pubkey shows it)", .exists) }
  approve("create your AgentMBX owner key")
  let key = Curve25519.Signing.PrivateKey()
  let pub = key.publicKey.rawRepresentation
  var add = baseQuery()
  add[kSecValueData as String] = key.rawRepresentation
  add[kSecAttrGeneric as String] = pub
  add[kSecAttrLabel as String] = "AgentMBX owner key"
  add[kSecAttrDescription as String] = "AgentMBX owner key"
  add[kSecAttrComment as String] = "AgentMBX owner public key \(pub.base64EncodedString()) (fingerprint \(fingerprint(pub))). Only agentmbx-auth should read this item."
  let st = SecItemAdd(add as CFDictionary, nil)
  if st == errSecDuplicateItem { die("an owner key already exists in the Keychain", .exists) }
  guard st == errSecSuccess else { keychainDie(st) }
  print(pub.base64EncodedString())

case "check":
  // can a prompt be shown in this session? No prompt, no Keychain access. Exit 0, or 9 with the reason.
  guard argv.count == 1 else { die("usage: agentmbx-auth check", .usage) }
  _ = requirePromptable()
  print("ok")

case "summary":
  let (_, obj) = loadPayload(fileArg())
  do { print(try summarize(obj)) } catch let r as Refusal { die("refused: \(r.reason)", .refused) }

case "sign", "sign-quiet":
  // Nobody may be at this Mac: the caller has the owner's answer from elsewhere, so a prompt must never open.
  let quiet = cmd == "sign-quiet"
  let (data, obj) = loadPayload(fileArg())
  let text: String
  do { text = try summarize(obj) } catch let r as Refusal { die("refused: \(r.reason)", .refused) } catch { die("refused: \(error)", .refused) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  if let claimed = claimedOwner(obj), claimed != fingerprint(pub) {
    die("refused: the payload names owner key \(clean(claimed, 40)), but this Keychain holds \(fingerprint(pub))", .wrongKey)
  }
  let routine = isRoutine(obj)
  if autonomyOn(pub) {
    FileHandle.standardError.write("agentmbx-auth: signed under owner autonomy (no prompt)\n".data(using: .utf8)!)
  } else if routine, let exp = liveSession(pub) {
    // stderr line the CLI audits; stdout stays the bare signature
    FileHandle.standardError.write("agentmbx-auth: signed under the owner session (until \(isoSeconds(exp)))\n".data(using: .utf8)!)
  } else if quiet {
    die("owner autonomy is off, so signing would open a prompt at this Mac; nothing was signed", .noGUI)
  } else {
    approve(routine ? "\(text)\n\nThis also unlocks routine AgentMBX owner requests for 8 hours." : text)
  }
  let key = privateKey()
  guard key.publicKey.rawRepresentation == pub else { die("Keychain item \(service) is inconsistent (public key mismatch)", .keychain) }
  guard let sig = try? key.signature(for: data) else { die("signing failed", .error) }
  if routine, !quiet, !autonomyOn(pub), liveSession(pub) == nil, let exp = startSession(key) {
    FileHandle.standardError.write("agentmbx-auth: owner session started (until \(isoSeconds(exp)))\n".data(using: .utf8)!)
  }
  print(sig.base64EncodedString())

case "routine":
  // would `sign` accept this payload under a live owner session? No prompt, no Keychain access (tests, previews)
  let (_, obj) = loadPayload(fileArg())
  print(isRoutine(obj) ? "routine" : "prompt")

case "session-start":
  guard argv.count == 1 else { die("usage: agentmbx-auth session-start", .usage) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  approve("unlock routine AgentMBX owner requests (forward, project lead, read/edit policy, clearance) for 8 hours on this Mac")
  let key = privateKey(mayAsk: true)
  guard key.publicKey.rawRepresentation == pub else { die("Keychain item \(service) is inconsistent (public key mismatch)", .keychain) }
  guard let exp = startSession(key) else { die("could not store the owner session", .keychain) }
  print(exp)

case "session-end":
  guard argv.count == 1 else { die("usage: agentmbx-auth session-end", .usage) }
  let st = SecItemDelete(sessionQuery() as CFDictionary)
  guard st == errSecSuccess || st == errSecItemNotFound else { keychainDie(st) }
  print("ended")

case "session-status":
  guard argv.count == 1 else { die("usage: agentmbx-auth session-status", .usage) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  print(liveSession(pub).map(String.init) ?? "none")

case "autonomy-start":
  guard argv.count == 1 else { die("usage: agentmbx-auth autonomy-start", .usage) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  approve("!!! FULL AUTONOMY !!! Agents on this Mac sign EVERY AgentMBX owner request (YOLO and outward policies, devices, members, revocations, takeovers, lead mode) with no further prompt, until you run: agentmbx owner autonomy off")
  let key = privateKey(mayAsk: true)
  guard key.publicKey.rawRepresentation == pub else { die("Keychain item \(service) is inconsistent (public key mismatch)", .keychain) }
  guard let sig = try? key.signature(for: autonomyMessage(pub)),
    let data = try? JSONSerialization.data(withJSONObject: ["v": 1, "sig": sig.base64EncodedString()]) else { die("signing failed", .error) }
  SecItemDelete(autonomyQuery() as CFDictionary)
  var add = autonomyQuery()
  add[kSecValueData as String] = data
  add[kSecAttrLabel as String] = "AgentMBX owner autonomy"
  add[kSecAttrComment as String] = "Every AgentMBX owner request signs without a prompt while this exists. Delete it (agentmbx owner autonomy off) to end it."
  let st = SecItemAdd(add as CFDictionary, nil)
  guard st == errSecSuccess else { keychainDie(st) }
  print("on")

case "autonomy-end":
  guard argv.count == 1 else { die("usage: agentmbx-auth autonomy-end", .usage) }
  let st = SecItemDelete(autonomyQuery() as CFDictionary)
  guard st == errSecSuccess || st == errSecItemNotFound else { keychainDie(st) }
  print("off")

case "autonomy-status":
  guard argv.count == 1 else { die("usage: agentmbx-auth autonomy-status", .usage) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  print(autonomyOn(pub) ? "on" : "off")

case "trusted":
  guard argv.count == 1 else { die("usage: agentmbx-auth trusted", .usage) }
  guard storedPublicKey() != nil else { die("no owner key in the Keychain", .noKey) }
  // The owner key, plus the session and autonomy records when they exist: each read is its own dialog.
  let all = [baseQuery(), sessionQuery(), autonomyQuery()].compactMap { trustsSelf($0) }
  print(!all.isEmpty && all.allSatisfy { $0 } ? "yes" : "no")

case "trust":
  guard argv.count == 1 else { die("usage: agentmbx-auth trust", .usage) }
  guard storedPublicKey() != nil else { die("no owner key in the Keychain", .noKey) }
  // T908: one dialog per item that still asks; the result is verified with a no-dialog read, never assumed.
  for q in [baseQuery(), sessionQuery(), autonomyQuery()] where trustsSelf(q) == false {
    let st = askAlwaysAllow(q)
    guard st == errSecSuccess || st == errSecUserCanceled || st == errSecAuthFailed else { keychainDie(st) }
  }
  let all = [baseQuery(), sessionQuery(), autonomyQuery()].compactMap { trustsSelf($0) }
  print(!all.isEmpty && all.allSatisfy { $0 } ? "trusted" : "untrusted")

case "delete":
  guard argv.count == 1 else { die("usage: agentmbx-auth delete", .usage) }
  guard let pub = storedPublicKey() else { die("no owner key in the Keychain", .noKey) }
  approve("DELETE your AgentMBX owner key \(fingerprint(pub)). Policies and grants it signed stop being renewable")
  let st = SecItemDelete(baseQuery() as CFDictionary)
  guard st == errSecSuccess else { keychainDie(st) }
  print("deleted owner key \(fingerprint(pub))")

case "selftest":
  guard let data = FileManager.default.contents(atPath: fileArg()) else { die("cannot read \(argv[1])", .error) }
  let key = Curve25519.Signing.PrivateKey()
  guard let sig = try? key.signature(for: data) else { die("signing failed", .error) }
  print("{\"pub\":\"\(key.publicKey.rawRepresentation.base64EncodedString())\",\"sig\":\"\(sig.base64EncodedString())\"}")

default:
  die("usage: agentmbx-auth pubkey | init | sign <file> | sign-quiet <file> | summary <file> | check | delete | session-start | session-end | session-status | autonomy-start | autonomy-end | autonomy-status | trusted | trust", .usage)
}
