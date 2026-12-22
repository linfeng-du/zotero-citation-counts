(function (root) {
  "use strict";

  const TITLE = "OpenAlex Citation Data";
  const MARKER = "ZCCOA1:GZIP:";
  const SCHEMA = { format: "zotero-citation-counts", version: 1, source: "openalex" };
  const LIMIT = 400000;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const validKey = key => /^[A-Z0-9]{8}$/.test(key);
  const object = value => value && typeof value === "object" && !Array.isArray(value);

  function base64Encode(binary) {
    const parts = [];
    for (let i = 0; i < binary.length; i += 3) {
      const a = binary.charCodeAt(i), b = binary.charCodeAt(i + 1), c = binary.charCodeAt(i + 2);
      parts.push(alphabet[a >> 2] + alphabet[((a & 3) << 4) | (Number.isNaN(b) ? 0 : b >> 4)]
        + (Number.isNaN(b) ? "=" : alphabet[((b & 15) << 2) | (Number.isNaN(c) ? 0 : c >> 6)])
        + (Number.isNaN(c) ? "=" : alphabet[c & 63]));
    }
    return parts.join("");
  }

  function base64Decode(text) {
    if (!text || text.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
      throw new Error("Invalid citation note encoding.");
    }
    const parts = [];
    for (let i = 0; i < text.length; i += 4) {
      const a = alphabet.indexOf(text[i]), b = alphabet.indexOf(text[i + 1]);
      const c = alphabet.indexOf(text[i + 2]), d = alphabet.indexOf(text[i + 3]);
      parts.push(String.fromCharCode((a << 2) | (b >> 4)));
      if (c >= 0) parts.push(String.fromCharCode(((b & 15) << 4) | (c >> 2)));
      if (d >= 0) parts.push(String.fromCharCode(((c & 3) << 6) | d));
    }
    return parts.join("");
  }

  class SSCitationNoteStore {
    constructor(deps) {
      Object.assign(this, deps);
      this.records = Object.create(null);
      this.queue = Promise.resolve();
      this.timer = null;
      this.observerID = null;
      this.stopped = false;
      this.recoveryError = null;
    }

    checkRunning() {
      if (this.stopped) {
        const error = new Error("Citation note storage stopped.");
        error.name = "AbortError";
        throw error;
      }
    }

    enqueue(operation) {
      const result = this.queue.then(() => { this.checkRunning(); return operation(); });
      this.queue = result.catch(() => {});
      return result;
    }

    libraries() {
      return this.Zotero.Libraries.getAll().filter(library => ["user", "group"].includes(library.libraryType));
    }

    record(value) {
      const allowed = ["title", "identifiers", "count", "updatedAt", "status"];
      if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))
          || typeof value.title !== "string" || !this.match.normalizeTitle(value.title)
          || !Array.isArray(value.identifiers) || !value.identifiers.every(id => typeof id === "string" && id)
          || typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))
          || (value.status !== undefined && value.status !== "no-match")) {
        throw new Error("Invalid citation record in the data note.");
      }
      const hasCount = Number.isSafeInteger(value.count) && value.count >= 0;
      if (!hasCount && !(value.status === "no-match" && value.count === undefined)) {
        throw new Error("Invalid citation count in the OpenAlex data note.");
      }
      return {
        title: this.match.normalizeTitle(value.title), identifiers: [...value.identifiers],
        ...(hasCount ? { count: value.count } : {}),
        updatedAt: new Date(value.updatedAt).toISOString(),
        ...(value.status === "no-match" ? { status: "no-match" } : {})
      };
    }

    schema(items) {
      const result = Object.create(null);
      if (!object(items)) throw new Error("Invalid citation note records.");
      for (const key of Object.keys(items).sort()) {
        if (!validKey(key)) throw new Error("Invalid Zotero item key in the citation note.");
        result[key] = this.record(items[key]);
      }
      return { ...SCHEMA, items: result };
    }

    async decode(html) {
      if (typeof html !== "string") return null;
      // Note editors can add wrappers, line breaks, or harmless inline markup.
      const text = html.replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;|\s/gi, "");
      const at = text.indexOf(MARKER);
      // A library may sync notes from both plugin generations. Never merge
      // their counts or replace a note containing both payloads.
      if (at < 0) return null;
      const payload = text.slice(at + MARKER.length);
      if (text.includes("SSCC1:GZIP:") || payload.includes(MARKER) || payload.length > LIMIT) {
        throw new Error("Invalid OpenAlex citation note payload.");
      }
      let parsed;
      try {
        const json = await this.Zotero.Utilities.Internal.gunzip(base64Decode(payload));
        parsed = JSON.parse(json);
      }
      catch (_) { throw new Error("Could not read the OpenAlex citation data note."); }
      if (!object(parsed) || parsed.format !== SCHEMA.format || parsed.version !== SCHEMA.version
          || parsed.source !== SCHEMA.source || Object.keys(parsed).some(key => !["format", "version", "source", "items"].includes(key))) {
        throw new Error("Unsupported OpenAlex citation data note format.");
      }
      return this.schema(parsed.items).items;
    }

    async encode(items) {
      const schema = this.schema(items);
      // ASCII JSON avoids splitting multi-byte characters in native stream decoding.
      const json = JSON.stringify(schema).replace(/[\u007f-\uffff]/g, character => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
      const binary = await this.Zotero.Utilities.Internal.gzip(json);
      const html = '<div data-schema-version="9"><p>' + TITLE + '</p>'
        + '<p>Managed by Zotero Citation Counts. Keep this note to sync OpenAlex citation counts. Do not edit its data.</p>'
        + '<pre>' + MARKER + base64Encode(binary) + '</pre></div>';
      if (html.length > LIMIT) {
        throw new Error("The OpenAlex citation data note is too large to save safely for Zotero sync.");
      }
      const decoded = await this.decode(html);
      if (JSON.stringify(this.schema(decoded)) !== JSON.stringify(schema)) {
        throw new Error("Could not verify the citation data note before saving.");
      }
      return html;
    }

    merge(target, source) {
      for (const [key, value] of Object.entries(source)) {
        const previous = target[key];
        if (!previous || value.updatedAt > previous.updatedAt
            || (value.updatedAt === previous.updatedAt && JSON.stringify(value) > JSON.stringify(previous))) {
          target[key] = value;
        }
      }
      return target;
    }

    async read() {
      if (this.recoveryError) throw this.recoveryError;
      const libraries = new Map();
      const records = Object.create(null);
      for (const library of this.libraries()) {
        this.checkRunning();
        const all = await this.Zotero.Items.getAll(library.libraryID, true, false);
        const notes = all.filter(item => item.isNote() && !item.deleted && !item.parentID);
        await this.Zotero.Items.loadDataTypes(notes, ["note"]);
        const owned = [], items = Object.create(null);
        for (const note of notes) {
          const decoded = await this.decode(note.getNote());
          if (decoded !== null) {
            owned.push(note);
            this.merge(items, decoded);
          }
        }
        owned.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        libraries.set(library.libraryID, { library, notes: owned, items });
        for (const [key, value] of Object.entries(items)) records[library.libraryID + ":" + key] = value;
      }
      return { libraries, records };
    }

    publish(records) {
      this.records = records;
      if (!this.stopped) this.onChange?.(records);
      return records;
    }

    async reload() {
      return this.enqueue(async () => this.publish((await this.read()).records));
    }

    scheduleReload() {
      if (this.stopped || this.timer !== null) return;
      this.timer = this.setTimeout(() => {
        this.timer = null;
        void this.reload().catch(error => { if (!this.stopped) this.onError?.(error); });
      }, 50);
    }

    async start() {
      this.checkRunning();
      if (this.observerID === null) {
        this.observerID = this.Zotero.Notifier.registerObserver({
          notify: (event, type) => {
            // Never await here: item.save() waits for notifier callbacks.
            if ((type === "item" && ["add", "modify", "delete", "trash", "refresh"].includes(event))
                || (type === "sync" && event === "finish")) this.scheduleReload();
          }
        }, ["item", "sync"], "zotero-citation-counts-notes");
      }
      return this.reload();
    }

    async write(changes) {
      // Validate and copy before queuing so the caller cannot change a queued write.
      const grouped = new Map();
      if (!object(changes)) throw new Error("Invalid citation updates.");
      for (const [localKey, value] of Object.entries(changes)) {
        const parts = /^([1-9]\d*):([A-Z0-9]{8})$/.exec(localKey);
        if (!parts || !Number.isSafeInteger(Number(parts[1]))) throw new Error("Invalid citation item identity.");
        const id = Number(parts[1]);
        if (!grouped.has(id)) grouped.set(id, Object.create(null));
        grouped.get(id)[parts[2]] = this.record(value);
      }
      return this.enqueue(async () => {
        let snapshot;
        const updates = [];
        this.checkRunning();
        try {
          await this.Zotero.DB.executeTransaction(async () => {
            // Hold the transaction across read/merge/encode as well as save:
            // a sync write must not slip in while compression is awaiting.
            snapshot = await this.read();
            for (const [libraryID, delta] of grouped) {
              const entry = snapshot.libraries.get(libraryID);
              if (!entry || !entry.library.editable) {
                throw new Error("The library is not writable. Citation counts could not be saved to its data note.");
              }
              const items = this.merge({ ...entry.items }, delta);
              const html = await this.encode(items);
              let note = entry.notes[0];
              if (!note) {
                note = new this.Zotero.Item("note");
                note.libraryID = libraryID;
              }
              updates.push({ note, html, libraryID, items, existing: !!note.id });
            }
            for (const { note, html } of updates) {
              this.checkRunning();
              if (note.getNote() !== html) {
                note.setNote(html);
                await note.save({ skipSelect: true });
              }
            }
          });
        }
        catch (error) {
          // Zotero items are mutable cached objects. A rejected transaction
          // must not leave unsaved note text visible to the next read.
          for (const { note, existing } of updates) {
            if (existing) {
              try { await note.reload(["primaryData", "note"], true); }
              catch (_) {
                // A dirty cached item must never be presented as saved data.
                this.recoveryError = new Error("Could not restore the citation data note after a failed save. Restart Zotero before updating citation counts.");
              }
            }
          }
          throw this.recoveryError || error;
        }
        for (const { libraryID, items } of updates) {
          for (const [key, value] of Object.entries(items)) snapshot.records[libraryID + ":" + key] = value;
        }
        return this.publish(snapshot.records);
      });
    }

    async stop() {
      this.stopped = true;
      if (this.timer !== null) this.clearTimeout(this.timer);
      this.timer = null;
      if (this.observerID !== null) this.Zotero.Notifier.unregisterObserver(this.observerID);
      this.observerID = null;
      await this.queue;
    }
  }

  root.SSCitationNoteStore = SSCitationNoteStore;
  if (typeof module !== "undefined" && module.exports) module.exports = SSCitationNoteStore;
})(globalThis);
