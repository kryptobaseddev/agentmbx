// T1180: mail that asks for nothing closes itself when it is read (unanswered.ts), so a request hidden in such a mail is lost.
// The sender is told; the mail is sent all the same. A plain text rule for English and German: no model, no state.

/** What quotes somebody else or is code is not the sender's own request. */
const own = (body: string): string => body.replace(/\r/g, "").replace(/’/g, "'")
  .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1.*$|$(?![\s\S]))/gm, "\n")
  .replace(/^[ \t]*>.*$/gm, "\n")
  .replace(/`[^`\n]*`/g, "CODE")
  .replace(/https?:\/\/\S+/g, "URL")
  .replace(/"[^"\n]{0,500}"|“[^”\n]{0,500}”|„[^“”\n]{0,500}[“”]|«[^»\n]{0,500}»/g, "QUOTE");

/** A question to the reader, as opposed to one the text only talks about. */
const TO_READER = /\b(?:you|your|yours|(?:may|shall|should|can|could) (?:i|we)|ok(?:ay)?|approved?|agreed?|objections?|du|dir|dich|dein\w*|ihr|euch|euer|eure\w*|(?:darf|soll|kann) ich|(?:dürfen|sollen|können) wir|einverstanden|freigabe)\b/i;
/** A request that needs no question mark. */
const ASKS = [
  /\b(?:please|pls|kindly)\s+(?:(?!(?:the|this|that|my|your|an?)\b)\w+\s+){0,2}?(?:approve|confirm|decide|answer|reply|respond|advise|choose|pick|(?:tell me|let me know)(?! if)|sign off|say (?:yes|no|whether|which|if))\b/i,
  /\b(?:i|we)(?:'ll| will)?(?: still| also)? (?:need|want|require|await)\s+(?:your|an?|the lead's)\s+(?:\w+\s+){0,2}?(?:approval|decision|answer|reply|ok|okay|go-ahead|confirmation|sign-off|verdict)\b/i,
  /\b(?:waiting (?:for|on)|pending|awaiting) your (?:\w+ ){0,2}?(?:approval|decision|answer|reply|ok|okay|go|go-ahead|confirmation|sign-off|verdict|call)\b/i,
  /\b(?:let me know|tell me) (?:whether|which|what|how|when|where|who|if (?:you agree|you approve|that is ok(?:ay)?))\b/i,
  /\bbitte\s+(?:\S+\s+){0,6}?(?:freigeben|freigabe|bestätigen|bestätige|bestätigt|entscheiden|entscheide|entscheidet|antworten|antworte|antwortet|bescheid|zustimmen|genehmigen)(?![\wäöüß])/i,
  /\b(?:brauche|benötige|brauchen|benötigen|warte auf|warten auf)\s+(?:noch\s+)?(?:deine?|eure?|ihre?|eine)n?\s+(?:\S+\s+)?(?:freigabe|entscheidung|antwort|zustimmung|bestätigung|genehmigung|ok)\b/i,
  /\b(?:sag|sagt|gib|gebt) (?:mir|uns) (?:bitte )?(?:bescheid|ob|welche\w*|was|wann|wie)\b/i,
];

/** "If you would rather split it, tell me which" and "tell me if you want it" are offers: silence is an answer. */
const OFFER = /^\W*(?:if|when|once|should you|falls|wenn|sobald)\b/i;

/** A question the text answers itself, and one it only repeats. */
const ANSWER = /^\W*(?:yes|no|nope|answer|because|ja|nein|doch|antwort|weil)\b/i;
const RETOLD = /\b(?:you(?:'ve| have)? asked|your (?:\w+ )?questions?|du (?:hast ge)?fragst|du hast gefragt|deine frage)\b/i;

/** The first sentence of `body` that asks its reader for an approval, a decision or an answer, or null. */
export function asksReader(body: string): string | null {
  for (const block of own(body).split(/\n\s*\n|\n(?=\s*(?:[-*#|]|\d+[.)])\s)/)) {
    const sentences = block.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/);
    for (const [i, s] of sentences.entries()) {
      if (!OFFER.test(s) && ASKS.some((r) => r.test(s))) return s;
      if (/\?["')*_]*$/.test(s) && TO_READER.test(s) && !RETOLD.test(s) && !ANSWER.test(sentences[i + 1] ?? "")) return s;
    }
  }
  return null;
}

/** What the sender hears when `e` asks for something and will close itself when it is read; null when it is marked or asks for nothing. */
export function hiddenRequestHint(e: { kind: string; needs_reply: boolean; body: string }): string | null {
  if (e.needs_reply || !["message", "reply", "status"].includes(e.kind)) return null;
  const asks = asksReader(e.body);
  if (!asks) return null;
  const text = [...asks], change = e.kind === "status" ? "kind: request" : "needs_reply: true";
  return `this asks the reader for something ("${text.slice(0, 80).join("")}${text.length > 80 ? "…" : ""}") but is not marked, so it closes itself when it is read. If you need the answer, follow up in this thread with ${change}, and set that next time`;
}
