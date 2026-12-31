import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { generateKeyPair, signData, sha256 } from "../src/crypto.ts";
import { preparedOwnerQuestionBytes, type PortableOwnerQuestionChoice } from "../src/owner-question-choice-wire.ts";
import { questionChoiceHash, questionChoiceChallenge, verifyOwnerQuestionChoice, type TrustedQuestionChoiceContext } from "../src/owner-question-choice.ts";

const now = 1798740000000;
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12,"0")}`;
const key = () => generateKeyPair();
const b64u = (value: string) => Buffer.from(value,"base64").toString("base64url");
const root = key(), foreign = key(), executor = key(), mbxOwner = key();
const passkey = generateKeyPairSync("ec", {namedCurve:"prime256v1"});
const foreignPasskey = generateKeyPairSync("ec", {namedCurve:"prime256v1"});
const credentialId = Buffer.from("synthetic credential").toString("base64url");
const spki = passkey.publicKey.export({format:"der",type:"spki"}).toString("base64url");
const policySite = {origin:"https://cleocode.dev",rpId:"cleocode.dev"};
const signature = (pair: typeof root, body: unknown) => b64u(signData(pair.privateKey,Buffer.from(questionChoiceHash(body),"hex")));
const prepared = {
  id:uid(1), projectId:uid(2), decisionId:"D11342", taskId:"T16023",
  sessionId:"ses_20261231000000_a", sessionGeneration:2, providerId:"claude-code",
  detachedProofHash:"a".repeat(64), question:"Which path should this task use?",
  recommended:"A", recordHash:"b".repeat(64),
  options:[{label:"A",description:"First route"},{label:"B",description:"Second route"}],
  issuedAt:now-2000,expiresAt:now+60_000,
};

function fixture() {
  const linkBody: PortableOwnerQuestionChoice["link"]["body"] = {
    v:1,type:"owner-question-owner-link",permission:"owner-question.choose",id:uid(3),generation:1,
    account_id:uid(4),project_id:prepared.projectId,project_owner_key:b64u(root.publicKey),
    mbx_owner_key:b64u(mbxOwner.publicKey),enrolment_id:uid(5),device_id:uid(6),host:"test-host",
    executor_key:b64u(executor.publicKey),issued_at:now-100_000,expires_at:now+86_400_000,
  };
  const link = {body:linkBody,signature:signature(root,linkBody)};
  const certBody: PortableOwnerQuestionChoice["approver"]["body"] = {
    v:1,type:"owner-question-approver-certificate",permission:"owner-question.choose",
    id:uid(7),link_id:linkBody.id,link_generation:linkBody.generation,account_id:linkBody.account_id,
    project_id:linkBody.project_id,approver_id:uid(8),credential_id:credentialId,public_key_spki:spki,
    issued_at:now-50_000,expires_at:now+86_000_000,
  };
  const approver = {body:certBody,signature:signature(root,certBody)};
  const request: PortableOwnerQuestionChoice["signed_request"]["request"] = {
    v:1,type:"owner-question-choice-request",action:"owner-question.choose",
    link_id:linkBody.id,link_generation:linkBody.generation,link_hash:questionChoiceHash(link),
    account_id:linkBody.account_id,project_id:linkBody.project_id,enrolment_id:linkBody.enrolment_id,
    device_id:linkBody.device_id,executor_key:linkBody.executor_key,host:linkBody.host,
    rp_nonce:randomBytes(32).toString("base64url"),prepared:structuredClone(prepared),prepared_hash:sha256(preparedOwnerQuestionBytes(prepared)),
    issued_at:now-1000,expires_at:prepared.expiresAt,
  };
  const answer: PortableOwnerQuestionChoice["assertion"]["answer"] = {
    v:1,type:"owner-question-choice-answer",decision:"choose",request_id:prepared.id,
    request_hash:questionChoiceHash(request),prepared_hash:request.prepared_hash,rp_nonce:request.rp_nonce,
    approver_id:certBody.approver_id,approver_certificate_id:certBody.id,
    approver_certificate_hash:questionChoiceHash(approver),choice:"B",note:"Explicit owner choice",
    answered_at:now-100,expires_at:request.expires_at,
  };
  const proof: PortableOwnerQuestionChoice = {
    type:"owner-question-choice-proof-v1",link,approver,
    signed_request:{request,signature:signature(executor,request)},assertion:assertion(answer),
  };
  const policyBody: TrustedQuestionChoiceContext["policy"]["body"] = {
    v:1,type:"owner-question-host-attested-current-policy",
    link_id:linkBody.id,link_generation:linkBody.generation,link_hash:questionChoiceHash(link),
    account_id:linkBody.account_id,project_id:linkBody.project_id,
    enrolment_id:linkBody.enrolment_id,device_id:linkBody.device_id,
    executor_key:linkBody.executor_key,host:linkBody.host,
    request_hash:questionChoiceHash(request),rp_nonce:request.rp_nonce,
    fetched_at:now-1000,expires_at:now+59_000,link_active:true,
    approvers:[{id:certBody.approver_id,credential_id:credentialId,public_key_spki:spki,
      certificate_id:certBody.id,certificate_hash:questionChoiceHash(approver),revoked:false}],
  };
  const ctx: TrustedQuestionChoiceContext = {
    projectOwnerKey:linkBody.project_owner_key,mbxOwnerKey:linkBody.mbx_owner_key,
    projectId:linkBody.project_id,accountId:linkBody.account_id,enrolmentId:linkBody.enrolment_id,
    deviceId:linkBody.device_id,host:linkBody.host,executorKey:linkBody.executor_key,linkId:linkBody.id,
    linkGeneration:linkBody.generation,prepared:structuredClone(prepared),
    pending:{status:"pending",requestHash:questionChoiceHash(request),rpNonce:request.rp_nonce},
    site:policySite,now,
    policy:{body:policyBody,signature:signature(executor,policyBody)},
  };
  return {proof,ctx,answer,request};
}

function assertion(answer: PortableOwnerQuestionChoice["assertion"]["answer"], options: {
  origin?: string; rpId?: string; flags?:number; challenge?:string; crossOrigin?:boolean; signer?:typeof passkey;
} = {}): PortableOwnerQuestionChoice["assertion"] {
  const client = Buffer.from(JSON.stringify({
    type:"webauthn.get",challenge:options.challenge ?? questionChoiceChallenge(answer),
    origin:options.origin ?? policySite.origin,crossOrigin:options.crossOrigin ?? false,
  }));
  const auth = Buffer.alloc(37);
  createHash("sha256").update(options.rpId ?? policySite.rpId).digest().copy(auth);
  auth[32] = options.flags ?? 5;
  const sig = sign("sha256",Buffer.concat([auth,createHash("sha256").update(client).digest()]),(options.signer ?? passkey).privateKey);
  return {answer,raw_id:credentialId,authenticator_data:auth.toString("base64url"),client_data_json:client.toString("base64url"),signature:sig.toString("base64url")};
}

test("exact owner-certified P-256 choice returns evidence only, requires atomic consume",()=>{
  const {proof,ctx}=fixture();
  const result=verifyOwnerQuestionChoice(proof,ctx);
  assert.equal(result.ok,true);
  if(result.ok) {
    assert.equal(result.authority,"certified-online-host-attested");
    assert.equal(result.requiresCurrentRevocationCheckAtConsume,true);
    assert.equal(result.option,"B"); assert.equal(result.kind,"choose");
    assert.equal(result.requiresAtomicConsume,true);
    assert.equal(result.requestId,prepared.id);
    assert.equal(result.note,"Explicit owner choice");
  }
  assert.equal(ctx.pending.status,"pending","pure verifier never spends or updates a ledger");
  const replay=verifyOwnerQuestionChoice(proof,{...ctx,pending:{...ctx.pending,status:"consumed"}});
  assert.equal(replay.ok,false);
});

test("explicit signed decline is not a choice or generic approval",()=>{
  const {proof,ctx,answer}=fixture();
  proof.assertion=assertion({...answer,decision:"decline",choice:null});
  const result=verifyOwnerQuestionChoice(proof,ctx);
  assert.equal(result.ok,true);
  if(result.ok){assert.equal(result.kind,"decline");assert.equal(result.option,null);}
  const generic=structuredClone(proof) as any;
  generic.assertion.answer.type="owner-approval-answer";
  generic.assertion.answer.decision="approve";
  assert.equal(verifyOwnerQuestionChoice(generic,ctx).ok,false);
});

test("a genuinely signed but wrong choice, hash, nonce, certificate, question or time is refused",()=>{
  for (const wrong of [
    {choice:"C"},{choice:"b"},{request_hash:"0".repeat(64)},{prepared_hash:"0".repeat(64)},
    {request_id:uid(99)},{rp_nonce:randomBytes(32).toString("base64url")},
    {approver_id:uid(99)},{approver_certificate_id:uid(99)},{approver_certificate_hash:"0".repeat(64)},
    {answered_at:now+1},{answered_at:now-1500},{expires_at:now+30_000},
  ]) {
    const {proof,ctx,answer}=fixture();
    proof.assertion=assertion({...answer,...wrong});
    assert.equal(verifyOwnerQuestionChoice(proof,ctx).ok,false,JSON.stringify(wrong));
  }
  for (const changed of [
    {projectId:uid(99)},{sessionGeneration:3},{sessionId:"other"},{recordHash:"d".repeat(64)},
    {detachedProofHash:"c".repeat(64)},{recommended:"B"},{question:"Another question"},
  ]) {
    const {proof,ctx}=fixture();
    ctx.prepared={...ctx.prepared,...changed};
    assert.equal(verifyOwnerQuestionChoice(proof,ctx).ok,false,JSON.stringify(changed));
  }
});

test("current account policy cannot replace owner-certified link, root or executor",()=>{
  for (const mutate of [
    (p:PortableOwnerQuestionChoice)=>{p.link.signature=signature(foreign,p.link.body);},
    (p:PortableOwnerQuestionChoice)=>{p.approver.signature=signature(foreign,p.approver.body);},
    (p:PortableOwnerQuestionChoice)=>{p.signed_request.signature=signature(foreign,p.signed_request.request);},
  ]) {
    const {proof,ctx}=fixture();mutate(proof);
    assert.equal(verifyOwnerQuestionChoice(proof,ctx).ok,false);
  }
  const {proof,ctx}=fixture();
  for (const changed of [{accountId:uid(99)},{enrolmentId:uid(99)},{deviceId:uid(99)},
    {mbxOwnerKey:b64u(foreign.publicKey)},{projectOwnerKey:b64u(foreign.publicKey)},
    {executorKey:b64u(foreign.publicKey)},{linkGeneration:2}]) {
    assert.equal(verifyOwnerQuestionChoice(proof,{...ctx,...changed}).ok,false);
  }
});

test("fresh current policy and certificate expiry are mandatory, no offline or revocation fallback",()=>{
  const {proof,ctx}=fixture(), body=ctx.policy.body, entry=body.approvers[0]!;
  for (const changed of [
    {...body,link_active:false},{...body,link_generation:2},
    {...body,fetched_at:now-60_001},{...body,fetched_at:now+1},
    {...body,expires_at:now},{...body,account_id:uid(99)},{...body,enrolment_id:uid(99)},
    {...body,device_id:uid(99)},{...body,executor_key:b64u(foreign.publicKey)},
    {...body,request_hash:"0".repeat(64)},{...body,rp_nonce:randomBytes(32).toString("base64url")},
    {...body,approvers:[]},{...body,approvers:[{...entry,revoked:true}]},
    {...body,approvers:[entry,entry]},
    {...body,approvers:[{...entry,certificate_hash:"f".repeat(64)}]},
  ]) assert.equal(verifyOwnerQuestionChoice(proof,{...ctx,policy:{body:changed,signature:signature(executor,changed)}}).ok,false);
  // Even an apparently current policy is untrusted without the exact certified executor's signature.
  assert.equal(verifyOwnerQuestionChoice(proof,{...ctx,policy:{body,signature:signature(foreign,body)}}).ok,false);
  assert.equal(verifyOwnerQuestionChoice(proof,{...ctx,policy:{...ctx.policy,body:{...body,fetched_at:now-500}}}).ok,false);
  assert.equal(verifyOwnerQuestionChoice(proof,{...ctx,policy:body as unknown as TrustedQuestionChoiceContext["policy"]}).ok,false);
  assert.equal(verifyOwnerQuestionChoice(proof,{...ctx,now:prepared.expiresAt}).ok,false);
  const expired=fixture();
  expired.proof.approver.body.expires_at=now-1;
  expired.proof.approver.signature=signature(root,expired.proof.approver.body);
  assert.equal(verifyOwnerQuestionChoice(expired.proof,expired.ctx).ok,false);
});

test("actual WebAuthn origin, RP, UV/UP, canonical challenge and P-256 signature are mandatory",()=>{
  for (const options of [
    {origin:"https://evil.example"},{rpId:"evil.example"},{flags:1},{flags:4},{flags:0},
    {crossOrigin:true},{challenge:"not-the-answer"},{signer:foreignPasskey},
  ]) {
    const {proof,ctx,answer}=fixture();
    proof.assertion=assertion(answer,options);
    assert.equal(verifyOwnerQuestionChoice(proof,ctx).ok,false);
  }
  const {proof,ctx}=fixture();
  proof.assertion.raw_id=Buffer.from("another credential").toString("base64url");
  assert.equal(verifyOwnerQuestionChoice(proof,ctx).ok,false);
});

test("paired browser and CLEO fixed preimage/challenge vectors agree",()=>{
  const expected="ed843fdd0bb48ad169797df9642b1290b42d4273f3ff0df39d4801d2ffd7729e";
  assert.equal(sha256(preparedOwnerQuestionBytes(prepared)),expected);
  const answer={
    v:1,type:"owner-question-choice-answer",decision:"choose",request_id:uid(1),
    request_hash:"1".repeat(64),prepared_hash:expected,
    rp_nonce:"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
    approver_id:uid(8),approver_certificate_id:uid(7),approver_certificate_hash:"2".repeat(64),
    choice:"B",note:"Explicit owner choice",answered_at:now-100,expires_at:now+60_000,
  };
  assert.equal(questionChoiceHash(answer),"541713c5519e4a39edd3d5e2486baab7188216f02f21b207e96873900a0127af");
  assert.equal(questionChoiceChallenge(answer),"VBcTxVGeSjnt09XiSGuqtxiCFvAvIbIH6WhzkAoBJ68");
});
