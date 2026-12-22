"use strict";

const assert = require("node:assert/strict");
const match = require("../src/matching.js");
const tests = [];
const test = (name, run) => tests.push({ name, run });
test("markup is removed without losing k-parity or changing math text", () => {
  const original = 'Tuning the implicit regularizer: Insights from <span class="nocase">k</span>-parity';
  assert.equal(match.plainTitle(original), "Tuning the implicit regularizer: Insights from k-parity");
  assert.equal(match.plainTitle('<span data-x="a > b"><b>k</b></span>-parity'), "k-parity");
  assert.equal(match.plainTitle("&lt;span class=&quot;nocase&quot;&gt;k&lt;/span&gt;-parity"), "k-parity");
  assert.equal(match.plainTitle("a < b and c > d; <unknown>"), "a < b and c > d; <unknown>");
  assert.equal(match.plainTitle("&#xD800; &#x110000; &#0;"), "&#xD800; &#x110000; &#0;");
  assert.equal(match.plainTitle("A<br>B &amp; C"), "A B & C");
  assert.ok(match.titlesEqual(original, "Tuning the implicit regularizer: Insights from k-Parity"));
});

test("DOI, DOI URL and prefix normalize and duplicate DOI values collapse", () => {
  assert.deepEqual(match.identifiers({ DOI: " DOI: 10.1000/ABC(def) ", url: "https://doi.org/10.1000/ABC(def)?utm_source=x" }), ["DOI:10.1000/abc(def)"]);
  assert.deepEqual(match.identifiers({ DOI: "https://dx.doi.org/10.1000%2FX" }), ["DOI:10.1000/x"]);
  assert.deepEqual(match.identifiers({ url: "https://doi.org/10.1000/test" }), ["DOI:10.1000/test"]);
  assert.deepEqual(match.identifiers({ DOI: "not a DOI" }), []);
  assert.deepEqual(match.identifiers({ DOI: "10.1000/invalid value" }), []);
  assert.deepEqual(match.identifiers({ DOI: "https://evil.example/10.1000/test" }), []);
  assert.deepEqual(match.identifiers({ DOI: "https://doi.org/10.1000/%broken" }), []);
});

test("arXiv links, archive IDs, versions and historical identifiers normalize", () => {
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org/abs/2512.13961v2" }), ["ARXIV:2512.13961"]);
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org/pdf/2601.22450v3.pdf?download=1" }), ["ARXIV:2601.22450"]);
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org/html/2601.22450v3" }), ["ARXIV:2601.22450"]);
  assert.deepEqual(match.identifiers({ archiveLocation: "arXiv: 2602.00959v1", archiveID: "2602.00959" }), ["ARXIV:2602.00959"]);
  assert.deepEqual(match.identifiers({ archiveID: "hep-th/9901001v2" }), ["ARXIV:hep-th/9901001"]);
  assert.deepEqual(match.identifiers({ url: "https://export.arxiv.org/abs/math.GT/0309136" }), ["ARXIV:math.GT/0309136"]);
  assert.deepEqual(match.identifiers({ DOI: "10.48550/arXiv.2601.22450" }), ["DOI:10.48550/arxiv.2601.22450", "ARXIV:2601.22450"]);
});

test("invalid or unrelated IDs are not guessed and Extra is not consulted", () => {
  for (const archiveID of ["Olmo 3", "2613.12345", "2600.12345", "2601.123", "2601.123456", "hep-th/9913001"]) {
    assert.deepEqual(match.identifiers({ archiveID }), []);
  }
  assert.deepEqual(match.identifiers({ url: "https://example.com/abs/2512.13961" }), []);
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org.evil.example/abs/2512.13961" }), []);
  assert.deepEqual(match.identifiers({ extra: "DOI: 10.1000/test\narXiv: 2512.13961" }), []);
  assert.deepEqual(match.identifiers(null), []);
  assert.deepEqual(match.identifiers({ DOI: "10.1000/test", url: "https://arxiv.org/abs/2512.13961" }), ["DOI:10.1000/test", "ARXIV:2512.13961"]);
});

const paper = { title: "Method: a new way to learn", firstAuthor: { firstName: "Ada", lastName: "Smith" } };
const work = (id, count, name = "Smith, Ada", title = paper.title) => ({
  id: "https://openalex.org/W" + id, title, cited_by_count: count,
  authorships: [{ author_position: "first", raw_author_name: name }]
});

test("exact titles compare visible words without normalizing punctuation or spacing around version numbers", () => {
  assert.ok(match.titlesEqual("WHY &amp; How", "Why & How"));
  assert.ok(!match.titlesEqual("What's next?", "Whats next?"));
  assert.ok(!match.titlesEqual("Model 2", "Model2"));
  assert.ok(!match.titlesEqual("Scope", "Scope: new findings"));
  assert.ok(!match.titlesEqual("", ""));
  assert.equal(match.normalizeTitle("What's next? Model2"), "what s next model 2");
  assert.equal(match.normalizeTitle("GLM-4.5V"), match.normalizeTitle("Glm 4.5 v"));
});

test("identifier lookup accepts secondary location DOI and arXiv records, never invents IDs", () => {
  const w = {
    doi: "https://doi.org/10.1000/XYZ", ids: { doi: "10.1000/xyz", arxiv: "https://arxiv.org/abs/2404.01234" },
    locations: [
      { doi: "https://doi.org/10.1000/ORIGINAL" },
      { landing_page_url: "https://arxiv.org/abs/2310.00001v2" },
      { pdf_url: "http://arxiv.org/pdf/2109.00011.pdf" },
      { landing_page_url: "http://example.org/?q=2203.12345" }, null
    ]
  };
  assert.deepEqual(match.workIdentifiers(w),
    ["DOI:10.1000/xyz", "ARXIV:2404.01234", "DOI:10.1000/original", "ARXIV:2310.00001", "ARXIV:2109.00011"]);
  assert.deepEqual(match.workIdentifiers({}), []);
  assert.deepEqual(match.workURLs(w), w.locations.flatMap(loc => [loc?.landing_page_url, loc?.pdf_url]).filter(Boolean));
});

test("multiple identifier hits are resolved by source, not author, citation count, or unrelated repository links", () => {
  const id = "ARXIV:1907.11692", uri = "https://arxiv.org/abs/1907.11692";
  const preprint = { itemType: "document", url: uri };
  const stray = { ...work(1, 12345), locations: [{ landing_page_url: uri, version: "submittedVersion" }] };
  const actual = { ...work(2, 0), ids: { arxiv: uri } };
  assert.ok(match.workIdentifiers(stray).includes(id));
  assert.ok(!match.sourceMatches(preprint, stray, id));
  assert.ok(match.sourceMatches(preprint, actual, id));
  assert.ok(match.sourceMatches(preprint, { doi: "https://doi.org/10.48550/arXiv.1907.11692" }, id));
  assert.ok(match.sourceMatches({ itemType: "document" }, { doi: "10.1000/XYZ" }, "DOI:10.1000/xyz"));
  const journal = { itemType: "journalArticle", publicationTitle: "Z Journal" };
  const venue = { version: "publishedVersion", raw_source_name: "Z journal" };
  assert.ok(match.sourceMatches(journal, { locations: [venue] }, id));
  assert.ok(!match.sourceMatches(journal, { locations: [{ ...venue, version: "submittedVersion" }] }, id));
  assert.ok(!match.sourceMatches(journal, { locations: [{ ...venue, raw_source_name: "ZZ Journal" }] }, id));
  assert.ok(!match.sourceMatches(journal, actual, id));
  const conf = { itemType: "conferencePaper", url: "https://openreview.net/forum?id=sample123" };
  assert.ok(match.sourceMatches(conf, { locations: [{ ...venue, landing_page_url: "https://openreview.net/pdf?id=sample123" }] }, id));
});

test("publication variants accept abstract, paper and PDF paths while preserving the publisher's ID", () => {
  const urls = url => match.publicationURLs({ url });
  const hash = "abcd".repeat(8);
  for (const [host, year, suffix] of [
    ["proceedings.neurips.cc", 1999, ""], ["proceedings.iclr.cc", 2024, "-Conference"]
  ]) {
    const base = "https://" + host + "/paper_files/paper/" + year;
    const pdf = base + "/file/" + hash + "-Paper" + suffix + ".pdf";
    const page = base + "/hash/" + hash + "-Abstract" + suffix + ".html";
    assert.ok(urls(pdf).includes(page));
    assert.ok(urls(page).includes(pdf));
  }
  assert.ok(urls("https://openreview.net/forum?noteId=abc&id=A42b-3#anchor").includes("https://openreview.net/pdf?id=A42b-3"));
  assert.ok(urls("https://proceedings.mlr.press/v107/smith19a.html").includes("http://proceedings.mlr.press/v107/smith19a/smith19a.pdf"));
  assert.ok(urls("http://jmlr.org/papers/v23/20-045.html").includes("https://jmlr.org/papers/volume23/20-045/20-045.pdf"));
  assert.ok(urls("https://aclanthology.org/W04-1234/").includes("http://anthology.aclweb.org/W/W04/W04-1234.pdf"));
  assert.ok(urls("https://aclanthology.org/2022.acl-long.25.pdf").includes("https://aclanthology.org/2022.acl-long.25/"));
});

test("publication queries never forward arbitrary URLs or access tokens", () => {
  for (const url of ["", "file:///local.txt", "https://openreview.net.evil.test/forum?id=x",
    "https://user:secret@openreview.net/forum?id=x", "https://openreview.net/private?id=x",
    "https://example.org/article", "https://openreview.net/forum?id=abc%26token%3Dx",
    "https://jmlr.org/papers/private/secret", "http://aclanthology.org/?secret=abc"]) {
    assert.deepEqual(match.publicationURLs({ url }), [], url);
  }
  for (const url of ["https://openreview.net/forum?id=Public&token=secret",
    "https://aclanthology.org/2024.acl-long.3/?session=secret"]) {
    const result = match.publicationURLs({ url });
    assert.ok(result.length && result.every(v => !v.includes("secret")));
  }
});

test("check raw and display names of first author only, even for a single title hit", () => {
  const other = work(2, 300, "Smith, Ben");
  other.authorships.push({ author_position: "last", raw_author_name: "Ada Smith" });
  assert.ok(!match.authorMatches(paper, other));
  assert.equal(match.chooseWork(paper, [other]), null);
  assert.ok(!match.authorMatches({ firstAuthor: { lastName: "Smith" } }, other));
  assert.ok(!match.authorMatches({}, other));
  assert.ok(!match.authorMatches(paper, {}));
  other.authorships[0].author = { display_name: "ADA Smith" };
  assert.ok(match.authorMatches(paper, other));
  other.authorships[0].author_position = "middle";
  assert.ok(!match.authorMatches(paper, other));
  assert.ok(match.authorMatches({ firstAuthor: { name: "The Group" } }, work(3, 1, "The Group")));
});

test("allow one missing middle initial only, without relying on additional authors", () => {
  assert.ok(match.authorMatches(paper, work(1, 1, "Smith, Ada M.")));
  const initial = { firstAuthor: { firstName: "Ada M.", lastName: "Smith" } };
  assert.ok(match.authorMatches(initial, work(1, 1, "Ada Smith")));
  for (const mismatch of ["Ada N. Smith", "Ada Mary Smith", "A. M. Smith", "Ada M. Smithson"]) {
    assert.ok(!match.authorMatches(initial, work(1, 1, mismatch)));
  }
});

test("support Mandarin pinyin on both structured and single-field names", () => {
  for (const firstAuthor of [{ fieldMode: 1, lastName: "王小明" }, { name: "王小明" }, { firstName: "小明", lastName: "王" }]) {
    for (const name of ["Wang, Xiaoming", "Xiao-Ming Wang", "Xiaoming Wang", "王小明"]) {
      assert.ok(match.authorMatches({ firstAuthor }, work(1, 2, name)), name);
    }
    assert.ok(!match.authorMatches({ firstAuthor }, work(1, 2, "Wang, Xiaomin")));
  }
});

test("word overlap divides the multiset intersection by the shorter title length", () => {
  assert.equal(match.titleOverlap("a-a a a", "A b c d"), 1 / 4);
  assert.equal(match.titleOverlap("A, B, C, D", "D C-B, E F G"), 3 / 4);
  assert.equal(match.titleOverlap("two words in order", "in two"), 1);
  assert.equal(match.titleOverlap("... —", "something"), 0);
  assert.equal(match.titleOverlap("x x x y", "x y y"), 2 / 3);
  assert.equal(match.titleOverlap("model2", "model 2"), 0);
});

test("exact and fuzzy modes require a matching author and take the highest count with stable ties", () => {
  const source = { ...paper, title: "one two three four" };
  const a = work(1, 0, "Ada Smith", "one two three four");
  const b = work(2, 99, "Ada Smith", "One two three five");
  const c = work(3, 500, "Other Author", source.title);
  const d = work(4, 1000, "Ada Smith", "one two six seven");
  const e = { ...a, id: "https://openalex.org/W5", cited_by_count: 5 };
  const f = { ...e, id: "https://openalex.org/W6" };
  assert.equal(match.chooseWork(source, [b, c, d]), null);
  assert.equal(match.chooseWork(source, [a, b, c, d]), a);
  assert.equal(match.chooseWork(source, [c, a, f, e]), e);
  assert.equal(match.chooseWork(source, [e, f]), e);
  assert.equal(match.chooseWork(source, [b, c, d], true), b);
  assert.equal(match.chooseWork(source, [b, c, d, e], true), b);
  assert.equal(match.chooseWork(source, []), null);
  assert.throws(() => match.chooseWork(source, [{ ...a, cited_by_count: null }]), /invalid citation count/);
});

for (const { name, run } of tests) {
  try { run(); }
  catch (error) { console.error("FAIL: " + name); throw error; }
}
console.log("OpenAlex matching tests passed (" + tests.length + " scenarios).");
