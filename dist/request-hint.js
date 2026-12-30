// T1180: mail that asks for nothing closes itself when it is read (unanswered.ts), so a request hidden in such a mail is lost.
// The sender is told; the mail is sent all the same. A plain text rule for English and German: no model, no state.
/** What quotes somebody else or is code is not the sender's own request. */
const own = (body) => body.replace(/\r|\*\*/g, "").replace(/’/g, "'")
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1.*$|$(?![\s\S]))/gm, "\n")
    .replace(/^[ \t]*>.*$/gm, "\n")
    .replace(/`[^`\n]*`/g, "CODE")
    .replace(/https?:\/\/\S+/g, "URL")
    .replace(/"[^"\n]{0,500}"|“[^”\n]{0,500}”|„[^“”\n]{0,500}[“”]|«[^»\n]{0,500}»/g, "QUOTE");
/** A question to the reader, as opposed to one the text only talks about. */
const TO_READER = /\b(?:you|your|yours|(?:may|shall|should|can|could) (?:i|we)|ok(?:ay)?|approved?|agreed?|objections?|du|dir|dich|dein\w*|ihr|euch|euer|eure\w*|(?:darf|soll|kann) ich|(?:dürfen|sollen|können) wir|einverstanden|freigabe)\b/i;
/** What a sender waits for. "We need an answer from the host" is not for the reader. */
const WORD = "(?!(?:no|not|never|any)\\b)\\w+\\s+", NOUN = "(?:approval|decision|answer|reply|ok|okay|go-ahead|confirmation|sign-off|verdict)\\b(?!\\s+(?:from|by)\\s+(?!you\\b))";
/** A request that needs no question mark. */
const ASKS = [
    new RegExp(`\\b(?:i|we)(?:'ll| will)?(?: still| also)? (?:need|want|require|await)\\s+(?:(?:your|an?|the lead's)\\s+)?(?:${WORD}){0,2}?${NOUN}`, "i"),
    new RegExp(`^\\W*(?:requesting|asking for|seeking|awaiting)\\s+(?:(?:your|an?|the)\\s+)?(?:${WORD})?${NOUN}`, "i"),
    new RegExp(`\\b(?:please|pls|kindly)\\s+(?:give|send)\\s+(?:(?:me|us)\\s+)?(?:your|an?|the)\\s+(?:${WORD})?${NOUN}`, "i"),
    new RegExp(`^\\W*${NOUN}\\s+(?:is\\s+)?(?:needed|required|requested)\\b(?!\\s+(?:from|by)\\s+(?!you\\b))`, "i"),
    /\byour (?:\w+ )?(?:approval|decision|answer|reply|ok|okay|go-ahead|confirmation|sign-off|verdict) (?:is|would be) (?:still |now |also )?(?:needed|required|missing|pending|outstanding|wanted)\b/i,
    /\b(?:please|pls|kindly)\s+(?:(?!(?:the|this|that|my|your|an?|not|don|never|no)\b)\w+\s+){0,2}?(?:approve|confirm|decide|answer|reply|respond|advise|choose|pick|(?:tell me|let me know)(?! if)|sign off|say (?:yes|no|whether|which|if))\b/i,
    /(?<!\b(?:not|never|no longer|n't)\s)\b(?:waiting (?:for|on)|pending|awaiting) your (?:\w+ ){0,2}?(?:approval|decision|answer|reply|ok|okay|go|go-ahead|confirmation|sign-off|verdict|call)\b/i,
    /(?:^|[,;:–—-]|\b(?:please|and|or|then|just|to|you))\W{0,3}(?:let me know|tell me) (?:whether|which|what|how|when|where|who|if (?:you agree|you approve|that is ok(?:ay)?))\b/i,
    /\bbitte\s+(?:(?!(?:nicht|nie|kein\w*)\s)\S+\s+){0,6}?(?:freigeben|freigabe|bestätigen|bestätige|bestätigt|entscheiden|entscheide|entscheidet|antworten|antworte|antwortet|bescheid|zustimmen|genehmigen)(?![\wäöüß])/i,
    /\b(?:brauche|benötige|brauchen|benötigen|warte auf|warten auf)\s+(?:noch\s+)?(?:deine?|eure?|ihre?|eine)n?\s+(?:\S+\s+)?(?:freigabe|entscheidung|antwort|zustimmung|bestätigung|genehmigung|ok)\b/i,
    /\b(?:deine|eure|ihre) (?:\S+ )?(?:freigabe|entscheidung|antwort|zustimmung|bestätigung|genehmigung) (?:fehlt|(?:ist|wird) (?:noch )?(?:nötig|gebraucht|benötigt|erforderlich))(?![\wäöüß])/i,
    /\b(?:sag|sagt|gib|gebt) (?:mir|uns) (?:bitte )?(?:bescheid|ob|welche\w*|was|wann|wie)\b/i,
];
/** A paragraph of a reply that turns to another subject: there a plain "please do this" is lost just as easily. */
const OTHER = /^\W*(?:separately|unrelated|another (?:matter|thing|subject|topic)|one more (?:thing|request|point)|on (?:another|a different|a separate) (?:note|subject|matter|topic|thing)|by the way|besides|different (?:matter|subject|topic)|außerdem|übrigens|noch (?:etwas|eine bitte)|andere(?:s)? (?:sache|thema)|etwas anderes)(?![\wäöüß])/i;
const WORK = /(?:^|[,;:–—-]|\b(?:and|then|also|so))\W{0,3}(?:please|pls|bitte)\s+(?!(?:do )?(?:not|note|see|find|ignore|don|sehr|nicht|beachte)\b)\w/i;
/** "If you would rather split it, tell me which" and "tell me if you want it" are offers: silence is an answer. */
const OFFER = /^\W*(?:if|when|once|should you|falls|wenn|sobald)\b/i;
/** A question the text answers itself, and one it only repeats. */
const ANSWER = /^\W*(?:yes|no|nope|answer|because|ja|nein|doch|antwort|weil)\b/i;
const RETOLD = /\b(?:you(?:'ve| have)? asked|your (?:\w+ )?questions?|du (?:hast ge)?fragst|du hast gefragt|deine frage)\b/i;
/** Somebody else's request, told to the reader. */
const REPORTED = /(?<!\b(?:i|we|ich|wir)\s)\b(?:wrote|writes|said|says|asked|schrieb|schreibt|sagte|sagt|fragte)\b[^.:]{0,40}:|\btold (?!you\b)[^.:]{1,40}:/i;
/** The first sentence of `body` that asks its reader for an approval, a decision or an answer, or, in a reply, for work about another subject. */
export function asksReader(body, reply = false) {
    for (const block of own(body).split(/\n\s*\n|\n(?=\s*(?:[-*#|]|\d+[.)])\s)/)) {
        const sentences = block.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/);
        let other = false; // from the sentence that turns to another subject to the end of its paragraph
        for (const [i, s] of sentences.entries()) {
            if (REPORTED.test(s))
                continue;
            other ||= reply && OTHER.test(s);
            if (other && !OFFER.test(s) && WORK.test(s))
                return s;
            if (!OFFER.test(s) && ASKS.some((r) => r.test(s)))
                return s;
            if (/\?["')*_]*$/.test(s) && TO_READER.test(s) && !RETOLD.test(s) && !ANSWER.test(sentences[i + 1] ?? ""))
                return s;
        }
    }
    return null;
}
/** What the sender hears when `e` asks for something and will close itself when it is read; null when it is marked or asks for nothing. */
export function hiddenRequestHint(e) {
    if (e.needs_reply || !["message", "reply", "status"].includes(e.kind))
        return null;
    const asks = asksReader(e.body, e.kind === "reply");
    if (!asks)
        return null;
    const text = [...asks], change = e.kind === "status" ? "kind: request" : "needs_reply: true";
    return `this asks the reader for something ("${text.slice(0, 80).join("")}${text.length > 80 ? "…" : ""}") but is not marked, so it closes itself when it is read. If you need the answer, follow up in this thread with ${change}, and set that next time`;
}
