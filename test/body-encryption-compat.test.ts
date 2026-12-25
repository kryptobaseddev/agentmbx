// T1057: the node:crypto body seal/open is byte-compatible with the former @noble implementation, both ways.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { encPublicKeyOf, generateEncKeyPair, hchacha20, openBody, sealBody, xchachaOpen, xchachaSeal, type EncBody } from "../src/body-encryption.ts";

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ""), "hex");
const info = (id: string | undefined) => new TextEncoder().encode(`agentmbx-enc-1:${id ?? ""}`);

/** The pre-T1057 implementation, verbatim in substance: @noble x25519 + xchacha20poly1305 under a hand-rolled HKDF-SHA256. */
const reference = {
  hkdf(ikm: Uint8Array, salt: Uint8Array, inf: Uint8Array): Buffer {
    const prk = createHmac("sha256", salt).update(ikm).digest();
    return createHmac("sha256", prk).update(Buffer.concat([inf, Buffer.from([1])])).digest();
  },
  seal(body: string, pub: string, id?: string): EncBody {
    const eph = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(eph);
    const key = this.hkdf(x25519.getSharedSecret(eph, Buffer.from(pub, "base64")), epk, info(id));
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const ct = xchacha20poly1305(key, nonce).encrypt(new TextEncoder().encode(body));
    return { v: 1, alg: "x25519+xchacha20poly1305", epk: Buffer.from(epk).toString("base64"), nonce: Buffer.from(nonce).toString("base64"), body: Buffer.from(ct).toString("base64") };
  },
  open(enc: EncBody, priv: string, id?: string): string {
    const epk = Buffer.from(enc.epk, "base64");
    const key = this.hkdf(x25519.getSharedSecret(Buffer.from(priv, "base64"), epk), epk, info(id));
    return new TextDecoder().decode(xchacha20poly1305(key, Buffer.from(enc.nonce, "base64")).decrypt(Buffer.from(enc.body, "base64")));
  },
};

const fixture = JSON.parse(readFileSync(new URL("./fixtures/body-encryption-noble.json", import.meta.url), "utf8")) as
  { recipient: { publicKey: string; privateKey: string }; vectors: { name: string; envelopeId: string | null; body: string; enc: EncBody }[] };

test("bodies sealed by the @noble implementation (captured fixtures) open with the native code", () => {
  for (const v of fixture.vectors) assert.equal(openBody(v.enc, fixture.recipient.privateKey, v.envelopeId ?? undefined), v.body, v.name);
  const v = fixture.vectors.find((x) => x.envelopeId)!;
  assert.throws(() => openBody(v.enc, fixture.recipient.privateKey, "01OTHERID"), /invalid tag/);
});

test("bodies sealed by the native code open with the @noble implementation, and the reverse", () => {
  const r = generateEncKeyPair();
  assert.equal(Buffer.from(x25519.getPublicKey(Buffer.from(r.privateKey, "base64"))).toString("base64"), r.publicKey, "generated pair is a valid X25519 pair");
  for (const body of ["", "a", "héllo ✉️ 🦀", "x".repeat(1024), "y".repeat(70_001)]) {
    for (const id of ["01T1057ID", undefined]) {
      assert.equal(reference.open(sealBody(body, r.publicKey, id), r.privateKey, id), body);
      assert.equal(openBody(reference.seal(body, r.publicKey, id), r.privateKey, id), body);
    }
  }
});

test("encPublicKeyOf matches x25519.getPublicKey, unclamped private keys included", () => {
  assert.equal(encPublicKeyOf(fixture.recipient.privateKey), fixture.recipient.publicKey);
  for (let i = 0; i < 16; i++) {
    const sk = crypto.getRandomValues(new Uint8Array(32));
    assert.equal(encPublicKeyOf(Buffer.from(sk).toString("base64")), Buffer.from(x25519.getPublicKey(sk)).toString("base64"));
  }
});

test("a low-order recipient key and a short ciphertext are refused", () => {
  assert.throws(() => sealBody("x", Buffer.alloc(32).toString("base64")));
  const enc = sealBody("x", generateEncKeyPair().publicKey);
  assert.throws(() => xchachaOpen(Buffer.alloc(32), Buffer.alloc(24), Buffer.alloc(15)), /invalid tag/);
  assert.throws(() => openBody({ ...enc, body: Buffer.alloc(8).toString("base64") }, generateEncKeyPair().privateKey), /invalid tag/);
});

test("HChaCha20 matches draft-irtf-cfrg-xchacha-03 section 2.2.1", () => {
  const key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  const nonce = hex("000000090000004a0000000031415927");
  assert.equal(hchacha20(key, nonce).toString("hex"), "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc");
});

test("XChaCha20-Poly1305 matches draft-irtf-cfrg-xchacha-03 appendix A.3.1 and @noble", () => {
  const plain = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const aad = hex("50515253c0c1c2c3c4c5c6c7");
  const key = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
  const iv = hex("404142434445464748494a4b4c4d4e4f5051525354555657");
  const expected = hex(`bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e
    c0875924c1c7987947deafd8780acf49`);
  assert.equal(xchachaSeal(key, iv, plain, aad).toString("hex"), expected.toString("hex"));
  assert.equal(Buffer.from(xchacha20poly1305(key, iv, aad).encrypt(plain)).toString("hex"), expected.toString("hex"));
  assert.equal(xchachaOpen(key, iv, expected, aad).toString(), plain.toString());
  for (const len of [0, 1, 63, 64, 65, 1024, 4097]) {
    const k = crypto.getRandomValues(new Uint8Array(32)), n = crypto.getRandomValues(new Uint8Array(24)), p = crypto.getRandomValues(new Uint8Array(len));
    assert.equal(xchachaSeal(k, n, p).toString("hex"), Buffer.from(xchacha20poly1305(k, n).encrypt(p)).toString("hex"), `len ${len}`);
  }
});
