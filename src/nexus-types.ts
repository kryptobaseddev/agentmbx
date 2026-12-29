// The two Cleo Nexus shapes the public types mention. They live apart from the approval code, whose types need zod: the published
// .d.ts files may import nothing that is only bundled (test/npm-pack.test.ts).

/** A Cleo Nexus sender: the exact host name and its Ed25519 key (base64, like a paired host's). */
export interface NexusSender { host: string; pubkey: string }

/** What a test replaces in a call to Cleo Nexus. sites: the exact origin and passkey site ID per API address. */
export interface NexusDeps { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number; sites?: Record<string, { origin: string; rpId: string }> }
