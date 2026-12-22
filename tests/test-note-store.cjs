"use strict";

const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const SSCitationNoteStore = require("../src/note-store.js");
const match = require("../src/matching.js");
const tests = [];
const test = (name, run) => tests.push({ name, run });
const record = (count = 10, overrides = {}) => ({
  title: "Attention Is All You Need", identifiers: ["ARXIV:1706.03762"],
  count,
  updatedAt: "2026-11-13T12:00:00.000Z", ...overrides
});
const legacyRecord = (count = 10, overrides = {}) => ({
  ...record(count), paperId: "0123456789012345678901234567890123456789", ...overrides
});
const missing = (overrides = {}) => ({
  title: "A missing paper", identifiers: [], status: "no-match",
  updatedAt: "2026-11-13T12:00:00.000Z", ...overrides
});
const encodedPayload = (data, marker = "ZCCOA1:GZIP:") =>
  "<pre>" + marker + zlib.gzipSync(JSON.stringify(data)).toString("base64") + "</pre>";
const payloadHTML = (items, version = 1) => encodedPayload({
  format: "zotero-citation-counts", version, source: "openalex", items
});
const legacyHTML = (items, version = 2) => "<p>Semantic Scholar Citation Data</p>" + encodedPayload({
  format: "ss-citation-column-note", version, source: "semantic-scholar", items
}, "SSCC1:GZIP:");
const payloadFromHTML = html => JSON.parse(zlib.gunzipSync(Buffer.from(
  /<pre>ZCCOA1:GZIP:([^<]+)<\/pre>/.exec(html)[1], "base64")).toString("utf8"));

function harness(libraries = [{ libraryID: 1, libraryType: "user", editable: true }]) {
  const h = {
    notes: new Map(), persisted: new Map(), observers: new Map(), timers: new Map(),
    nextID: 100, timerID: 0, writes: [], loads: [], changes: [], errors: [], transactions: 0,
    failSave: false, inTransaction: false, reloads: 0
  };
  const saveFields = note => ({ id: note.id, key: note.key, libraryID: note.libraryID,
    html: note.html, deleted: note.deleted, parentID: note.parentID });
  class Note {
    constructor(type) {
      assert.equal(type, "note");
      this.id = null;
      this.key = null;
      this.libraryID = null;
      this.html = "";
      this.deleted = false;
      this.parentID = false;
    }
    isNote() { return true; }
    getNote() { return this.html; }
    setNote(html) { this.html = html; }
    async save(options) {
      assert.ok(h.inTransaction, "note writes must use an atomic Zotero transaction");
      assert.deepEqual(options, { skipSelect: true }, "saving data must not move the user's selection");
      h.writes.push({ libraryID: this.libraryID, html: this.html });
      if (h.beforeSave) await h.beforeSave(this);
      if (h.failSave === true || h.failSave === this.libraryID) throw new Error("Could not save note");
      const isNew = !this.id;
      if (isNew) {
        this.id = h.nextID++;
        this.key = this.id.toString(36).toUpperCase().padStart(8, "0");
        h.notes.set(this.id, this);
      }
      h.persisted.set(this.id, saveFields(this));
      await h.emit(isNew ? "add" : "modify", "item", [this.id]);
      return this.id;
    }
    async reload(types, force) {
      assert.deepEqual(types, ["primaryData", "note"]);
      assert.equal(force, true);
      h.reloads++;
      if (h.failReload) throw new Error("Could not reload note");
      const saved = h.persisted.get(this.id);
      if (saved) Object.assign(this, saved);
    }
  }
  const Zotero = {
    Libraries: { getAll: () => libraries, get: id => libraries.find(lib => lib.libraryID === id) },
    Items: {
      async getAll(id, topLevel, deleted) {
        assert.equal(topLevel, true);
        assert.equal(deleted, false);
        return [...h.notes.values()].filter(note => note.libraryID === id && !note.deleted && !note.parentID);
      },
      async loadDataTypes(notes, types) {
        assert.deepEqual(types, ["note"]);
        h.loads.push(notes.map(note => note.id));
      }
    },
    Item: Note,
    DB: {
      async executeTransaction(fn) {
        assert.equal(h.inTransaction, false);
        h.transactions++;
        if (h.beforeTransaction) await h.beforeTransaction();
        h.inTransaction = true;
        const previous = new Map(h.persisted);
        try { return await fn(); }
        catch (error) {
          h.persisted = previous;
          for (const id of h.notes.keys()) if (!previous.has(id)) h.notes.delete(id);
          throw error;
        }
        finally { h.inTransaction = false; }
      }
    },
    Notifier: {
      registerObserver(observer, types, name) {
        assert.deepEqual(types, ["item", "sync"]);
        h.observers.set(name, observer);
        return name;
      },
      unregisterObserver(id) { h.observers.delete(id); }
    },
    Utilities: { Internal: {
      async gzip(text) {
        assert.ok(!/[^\x00-\x7f]/.test(text), "compression input must be ASCII JSON");
        if (h.onCompress) await h.onCompress();
        return zlib.gzipSync(text).toString("latin1");
      },
      async gunzip(binary) { return zlib.gunzipSync(Buffer.from(binary, "latin1")).toString("utf8"); }
    } }
  };
  h.Zotero = Zotero;
  h.emit = async (event, type, ids = []) => {
    for (const observer of h.observers.values()) await observer.notify(event, type, ids);
  };
  h.addNote = (libraryID, html, extras = {}) => {
    const note = new Note("note");
    Object.assign(note, { id: h.nextID++, key: "NOTE" + String(h.nextID).padStart(4, "0"), libraryID, html }, extras);
    h.notes.set(note.id, note);
    h.persisted.set(note.id, saveFields(note));
    return note;
  };
  h.syncNote = async (note, html) => {
    note.html = html;
    h.persisted.set(note.id, saveFields(note));
    await h.emit("modify", "item", [note.id]);
  };
  h.store = new SSCitationNoteStore({
    Zotero, match,
    setTimeout(fn) { const id = ++h.timerID; h.timers.set(id, fn); return id; },
    clearTimeout(id) { h.timers.delete(id); },
    onChange(records) { h.changes.push(structuredClone(records)); },
    onError(error) { h.errors.push(error); }
  });
  h.flush = async () => {
    const timers = [...h.timers.values()];
    h.timers.clear();
    for (const fn of timers) fn();
    await h.store.queue;
    await Promise.resolve();
  };
  return h;
}

test("empty startup creates no note and only registers an observer", async () => {
  const h = harness();
  assert.deepEqual(Object.keys(await h.store.start()), []);
  assert.equal(h.notes.size, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.transactions, 0);
  assert.equal(h.observers.size, 1);
  await h.store.stop();
  assert.equal(h.observers.size, 0);
});

test("writes create one managed note and subsequent writes preserve old records", async () => {
  const h = harness();
  await h.store.start();
  await h.store.write({ "1:PAPER001": record(0) });
  await h.store.write({ "1:PAPER002": missing() });
  assert.equal(h.notes.size, 1);
  assert.equal(h.store.records["1:PAPER001"].count, 0);
  assert.equal(h.store.records["1:PAPER002"].status, "no-match");
  const note = [...h.notes.values()][0];
  assert.match(note.html, /<p>OpenAlex Citation Data<\/p>/);
  assert.match(note.html, /ZCCOA1:GZIP:/);
  const data = await h.store.decode(note.html);
  assert.deepEqual(Object.keys(data), ["PAPER001", "PAPER002"]);
  assert.deepEqual(payloadFromHTML(note.html), {
    format: "zotero-citation-counts", version: 1, source: "openalex", items: { ...data }
  });
  assert.equal(JSON.stringify(data).includes('"paperId"'), false);
  assert.ok(!note.html.includes("1:PAPER"), "local library IDs must not be persisted");
  await h.flush();
  assert.equal(h.writes.length, 2, "save notifications must not cause a write loop");
  await h.store.stop();
});

test("upgrades isolate OpenAlex from every Semantic Scholar note and never rewrite the old data", async () => {
  const h = harness();
  const originals = [
    legacyHTML({ PAPER001: legacyRecord(99), PAPER002: missing() }, 1),
    legacyHTML({ PAPER001: record(98), PAPER003: record(12) }),
    "<p>Semantic Scholar Citation Data</p><pre>SSCC1:GZIP:corrupt</pre>",
    "<p>OpenAlex Citation Data</p><p>A user note with the same title</p>"
  ];
  const unrelated = originals.map(html => h.addNote(1, html));
  assert.deepEqual(Object.keys(await h.store.start()), []);
  assert.equal(h.writes.length, 0);
  await h.store.write({ "1:PAPER001": record(0) });
  assert.equal(h.notes.size, originals.length + 1);
  assert.deepEqual(unrelated.map(n => n.html), originals);
  assert.deepEqual(unrelated.map(n => h.persisted.get(n.id).html), originals);
  const managed = [...h.notes.values()].at(-1);
  assert.match(managed.html, /^<div[^>]*><p>OpenAlex Citation Data<\/p>/);
  assert.equal(managed.html.includes("SSCC1:GZIP:"), false);
  assert.deepEqual(Object.keys(payloadFromHTML(managed.html).items), ["PAPER001"]);

  // A different device running the old plugin can continue to sync its note.
  const incoming = legacyHTML({ PAPER001: record(200, { updatedAt: "2030-01-01T00:00:00Z" }) });
  await h.syncNote(unrelated[1], incoming);
  await h.flush();
  assert.equal(h.store.records["1:PAPER001"].count, 0);
  assert.equal(h.writes.length, 1);
  await h.store.write({ "1:PAPER002": missing() });
  assert.equal(unrelated[1].html, incoming);
  assert.equal(h.notes.size, originals.length + 1);
  assert.equal(h.writes.length, 2);
  assert.deepEqual(Object.keys(payloadFromHTML(managed.html).items), ["PAPER001", "PAPER002"]);
  await h.store.stop();
});

test("mixed payloads, duplicate markers and forged sources cannot be overwritten", async () => {
  const items = { PAPER001: record(13) };
  const current = payloadHTML(items);
  const old = legacyHTML(items);
  for (const html of [
    old + current, current + old, current + current,
    encodedPayload({ format: "zotero-citation-counts", version: 1, source: "semantic-scholar", items }),
    encodedPayload({ format: "ss-citation-column-note", version: 1, source: "openalex", items }),
    encodedPayload({ format: "zotero-citation-counts", version: 1, source: "openalex", items, secret: true })
  ]) {
    const h = harness();
    const note = h.addNote(1, html);
    await assert.rejects(h.store.start(), /Invalid|Unsupported/);
    await assert.rejects(h.store.write({ "1:PAPER001": record(0) }), /Invalid|Unsupported/);
    assert.equal(note.html, html);
    assert.equal(h.writes.length, 0);
    await h.store.stop();
  }
});

test("a second device restores columns solely from a synced note with a different local library ID", async () => {
  const a = harness([{ libraryID: 3, libraryType: "group", editable: true }]);
  await a.store.start();
  await a.store.write({ "3:PAPER001": record(0), "3:PAPER002": missing() });
  const b = harness([{ libraryID: 12, libraryType: "group", editable: true }]);
  b.addNote(12, [...a.notes.values()][0].html);
  const restored = await b.store.start();
  assert.equal(restored["12:PAPER001"].count, 0);
  assert.equal(restored["12:PAPER002"].status, "no-match");
  assert.equal(restored["3:PAPER001"], undefined);
  assert.equal(JSON.stringify(restored).includes('"paperId"'), false);
  assert.equal(b.writes.length, 0);
  await a.store.stop();
  await b.store.stop();
});

test("zero and no-match replacements sync without IDs while preserving the actual update times", async () => {
  const h = harness();
  const note = h.addNote(1, payloadHTML({ PAPER001: record(42) }));
  await h.store.start();
  const zeroTime = "2026-11-13T13:00:00.000Z";
  const missingTime = "2026-11-13T14:00:00.000Z";
  const recoveredTime = "2026-11-13T15:00:00.000Z";
  await h.store.write({ "1:PAPER001": record(0, { updatedAt: zeroTime }) });
  let saved = payloadFromHTML(note.html).items.PAPER001;
  assert.equal(saved.count, 0);
  assert.equal(saved.updatedAt, zeroTime);
  assert.equal(Object.hasOwn(saved, "paperId"), false);
  await h.store.write({ "1:PAPER001": missing({
    title: saved.title, identifiers: saved.identifiers, updatedAt: missingTime
  }) });
  saved = payloadFromHTML(note.html).items.PAPER001;
  assert.equal(saved.status, "no-match");
  assert.equal(Object.hasOwn(saved, "count"), false);
  assert.equal(Object.hasOwn(saved, "paperId"), false);
  assert.equal(saved.updatedAt, missingTime);
  await h.syncNote(note, payloadHTML({ PAPER001: record(9, { updatedAt: recoveredTime }) }));
  await h.flush();
  assert.equal(h.store.records["1:PAPER001"].count, 9);
  assert.equal(h.store.records["1:PAPER001"].status, undefined);
  assert.equal(h.store.records["1:PAPER001"].updatedAt, recoveredTime);
  assert.equal(Object.hasOwn(h.store.records["1:PAPER001"], "paperId"), false);
  assert.equal(h.writes.length, 2, "receiving synced replacements must not rewrite them");
  await h.store.stop();
});

test("synced note edits and deletion refresh memory without API or file access", async () => {
  const h = harness();
  const note = h.addNote(1, await h.store.encode({ PAPER001: record(1) }));
  await h.store.start();
  await h.syncNote(note, await h.store.encode({ PAPER001: record(28) }));
  await h.emit("finish", "sync");
  assert.equal(h.timers.size, 1, "notifications should coalesce");
  await h.flush();
  assert.equal(h.store.records["1:PAPER001"].count, 28);
  assert.equal(h.changes.at(-1)["1:PAPER001"].count, 28);
  note.deleted = true;
  await h.emit("trash", "item", [note.id]);
  await h.flush();
  assert.deepEqual(Object.keys(h.store.records), []);
  assert.equal(h.writes.length, 0);
  await h.store.stop();
});

test("concurrent queued writes merge deltas with newly synchronized records", async () => {
  const h = harness();
  const note = h.addNote(1, await h.store.encode({ PAPER001: record(10) }));
  await h.store.start();
  await h.syncNote(note, await h.store.encode({ PAPER001: record(11), PAPER002: record(20) }));
  const first = h.store.write({ "1:PAPER003": record(30) });
  const second = h.store.write({ "1:PAPER004": record(40) });
  await Promise.all([first, second]);
  const data = await h.store.decode(note.html);
  assert.deepEqual(Object.keys(data), ["PAPER001", "PAPER002", "PAPER003", "PAPER004"]);
  assert.equal(data.PAPER001.count, 11);
  assert.equal(h.notes.size, 1);
  await h.store.stop();
});

test("newer records win across duplicate notes and writes never destroy duplicate items", async () => {
  const h = harness();
  const old = record(80, { updatedAt: "2026-11-12T10:00:00Z" });
  const recent = record(15, { updatedAt: "2026-11-13T10:00:00Z" });
  const a = h.addNote(1, await h.store.encode({ PAPER001: old, PAPER002: missing() }), { key: "ZZZZZZZZ" });
  const b = h.addNote(1, await h.store.encode({ PAPER001: recent }), { key: "AAAAAAAA" });
  await h.store.start();
  assert.equal(h.store.records["1:PAPER001"].count, 15);
  await h.store.write({ "1:PAPER001": old, "1:PAPER003": record(7) });
  assert.equal(h.notes.size, 2);
  assert.equal(a.deleted, false);
  assert.equal(b.deleted, false);
  const data = await h.store.decode(b.html);
  assert.equal(data.PAPER001.count, 15);
  assert.equal(data.PAPER002.status, "no-match");
  assert.equal(data.PAPER003.count, 7);
  await h.store.stop();
});

test("the write transaction covers fresh reads and compression so a sync update is not overwritten", async () => {
  const h = harness();
  const note = h.addNote(1, await h.store.encode({ PAPER001: record(10) }));
  const incoming = await h.store.encode({ PAPER001: record(12), PAPER002: record(22) });
  await h.store.start();
  h.beforeTransaction = async () => {
    h.beforeTransaction = null;
    await h.syncNote(note, incoming);
  };
  h.onCompress = () => assert.ok(h.inTransaction, "the data snapshot must remain locked during compression");
  await h.store.write({ "1:PAPER003": record(30) });
  const stored = await h.store.decode(note.html);
  assert.equal(stored.PAPER001.count, 12);
  assert.equal(stored.PAPER002.count, 22);
  assert.equal(stored.PAPER003.count, 30);
  await h.store.stop();
});

test("unicode, XML characters, wrappers and no-match overlays survive compressed note encoding", async () => {
  const h = harness();
  const item = record(45, { title: "中文 Café α <beta> & déja 𝒳", status: "no-match" });
  const html = await h.store.encode({ PAPER001: item });
  const wrapped = '<div class="zotero-note znv1">' + html.replace(/(.{60})/g, "$1\n") + '</div>';
  const decoded = await h.store.decode(wrapped);
  assert.equal(decoded.PAPER001.title, match.normalizeTitle(item.title));
  assert.equal(decoded.PAPER001.count, 45);
  assert.equal(decoded.PAPER001.status, "no-match");
  assert.equal(Object.hasOwn(decoded.PAPER001, "paperId"), false);
});

test("unrelated notes and child notes are ignored and feed libraries are not scanned", async () => {
  const h = harness([
    { libraryID: 1, libraryType: "user", editable: true },
    { libraryID: 2, libraryType: "feed", editable: false }
  ]);
  h.addNote(1, "<p>Ordinary notes stay unchanged.</p>");
  h.addNote(1, await h.store.encode({ PAPER001: record() }), { parentID: 10 });
  h.addNote(2, "<pre>ZCCOA1:GZIP:broken</pre>");
  assert.deepEqual(Object.keys(await h.store.start()), []);
  await h.store.write({ "1:PAPER001": record() });
  assert.equal(h.notes.size, 4);
  assert.equal(h.writes.length, 1);
  await h.store.stop();
});

test("corrupt or unsupported managed notes block writes and remain unchanged", async () => {
  const h = harness();
  const note = h.addNote(1, "<p>OpenAlex Citation Data</p><pre>ZCCOA1:GZIP:broken</pre>");
  const original = note.html;
  await assert.rejects(h.store.start(), /Could not read/);
  await assert.rejects(h.store.write({ "1:PAPER001": record() }), /Could not read/);
  assert.equal(note.html, original);
  assert.equal(h.writes.length, 0);
  await h.syncNote(note, await h.store.encode({ PAPER001: record(21) }));
  await h.flush();
  assert.equal(h.store.records["1:PAPER001"].count, 21);
  await h.syncNote(note, "<pre>ZCCOA1:GZIP:broken</pre>");
  await h.flush();
  assert.equal(h.errors.length, 1);
  assert.equal(h.store.records["1:PAPER001"].count, 21, "failed reload must not publish a partial snapshot");
  await h.store.stop();
});

test("unsupported payload versions block writes without replacing the existing note", async () => {
  for (const version of [0, 2, 3, "1", null]) {
    const h = harness();
    const html = payloadHTML({ PAPER001: record() }, version);
    const note = h.addNote(1, html);
    await assert.rejects(h.store.start(), /Unsupported OpenAlex citation data note format/);
    await assert.rejects(h.store.write({ "1:PAPER001": record(20) }), /Unsupported OpenAlex citation data note format/);
    assert.equal(note.html, html);
    assert.equal(h.writes.length, 0);
    await h.store.stop();
  }
});

test("managed records never persist remote work IDs, even on missing results", async () => {
  const h = harness();
  for (const ids of [{ paperId: legacyRecord().paperId }, { workId: "W123" }, { openalexID: "W456" }]) {
    for (const value of [record(1, ids), missing(ids)]) {
      await assert.rejects(h.store.decode(payloadHTML({ PAPER001: value })), /Invalid/);
      await assert.rejects(h.store.encode({ PAPER001: value }), /Invalid/);
      await assert.rejects(h.store.write({ "1:PAPER001": value }), /Invalid/);
    }
  }
  assert.equal(h.writes.length, 0);
  await h.store.stop();
});

test("invalid records and unknown fields cannot be persisted, including API credentials", async () => {
  const h = harness();
  await h.store.start();
  for (const value of [record(-1), record(1.5), record("1"), record(null), record(NaN), record(Infinity),
    record(Number.MAX_SAFE_INTEGER + 1), record(1, { count: undefined }),
    missing({ count: null }), missing({ count: -1 }),
    record(1, { paperId: "bad" }), record(1, { updatedAt: "bad" }),
    record(1, { apiKey: "secret" }), record(1, { status: "error" }), record(1, { identifiers: [null] })]) {
    await assert.rejects(h.store.write({ "1:PAPER001": value }), /Invalid/);
  }
  assert.equal(h.writes.length, 0);
  assert.equal(h.notes.size, 0);
  await h.store.stop();
});

test("read-only libraries can load synced data but never change notes", async () => {
  const h = harness([{ libraryID: 5, libraryType: "group", editable: false }]);
  const note = h.addNote(5, await h.store.encode({ PAPER001: record(12) }));
  const original = note.html;
  await h.store.start();
  assert.equal(h.store.records["5:PAPER001"].count, 12);
  await assert.rejects(h.store.write({ "5:PAPER001": record(20) }), /not writable/);
  assert.equal(note.html, original);
  assert.equal(h.writes.length, 0);
  await h.store.stop();
});

test("failed saves restore persisted note text and preserve published values", async () => {
  for (const failReload of [false, true]) {
    const h = harness();
    const note = h.addNote(1, await h.store.encode({ PAPER001: record(10) }));
    await h.store.start();
    const original = note.html;
    h.failSave = true;
    h.failReload = failReload;
    await assert.rejects(h.store.write({ "1:PAPER001": record(20) }), failReload ? /Restart Zotero/ : /Could not save/);
    assert.equal(h.reloads, 1);
    assert.equal(h.store.records["1:PAPER001"].count, 10);
    assert.equal(h.persisted.get(note.id).html, original);
    if (failReload) {
      h.failSave = h.failReload = false;
      await assert.rejects(h.store.reload(), /Restart Zotero/);
      await assert.rejects(h.store.write({ "1:PAPER001": record(30) }), /Restart Zotero/);
      await h.emit("modify", "item", [note.id]);
      await h.flush();
      assert.equal(h.errors.length, 1);
      assert.match(h.errors[0].message, /Restart Zotero/);
      assert.equal(h.writes.length, 1, "failed recovery must block further saves");
    }
    else {
      assert.equal(note.html, original);
      await h.store.reload();
    }
    assert.equal(h.store.records["1:PAPER001"].count, 10);
    await h.store.stop();
  }
});

test("multi-library note writes roll back together if one library save fails", async () => {
  const h = harness([
    { libraryID: 1, libraryType: "user", editable: true },
    { libraryID: 5, libraryType: "group", editable: true }
  ]);
  const a = h.addNote(1, await h.store.encode({ PAPER001: record(10) }));
  const b = h.addNote(5, await h.store.encode({ PAPER002: record(20) }));
  const oldA = a.html, oldB = b.html;
  await h.store.start();
  h.failSave = 5;
  await assert.rejects(h.store.write({ "1:PAPER001": record(11), "5:PAPER002": record(22) }), /Could not save/);
  assert.equal(a.html, oldA);
  assert.equal(b.html, oldB);
  await h.flush();
  assert.equal(h.store.records["1:PAPER001"].count, 10);
  assert.equal(h.store.records["5:PAPER002"].count, 20);
  await h.store.stop();
});

test("oversized notes are rejected before any library data is changed", async () => {
  const h = harness();
  await h.store.start();
  const text = crypto.randomBytes(500000).toString("hex");
  await assert.rejects(h.store.write({ "1:PAPER001": record(1, { title: text }) }), /too large/);
  assert.equal(h.writes.length, 0);
  assert.equal(h.notes.size, 0);
  await h.store.stop();
});

test("stop unregisters notifications and cancels scheduled reads", async () => {
  const h = harness();
  await h.store.start();
  await h.emit("finish", "sync");
  assert.equal(h.timers.size, 1);
  const loaded = h.loads.length;
  await h.store.stop();
  assert.equal(h.timers.size, 0);
  assert.equal(h.observers.size, 0);
  await h.flush();
  assert.equal(h.loads.length, loaded);
  await assert.rejects(h.store.write({ "1:PAPER001": record() }), { name: "AbortError" });
});

(async () => {
  for (const { name, run } of tests) {
    try { await run(); }
    catch (error) { console.error("FAIL:", name); throw error; }
  }
  console.log("OpenAlex note storage tests passed (" + tests.length + " scenarios).");
})().catch(error => { console.error(error); process.exitCode = 1; });
