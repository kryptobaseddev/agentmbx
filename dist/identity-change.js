// T1187: one host's identity (name, keys, store) replaced as a whole. The next state is prepared in its own directory; writing the
// journal is the one step that decides. A crash before it leaves the old state, a crash after it is completed by the next
// process that opens this home (MbxNode), before it reads a name or a key.
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isStoreBusy } from "./store.js";
const JOURNAL = "identity-change.json", LOCK = "identity-change.lock";
export const NEXT_DIR = "identity-change.next";
/** Everything in a home that belongs to its identity. What the next state does not hold is removed (the backup has it). */
export const IDENTITY_STATE = ["mbx.db", "config.json", "host.key", "enc.key", "computer.json", "shared-key.json", "retired-keys.json", "rotations.json",
    "host.key.next", "enc.key.next", "cloud.key", "cloud-enrolment.json", "nexus.json", "agent-keys", "agent-leases"];
/** Tests stop the process at each step. Production never reassigns it. */
export const changeSeams = { step: () => { } };
const CHANGING = "the AgentMBX identity of this computer is being changed. Try again in a moment";
export const STORE_IN_USE = "the AgentMBX daemon or an agent session has the mailbox store open, and this command never stops them. End every agent session on this computer, run: agentmbx daemon uninstall, then try again";
export function writePrivate(path, value) {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flush: true });
    renameSync(tmp, path);
}
/** Open a SQLite file as its only user, or null. A store in WAL mode keeps a shared lock for as long as it is open, so idle processes count too. */
function openAlone(path) {
    const db = new DatabaseSync(path, { timeout: 0 });
    try {
        db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
        return db;
    }
    catch (e) {
        db.close();
        if (isStoreBusy(e))
            return null;
        throw e;
    }
}
/** Run `fn` while no other process can open this home's store. Throws when one has it open already. */
export function withStoreAlone(home, fn) {
    finishIdentityChange(home);
    const lock = openAlone(join(home, LOCK));
    if (!lock)
        throw new Error(CHANGING);
    try {
        const store = openAlone(join(home, "mbx.db"));
        if (!store)
            throw new Error(STORE_IN_USE);
        try {
            return fn(store);
        }
        finally {
            if (store.isOpen)
                store.close();
        }
    }
    finally {
        lock.close();
    }
}
/** Switch to the state prepared in NEXT_DIR. Call inside withStoreAlone. */
export function commitIdentityChange(home, store) {
    const next = join(home, NEXT_DIR);
    if (existsSync(join(next, "mbx.db-wal")))
        throw new Error("the prepared store is still open; nothing was changed");
    for (const f of readdirSync(next)) {
        if (!lstatSync(join(next, f)).isFile())
            continue;
        const fd = openSync(join(next, f), "r+");
        try {
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
    }
    // The write-ahead log goes with the old store file, so nothing may be left in it.
    const left = store.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (left.busy)
        throw new Error(STORE_IN_USE);
    const put = IDENTITY_STATE.filter((f) => existsSync(join(next, f)));
    changeSeams.step("prepared");
    writePrivate(join(home, JOURNAL), { v: 1, put, drop: IDENTITY_STATE.filter((f) => !put.includes(f)) });
    changeSeams.step("journal");
    complete(home, store);
}
function complete(home, store) {
    const j = JSON.parse(readFileSync(join(home, JOURNAL), "utf8"));
    if (j.v !== 1)
        throw new Error(`${join(home, JOURNAL)} was written by a newer AgentMBX. Update AgentMBX`);
    const next = join(home, NEXT_DIR);
    for (const f of j.put) {
        const from = join(next, f), to = join(home, f);
        if (!existsSync(from))
            continue; // moved before the crash
        if (f === "mbx.db")
            for (const s of ["-wal", "-shm", "-journal"])
                rmSync(to + s, { force: true });
        else if (lstatSync(from).isDirectory())
            rmSync(to, { recursive: true, force: true });
        changeSeams.step(`before ${f}`);
        renameSync(from, to);
        if (f === "mbx.db")
            store?.close(); // SQLite sees that its file moved and leaves the new one alone
        changeSeams.step(f);
    }
    for (const f of j.drop) {
        rmSync(join(home, f), { recursive: true, force: true });
        changeSeams.step(`drop ${f}`);
    }
    rmSync(next, { recursive: true, force: true });
    changeSeams.step("cleanup");
    rmSync(join(home, JOURNAL));
}
/** Complete a change that a crash interrupted. False when there is none. */
export function finishIdentityChange(home) {
    if (!existsSync(join(home, JOURNAL)))
        return false;
    const lock = openAlone(join(home, LOCK));
    if (!lock)
        throw new Error(CHANGING);
    try {
        if (!existsSync(join(home, JOURNAL)))
            return false; // another process completed it
        const swap = existsSync(join(home, NEXT_DIR, "mbx.db")) && existsSync(join(home, "mbx.db"));
        const store = swap ? openAlone(join(home, "mbx.db")) : null;
        if (swap && !store)
            throw new Error(CHANGING);
        try {
            complete(home, store);
        }
        finally {
            if (store?.isOpen)
                store.close();
        }
        return true;
    }
    finally {
        lock.close();
    }
}
/** A process that read the old name and then waited for the store must not go on with it. */
export function assertIdentityUnchanged(home, host) {
    if (existsSync(join(home, JOURNAL)) || JSON.parse(readFileSync(join(home, "config.json"), "utf8")).host !== host)
        throw new Error(CHANGING);
}
