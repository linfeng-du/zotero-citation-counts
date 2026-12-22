(function (root) {
  "use strict";

  const FIELDS = "id,title,cited_by_count";
  const SOURCE_FIELDS = FIELDS + ",ids,doi,type,locations,publication_year";
  const TITLE_FIELDS = FIELDS + ",authorships,publication_year";
  const PAGE_SIZE = 100;
  // Leave room for the host and page number below the 8,190 byte request limit.
  const MAX_PATH = 8000;
  const normalizeID = id => typeof id === "string"
    ? id.replace(/^https?:\/\/openalex\.org\//i, "").toUpperCase() : "";
  const unique = works => [...new Map(works.map(w => [normalizeID(w.id), w])).values()];
  const queryError = message => Object.assign(new Error(message), { name: "PaperQueryError" });

  function listPath(field, value, page = 1) {
    const titles = field === "display_name" || field === "search.title";
    const query = field === "search.title"
      ? "search.title=" + encodeURIComponent(value)
      : "filter=" + encodeURIComponent(field + ":" + value);
    return "/works?corpus=all&" + query + "&per_page=" + PAGE_SIZE
      + "&page=" + page + "&select=" + (titles ? TITLE_FIELDS : SOURCE_FIELDS);
  }

  // Generate a small set of search phrases. The original full title is always
  // used to score the candidates, including the part before a colon.
  function searchQuery(title) {
    const words = text => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const colon = title.search(/[:：]/);
    const prefix = colon > 0 ? words(title.slice(0, colon)) : [];
    const rest = words(title.slice(colon + 1));
    const terms = new Set();
    if (prefix.length && prefix.length <= 5) {
      const name = prefix.filter((word, i) => i || word !== "the").join("");
      if (name.length >= 3) terms.add(name);
    }
    if (rest.length) {
      terms.add(rest.slice(0, 4).join(" "));
      if (rest.length > 4) terms.add(rest.slice(-3).join(" "));
    }
    if (!terms.size) terms.add(words(title).slice(0, 6).join(" "));
    return [...terms].filter(Boolean).map(s => '"' + s + '"').join(" OR ");
  }

  class OpenAlexClient {
    constructor(match, request) {
      this.match = match;
      this.request = request;
    }

    static validWork(work) {
      return !!work && /^W\d+$/.test(normalizeID(work.id)) && typeof work.title === "string"
        && !!work.title.trim() && Number.isSafeInteger(work.cited_by_count) && work.cited_by_count >= 0;
    }

    async single(id) {
      if (!/^W\d+$/.test(id)) throw new Error("Invalid OpenAlex Work ID.");
      const work = await this.request("/works/" + id + "?select=" + TITLE_FIELDS);
      if (work === null) throw new Error("No OpenAlex record was found for this Work ID.");
      if (!OpenAlexClient.validWork(work) || normalizeID(work.id) !== id) {
        throw new Error("OpenAlex returned an invalid record or citation count.");
      }
      return work;
    }

    async list(field, value) {
      const out = [];
      for (let page = 1; ; page++) {
        const path = listPath(field, value, page);
        if (path.length > MAX_PATH) throw queryError("This OpenAlex query is too long.");
        const response = await this.request(path);
        const { results, meta } = response || {};
        if (!Array.isArray(results) || results.length > PAGE_SIZE || !Number.isSafeInteger(meta?.count)
            || meta.count < 0 || meta.timed_out || meta.count < out.length + results.length
            || (meta.count > out.length && !results.length)
            || results.some(w => !w || !/^W\d+$/.test(normalizeID(w.id)))) {
          throw new Error("OpenAlex returned an incomplete or invalid response.");
        }
        out.push(...results);
        if (field === "search.title" || out.length === meta.count) return unique(out);
        // Never silently decide uniqueness using a partial filter response.
        if (results.length < PAGE_SIZE || page >= 10) {
          throw queryError("OpenAlex returned too many or incomplete results to verify this query.");
        }
      }
    }

    // Split on both filter cardinality and URL size. Keep all URL variants
    // for one item together so separate chunks cannot produce two winners.
    async batches(field, entries, receive, fail) {
      const format = term => field === "display_name" ? '"' + term + '"' : term;
      const fits = values => values.size <= PAGE_SIZE
        && listPath(field, [...values].map(format).join("|"), 100).length <= MAX_PATH;
      const run = async chunk => {
        if (!chunk.length) return;
        const terms = [...new Set(chunk.flatMap(entry => entry.terms))];
        let works;
        try {
          works = await this.list(field, terms.map(format).join("|"));
        }
        catch (error) {
          if (error.name !== "PaperQueryError") throw error;
          if (chunk.length === 1) return fail(chunk[0].job, error.message, false);
          // Isolate a bad filter value without losing the rest of the batch.
          const mid = Math.floor(chunk.length / 2);
          await run(chunk.slice(0, mid));
          await run(chunk.slice(mid));
          return;
        }
        await receive(chunk, works);
      };
      let chunk = [], values = new Set();
      for (const entry of entries) {
        if (!entry.terms.length) continue;
        if (!fits(new Set([...values, ...entry.terms]))) {
          await run(chunk);
          chunk = [];
          values.clear();
          if (!fits(new Set(entry.terms))) {
            await fail(entry.job, "This OpenAlex query is too long.", false);
            continue;
          }
        }
        chunk.push(entry);
        for (const term of entry.terms) values.add(term);
      }
      await run(chunk);
    }

    async lookup(jobs, { active, commit, fail }) {
      const match = this.match;
      const pending = () => jobs.filter(job => !job.done && active(job));
      const finish = async (job, result, batch) => {
        if (!OpenAlexClient.validWork(result)) {
          await fail(job, "OpenAlex returned an invalid record or citation count.", false);
        }
        else batch.push({ job, result });
      };

      // A missing ID falls through. An ambiguous ID never falls through to a
      // title search, even if one candidate has a much higher citation count.
      const resolve = async (field, entries) => {
        await this.batches(field, entries, async (chunk, works) => {
          const index = new Map(), byURL = field === "locations.landing_page_url";
          for (const work of works) {
            const keys = byURL ? match.workURLs(work) : match.workIdentifiers(work);
            for (const key of keys) {
              const k = byURL ? key : key.toLowerCase();
              if (!index.has(k)) index.set(k, []);
              index.get(k).push(work);
            }
          }
          const batch = [];
          for (const { job, terms, identifier } of chunk) {
            if (!active(job)) continue;
            const pool = unique(terms.flatMap(term =>
              index.get(byURL ? term : field + ":" + term.toLowerCase()) || []));
            if (!pool.length) continue;
            const hits = pool.length === 1 ? pool
              : pool.filter(w => match.sourceMatches(job.paper, w, identifier));
            if (hits.length !== 1) {
              await fail(job, "OpenAlex returned multiple records and the source could not be verified.", true);
            }
            else await finish(job, hits[0], batch);
          }
          if (batch.length) await commit(batch);
        }, fail);
      };
      for (const field of ["doi", "arxiv"]) {
        const prefix = field.toUpperCase() + ":";
        const queue = pending().map(job => ({
          job, ids: job.paper.identifiers.filter(id => id.startsWith(prefix))
        }));
        while (true) {
          const entries = [];
          for (const { job, ids } of queue) {
            if (!ids.length || job.done || !active(job)) continue;
            const identifier = ids.shift();
            const term = identifier.slice(prefix.length);
            if (!/[|",]/.test(term)) entries.push({ job, identifier, terms: [term] });
          }
          if (entries.length) await resolve(field, entries);
          if (!queue.some(({ job, ids }) => ids.length && !job.done && active(job))) break;
        }
      }
      await resolve("locations.landing_page_url", pending().map(job => ({
        job, identifier: job.paper.url, terms: match.publicationURLs(job.paper)
      })));

      const choose = async (job, pool, fuzzy, batch) => {
        let result;
        try { result = match.chooseWork(job.paper, pool, fuzzy); }
        catch (_) {
          await fail(job, "OpenAlex returned invalid paper data.", false);
          return;
        }
        if (result) await finish(job, result, batch);
      };
      const exact = pending().map(job => ({
        job, terms: /["|\\]/.test(job.paper.title) ? [] : [job.paper.title]
      }));
      await this.batches("display_name", exact, async (chunk, works) => {
        const batch = [];
        for (const { job } of chunk) {
          if (active(job)) await choose(job, works, false, batch);
        }
        if (batch.length) await commit(batch);
      }, fail);

      const searches = new Map();
      for (const job of pending()) {
        if (!active(job)) continue;
        const query = searchQuery(job.paper.title);
        if (!query) {
          await fail(job, "No searchable title was found.", true);
          continue;
        }
        let pool;
        try {
          if (!searches.has(query)) searches.set(query, await this.list("search.title", query));
          pool = searches.get(query);
        }
        catch (error) {
          if (error.name !== "PaperQueryError") throw error;
          await fail(job, error.message, false);
          continue;
        }
        const batch = [];
        // Exact titles containing reserved filter characters can reach here.
        await choose(job, pool, false, batch);
        if (!job.done && !batch.length) await choose(job, pool, true, batch);
        if (batch.length) await commit(batch);
        else if (!job.done) await fail(job, "No OpenAlex record matched the title and first author.", true);
      }
    }
  }

  root.OpenAlexClient = OpenAlexClient;
  if (typeof module !== "undefined" && module.exports) module.exports = OpenAlexClient;
})(globalThis);
