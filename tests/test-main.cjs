"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const SSCitationColumn = require("../src/main.js");
const match = require("../src/matching.js");

const tests = [];
const test = (name, run) => tests.push({ name, run });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const noteStorePath = "managed-citation-note";
const apiKeyPref = "zoteroCitationCounts.openalexApiKey";
const workID = number => "W" + (1000000000 + number);

function makeItem(key = "ITEM1", overrides = {}) {
  const fields = {
    title: "Attention Is All You Need", date: "2017", DOI: "10.1000/attention",
    ...overrides.fields
  };
  return {
    key, libraryID: overrides.libraryID ?? 1, itemTypeID: overrides.itemTypeID ?? 1,
    id: overrides.id, deleted: !!overrides.deleted, isFeedItem: !!overrides.feed,
    fields, reads: [],
    isRegularItem: () => overrides.regular !== false,
    getField(field) {
      this.reads.push(field);
      assert.notEqual(field.toLowerCase(), "extra", "must not read or write Extra");
      return fields[field] || "";
    },
    getCreators: () => overrides.creators || [{ creatorTypeID: 1, firstName: "Ashish", lastName: "Vaswani" }],
    setField() { assert.fail("must not modify any Zotero bibliography field"); },
    save() { assert.fail("must not save a Zotero item"); },
    saveTx() { assert.fail("must not save a Zotero item"); }
  };
}

function resultFor(item, count = 42, id = workID(1)) {
  const ids = { openalex: "https://openalex.org/" + id };
  for (const external of match.identifiers(item.fields)) {
    if (external.startsWith("DOI:")) ids.doi = "https://doi.org/" + external.slice(4);
    if (external.startsWith("ARXIV:")) ids.arxiv = "https://arxiv.org/abs/" + external.slice(6);
  }
  return {
    id: ids.openalex, ids, doi: ids.doi || null, type: "article", locations: [],
    title: item.fields.title, publication_year: Number(item.fields.date.slice(0, 4)),
    authorships: item.getCreators().map((author, index) => {
      const name = [author.firstName, author.lastName].filter(Boolean).join(" ");
      return { author_position: index ? "middle" : "first", raw_author_name: name, author: { display_name: name } };
    }),
    cited_by_count: count
  };
}

function seed(item, count = 17) {
  return {
    version: 1, source: "openalex", items: {
      [item.libraryID + ":" + item.key]: {
        title: match.normalizeTitle(item.fields.title), identifiers: match.identifiers(item.fields),
        count, updatedAt: "2026-01-01T00:00:00.000Z"
      }
    }
  };
}

function response(status, data, retryAfter) {
  return {
    status, response: data,
    getResponseHeader(name) { return name.toLowerCase() === "retry-after" ? retryAfter ?? null : null; }
  };
}

function list(results) {
  return response(200, { meta: { count: results.length, timed_out: false }, results });
}

function noTitleCandidate() { return list([]); }

function doiValues(call) {
  assert.match(call.filter, /^doi:/);
  return call.filter.slice(4).split("|").map(value => value.replace(/^https:\/\/doi\.org\//, ""));
}

function makeHarness({ notes = new Map(), prefs = new Map(), initialNote, readError, writeError } = {}) {
  if (initialNote !== undefined) notes.set(noteStorePath, JSON.stringify(initialNote));
  const calls = {
    read: [], write: [], http: [], errors: [], alerts: [], delays: [], refresh: 0,
    unregisterMenus: [], unregisterColumns: [], cancelled: 0,
    prefReads: [], prefWrites: [], registerPanes: [], unregisterPanes: [],
    storeStops: 0, legacyReads: 0, legacyWrites: 0, prompts: [], confirms: [],
    registerObservers: [], unregisterObservers: [], getItems: [], loadDataTypes: []
  };
  const h = {
    notes, prefs, calls, writeError, beforeWrite: null, clock: 1000000,
    nativeItems: new Map(), observers: new Map(),
    libraries: new Map([[1, { libraryType: "user", editable: true }]])
  };
  h.addItem = item => {
    item.id ??= h.nativeItems.size + 1;
    h.nativeItems.set(item.id, item);
    return item;
  };
  h.notify = async (event, ids, extraData = {}, type = "item") => {
    for (const observer of [...h.observers.values()]) await observer.notify(event, type, ids, extraData);
  };
  const Zotero = {
    Items: {
      get(ids) {
        if (h.unloadedItems) throw new Error("Item data is not loaded; use getAsync");
        return Array.isArray(ids) ? ids.map(id => h.nativeItems.get(id)).filter(Boolean) : h.nativeItems.get(ids);
      },
      async getAsync(ids) {
        calls.getItems.push(Array.isArray(ids) ? [...ids] : ids);
        if (h.beforeGetItems) await h.beforeGetItems(ids);
        return Array.isArray(ids) ? ids.map(id => h.nativeItems.get(id)).filter(Boolean) : h.nativeItems.get(ids);
      },
      async loadDataTypes(items, types) {
        calls.loadDataTypes.push({ ids: items.map(item => item.id), types: [...types] });
        if (h.beforeLoadDataTypes) await h.beforeLoadDataTypes(items, types);
      }
    },
    Libraries: { get: id => h.libraries.get(id) },
    Notifier: {
      registerObserver(observer, types, name) {
        const id = "test-observer-" + (calls.registerObservers.length + 1);
        calls.registerObservers.push({ id, types, name });
        h.observers.set(id, observer);
        return id;
      },
      unregisterObserver(id) { calls.unregisterObservers.push(id); h.observers.delete(id); }
    },
    Prefs: {
      get(name) { calls.prefReads.push(name); return prefs.get(name); },
      set(name, value) { calls.prefWrites.push({ name, value }); prefs.set(name, value); }
    },
    PreferencePanes: {
      async register(config) { calls.registerPanes.push(config); return "test-preference-pane"; },
      unregister(id) { calls.unregisterPanes.push(id); }
    },
    CreatorTypes: { getPrimaryIDForType: type => type === 8 ? 8 : 1 },
    ItemTreeManager: {
      registerColumn(config) {
        if (config.dataKey === "ssCitationsUpdated") {
          h.updatedColumn = config;
          return "test-updated-column";
        }
        assert.equal(config.dataKey, "ssCitations");
        h.column = config;
        return "test-column";
      },
      unregisterColumn(key) { calls.unregisterColumns.push(key); },
      refreshColumns() { calls.refresh++; }
    },
    MenuManager: {
      registerMenu(config) { h.menu = config; return "test-menu"; },
      unregisterMenu(key) { calls.unregisterMenus.push(key); }
    },
    HTTP: {
      async request(method, url, options) {
        const parsed = new URL(url);
        assert.equal(method, "GET");
        assert.equal(options.body, undefined);
        assert.equal(parsed.searchParams.has("api_key"), false);
        assert.equal(parsed.protocol, "https:");
        assert.equal(parsed.hostname, "api.openalex.org");
        assert.equal(options.responseType, "json");
        assert.equal(options.successCodes, false);
        assert.equal(options.debug, false, "HTTP debugging must not expose the API key");
        assert.equal(options.followRedirects, false, "credentials must not follow redirects to another host");
        const call = {
          method, url, parsed, options, time: h.clock,
          filter: parsed.searchParams.get("filter")
        };
        calls.http.push(call);
        options.cancellerReceiver?.(() => { calls.cancelled++; h.onCancel?.(); });
        assert.ok(h.respond, "unexpected HTTP request");
        return h.respond(call, calls.http.length - 1);
      }
    },
    openInViewer() { assert.fail("OpenAlex must never open a browser window"); },
    logError(error) { calls.errors.push(error); },
    alert(window, title, message) { calls.alerts.push({ title, message }); },
    getMainWindow: () => ({})
  };
  // This fake models the NoteStore boundary, not disk files. Real note
  // encoding, native transactions, and sync notifications have their own tests.
  const readNote = () => {
    if (!notes.has(noteStorePath)) return {};
    const snapshot = JSON.parse(notes.get(noteStorePath));
    if (snapshot.version !== 1 || snapshot.source !== "openalex"
        || !snapshot.items || typeof snapshot.items !== "object" || Array.isArray(snapshot.items)) {
      throw new Error("The citation data note is invalid.");
    }
    return structuredClone(snapshot.items);
  };
  h.noteStore = {
    async start() {
      calls.read.push(noteStorePath);
      if (readError) throw readError;
      return readNote();
    },
    async write(changes) {
      calls.write.push({ changes: structuredClone(changes) });
      if (h.beforeWrite) await h.beforeWrite();
      if (h.writeError) throw h.writeError;
      const records = { ...readNote(), ...changes };
      notes.set(noteStorePath, JSON.stringify({ version: 1, source: "openalex", items: records }));
      return structuredClone(records);
    },
    async stop() { calls.storeStops++; },
    receiveSyncedRecords(records) {
      notes.set(noteStorePath, JSON.stringify({ version: 1, source: "openalex", items: records }));
      this.onChange(structuredClone(records));
    }
  };
  const promptService = {
    prompt(window, title, message, input, checkboxLabel, checkboxState) {
      calls.prompts.push({ title, message, initialValue: input.value });
      assert.ok(h.onPrompt, "unexpected record-link prompt");
      return h.onPrompt({ title, message, input, checkboxLabel, checkboxState });
    },
    confirm(window, title, message) {
      calls.confirms.push({ title, message });
      assert.ok(h.onConfirm, "unexpected record-link confirmation");
      return h.onConfirm({ title, message });
    }
  };
  h.plugin = new SSCitationColumn({
    Zotero, noteStore: h.noteStore, promptService,
    IOUtils: {
      readJSON() { calls.legacyReads++; assert.fail("must not read or migrate a legacy JSON cache"); },
      writeUTF8() { calls.legacyWrites++; assert.fail("must not create a separate cache file"); },
      remove() { assert.fail("must not delete the existing legacy JSON cache"); }
    },
    pluginID: "test-zcc@example.invalid", match, URL, setTimeout, clearTimeout
  });
  h.plugin.now = () => h.clock;
  h.plugin.delay = async ms => { calls.delays.push(ms); h.clock += ms; };
  return h;
}

// Only auto-import tests install this clock. Existing request/backoff tests keep
// their independent delay and cancellation controls.
function controlAutoTimers(h) {
  h.timers = new Map();
  let nextTimer = 1;
  h.plugin.setTimeout = (callback, ms) => {
    const id = nextTimer++;
    h.timers.set(id, { callback, ms });
    return id;
  };
  h.plugin.clearTimeout = id => h.timers.delete(id);
  h.fireAutoTimer = () => {
    assert.equal(h.timers.size, 1, "imports should share one debounce timer");
    const [id, timer] = h.timers.entries().next().value;
    assert.equal(timer.ms, 2000, "allow a quiet period for import metadata");
    h.timers.delete(id);
    h.clock += timer.ms;
    timer.callback();
    return h.plugin.autoTask;
  };
  return h;
}

function menuEnabled(h, items) {
  let enabled;
  h.menu.menus[0].onShowing({}, {
    items, menuElem: { setAttribute() {} }, setEnabled(value) { enabled = value; }
  });
  return enabled;
}

function submenuState(h, index, items) {
  const state = {};
  h.menu.menus[0].menus[index].onShowing({}, {
    items, menuElem: { setAttribute(name, value) { state[name] = value; } },
    setEnabled(value) { state.enabled = value; }
  });
  return state;
}

function display(h, item) {
  return h.column.renderCell(0, h.column.dataProvider(item), { className: "test-column" }, false,
    { createElement: () => ({}) }).textContent;
}

function updatedDisplay(h, item) {
  return h.updatedColumn.renderCell(0, h.updatedColumn.dataProvider(item), { className: "test-updated-column" }, false,
    { createElement: () => ({}) }).textContent;
}

async function inToronto(run) {
  const previous = process.env.TZ;
  process.env.TZ = "America/Toronto";
  try { await run(); }
  finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

// Zotero 10 ItemTreeRowProvider._compareField handles empty strings before
// applying locale collation; _compareRows then applies the sort direction.
function nativeColumnCompare(a, b, collation, direction) {
  let comparison;
  if (a === "" && b !== "") comparison = 1;
  else if (a !== "" && b === "") comparison = -1;
  else comparison = collation.compare(String(a), String(b));
  return comparison * direction;
}

test("packaged bootstrap loads the OpenAlex provider without CommonJS and tears down its UI", async () => {
  const h = makeHarness();
  const Zotero = h.plugin.Zotero;
  Zotero.initializationPromise = Promise.resolve();
  const legacyHTML = "<p>Semantic Scholar Citation Data</p><pre>SSCC1:GZIP:legacy</pre>";
  const notes = [{ isNote: () => true, getNote: () => legacyHTML }];
  Zotero.Libraries.getAll = () => [{ libraryID: 1, libraryType: "user", editable: true }];
  Zotero.Items.getAll = async () => notes;
  Zotero.Item = class Note {
    constructor(type) { assert.equal(type, "note"); }
    isNote() { return true; }
    getNote() { return this.html || ""; }
    setNote(html) { this.html = html; }
    async save() { this.id = notes.push(this); }
  };
  Zotero.DB = { executeTransaction: async fn => fn() };
  Zotero.Utilities = { Internal: {
    gzip: async text => zlib.gzipSync(text).toString("latin1"),
    gunzip: async binary => zlib.gunzipSync(Buffer.from(binary, "latin1")).toString("utf8")
  } };
  const rootURI = "jar:file:///test.xpi!/";
  const build = fs.readFileSync(path.join(__dirname, "../scripts/build.py"), "utf8");
  const runtime = build.match(/RUNTIME\s*=\s*\(([^)]+)\)/)[1];
  const readPackaged = name => {
    assert.ok(runtime.includes('"' + name + '"'), name + " must ship in the XPI");
    return fs.readFileSync(path.join(__dirname, "../src", name), "utf8");
  };
  const manifest = JSON.parse(readPackaged("manifest.json"));
  assert.equal(manifest.name, "Zotero Citation Counts");
  const { id, update_url } = manifest.applications.zotero;
  assert.equal(id, "gs-citation-column@local.codex", "upgrades must preserve the add-on ID");
  assert.equal(update_url, "https://github.com/linfeng-du/zotero-citation-counts/releases/latest/download/updates.json");
  const prefs = readPackaged("preferences.xhtml");
  assert.ok(prefs.includes('preference="extensions.zotero.' + apiKeyPref + '"'));
  assert.ok(prefs.includes("OpenAlex API Key:"));
  const Services = { prompt: h.plugin.promptService, scriptloader: {
    loadSubScript(uri, scope) {
      assert.ok(uri.startsWith(rootURI));
      const filename = uri.slice(rootURI.length);
      if (!vm.isContext(scope)) vm.createContext(scope);
      vm.runInContext(readPackaged(filename), scope, { filename });
    }
  } };
  const context = vm.createContext({ Zotero, Services, setTimeout, clearTimeout });
  vm.runInContext(readPackaged("bootstrap.js"), context, { filename: "bootstrap.js" });
  await context.startup({ id, rootURI });
  assert.equal(typeof context.pluginScope.OpenAlexClient, "function");
  assert.equal(h.column.pluginID, id);
  assert.equal(h.column.label, "Cited By");
  assert.equal(h.updatedColumn.label, "Citations Updated");
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.errors.length, 0);
  const item = makeItem("ABC12345");
  assert.equal(display(h, item), "");
  h.respond = () => list([resultFor(item, 41)]);
  await context.runtime.updateItems([item]);
  assert.equal(display(h, item), "41");
  assert.equal(notes.length, 2);
  assert.equal(notes[0].getNote(), legacyHTML);
  assert.match(notes[1].getNote(), /<p>OpenAlex Citation Data<\/p>/);
  await context.shutdown();
  assert.equal(h.observers.size, 0);
  assert.equal(h.calls.unregisterColumns.length, 2);
  assert.equal(h.calls.unregisterMenus.length, 1);
  assert.equal(h.calls.unregisterPanes.length, 1);
  await context.startup({ id, rootURI });
  assert.equal(display(h, item), "41", "a restart loads the new OpenAlex note without a lookup");
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.errors.length, 0);
  await context.shutdown();
});

test("API key preference defaults and pane lifecycle preserve previously configured values", async () => {
  const first = makeHarness();
  await first.plugin.start();
  assert.equal(first.prefs.get(apiKeyPref), "");
  assert.deepEqual(first.calls.prefWrites, [{ name: apiKeyPref, value: "" }]);
  assert.equal(first.calls.registerPanes.length, 1);
  const pane = first.calls.registerPanes[0];
  assert.equal(pane.pluginID, "test-zcc@example.invalid");
  assert.equal(pane.id, "ss-citation-column-preferences");
  assert.equal(pane.label, "Zotero Citation Counts");
  assert.ok(pane.src.endsWith("preferences.xhtml"));
  first.prefs.set(apiKeyPref, "fake-key-kept-across-restarts");
  await first.plugin.stop();
  assert.deepEqual(first.calls.unregisterPanes, ["test-preference-pane"]);

  const restarted = makeHarness({ prefs: first.prefs });
  await restarted.plugin.start();
  assert.equal(restarted.prefs.get(apiKeyPref), "fake-key-kept-across-restarts");
  assert.deepEqual(restarted.calls.prefWrites, [], "starting the plugin must not overwrite a configured key");
  await restarted.plugin.stop();
  assert.deepEqual(restarted.calls.unregisterPanes, ["test-preference-pane"]);
});

test("note-only startup restores column data without API traffic or legacy file access", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 0) });
  await h.plugin.start();
  assert.equal(display(h, item), "0");
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.legacyReads, 0);
  assert.equal(h.calls.legacyWrites, 0);
  await h.plugin.stop();
  assert.equal(h.calls.storeStops, 1);

  const empty = makeHarness();
  await empty.plugin.start();
  assert.equal(display(empty, item), "");
  assert.equal(empty.notes.size, 0, "startup must not create an empty data note");
  assert.equal(empty.calls.legacyReads, 0);
  await empty.plugin.stop();
});

test("synced note changes refresh the column without a new OpenAlex request", async () => {
  const item = makeItem();
  const h = makeHarness();
  await h.plugin.start();
  const refreshes = h.calls.refresh;
  h.noteStore.receiveSyncedRecords(seed(item, 31).items);
  assert.equal(display(h, item), "31");
  assert.ok(h.calls.refresh > refreshes);
  const marker = { ...seed(item, 31).items["1:ITEM1"], status: "no-match" };
  h.noteStore.receiveSyncedRecords({ "1:ITEM1": marker });
  assert.equal(display(h, item), "-");
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.errors.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("a lookup writes only its changed records and preserves incoming synchronized entries", async () => {
  const item = makeItem();
  const incoming = makeItem("SYNCED", { fields: { title: "Arrived from another device" } });
  const h = makeHarness();
  const gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const lookup = h.plugin.updateItems([item]);
  await tick();
  h.noteStore.receiveSyncedRecords(seed(incoming, 86).items);
  gate.resolve(list([resultFor(item, 7)]));
  await lookup;
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:ITEM1"]);
  assert.equal(display(h, item), "7");
  assert.equal(display(h, incoming), "86");
  assert.equal(h.calls.legacyWrites, 0);
  await h.plugin.stop();
});

test("a note reload error blocks updates until a valid synchronized snapshot arrives", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 13) });
  await h.plugin.start();
  h.noteStore.onError(new Error("The citation data note is invalid."));
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 0);
  assert.equal(display(h, item), "13");
  assert.equal(h.calls.alerts.length, 1);
  h.noteStore.receiveSyncedRecords(seed(item, 14).items);
  h.respond = () => list([resultFor(item, 15)]);
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(display(h, item), "15");
  await h.plugin.stop();
});

test("configured API key authenticates both batch and title requests without entering saved paper data", async () => {
  const secret = "fake-private-key-for-header-test";
  const h = makeHarness({ prefs: new Map([[apiKeyPref, "  " + secret + "  "]]) });
  const identified = makeItem("IDENTIFIED");
  const titleOnly = makeItem("TITLE_ONLY", { fields: { DOI: "", title: "A second paper" } });
  h.respond = call => {
    assert.equal(call.options.headers.Authorization, "Bearer " + secret);
    assert.ok(!call.url.includes(secret));
    assert.ok(!(call.options.body || "").includes(secret));
    if (call.filter?.startsWith("doi:")) return list([resultFor(identified, 11)]);
    return list([resultFor(titleOnly, 12, workID(2))]);
  };
  await h.plugin.start();
  await h.plugin.updateItems([identified, titleOnly]);
  assert.deepEqual(h.calls.http.map(call => call.method), ["GET", "GET"]);
  assert.equal(display(h, identified), "11");
  assert.equal(display(h, titleOnly), "12");
  assert.ok(!h.notes.get(noteStorePath).includes(secret));
  assert.ok(!JSON.stringify(h.calls.alerts).includes(secret));
  assert.ok(!h.calls.errors.some(error => String(error).includes(secret)));
  await h.plugin.stop();
});

test("empty or whitespace keys stay anonymous and changing or clearing a key applies to the next request", async () => {
  for (const value of ["", "   ", "\t \n"]) {
    const h = makeHarness({ prefs: new Map([[apiKeyPref, value]]) });
    const item = makeItem();
    h.respond = () => list([resultFor(item)]);
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(Object.hasOwn(h.calls.http[0].options.headers, "Authorization"), false);
    assert.equal(display(h, item), "42");
    await h.plugin.stop();
  }

  const h = makeHarness({ prefs: new Map([[apiKeyPref, "fake-first-key"]]) });
  const item = makeItem();
  const observed = [];
  h.respond = call => {
    observed.push(call.options.headers.Authorization);
    return list([resultFor(item)]);
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  h.prefs.set(apiKeyPref, "fake-second-key");
  await h.plugin.updateItems([item]);
  h.prefs.set(apiKeyPref, "");
  await h.plugin.updateItems([item]);
  assert.deepEqual(observed, ["Bearer fake-first-key", "Bearer fake-second-key", undefined]);
  await h.plugin.stop();
});

test("an invalid multiline key is rejected before sending a request and is not disclosed", async () => {
  for (const secret of ["fake-key\r\nInjected: value", "fake-key\nsecond-line"]) {
    const h = makeHarness({ prefs: new Map([[apiKeyPref, secret]]) });
    const item = makeItem();
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(!JSON.stringify(h.calls.alerts).includes("fake-key"));
    assert.ok(!h.calls.errors.some(error => String(error).includes("fake-key")));
    assert.equal(display(h, item), "");
    await h.plugin.stop();
  }
});

test("rejected API keys stop without anonymous fallback or exposing a server-echoed key", async () => {
  for (const status of [401, 403]) {
    const secret = "fake-secret-rejected-key";
    const item = makeItem();
    const h = makeHarness({ prefs: new Map([[apiKeyPref, secret]]), initialNote: seed(item, 19) });
    h.respond = call => {
      assert.equal(call.options.headers.Authorization, "Bearer " + secret);
      return response(status, { message: "Rejected credential: " + secret });
    };
    await h.plugin.start();
    const old = h.notes.get(noteStorePath);
    await h.plugin.updateItems([item, makeItem("LATER", { fields: { DOI: "" } })]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.notes.get(noteStorePath), old);
    assert.equal(display(h, item), "19");
    assert.equal(h.calls.alerts.length, 1);
    assert.match(h.calls.alerts[0].message, /preferences|settings/i);
    assert.ok(!JSON.stringify(h.calls.alerts).includes(secret));
    assert.ok(!h.calls.errors.some(error => String(error).includes(secret)));
    await h.plugin.stop();
  }
});

test("a single DOI uses the works filter and stores explicit zero without touching item metadata", async () => {
  const h = makeHarness();
  const item = makeItem();
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/works");
    assert.deepEqual(doiValues(call), ["10.1000/attention"]);
    return list([resultFor(item, 0)]);
  };
  await h.plugin.start();
  assert.equal(h.column.label, "Cited By");
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "0");
  assert.notEqual(h.column.dataProvider(item), "");
  const saved = JSON.parse(h.notes.get(noteStorePath));
  assert.equal(saved.source, "openalex");
  assert.equal(saved.items["1:ITEM1"].count, 0);
  assert.deepEqual(Object.keys(saved.items["1:ITEM1"]).sort(), ["count", "identifiers", "title", "updatedAt"]);
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:ITEM1"]);
  assert.ok(item.reads.every(field => field.toLowerCase() !== "extra"));
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("legacy Semantic Scholar keys are never read or sent to OpenAlex", async () => {
  const previousPref = "ssCitationColumn.apiKey";
  const h = makeHarness({ prefs: new Map([[previousPref, "old-secret"]]) });
  const item = makeItem();
  h.respond = () => list([resultFor(item, 5)]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "5");
  assert.equal(h.prefs.get(previousPref), "old-secret");
  assert.equal(h.calls.prefReads.includes(previousPref), false);
  assert.ok(!JSON.stringify(h.calls.http).includes("old-secret"));
  await h.plugin.stop();
});

test("duplicate identifiers are looked up once and saved separately for each library", async () => {
  const first = makeItem(), second = makeItem("ITEM1", { libraryID: 2 });
  const h = makeHarness();
  h.respond = () => list([resultFor(first, 28)]);
  await h.plugin.start();
  await h.plugin.updateItems([first, first, second]);
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(doiValues(h.calls.http[0]), [first.fields.DOI]);
  assert.deepEqual(Object.keys(h.plugin.records).sort(), ["1:ITEM1", "2:ITEM1"]);
  assert.deepEqual([display(h, first), display(h, second)], ["28", "28"]);
  await h.plugin.stop();
});

test("an absent DOI result falls back to the native arXiv ID, then stops at a verified work", async () => {
  const item = makeItem("PREPRINT", { fields: { url: "https://arxiv.org/abs/1706.03762v1" } });
  const h = makeHarness();
  const work = resultFor(item, 71);
  delete work.ids.doi;
  work.doi = null;
  h.respond = call => call.filter?.startsWith("arxiv:") ? list([work]) : list([]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "71");
  assert.equal(h.calls.http.length, 2);
  assert.deepEqual(doiValues(h.calls.http[0]), [item.fields.DOI]);
  assert.match(h.calls.http[1].filter, /^arxiv:.*1706\.03762/);
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1100);
  await h.plugin.stop();
});

test("title selection checks the first author before taking the most cited work", async () => {
  const item = makeItem("TITLE", { fields: { DOI: "" } });
  const other = makeItem("OTHER", { fields: { DOI: "" },
    creators: [{ creatorTypeID: 1, firstName: "Jane", lastName: "Doe" }] });
  const h = makeHarness();
  h.respond = () => list([resultFor(other, 999), resultFor(item, 6, workID(2)), resultFor(item, 70, workID(3))]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 1);
  assert.match(h.calls.http[0].filter, /^display_name:/);
  assert.equal(display(h, item), "70");
  assert.equal(h.calls.alerts.length, 0);
  assert.ok(!h.notes.get(noteStorePath).includes(workID(3)));
  await h.plugin.stop();
});

test("an ambiguous identifier stops at source verification and never falls through to a title match", async () => {
  const item = makeItem("CONFLICT", { fields: { conferenceName: "Conference A" } });
  item.itemType = "conferencePaper";
  const h = makeHarness();
  h.respond = () => list([resultFor(item, 1), resultFor(item, 500, workID(2))]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(doiValues(h.calls.http[0]), [item.fields.DOI]);
  assert.equal(display(h, item), "-");
  assert.equal(h.calls.alerts.length, 1);
  assert.match(h.calls.alerts[0].message, /source/i);
  await h.plugin.stop();
});

test("a publisher URL is matched without disclosing tracking parameters or private URLs", async () => {
  const url = "https://openreview.net/forum?id=paper";
  const item = makeItem("CONF", { fields: { DOI: "", url: url + "&secret=abc#tracking" } });
  const privateItem = makeItem("PRIVATE", { fields: { DOI: "", title: "A different title",
    url: "https://private.invalid/papers?secret=test" } });
  const work = { ...resultFor(item, 84), locations: [{ landing_page_url: url, version: "publishedVersion" }] };
  const h = makeHarness();
  h.respond = call => call.filter?.startsWith("locations.landing_page_url:")
    ? list([work]) : list([resultFor(privateItem, 22, workID(2))]);
  await h.plugin.start();
  await h.plugin.updateItems([item, privateItem]);
  assert.equal(h.calls.http.length, 2);
  assert.ok(h.calls.http[0].filter.includes(url));
  for (const call of h.calls.http) assert.doesNotMatch(decodeURIComponent(call.url), /secret|tracking|private\.invalid/);
  assert.deepEqual([display(h, item), display(h, privateItem)], ["84", "22"]);
  await h.plugin.stop();
});

test("fallback title search can recover a renamed work after an empty exact title query", async () => {
  const item = makeItem("TITLE", { fields: { DOI: "", title: "Resa: Efficient reasoning models via SAEs" } });
  const work = { ...resultFor(item, 21), title: "Resa: Efficient Transparent Reasoning Models via SAEs" };
  const h = makeHarness();
  h.respond = call => call.parsed.searchParams.has("search.title") ? list([work]) : list([]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "21");
  assert.match(h.calls.http[0].filter, /^display_name:/);
  assert.ok(h.calls.http.at(-1).parsed.searchParams.get("search.title"));
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("confirmed misses persist as dashes and a later refresh clears the marker", async () => {
  const item = makeItem(), h = makeHarness({ initialNote: seed(item, 17) });
  h.respond = noTitleCandidate;
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "-");
  assert.equal(h.plugin.cached(item).status, "no-match");
  assert.equal(h.calls.alerts.length, 1);
  assert.ok(h.calls.alerts[0].message.includes(item.fields.title + ":\n"));
  await h.plugin.stop();
  const restarted = makeHarness({ notes: h.notes });
  await restarted.plugin.start();
  assert.equal(display(restarted, item), "-");
  restarted.respond = () => list([resultFor(item, 0)]);
  await restarted.plugin.updateItems([item]);
  assert.equal(display(restarted, item), "0");
  assert.equal(restarted.plugin.cached(item).status, undefined);
  await restarted.plugin.stop();
});

test("multiple failed titles share one report with each error on its own line", async () => {
  const h = makeHarness();
  const papers = ["Short paper", "Other paper"].map((title, i) =>
    makeItem("PAPER" + i, { fields: { DOI: "", title } }));
  h.respond = noTitleCandidate;
  await h.plugin.start();
  await h.plugin.updateItems(papers);
  assert.deepEqual(papers.map(item => display(h, item)), ["-", "-"]);
  assert.equal(h.calls.alerts.length, 1);
  assert.match(h.calls.alerts[0].message, /Short paper:\n[^\n]+\n\nOther paper:\n[^\n]+$/);
  await h.plugin.stop();
});

test("broken or incomplete OpenAlex replies cannot clear a previous count", async () => {
  const item = makeItem();
  for (const reply of [
    list([resultFor(item, -1)]), list([resultFor(item, null)]),
    response(200, { meta: { count: 0, timed_out: true }, results: [] }),
    response(200, { meta: { count: 1, timed_out: false }, results: [] }),
    response(200, { meta: { count: 1, timed_out: false }, results: null })
  ]) {
    const h = makeHarness({ initialNote: seed(item, 20) });
    h.respond = () => reply;
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "20");
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("changed identities invalidate no-match markers without changing stored paper metadata", async () => {
  for (const fields of [{ title: "A Changed Title" }, { DOI: "10.1000/changed" }]) {
    const item = makeItem("CHANGED", { fields: { DOI: "" } });
    const h = makeHarness();
    h.respond = () => list([]);
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "-");
    const marker = { ...h.plugin.records["1:CHANGED"] };
    Object.assign(item.fields, fields);
    assert.equal(display(h, item), "");
    assert.deepEqual(h.plugin.records["1:CHANGED"], marker);
    await h.plugin.stop();
  }
});

test("failed no-match writes and edits during lookup cannot replace existing values", async () => {
  const item = makeItem("WRITEFAIL", { fields: { DOI: "" } });
  const h = makeHarness({ initialNote: seed(item, 67), writeError: new Error("Disk full") });
  h.respond = noTitleCandidate;
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "67");
  assert.equal(h.plugin.records["1:WRITEFAIL"].status, undefined);
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();

  const changed = makeItem("LATE", { fields: { DOI: "" } });
  const late = makeHarness();
  const gate = deferred();
  late.respond = () => gate.promise;
  await late.plugin.start();
  const update = late.plugin.updateItems([changed]);
  await tick();
  changed.fields.title = "A different paper";
  gate.resolve(list([]));
  await update;
  assert.equal(display(late, changed), "");
  assert.equal(late.calls.write.length, 0);
  await late.plugin.stop();
});

test("changed title or native DOI invalidates display and refresh resolves the current native identifier", async () => {
  for (const changes of [{ title: "A Different Paper" }, { DOI: "10.1000/changed" }]) {
    const oldItem = makeItem();
    const item = makeItem("ITEM1", { fields: changes });
    const h = makeHarness({ initialNote: seed(oldItem, 67) });
    h.respond = call => {
      assert.deepEqual(doiValues(call), [item.fields.DOI]);
      return list([resultFor(item, 10, workID(2))]);
    };
    await h.plugin.start();
    assert.equal(display(h, item), "");
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "10");
    await h.plugin.stop();
  }
});

test("shuffled batch rows cannot assign one paper's count to another paper", async () => {
  const h = makeHarness();
  const first = makeItem("FIRST", { fields: { title: "First", DOI: "10.1000/first" } });
  const second = makeItem("SECOND", { fields: { title: "Second", DOI: "10.1000/second" } });
  h.respond = call => call.filter?.startsWith("doi:")
    ? list([resultFor(second, 22, workID(2)), resultFor(first, 11)])
    : noTitleCandidate(call);
  await h.plugin.start();
  await h.plugin.updateItems([first, second]);
  const a = display(h, first), b = display(h, second);
  assert.equal(a, "11");
  assert.equal(b, "22");
  await h.plugin.stop();
});

test("OpenAlex daily budget exhaustion stops immediately with or without a configured key", async () => {
  for (const key of ["", "fake-budget-key"]) {
    const item = makeItem();
    const h = makeHarness({ prefs: new Map([[apiKeyPref, key]]), initialNote: seed(item, 10) });
    h.respond = () => response(429, { reason: "daily_budget", message: "Key: " + key }, "120");
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.delays.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(display(h, item), "10");
    assert.equal(h.calls.alerts.length, 1);
    assert.match(h.calls.alerts[0].message, /daily budget/i);
    assert.doesNotMatch(h.calls.alerts[0].message, /fake-budget-key/);
    await h.plugin.stop();
  }
});

test("persistent 429 retries a bounded number of times then stops the entire selection", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 45) });
  const second = makeItem("SECOND", { fields: { DOI: "", title: "Should not be queried" } });
  h.respond = () => response(429, { error: "Too many requests" });
  await h.plugin.start();
  const old = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item, second]);
  const first = h.calls.http[0].time;
  assert.deepEqual(h.calls.http.map(call => call.time - first), [0, 4000, 12000, 28000, 52000]);
  assert.ok(h.calls.http.every(call => call.filter?.startsWith("doi:")));
  assert.equal(h.notes.get(noteStorePath), old);
  assert.equal(display(h, item), "45");
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.plugin.busy, false);
  assert.equal(h.plugin.pending.size, 0);
  h.respond = () => list([resultFor(item, 46)]);
  await h.plugin.updateItems([item]);
  assert.ok(h.calls.http[5].time - h.calls.http[4].time >= 24000, "another click must respect the cooldown");
  assert.equal(display(h, item), "46");
  await h.plugin.stop();
});

test("the last 429 retry can recover the original request within one minute", async () => {
  const h = makeHarness(), item = makeItem();
  h.respond = (call, index) => {
    h.clock += 1000;
    return index < 4 ? response(429, {}) : list([resultFor(item, 87)]);
  };
  await h.plugin.start();
  const start = h.clock;
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 5);
  assert.ok(h.calls.http.every(call => call.url === h.calls.http[0].url));
  assert.ok(h.clock - start <= 60000);
  assert.equal(display(h, item), "87");
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("Retry-After controls retries, and a long server wait stops without sending sooner", async () => {
  const item = makeItem();
  const h = makeHarness();
  h.respond = (call, index) => index === 0
    ? response(429, {}, "12") : list([resultFor(item, 9)]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 12000);
  assert.equal(display(h, item), "9");
  await h.plugin.stop();

  const long = makeHarness();
  long.respond = () => response(429, {}, "120");
  await long.plugin.start();
  const start = long.clock;
  await long.plugin.updateItems([item]);
  assert.equal(long.calls.http.length, 1);
  assert.equal(long.calls.write.length, 0);
  assert.equal(long.calls.alerts.length, 1);
  await long.plugin.updateItems([item]);
  assert.equal(long.calls.http.length, 1, "another click cannot bypass Retry-After");
  assert.equal(long.clock, start, "do not wait for an unattainable deadline");
  long.clock += 120000;
  long.respond = () => list([resultFor(item, 10)]);
  await long.plugin.updateItems([item]);
  assert.equal(display(long, item), "10");
  await long.plugin.stop();
});

test("an HTTP-date cooldown and a slow response leave only the remaining time for the retry", async () => {
  const h = makeHarness(), item = makeItem();
  await h.plugin.start();
  const start = h.clock;
  h.respond = (call, index) => {
    if (!index) {
      h.clock += 9000;
      return response(429, {}, new Date(start + 55000).toUTCString());
    }
    h.clock += call.options.timeout;
    throw new Error("timed out");
  };
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  const retry = h.calls.http[1];
  assert.ok(retry.time >= start + 55000);
  assert.ok(retry.options.timeout > 0 && retry.options.timeout <= 5000);
  assert.ok(h.clock - start <= 60000);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.write.length, 0);
  await h.plugin.stop();
});

test("a timer waking after the deadline cannot send a late retry", async () => {
  const h = makeHarness();
  h.plugin.delay = async () => { h.clock += 61000; };
  h.respond = () => response(429, {});
  await h.plugin.start();
  await h.plugin.updateItems([makeItem()]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("a late response after mixed transient failures cannot overwrite a saved count", async () => {
  const item = makeItem(), h = makeHarness({ initialNote: seed(item, 7) });
  await h.plugin.start();
  const saved = h.notes.get(noteStorePath);
  h.respond = (call, index) => {
    if (index === 0) return response(503, {}, "20");
    if (index === 1) return response(429, {}, "35");
    h.clock += 5001;
    return list([resultFor(item, 15)]);
  };
  await h.plugin.updateItems([item]);
  assert.deepEqual(h.calls.http.map(call => call.options.timeout), [30000, 30000, 5000]);
  assert.equal(h.notes.get(noteStorePath), saved);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("a new import waits for a manual lookup's cooldown and receives a fresh retry budget", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("NEW"));
  await h.plugin.start();
  h.respond = () => response(429, {});
  await h.plugin.updateItems([makeItem("OLD")]);
  const last = h.clock;
  h.respond = () => list([resultFor(item, 17)]);
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.at(-1).time - last, 24000);
  assert.equal(display(h, item), "17");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("batch and title retries share one budget including time spent on successful retries", async () => {
  const h = makeHarness(), first = makeItem();
  const second = makeItem("TITLE", { fields: { DOI: "", title: "Another research paper" } });
  h.respond = (call, index) => {
    if (index === 0) return response(429, {}, "40");
    if (index === 1) {
      h.clock += 8000;
      return list([resultFor(first, 36)]);
    }
    return response(429, {}, "14");
  };
  await h.plugin.start();
  const start = h.clock;
  await h.plugin.updateItems([first, second]);
  assert.deepEqual(h.calls.http.map(call => call.method), ["GET", "GET", "GET"]);
  assert.ok(h.clock - start <= 60000);
  assert.equal(display(h, first), "36");
  assert.equal(display(h, second), "");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("a rejected filter is isolated without losing a valid DOI in the same batch", async () => {
  const bad = makeItem("REJECTED", { fields: { title: "Rejected title", DOI: "10.1000/rejected" } });
  const good = makeItem();
  const h = makeHarness({ initialNote: seed(bad, 19) });
  h.respond = call => doiValues(call).includes(bad.fields.DOI)
    ? response(400, { error: "Invalid filter value" }) : list([resultFor(good, 6)]);
  await h.plugin.start();
  await h.plugin.updateItems([bad, good]);
  assert.deepEqual(h.calls.http.map(doiValues), [
    [bad.fields.DOI, good.fields.DOI], [bad.fields.DOI], [good.fields.DOI]
  ]);
  assert.deepEqual([display(h, bad), display(h, good)], ["19", "6"]);
  assert.equal(h.calls.write.length, 1);
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:ITEM1"]);
  assert.equal(h.calls.alerts.length, 1);
  assert.match(h.calls.alerts[0].message, /Rejected title:\n[^\n]+400/);
  await h.plugin.stop();
});

test("unrelated batch rejection, authorization failure and malformed responses stop without making up results", async () => {
  for (const reply of [response(400, { error: "Invalid fields" }), response(400, {}),
    response(401, {}), response(403, {}), response(200, {}), response(200, [])]) {
    const h = makeHarness();
    const item = makeItem();
    h.respond = () => reply;
    await h.plugin.start();
    await h.plugin.updateItems([item, makeItem("TITLE", { fields: { DOI: "" } })]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("an invalid citation note blocks requests and is never overwritten", async () => {
  for (const initialNote of [
    { version: 99, source: "openalex", items: {} },
    { version: 1, source: "google-scholar", items: {} },
    { version: 1, source: "openalex", items: [] }
  ]) {
    const h = makeHarness({ initialNote });
    await h.plugin.start();
    const before = h.notes.get(noteStorePath);
    await h.plugin.updateItems([makeItem()]);
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.notes.get(noteStorePath), before);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("a note write failure preserves both memory and saved note data and stops subsequent title work", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 67), writeError: new Error("Disk full") });
  h.respond = () => list([resultFor(item, 99)]);
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item, makeItem("TITLE", { fields: { DOI: "" } })]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(display(h, item), "67");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("repeated clicks cannot overlap, and stopping an in-flight request prevents a late write", async () => {
  const h = makeHarness();
  const item = makeItem();
  const gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const update = h.plugin.updateItems([item]);
  await tick();
  assert.equal(h.plugin.busy, true);
  assert.equal(menuEnabled(h, [item]), false);
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 1);
  const stopping = h.plugin.stop();
  gate.resolve(list([resultFor(item, 100)]));
  await Promise.all([update, stopping]);
  assert.equal(h.calls.cancelled, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.plugin.pending.size, 0);
  assert.deepEqual(h.calls.unregisterMenus, ["test-menu"]);
  assert.deepEqual(new Set(h.calls.unregisterColumns), new Set(["test-column", "test-updated-column"]));
  assert.equal(h.calls.unregisterColumns.length, 2);
});

test("shutdown waits for a note write already started and starts no further requests", async () => {
  const h = makeHarness();
  const first = makeItem();
  const next = makeItem("NEXT", { fields: { DOI: "" } });
  const gate = deferred();
  h.beforeWrite = () => gate.promise;
  h.respond = () => list([resultFor(first, 14)]);
  await h.plugin.start();
  const update = h.plugin.updateItems([first, next]);
  await tick();
  assert.equal(h.calls.write.length, 1);
  let didStop = false;
  const stopping = h.plugin.stop().then(() => { didStop = true; });
  await tick();
  assert.equal(didStop, false);
  gate.resolve();
  await Promise.all([update, stopping]);
  assert.equal(didStop, true);
  assert.equal(h.calls.http.length, 1);
  assert.equal(JSON.parse(h.notes.get(noteStorePath)).items["1:ITEM1"].count, 14);
});

test("column sorts counts numerically and renders zero distinctly from unknown", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const values = [0, 2, 10, 100, 999999, Number.MAX_SAFE_INTEGER].map((count, index) => {
    const item = makeItem("N" + index);
    h.plugin.records[h.plugin.key(item)] = seed(item, count).items["1:N" + index];
    const data = h.column.dataProvider(item);
    const cell = h.column.renderCell(index, data, { className: "ss-class" }, false, { createElement: () => ({}) });
    assert.equal(cell.textContent, String(count));
    return data;
  });
  assert.deepEqual([...values].reverse().sort(), values);
  assert.equal(display(h, makeItem("UNKNOWN")), "");
  assert.equal(display(h, makeItem("NOTE", { regular: false })), "");
  assert.equal(menuEnabled(h, []), false);
  assert.equal(menuEnabled(h, [makeItem("NOTE", { regular: false })]), false);
  assert.equal(menuEnabled(h, [makeItem()]), true);
  assert.equal(h.calls.http.length, 0);
  await h.plugin.stop();
});

test("native descending sort places all missing values after zero and preserves cached positions while pending", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const counts = [Number.MAX_SAFE_INTEGER, 100, 20, 2, 0];
  const known = counts.map((count, index) => {
    const item = makeItem("KNOWN" + index);
    h.plugin.records[h.plugin.key(item)] = seed(item, count).items[h.plugin.key(item)];
    return item;
  });
  h.plugin.pending.add(h.plugin.key(known[2]));
  const unknown = makeItem("UNKNOWN");
  const pendingUnknown = makeItem("PENDING_UNKNOWN");
  h.plugin.pending.add(h.plugin.key(pendingUnknown));
  const nonRegular = makeItem("ATTACHMENT", { regular: false });
  const noMatch = makeItem("NO_MATCH");
  h.plugin.records[h.plugin.key(noMatch)] = { ...seed(noMatch, 9999).items[h.plugin.key(noMatch)], status: "no-match" };
  const pendingNoMatch = makeItem("PENDING_NO_MATCH");
  h.plugin.records[h.plugin.key(pendingNoMatch)] = {
    title: match.normalizeTitle(pendingNoMatch.fields.title), identifiers: match.identifiers(pendingNoMatch.fields),
    status: "no-match", updatedAt: "2026-01-01T00:00:00.000Z"
  };
  h.plugin.pending.add(h.plugin.key(pendingNoMatch));
  const changedTitle = makeItem("CHANGED_TITLE");
  const changedDOI = makeItem("CHANGED_DOI");
  for (const item of [changedTitle, changedDOI]) {
    h.plugin.records[h.plugin.key(item)] = seed(item, 9999).items[h.plugin.key(item)];
  }
  changedTitle.fields.title = "A different paper";
  changedDOI.fields.DOI = "10.1000/different";
  const missing = [unknown, pendingUnknown, nonRegular, changedTitle, changedDOI, noMatch, pendingNoMatch];
  assert.equal(display(h, known[0]), String(Number.MAX_SAFE_INTEGER));
  assert.equal(display(h, known[4]), "0");
  assert.equal(display(h, known[2]), "…");
  assert.equal(display(h, pendingUnknown), "…");
  assert.equal(display(h, noMatch), "-");
  assert.equal(display(h, pendingNoMatch), "…");
  for (const item of [unknown, nonRegular, changedTitle, changedDOI]) assert.equal(display(h, item), "");

  for (const locale of ["en-US", "zh-CN", "sv-SE", "de-DE", "tr-TR", "ar"]) {
    for (const numeric of [false, true]) {
      const collation = new Intl.Collator(locale, { numeric, sensitivity: "base" });
      // Reproduce the old bug: a raw blank sorts before a real zero descending.
      assert.ok(nativeColumnCompare("", "0000000000000000", collation, -1) < 0);
      const shuffled = [pendingUnknown, known[4], changedTitle, known[1], unknown,
        known[0], noMatch, nonRegular, known[3], pendingNoMatch, changedDOI, known[2]];
      const sorted = shuffled.sort((a, b) => nativeColumnCompare(
        h.column.dataProvider(a), h.column.dataProvider(b), collation, -1));
      assert.deepEqual(sorted.slice(0, known.length).map(item => item.key), known.map(item => item.key),
        locale + " numeric=" + numeric + ": known values must stay in descending numeric order");
      assert.deepEqual(new Set(sorted.slice(known.length).map(item => item.key)), new Set(missing.map(item => item.key)));
    }
  }
  assert.equal(h.calls.http.length, 0);
  await h.plugin.stop();
});

test("a throttled second DOI batch preserves only the first 100 confirmed results", async () => {
  const h = makeHarness();
  const items = Array.from({ length: 101 }, (_, i) =>
    makeItem("CHUNK" + i, { fields: { title: "Paper " + i, DOI: "10.1000/chunk" + i } }));
  const byDOI = new Map(items.map((item, i) => [item.fields.DOI, resultFor(item, i, workID(i))]));
  h.respond = (call, index) => index ? response(429, {}) : list(doiValues(call).map(key => byDOI.get(key)));
  await h.plugin.start();
  await h.plugin.updateItems(items);
  assert.equal(doiValues(h.calls.http[0]).length, 100);
  assert.deepEqual(doiValues(h.calls.http[1]), [items[100].fields.DOI]);
  assert.equal(h.calls.http.length, 6);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.write.length, 1);
  assert.equal(Object.keys(h.calls.write[0].changes).length, 100);
  for (const [index, item] of items.entries()) assert.equal(display(h, item), index < 100 ? String(index) : "");
  await h.plugin.stop();
});

test("stopping during a backoff clears the actual timer without retrying", async () => {
  const h = makeHarness();
  h.plugin.delay = SSCitationColumn.prototype.delay.bind(h.plugin);
  const timers = new Set();
  h.plugin.setTimeout = (callback, ms) => {
    const timer = { callback, ms };
    timers.add(timer);
    return timer;
  };
  h.plugin.clearTimeout = timer => { timers.delete(timer); };
  h.respond = () => response(429, {});
  await h.plugin.start();
  const update = h.plugin.updateItems([makeItem()]);
  await tick();
  assert.equal(timers.size, 1);
  await h.plugin.stop();
  await update;
  assert.equal(timers.size, 0);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.calls.write.length, 0);
});

test("editing an item's identity while its request is in flight cannot save a stale match", async () => {
  const item = makeItem();
  const oldResult = resultFor(item, 123);
  const h = makeHarness();
  const gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const update = h.plugin.updateItems([item]);
  await tick();
  item.fields.DOI = "10.1000/new-identity";
  gate.resolve(list([oldResult]));
  await update;
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(display(h, item), "");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("a first-author correction during title lookup invalidates the pending match", async () => {
  const creators = [{ creatorTypeID: 1, firstName: "Ashish", lastName: "Vaswani" }];
  const item = makeItem("EDIT", { creators, fields: { DOI: "" } });
  const result = resultFor(item, 11);
  const h = makeHarness(), gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const update = h.plugin.updateItems([item]);
  await tick();
  creators[0].firstName = "Anita";
  gate.resolve(list([result]));
  await update;
  assert.equal(h.calls.write.length, 0);
  assert.equal(display(h, item), "");
  assert.equal(h.calls.alerts.length, 1);
  assert.match(h.calls.alerts[0].message, /changed during/i);
  await h.plugin.stop();
});

test("citation submenu keeps batch updating available and linking limited to one selected paper", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const item = makeItem(), second = makeItem("SECOND"), note = makeItem("NOTE", { regular: false });
  assert.equal(h.menu.menus[0].menuType, "submenu");
  const label = {};
  h.menu.menus[0].onShowing({}, { items: [item], menuElem: { setAttribute(k, v) { label[k] = v; } }, setEnabled() {} });
  assert.equal(label.label, "Zotero Citation Counts");
  assert.deepEqual(submenuState(h, 0, [item, second]), { label: "Update citation count", enabled: true });
  assert.deepEqual(submenuState(h, 1, [item]), { label: "Link with record", enabled: true });
  for (const items of [[], [note], [item, second], [item, note], [item, item]]) {
    assert.equal(submenuState(h, 1, items).enabled, false);
    await h.plugin.linkItems(items);
  }
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.http.length, 0);
  h.plugin.busy = true;
  assert.equal(submenuState(h, 0, [item]).enabled, false);
  assert.equal(submenuState(h, 1, [item]).enabled, false);
  h.plugin.busy = false;
  await h.plugin.stop();
  assert.equal(submenuState(h, 1, [item]).enabled, false);
});

function shortcutHarness(platform) {
  const isMac = platform === "macOS", isWin = platform === "Windows";
  const h = makeHarness(), listeners = new Map();
  const win = {
    selected: [], Zotero_Tabs: { selectedType: "library" },
    ZoteroPane: { itemsView: { id: "item-tree-main-default" }, getSelectedItems: () => win.selected },
    document: { activeElement: { id: "item-tree-main-default" } },
    addEventListener(type, fn, capture = false) {
      if (type === "keydown") listeners.set(fn, capture);
    },
    removeEventListener(type, fn, capture = false) {
      if (type === "keydown" && capture === listeners.get(fn)) listeners.delete(fn);
    }
  };
  Object.assign(h.plugin.Zotero, { isMac, isWin, getMainWindows: () => [win] });
  function press(overrides = {}, stopsAtTarget = false) {
    let prevented = false, stopped = false;
    const event = {
      target: win.document.activeElement, currentTarget: win, key: "U",
      metaKey: isMac, ctrlKey: isWin, shiftKey: true, altKey: false, repeat: false,
      defaultPrevented: false,
      preventDefault() { prevented = this.defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      ...overrides
    };
    for (const [fn, capture] of listeners) {
      if (capture || !stopsAtTarget) fn(event);
    }
    assert.equal(prevented, stopped, "only handled keys should stop propagation");
    return prevented;
  }
  return { h, win, listeners, press };
}

for (const [platform, label] of [["macOS", "⇧⌘U"], ["Windows", "Ctrl+Shift+U"]]) {
  test(`${platform} ${label} updates the current single or multiple selection once per press`, async () => {
    const { h, win, listeners, press } = shortcutHarness(platform);
    const first = makeItem(), second = makeItem("SECOND", { fields: { DOI: "10.1000/second" } });
    await h.plugin.start();
    assert.equal(listeners.size, 1);
    h.plugin.attachWindow(win);
    assert.equal(listeners.size, 1);
    win.selected = [first];
    assert.equal(submenuState(h, 0, win.selected).acceltext, label);
    h.respond = () => list([resultFor(first, 11)]);
    assert.equal(press(), true);
    assert.equal(press(), false, "ignore the shortcut during an update");
    await tick();
    assert.equal(display(h, first), "11");
    win.document.activeElement.id = win.ZoteroPane.itemsView.id = "item-tree-main-recentlyRead";
    win.selected = [first, makeItem("NOTE", { regular: false }), second];
    h.respond = () => list([resultFor(first, 12), resultFor(second, 23, workID(2))]);
    assert.equal(press({ key: "u" }), true);
    await tick();
    assert.deepEqual(h.calls.http.map(doiValues), [
      ["10.1000/attention"], ["10.1000/attention", "10.1000/second"]
    ]);
    assert.deepEqual([display(h, first), display(h, second)], ["12", "23"]);
    h.plugin.detachWindow(win);
    assert.equal(listeners.size, 0);
    h.plugin.attachWindow(win);
    assert.equal(listeners.size, 1);
    await h.plugin.stop();
    assert.equal(listeners.size, 0);
  });

  test(`${platform} leaves other keys, tabs, editors and ineligible selections alone`, async () => {
    const { h, win, press } = shortcutHarness(platform);
    await h.plugin.start();
    assert.equal(press(), false);
    win.selected = [makeItem("NOTE", { regular: false })];
    assert.equal(press(), false);
    win.selected = [makeItem()];
    for (const keys of [{ key: "S" }, { shiftKey: false },
      { metaKey: false, ctrlKey: false }, { metaKey: true, ctrlKey: true },
      { metaKey: platform === "Windows", ctrlKey: platform === "macOS" },
      { altKey: true }, { repeat: true }, { isComposing: true }, { defaultPrevented: true }]) {
      assert.equal(press(keys), false, JSON.stringify(keys));
    }
    h.plugin.Zotero.locked = true;
    assert.equal(press(), false);
    h.plugin.Zotero.locked = false;
    h.plugin.Zotero.Keys = { getCommand: key => key === "U" ? "sync" : undefined };
    assert.equal(press(), false);
    assert.equal(submenuState(h, 0, win.selected).acceltext, undefined);
    h.plugin.Zotero.Keys = undefined;
    win.Zotero_Tabs.selectedType = "reader";
    assert.equal(press(), false);
    win.Zotero_Tabs.selectedType = "library";
    win.document.activeElement = { id: "quick-search", localName: "input" };
    assert.equal(press(), false);
    await tick();
    assert.equal(h.calls.http.length, 0);
    await h.plugin.stop();
  });
}

test("Windows receives Ctrl+Shift+U before a child can stop propagation", async () => {
  const { h, win, press, listeners } = shortcutHarness("Windows");
  const item = makeItem();
  win.selected = [item];
  h.respond = () => list([resultFor(item, 16)]);
  await h.plugin.start();
  assert.equal(press({ code: "KeyU" }, true), true);
  await tick();
  assert.equal(display(h, item), "16");
  assert.equal(h.calls.http.length, 1);
  await h.plugin.stop();
  assert.equal(listeners.size, 0);
});

test("Windows recognizes the U key and focused rows even with a retargeted event", async () => {
  const { h, win, press } = shortcutHarness("Windows");
  const item = makeItem(), row = { id: "row-42" };
  const view = win.ZoteroPane.itemsView, table = win.document.activeElement;
  view.domEl = { contains: node => node === table || node === row };
  win.selected = [item];
  h.respond = () => list([resultFor(item, 27)]);
  await h.plugin.start();
  assert.equal(press({ key: "Unidentified", code: "KeyU" }), true);
  await tick();
  win.document.activeElement = row;
  assert.equal(press({ originalTarget: row, target: view.domEl }), true);
  await tick();
  win.document.activeElement = win.document.documentElement = { id: "main-window" };
  assert.equal(press({ originalTarget: row }), true);
  await tick();
  assert.equal(display(h, item), "27");
  assert.equal(h.calls.http.length, 3);
  await h.plugin.stop();
});

test("Windows leaves editors, other panes and composing keystrokes alone", async () => {
  const { h, win, press } = shortcutHarness("Windows");
  const input = { closest: selector => selector.includes("input") ? input : null };
  const editor = { isContentEditable: true };
  const table = win.document.activeElement;
  win.ZoteroPane.itemsView.domEl = { contains: node => [input, editor, table].includes(node) };
  win.selected = [makeItem()];
  await h.plugin.start();
  assert.equal(press({ key: "Process", code: "KeyU", isComposing: true }), false);
  assert.equal(press({ originalTarget: input }), false);
  for (const focus of [input, editor, { id: "collection-tree" }, { id: "search-field" }]) {
    win.document.activeElement = focus;
    assert.equal(press({ originalTarget: table, target: table }), false);
  }
  assert.equal(h.calls.http.length, 0);
  await h.plugin.stop();
});

test("Linux leaves both shortcut combinations unbound", async () => {
  const { h, win, listeners, press } = shortcutHarness("Linux");
  win.selected = [makeItem()];
  await h.plugin.start();
  assert.equal(listeners.size, 0);
  assert.equal(submenuState(h, 0, win.selected).acceltext, undefined);
  assert.equal(press({ ctrlKey: true }), false);
  assert.equal(press({ metaKey: true }), false);
  await h.plugin.stop();
});

test("canceling either record-link dialog leaves saved data unchanged", async () => {
  for (const stage of ["input", "confirmation"]) {
    const item = makeItem();
    const h = makeHarness({ initialNote: seed(item, 17) });
    await h.plugin.start();
    const before = h.notes.get(noteStorePath);
    h.onPrompt = ({ input }) => {
      assert.ok(h.plugin.activeTask instanceof Promise, "shutdown must see an active task before a modal dialog opens");
      assert.equal(h.plugin.busy, true);
      input.value = workID(2);
      return stage !== "input";
    };
    h.respond = () => response(200, resultFor(item, 21, workID(2)));
    h.onConfirm = () => false;
    await h.plugin.linkItems([item]);
    assert.equal(h.calls.http.length, stage === "input" ? 0 : 1);
    assert.equal(h.calls.confirms.length, stage === "input" ? 0 : 1);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 0);
    assert.equal(h.notes.get(noteStorePath), before);
    assert.equal(display(h, item), "17");
    assert.equal(h.plugin.busy, false);
    assert.equal(h.plugin.pending.size, 0);
    await h.plugin.stop();
  }
});

test("record links accept only OpenAlex work URLs or complete work IDs", async () => {
  const id = workID(875);
  const accepted = [
    id, "  " + id.toLowerCase() + "  ",
    "https://openalex.org/" + id,
    "https://openalex.org/works/" + id + "?view=summary#details",
    "https://api.openalex.org/works/" + id
  ];
  const rejected = [
    "", "Attention Is All You Need", id.slice(1), id + "a", "10.1000/attention",
    "https://example.com/works/" + id,
    "https://openalex.org.evil.example/" + id,
    "https://openalex.org@evil.example/" + id,
    "https://openalex.org/authors/" + id,
    "https://openalex.org/" + id + "/unexpected",
    "https://openalex.org/" + id + "\nExtra text"
  ];
  for (const text of [...accepted, ...rejected]) {
    const h = makeHarness(), item = makeItem();
    await h.plugin.start();
    h.onPrompt = ({ input }) => { input.value = text; return true; };
    h.onConfirm = () => false;
    h.respond = call => {
      assert.equal(call.method, "GET");
      assert.equal(call.parsed.pathname, "/works/" + id);
      return response(200, resultFor(item, 0, id));
    };
    await h.plugin.linkItems([item]);
    const valid = accepted.includes(text);
    assert.equal(h.calls.http.length, valid ? 1 : 0, text);
    assert.equal(h.calls.confirms.length, valid ? 1 : 0, text);
    assert.equal(h.calls.alerts.length, valid ? 0 : 1, text);
    assert.equal(h.calls.write.length, 0);
    await h.plugin.stop();
  }
});

test("confirmed linking fetches a chosen version once while subsequent updates search the local title again", async () => {
  const item = makeItem("DRUGAGNT", { fields: { title: "DrugAgent: Reliable multi-agent aggregation under conflicting biomedical evidence", DOI: "", date: "2026" } });
  const initial = seed(item, 17);
  initial.items["1:DRUGAGNT"].status = "no-match";
  const id = workID(0xabcdef);
  const remote = { ...resultFor(item, 0, id), title: "DrugAgent: Reliable Multi-Agent Integration of Conflicting Biomedical Evidence for Drug-Target Interaction Assessment",
    publication_year: 1999, authorships: [{ author_position: "first", raw_author_name: "Different Author", author: { display_name: "Different Author" } }] };
  const h = makeHarness({ initialNote: initial, prefs: new Map([[apiKeyPref, "fake-secret"]]) });
  await h.plugin.start();
  assert.equal(display(h, item), "-");
  h.onPrompt = ({ input }) => {
    assert.equal(input.value, "", "legacy IDs must not prefill a one-time lookup");
    input.value = "https://openalex.org/" + id;
    return true;
  };
  h.onConfirm = ({ message }) => {
    for (const text of [item.fields.title, remote.title, "Different Author", "1999", "0"]) assert.ok(message.includes(text), text);
    return true;
  };
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/works/" + id);
    assert.equal(call.options.headers.Authorization, "Bearer fake-secret");
    return response(200, remote);
  };
  await h.plugin.linkItems([item]);
  assert.equal(display(h, item), "0");
  const record = h.plugin.cached(item);
  assert.equal(record.status, undefined);
  assert.equal(record.title, match.normalizeTitle(item.fields.title));
  assert.deepEqual(record.identifiers, []);
  assert.deepEqual(Object.keys(record).sort(), ["count", "identifiers", "title", "updatedAt"]);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.calls.write.length, 1);
  await h.plugin.stop();

  const restarted = makeHarness({ notes: h.notes, prefs: h.prefs });
  await restarted.plugin.start();
  assert.equal(display(restarted, item), "0");
  restarted.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/works");
    assert.match(call.filter, /^display_name:/);
    assert.ok(!call.url.includes(id));
    return list([resultFor(item, 8, workID(42))]);
  };
  await restarted.plugin.updateItems([item]);
  assert.equal(restarted.calls.http.length, 1);
  assert.equal(display(restarted, item), "8");
  assert.ok(!restarted.notes.get(noteStorePath).includes(workID(42)));
  await restarted.plugin.stop();
});

test("unknown or invalid linked records cannot overwrite a previous citation count", async () => {
  const item = makeItem(), id = workID(2), valid = resultFor(item, 20, id);
  const responses = [response(404, { error: "Paper not found" }), response(400, { error: "Bad Request" }),
    response(200, { ...valid, id: "https://openalex.org/" + workID(3) }),
    response(200, { ...valid, cited_by_count: undefined }),
    response(200, { ...valid, cited_by_count: -1 }),
    response(200, { ...valid, title: "" }),
    response(200, { ...valid, title: "   " }),
    response(200, [valid])];
  for (const result of responses) {
    const h = makeHarness({ initialNote: seed(item, 17) });
    await h.plugin.start();
    const before = h.notes.get(noteStorePath);
    h.onPrompt = ({ input }) => { input.value = id; return true; };
    h.respond = () => result;
    await h.plugin.linkItems([item]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.confirms.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    if (result.status === 400) {
      assert.match(h.calls.alerts[0].message, /400/);
      assert.doesNotMatch(h.calls.alerts[0].message, /title query|skipped/i);
    }
    assert.equal(display(h, item), "17");
    assert.equal(h.notes.get(noteStorePath), before);
    await h.plugin.stop();
  }
});

test("record linking rechecks item identity and deletion before committing", async () => {
  for (const stage of ["request", "confirmation"]) {
    for (const change of ["title", "DOI", "deleted"]) {
      const item = makeItem(), id = workID(2), remote = resultFor(item, 20, id);
      const h = makeHarness({ initialNote: seed(item, 17) });
      await h.plugin.start();
      const before = h.notes.get(noteStorePath);
      const mutate = () => {
        if (change === "deleted") item.deleted = true;
        else item.fields[change] = change === "title" ? "A different paper" : "10.1000/different";
      };
      h.onPrompt = ({ input }) => { input.value = id; return true; };
      h.respond = () => { if (stage === "request") mutate(); return response(200, remote); };
      h.onConfirm = () => { if (stage === "confirmation") mutate(); return true; };
      await h.plugin.linkItems([item]);
      assert.equal(h.calls.write.length, 0, stage + ":" + change);
      assert.equal(h.calls.alerts.length, 1, stage + ":" + change);
      assert.equal(h.notes.get(noteStorePath), before);
      await h.plugin.stop();
    }
  }
});

test("record linking and batch updating share a busy guard and stop prevents late linking", async () => {
  const item = makeItem(), id = workID(2), gate = deferred();
  const h = makeHarness({ initialNote: seed(item, 17) });
  await h.plugin.start();
  h.onPrompt = ({ input }) => { input.value = id; return true; };
  h.respond = () => gate.promise;
  const linking = h.plugin.linkItems([item]);
  await tick();
  assert.equal(h.plugin.busy, true);
  assert.equal(submenuState(h, 0, [item]).enabled, false);
  assert.equal(submenuState(h, 1, [item]).enabled, false);
  await h.plugin.updateItems([item]);
  await h.plugin.linkItems([item]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.prompts.length, 1);
  const stopping = h.plugin.stop();
  gate.resolve(response(200, resultFor(item, 20, id)));
  await Promise.all([linking, stopping]);
  assert.equal(h.calls.confirms.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.calls.cancelled, 1);
  assert.equal(h.plugin.pending.size, 0);

  const h2 = makeHarness(), gate2 = deferred();
  await h2.plugin.start();
  h2.respond = () => gate2.promise;
  const updating = h2.plugin.updateItems([item]);
  await tick();
  await h2.plugin.linkItems([item]);
  assert.equal(h2.calls.prompts.length, 0);
  gate2.resolve(list([resultFor(item, 5)]));
  await updating;
  await h2.plugin.stop();
});

test("record-link write failures preserve the old record and release the busy state", async () => {
  const item = makeItem(), id = workID(2);
  const h = makeHarness({ initialNote: seed(item, 17), writeError: new Error("Could not save note") });
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  h.onPrompt = ({ input }) => { input.value = id; return true; };
  h.onConfirm = () => true;
  h.respond = () => response(200, resultFor(item, 20, id));
  await h.plugin.linkItems([item]);
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(display(h, item), "17");
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(h.plugin.busy, false);
  assert.equal(h.plugin.pending.size, 0);
  await h.plugin.stop();
});

test("Citations Updated displays existing zero and no-match records in local time without querying or rewriting", async () => {
  await inToronto(async () => {
    const zero = makeItem("ZERO"), missing = makeItem("MISSING");
    const initial = seed(zero, 0);
    initial.items["1:ZERO"].updatedAt = "2026-11-14T01:08:44.033Z";
    initial.items["1:MISSING"] = {
      title: match.normalizeTitle(missing.fields.title), identifiers: match.identifiers(missing.fields),
      status: "no-match", updatedAt: "2026-07-01T00:05:00.000Z"
    };
    const h = makeHarness({ initialNote: initial });
    await h.plugin.start();
    assert.equal(h.column.label, "Cited By");
    assert.equal(h.updatedColumn.label, "Citations Updated");
    assert.equal(h.updatedColumn.hidden, false);
    assert.equal(h.updatedColumn.sortReverse, true);
    assert.equal(updatedDisplay(h, zero), new Date("2026-11-14T01:08:44.033Z").toLocaleString());
    assert.equal(updatedDisplay(h, missing), new Date("2026-07-01T00:05:00.000Z").toLocaleString());
    assert.equal(display(h, zero), "0");
    assert.equal(display(h, missing), "-");
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);

    const synced = structuredClone(initial.items);
    synced["1:ZERO"].updatedAt = "2026-11-14T02:09:00.000Z";
    h.noteStore.receiveSyncedRecords(synced);
    assert.equal(updatedDisplay(h, zero), new Date("2026-11-14T02:09:00.000Z").toLocaleString());
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.ok(h.calls.refresh > 0);
    await h.plugin.stop();
    assert.deepEqual(new Set(h.calls.unregisterColumns), new Set(["test-column", "test-updated-column"]));
    assert.equal(h.calls.unregisterColumns.length, 2);
  });
});

test("Citations Updated leaves unknown, stale, non-paper and invalid timestamp cells empty", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const unknown = makeItem("UNKNOWN"), changedTitle = makeItem("TITLE"), changedDOI = makeItem("DOI");
  const note = makeItem("NOTE", { regular: false }), invalid = makeItem("INVALID"), absent = makeItem("ABSENT");
  for (const item of [changedTitle, changedDOI, note, invalid, absent]) {
    h.plugin.records[h.plugin.key(item)] = seed(item).items[h.plugin.key(item)];
  }
  changedTitle.fields.title = "A changed paper title";
  changedDOI.fields.DOI = "10.1000/changed";
  h.plugin.records["1:INVALID"].updatedAt = "not a date";
  delete h.plugin.records["1:ABSENT"].updatedAt;
  h.plugin.pending.add(h.plugin.key(unknown));
  for (const item of [unknown, changedTitle, changedDOI, note, invalid, absent]) {
    assert.equal(updatedDisplay(h, item), "", item.key);
  }
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  await h.plugin.stop();
});

test("Citations Updated sorts by the instant across a repeated local DST hour and puts unknowns last descending", async () => {
  await inToronto(async () => {
    const h = makeHarness();
    await h.plugin.start();
    const earlier = makeItem("EARLIER"), later = makeItem("LATER"), unknown = makeItem("UNKNOWN");
    const records = [
      [earlier, "2026-11-01T05:50:00.000Z"],
      [later, "2026-11-01T06:10:00.000Z"]
    ];
    for (const [item, updatedAt] of records) {
      h.plugin.records[h.plugin.key(item)] = { ...seed(item).items[h.plugin.key(item)], updatedAt };
    }
    assert.equal(updatedDisplay(h, earlier), new Date("2026-11-01T05:50:00.000Z").toLocaleString());
    assert.equal(updatedDisplay(h, later), new Date("2026-11-01T06:10:00.000Z").toLocaleString());
    for (const locale of ["en-US", "zh-CN"]) {
      const collation = new Intl.Collator(locale, { numeric: false });
      const sorted = [unknown, earlier, later].sort((a, b) => nativeColumnCompare(
        h.updatedColumn.dataProvider(a), h.updatedColumn.dataProvider(b), collation, -1));
      assert.deepEqual(sorted.map(item => item.key), ["LATER", "EARLIER", "UNKNOWN"]);
      assert.ok(nativeColumnCompare(h.updatedColumn.dataProvider(earlier), h.updatedColumn.dataProvider(later), collation, 1) < 0);
    }
    await h.plugin.stop();
  });
});

test("Citations Updated retains the previous time while pending or failed and advances on a saved successful lookup", async () => {
  await inToronto(async () => {
    const item = makeItem();
    const initial = seed(item, 17);
    initial.items["1:ITEM1"].updatedAt = "2026-11-14T01:00:00.000Z";
    const h = makeHarness({ initialNote: initial }), gate = deferred();
    h.clock = Date.parse("2026-11-14T02:00:00.000Z");
    h.respond = () => gate.promise;
    await h.plugin.start();
    const update = h.plugin.updateItems([item]);
    await tick();
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T01:00:00.000Z").toLocaleString());
    gate.resolve(list([resultFor(item, 17)]));
    await update;
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:00:00.000Z").toLocaleString(), "unchanged citation counts still count as a successful refresh");
    const savedTime = h.plugin.cached(item).updatedAt;
    assert.equal(savedTime, "2026-11-14T02:00:00.000Z");

    h.clock = Date.parse("2026-11-14T03:00:00.000Z");
    h.respond = () => response(429, {});
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.alerts.length, 1);
    assert.equal(h.plugin.cached(item).updatedAt, savedTime);
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:00:00.000Z").toLocaleString());
    assert.equal(h.calls.write.length, 1);
    await h.plugin.stop();
  });
});

test("Citations Updated advances on confirmed no-match and manual linking but not canceled linking", async () => {
  await inToronto(async () => {
    const item = makeItem("LINKTIME", { fields: { DOI: "" } });
    const h = makeHarness();
    h.clock = Date.parse("2026-11-14T01:15:00.000Z");
    h.respond = call => noTitleCandidate(call);
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "-");
    assert.equal(updatedDisplay(h, item), new Date(h.clock).toLocaleString());
    h.clock = Date.parse("2026-11-14T02:30:00.000Z");
    const id = workID(2);
    h.onPrompt = ({ input }) => { input.value = id; return true; };
    h.onConfirm = () => true;
    h.respond = () => response(200, { ...resultFor(item, 0, id), title: "A manually chosen different title" });
    await h.plugin.linkItems([item]);
    assert.equal(display(h, item), "0");
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:30:00.000Z").toLocaleString());
    const before = h.notes.get(noteStorePath);
    h.clock = Date.parse("2026-11-14T03:30:00.000Z");
    h.onConfirm = () => false;
    await h.plugin.linkItems([item]);
    assert.equal(h.notes.get(noteStorePath), before);
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:30:00.000Z").toLocaleString());
    await h.plugin.stop();
  });
});

test("a newly imported paper is updated after the quiet period through the existing note and columns", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem());
  h.respond = () => list([resultFor(item, 0)]);
  await h.plugin.start();
  assert.equal(h.calls.registerObservers.length, 1);
  assert.deepEqual(h.calls.registerObservers[0].types, ["item"]);
  await h.notify("add", [item.id]);
  assert.equal(h.calls.http.length, 0);
  assert.equal(display(h, item), "");
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(h.calls.getItems, [[item.id]]);
  assert.deepEqual(h.calls.loadDataTypes, [{ ids: [item.id], types: ["itemData", "creators"] }]);
  assert.equal(h.calls.http[0].method, "GET");
  assert.equal(h.calls.write.length, 1);
  assert.equal(display(h, item), "0");
  assert.ok(updatedDisplay(h, item));
  assert.equal(h.plugin.autoImports.size, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("import notifications debounce, deduplicate and batch new papers", async () => {
  const h = controlAutoTimers(makeHarness());
  const items = Array.from({ length: 3 }, (_, i) => h.addItem(makeItem("AUTO" + i, {
    fields: { title: "New imported paper " + i, DOI: "10.1000/auto" + i }
  })));
  const papers = new Map(items.map((item, i) => [item.fields.DOI, resultFor(item, i, workID(i + 1))]));
  h.respond = call => list(doiValues(call).map(id => papers.get(id)));
  await h.plugin.start();
  await h.notify("add", [items[0].id, items[1].id, items[0].id]);
  const firstTimer = h.plugin.autoTimer;
  await h.notify("add", [items[1].id, items[2].id]);
  assert.notEqual(h.plugin.autoTimer, firstTimer, "a later import resets the quiet period");
  const secondTimer = h.plugin.autoTimer;
  await h.notify("modify", [items[0].id]);
  assert.notEqual(h.plugin.autoTimer, secondTimer, "metadata changes also reset the quiet period");
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(new Set(doiValues(h.calls.http[0])), new Set(papers.keys()));
  assert.deepEqual(items.map(item => display(h, item)), ["0", "1", "2"]);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("startup, sync, unrelated changes, notes, attachments, feeds and read-only libraries cause no auto requests", async () => {
  const h = controlAutoTimers(makeHarness());
  const existing = h.addItem(makeItem("EXISTING"));
  const synced = h.addItem(makeItem("SYNCED"));
  const conflict = h.addItem(makeItem("CONFLICT"));
  h.libraries.set(2, { libraryType: "group", editable: false });
  h.libraries.set(3, { libraryType: "feed", editable: true });
  const ignored = [
    makeItem("NOTE", { regular: false }), makeItem("ATTACHMENT", { regular: false }),
    makeItem("FEED", { feed: true }), makeItem("FEEDLIB", { libraryID: 3 }),
    makeItem("READONLY", { libraryID: 2 }), makeItem("DELETED", { deleted: true })
  ].map(h.addItem);
  await h.plugin.start();
  assert.equal(h.calls.getItems.length, 0, "startup must not scan old papers");
  assert.equal(h.timers.size, 0);
  await h.notify("modify", [existing.id]);
  await h.notify("add", [existing.id], {}, "collection-item");
  await h.notify("add", [synced.id], { skipAutoSync: true });
  await h.notify("add", [conflict.id], { [conflict.id]: { skipRenameFile: true } });
  await h.notify("modify", [synced.id, conflict.id]);
  assert.equal(h.timers.size, 0);
  await h.notify("add", ignored.map(item => item.id));
  if (h.timers.size) await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("an untitled new item stays dormant until imported metadata becomes ready", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("UNTITLED", { fields: { title: "", DOI: "" } }));
  await h.plugin.start();
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.timers.size, 0, "empty metadata must not cause timer polling");
  assert.equal(h.plugin.autoImports.size, 1);
  item.fields.title = "Attention Is All You Need";
  item.fields.DOI = "10.1000/attention";
  h.respond = () => list([resultFor(item, 12)]);
  await h.notify("modify", [item.id]);
  await h.fireAutoTimer();
  assert.equal(display(h, item), "12");
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("imports queued during manual updates or links wait and resume after the manual task", async () => {
  for (const action of ["updateItems", "linkItems"]) {
    const h = controlAutoTimers(makeHarness()), gate = deferred();
    const manual = h.addItem(makeItem("MANUAL"));
    const imported = h.addItem(makeItem("IMPORTED", { fields: { DOI: "10.1000/imported" } }));
    h.onPrompt = ({ input }) => { input.value = workID(1); return true; };
    h.onConfirm = () => true;
    h.respond = (call, index) => index === 0 ? gate.promise : list([resultFor(imported, 8)]);
    await h.plugin.start();
    const manualTask = h.plugin[action]([manual]);
    await tick();
    await h.notify("add", [imported.id]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.timers.size, 0, "busy tasks must not cause queue polling");
    assert.equal(h.plugin.autoImports.size, 1);
    gate.resolve(action === "updateItems" ? list([resultFor(manual, 4)]) : response(200, resultFor(manual, 4)));
    await manualTask;
    await h.fireAutoTimer();
    assert.equal(h.calls.http.length, 2);
    assert.equal(display(h, imported), "8");
    assert.equal(h.plugin.autoImports.size, 0);
    await h.plugin.stop();
  }
});

test("a manual count or no-match saved before the import timer prevents a duplicate query", async () => {
  for (const noMatch of [false, true]) {
    const h = controlAutoTimers(makeHarness());
    const item = h.addItem(makeItem("ALREADYUPDATED", { fields: { DOI: noMatch ? "" : "10.1000/manual" } }));
    h.respond = call => noMatch ? noTitleCandidate(call) : list([resultFor(item, 3)]);
    await h.plugin.start();
    await h.notify("add", [item.id]);
    await h.plugin.updateItems([item]);
    const requests = h.calls.http.length;
    if (h.timers.size) await h.fireAutoTimer();
    assert.equal(h.calls.http.length, requests);
    assert.equal(display(h, item), noMatch ? "-" : "3");
    assert.equal(h.plugin.autoImports.size, 0);
    await h.plugin.stop();
  }
});

test("an existing valid count or dash skips the automatic lookup after deferred loading", async () => {
  for (const noMatch of [false, true]) {
    const item = makeItem("EXISTINGRECORD");
    const initialNote = seed(item, 0);
    if (noMatch) {
      delete initialNote.items["1:EXISTINGRECORD"].count;
      initialNote.items["1:EXISTINGRECORD"].status = "no-match";
    }
    const h = controlAutoTimers(makeHarness({ initialNote }));
    h.addItem(item);
    await h.plugin.start();
    await h.notify("add", [item.id]);
    assert.equal(h.plugin.autoImports.size, 1);
    await h.fireAutoTimer();
    assert.equal(h.calls.getItems.length, 1);
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(display(h, item), noMatch ? "-" : "0");
    assert.equal(h.plugin.autoImports.size, 0);
    await h.plugin.stop();
  }
});

test("another paper imported during an automatic request runs afterward with shared request spacing", async () => {
  const prefs = new Map([[apiKeyPref, "auto-test-api-key"]]);
  const h = controlAutoTimers(makeHarness({ prefs })), gate = deferred();
  const first = h.addItem(makeItem("FIRSTAUTO"));
  const second = h.addItem(makeItem("SECONDAUTO", { fields: { DOI: "10.1000/second" } }));
  h.respond = (call, index) => index === 0 ? gate.promise : list([resultFor(second, 8)]);
  await h.plugin.start();
  await h.notify("add", [first.id]);
  const firstTask = h.fireAutoTimer();
  await tick();
  await h.notify("add", [second.id]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.timers.size, 0);
  gate.resolve(list([resultFor(first, 4)]));
  await firstTask;
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 2);
  assert.equal(h.calls.http[0].options.headers.Authorization, "Bearer auto-test-api-key");
  assert.equal(h.calls.http[1].options.headers.Authorization, "Bearer auto-test-api-key");
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1100);
  assert.deepEqual(doiValues(h.calls.http[1]), ["10.1000/second"]);
  assert.deepEqual([display(h, first), display(h, second)], ["4", "8"]);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("an unloaded native item is resolved asynchronously without failing the add notification", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("UNLOADED"));
  h.unloadedItems = true;
  h.respond = () => list([resultFor(item, 9)]);
  await h.plugin.start();
  await h.notify("add", [item.id]);
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.errors.length, 0);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.equal(display(h, item), "9");
  assert.equal(h.calls.errors.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("a manual task starting during deferred item loading does not lose the auto queue", async () => {
  const h = controlAutoTimers(makeHarness()), loading = deferred(), request = deferred();
  const imported = h.addItem(makeItem("LOADING", { fields: { DOI: "10.1000/loading" } }));
  const manual = h.addItem(makeItem("MANUALRACE"));
  h.beforeGetItems = () => loading.promise;
  h.respond = (call, index) => index === 0 ? request.promise : list([resultFor(imported, 8)]);
  await h.plugin.start();
  await h.notify("add", [imported.id]);
  const firstAutoTask = h.fireAutoTimer();
  await tick();
  const manualTask = h.plugin.updateItems([manual]);
  await tick();
  loading.resolve();
  await firstAutoTask;
  assert.equal(h.calls.http.length, 1, "only the manual request can run while busy");
  assert.equal(h.plugin.autoImports.size, 1);
  assert.equal(h.timers.size, 0);
  request.resolve(list([resultFor(manual, 4)]));
  await manualTask;
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 2);
  assert.equal(display(h, imported), "8");
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("writing the citation note does not create an automatic request loop", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("AUTONOTE"));
  const note = h.addItem(makeItem("CITATIONNOTE", { regular: false }));
  h.respond = () => list([resultFor(item, 6)]);
  h.beforeWrite = async () => {
    await h.notify("add", [note.id]);
    await h.notify("modify", [note.id]);
  };
  await h.plugin.start();
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  if (h.timers.size) await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("an unchanged failed auto lookup reports once without automatically retrying", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("AUTOERROR"));
  h.respond = () => response(401, {});
  await h.plugin.start();
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.notify("modify", [item.id]);
  assert.equal(h.timers.size, 0);
  await h.plugin.stop();
});

test("metadata changed during an auto query is looked up again after the current query ends", async () => {
  const h = controlAutoTimers(makeHarness()), gate = deferred();
  const item = h.addItem(makeItem("CHANGING"));
  const oldPaper = resultFor(item, 3);
  h.respond = (call, index) => index === 0 ? gate.promise : list([resultFor(item, 15)]);
  await h.plugin.start();
  await h.notify("add", [item.id]);
  const firstTask = h.fireAutoTimer();
  await tick();
  item.fields.title = "New metadata describes a completely different research paper";
  item.fields.DOI = "10.1000/changed";
  await h.notify("modify", [item.id]);
  assert.equal(h.timers.size, 0);
  gate.resolve(list([oldPaper]));
  await firstTask;
  assert.equal(display(h, item), "", "the old response cannot be saved under the changed identity");
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 2);
  assert.deepEqual(doiValues(h.calls.http[1]), ["10.1000/changed"]);
  assert.equal(display(h, item), "15");
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("trash and delete notifications remove imports before a request", async () => {
  const h = controlAutoTimers(makeHarness());
  const trashed = h.addItem(makeItem("TRASHED")), deleted = h.addItem(makeItem("REMOVED"));
  await h.plugin.start();
  await h.notify("add", [trashed.id, deleted.id]);
  await h.notify("trash", [trashed.id]);
  await h.notify("delete", [deleted.id]);
  if (h.timers.size) await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("trash or hard delete during an automatic batch skips that paper while saving the other paper", async () => {
  for (const event of ["trash", "delete"]) {
    const h = controlAutoTimers(makeHarness()), gate = deferred();
    const removed = h.addItem(makeItem("REMOVEDMIDBATCH"));
    const survivor = h.addItem(makeItem("SURVIVOR", { fields: { DOI: "10.1000/survivor" } }));
    h.respond = () => gate.promise;
    await h.plugin.start();
    await h.notify("add", [removed.id, survivor.id]);
    const autoTask = h.fireAutoTimer();
    await tick();
    assert.equal(h.calls.http.length, 1);
    if (event === "trash") removed.deleted = true;
    else h.nativeItems.delete(removed.id);
    await h.notify(event, [removed.id]);
    gate.resolve(list([resultFor(removed, 99), resultFor(survivor, 7, workID(2))]));
    await autoTask;
    assert.equal(h.calls.http.length, 1, "the removed paper must not fall back to title search");
    assert.equal(h.calls.write.length, 1);
    assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:SURVIVOR"]);
    assert.equal(h.plugin.records["1:REMOVEDMIDBATCH"], undefined);
    assert.equal(display(h, survivor), "7");
    assert.equal(h.calls.alerts.length, 0, "removing a pending import is not a failed lookup");
    assert.equal(h.plugin.autoImports.size, 0);
    assert.equal(h.timers.size, 0);
    await h.plugin.stop();
  }
});

test("trash or hard delete during an automatic title lookup saves neither its count nor a no-match marker", async () => {
  for (const event of ["trash", "delete"]) {
    for (const noMatch of [false, true]) {
      const h = controlAutoTimers(makeHarness()), gate = deferred();
      const removed = h.addItem(makeItem("REMOVEDMIDTITLE", { fields: { DOI: "" } }));
      const survivor = h.addItem(makeItem("TITLESURVIVOR", { fields: { DOI: "10.1000/survivor" } }));
      h.respond = call => {
        if (call.filter?.startsWith("doi:")) return list([resultFor(survivor, 8)]);
        return gate.promise;
      };
      await h.plugin.start();
      await h.notify("add", [removed.id, survivor.id]);
      const autoTask = h.fireAutoTimer();
      await tick();
      assert.equal(h.calls.http.length, 2);
      assert.equal(display(h, survivor), "8");
      if (event === "trash") removed.deleted = true;
      else h.nativeItems.delete(removed.id);
      await h.notify(event, [removed.id]);
      gate.resolve(list(noMatch ? [] : [resultFor(removed, 99)]));
      await autoTask;
      assert.equal(h.calls.write.length, 1, "only the surviving paper's earlier batch result is saved");
      assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:TITLESURVIVOR"]);
      assert.equal(h.plugin.records["1:REMOVEDMIDTITLE"], undefined);
      assert.equal(h.calls.alerts.length, 0, "a removed title job must not contribute a stale failure");
      assert.equal(h.plugin.autoImports.size, 0);
      assert.equal(h.timers.size, 0);
      await h.plugin.stop();
    }
  }
});

test("a library becoming read-only during an automatic request prevents that paper's note write", async () => {
  const h = controlAutoTimers(makeHarness()), gate = deferred();
  h.libraries.set(2, { libraryType: "group", editable: true });
  const restricted = h.addItem(makeItem("NOWREADONLY", { libraryID: 2 }));
  const survivor = h.addItem(makeItem("EDITABLE", { fields: { DOI: "10.1000/editable" } }));
  h.respond = () => gate.promise;
  await h.plugin.start();
  await h.notify("add", [restricted.id, survivor.id]);
  const autoTask = h.fireAutoTimer();
  await tick();
  h.libraries.get(2).editable = false;
  gate.resolve(list([resultFor(restricted, 99), resultFor(survivor, 6, workID(2))]));
  await autoTask;
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.write.length, 1);
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:EDITABLE"]);
  assert.equal(h.plugin.records["2:NOWREADONLY"], undefined);
  assert.equal(display(h, survivor), "6");
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  assert.equal(h.timers.size, 0);
  await h.plugin.stop();
});

test("stop removes the import observer and pending timer without running a lookup", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("STOPQUEUED"));
  await h.plugin.start();
  await h.notify("add", [item.id]);
  assert.equal(h.timers.size, 1);
  await h.plugin.stop();
  assert.equal(h.timers.size, 0);
  assert.equal(h.observers.size, 0);
  assert.deepEqual(h.calls.unregisterObservers, [h.calls.registerObservers[0].id]);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.notify("add", [item.id]);
  assert.equal(h.calls.http.length, 0);
});

test("stop cancels an active automatic request and waits for its task to finish", async () => {
  const h = controlAutoTimers(makeHarness()), gate = deferred();
  const item = h.addItem(makeItem("STOPACTIVE"));
  h.respond = () => gate.promise;
  h.onCancel = () => gate.reject(new Error("Request cancelled"));
  await h.plugin.start();
  await h.notify("add", [item.id]);
  const autoTask = h.fireAutoTimer();
  await tick();
  assert.equal(h.calls.http.length, 1);
  await h.plugin.stop();
  await autoTask;
  assert.equal(h.calls.cancelled, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.plugin.autoTask, null);
  assert.equal(h.timers.size, 0);
  assert.equal(h.plugin.autoImports.size, 0);
});

test("stop waits for deferred item or metadata loading and prevents a late automatic request", async () => {
  for (const phase of ["beforeGetItems", "beforeLoadDataTypes"]) {
    const h = controlAutoTimers(makeHarness()), gate = deferred();
    const item = h.addItem(makeItem("STOPLOADING"));
    h[phase] = () => gate.promise;
    await h.plugin.start();
    await h.notify("add", [item.id]);
    h.fireAutoTimer();
    await tick();
    let stopped = false;
    const stopping = h.plugin.stop().then(() => { stopped = true; });
    await tick();
    assert.equal(stopped, false, "stop must await the scheduled item's loading task: " + phase);
    gate.resolve();
    await stopping;
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.plugin.autoTask, null);
    assert.equal(h.timers.size, 0);
  }
});

(async () => {
  for (const { name, run } of tests) {
    try { await run(); }
    catch (error) { console.error("FAIL: " + name); throw error; }
  }
  console.log("OpenAlex main tests passed (" + tests.length + " scenarios).");
})().catch(error => { console.error(error); process.exitCode = 1; });
