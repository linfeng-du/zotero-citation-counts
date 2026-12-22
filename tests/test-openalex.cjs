"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const Client = require("../src/openalex.js");
const match = require("../src/matching.js");

const title = "Learning to rank scientific papers";
const job = (paper = {}) => ({
  paper: { title, firstAuthor: { firstName: "Ada", lastName: "Lee" }, identifiers: [], ...paper }
});
const work = (n, extra = {}) => ({
  id: "https://openalex.org/W" + n, title, cited_by_count: n,
  authorships: [{ author_position: "first", raw_author_name: "Ada Lee" }], ...extra
});
const page = (results, count = results.length) => ({ meta: { count }, results });

function harness(respond) {
  const requests = [];
  const client = new Client(match, async path => {
    const url = new URL(path, "https://api.openalex.org");
    assert.equal(url.origin, "https://api.openalex.org");
    assert.ok(Buffer.byteLength(url.href) <= 8190);
    requests.push(url);
    return respond(url.searchParams, url.pathname);
  });
  const run = jobs => client.lookup(jobs, {
    active: j => !j.done,
    commit: async batch => {
      for (const { job, result } of batch) {
        assert.ok(!job.done);
        Object.assign(job, { done: true, count: result.cited_by_count });
      }
    },
    fail: async (j, message, noMatch) => {
      assert.ok(!j.done);
      Object.assign(j, { done: true, error: message, noMatch });
    }
  });
  return { client, requests, run };
}

test("DOIs are deduplicated and resolved by identifier across unordered batches", async () => {
  const jobs = [0, ...Array.from({ length: 101 }, (_, i) => i)]
    .map(i => job({ identifiers: ["DOI:10.1234/" + i] }));
  const h = harness(params => {
    const terms = params.get("filter").slice(4).split("|");
    assert.ok(terms.length <= 100);
    return page(terms.reverse().map(doi => work(+doi.split("/")[1], { doi })));
  });
  await h.run(jobs);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(jobs.map(j => j.count), [0, ...Array.from({ length: 101 }, (_, i) => i)]);
});

test("unresolved DOI continues to arXiv, where only one source agrees", async () => {
  const uri = "https://arxiv.org/abs/2402.01234";
  const j = job({ identifiers: ["DOI:10.1234/old", "ARXIV:2402.01234"], url: uri });
  const h = harness(p => {
    if (p.get("filter") === "doi:10.1234/old") return page([]);
    assert.equal(p.get("filter"), "arxiv:2402.01234");
    return page([work(900, { locations: [{ landing_page_url: uri }] }), work(2, { ids: { arxiv: uri } })]);
  });
  await h.run([j]);
  assert.equal(j.count, 2);
  assert.equal(h.requests.length, 2);
});

test("a source tie on a shared identifier ends the lookup, even with an exact title", async () => {
  const doi = "10.1234/shared";
  const j = job({ identifiers: ["DOI:" + doi] });
  const h = harness(() => page([work(1, { doi }), work(800, { doi })]));
  await h.run([j]);
  assert.equal(h.requests.length, 1);
  assert.equal(j.noMatch, true);
  assert.match(j.error, /source/);
});

test("all publication URL variants are resolved together, without forwarding unrelated parameters", async () => {
  const j = job({ url: "https://openreview.net/forum?id=Example&extra=private#section" });
  const h = harness(p => {
    const filter = p.get("filter");
    assert.ok(!/private|section/.test(filter));
    const landing_page_url = "https://www.openreview.net/pdf?id=Example";
    assert.ok(filter.includes(landing_page_url));
    return page([work(25, { locations: [{ landing_page_url }] })]);
  });
  await h.run([j]);
  assert.equal(j.count, 25);
  assert.equal(h.requests.length, 1);
});

test("exact match picks the most cited eligible first author across pages", async () => {
  const h = harness(p => {
    assert.equal(p.get("filter"), 'display_name:"' + title + '"');
    if (p.get("page") === "2") return page([work(321)], 101);
    return page([work(999, { authorships: [{ raw_author_name: "Grace Lee" }] }),
      ...Array.from({ length: 99 }, (_, i) => work(i))], 101);
  });
  const j = job();
  await h.run([j]);
  assert.equal(j.count, 321);
  assert.equal(h.requests.length, 2);
});

test("quote and pipe characters stay out of filters, and exact matches precede fuzzy ones", async () => {
  const special = 'Learning "to" rank | scientific papers';
  const h = harness(p => {
    assert.ok(!p.has("filter"));
    assert.ok(p.has("search.title"));
    return page([work(250), work(2, { title: special })]);
  });
  const j = job({ title: special });
  await h.run([j]);
  assert.equal(j.count, 2);
});

test("one phrase search is shared, but each item is checked against its own full title and author", async () => {
  const paper = { title: "PaperRank: Learning to rank scientific papers" };
  const a = job(paper), b = job({ ...paper, firstAuthor: { firstName: "Ben", lastName: "Lee" } });
  const h = harness(p => {
    if (p.has("filter")) return page([]);
    assert.equal(p.get("search.title"), '"paperrank" OR "learning to rank scientific" OR "rank scientific papers"');
    return page([work(90, { title: "Learning to cook vegetables" }), work(7), work(12)]);
  });
  await h.run([a, b]);
  assert.equal(a.count, 12);
  assert.equal(b.noMatch, true);
  assert.equal(h.requests.length, 2);
});

test("long multibyte titles split by encoded size before the value limit", async () => {
  const jobs = Array.from({ length: 9 }, (_, i) => job({ title: "文章".repeat(90) + i }));
  const h = harness(p => {
    const terms = p.get("filter").slice("display_name:".length).split("|").map(s => s.slice(1, -1));
    return page(terms.map(title => work(Number(title.at(-1)), { title })));
  });
  await h.run(jobs);
  assert.ok(h.requests.length > 1);
  assert.deepEqual(jobs.map(j => j.count), jobs.map((_, i) => i));
});

test("malformed or partial results cannot establish a unique match", async () => {
  for (const reply of [null, page([work(3)], 2), page([{ id: "invalid" }]), page([], 1),
    { meta: { count: 1, timed_out: true }, results: [work(4)] }]) {
    const h = harness(() => reply);
    await assert.rejects(h.client.list("doi", "10.1234/a"), /incomplete|invalid/);
  }
});

test("an invalid count is reported separately from a confirmed missing match", async () => {
  const h = harness(() => page([work(5, { cited_by_count: null })]));
  const j = job();
  await h.run([j]);
  assert.equal(j.noMatch, false);
  assert.equal(j.count, undefined);
});

test("manual lookup rejects foreign IDs, mismatched results and unavailable records", async () => {
  const h = harness((p, path) => path === "/works/W3" ? null : work(1));
  await assert.rejects(h.client.single("W1?extra=1"), /Invalid/);
  assert.equal(h.requests.length, 0);
  await assert.rejects(h.client.single("W2"), /invalid/);
  await assert.rejects(h.client.single("W3"), /No OpenAlex/);
  assert.equal((await h.client.single("W1")).cited_by_count, 1);
});
