(function (root) {
  "use strict";

  const titleEntities = Object.freeze({
    amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: "\u00a0",
    ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009",
    ndash: "\u2013", mdash: "\u2014", minus: "\u2212"
  });

  function plainTitle(value) {
    let text = String(value || "");
    // Preserve the text inside Zotero formatting without interpreting HTML.
    for (let pass = 0; pass < 2; pass++) {
      text = text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
        if (name[0] !== "#") {
          const decoded = titleEntities[name.toLowerCase()];
          return typeof decoded === "string" ? decoded : entity;
        }
        const hex = name[1].toLowerCase() === "x";
        const codePoint = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff
            || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return entity;
        return String.fromCodePoint(codePoint);
      });
      text = text.replace(/\\?<\/?(span|i|b|em|strong|sub|sup|small|big|u|s|strike|sc|br)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi,
        (tag, name) => name.toLowerCase() === "br" ? " " : "");
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function normalizeTitle(value) {
    // This normalized form is a note signature. Exact matching uses the displayed title.
    return plainTitle(value).normalize("NFKC").toLowerCase()
      // Keep model letters and version digits while allowing typography spaces.
      .replace(/(\p{L})(\p{N})/gu, "$1 $2")
      .replace(/(\p{N})(\p{L})/gu, "$1 $2")
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  }

  function decodeIdentifier(value) {
    try { return decodeURIComponent(value); }
    catch (_) { return ""; }
  }

  function doi(value) {
    let text = String(value || "").trim();
    const link = text.match(/^https?:\/\/(?:dx\.)?doi\.org\/([^?#]+)(?:[?#].*)?$/i);
    if (link) text = decodeIdentifier(link[1]);
    else if (/^https?:\/\//i.test(text)) return null;
    text = text.replace(/^doi\s*:\s*/i, "").trim();
    return /^10\.\d{4,9}\/[^\s<>]+$/i.test(text) ? text.toLowerCase() : null;
  }

  function arxiv(value) {
    let text = String(value || "").trim();
    const link = text.match(/^https?:\/\/(?:(?:www|export)\.)?arxiv\.org\/(?:abs|pdf|html)\/([^?#]+)(?:[?#].*)?$/i);
    if (link) text = decodeIdentifier(link[1]);
    else if (/^https?:\/\//i.test(text)) return null;
    text = text.replace(/^arxiv\s*:\s*/i, "").replace(/\.pdf$/i, "").replace(/v\d+$/i, "").trim();
    if (/^\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}$/.test(text)
        || /^[a-z][a-z.-]*\/\d{2}(?:0[1-9]|1[0-2])\d{3}$/i.test(text)) return text;
    return null;
  }

  function identifiers(fields) {
    fields = fields || {};
    const result = [];
    const add = id => { if (id && !result.includes(id)) result.push(id); };
    const dois = [fields.DOI, fields.url].map(doi).filter(Boolean);
    for (const id of dois) add("DOI:" + id);
    const arxivValues = [fields.url, fields.archiveLocation, fields.archiveID];
    for (const id of dois) {
      const preprint = id.match(/^10\.48550\/arxiv\.(.+)$/i);
      if (preprint) arxivValues.push(preprint[1]);
    }
    for (const value of arxivValues) {
      const id = arxiv(value);
      if (id) add("ARXIV:" + id);
    }
    return result;
  }

  // Identifiers from secondary locations matter for works with more than one DOI.
  function workIdentifiers(work) {
    const ids = new Set(identifiers({ DOI: work?.doi, archiveID: work?.ids?.arxiv }));
    for (const id of identifiers({ DOI: work?.ids?.doi })) ids.add(id);
    for (const loc of work?.locations || []) {
      for (const id of identifiers({ DOI: loc?.doi, url: loc?.landing_page_url, archiveID: loc?.pdf_url })) {
        ids.add(id);
      }
    }
    return [...ids];
  }

  function workURLs(work) {
    const urls = new Set();
    for (const loc of work?.locations || []) {
      for (const value of [loc?.landing_page_url, loc?.pdf_url]) {
        if (typeof value === "string" && value) urls.add(value);
      }
    }
    return [...urls];
  }

  // Build public publisher URL variants from the paper's identifier. Never
  // forward an arbitrary Zotero URL, a fragment, or unrelated query parameters.
  function publicationURLs(paper) {
    const parts = /^https?:\/\/(?:www\.)?([a-z0-9.-]+)(\/[^?#\s]*)(?:\?([^#\s]*))?(?:#.*)?$/i
      .exec(String(paper?.url || "").trim());
    if (!parts) return [];
    const host = parts[1].toLowerCase(), path = parts[2];
    if (host === "openreview.net" && /^\/(?:forum|pdf)\/?$/.test(path)) {
      const id = /(?:^|&)id=([\w-]+)(?:&|$)/.exec(parts[3] || "")?.[1];
      return id ? ["forum", "pdf"].flatMap(page => [
        "https://openreview.net/" + page + "?id=" + id,
        "https://www.openreview.net/" + page + "?id=" + id
      ]) : [];
    }
    if (["proceedings.neurips.cc", "proceedings.iclr.cc", "papers.nips.cc"].includes(host)) {
      const m = /^\/(?:paper_files\/)?paper\/(\d{4})\/(?:file|hash)\/([a-f\d]{32})-(?:Paper|Abstract)(-[\w-]+)?\.(?:html|pdf)$/i.exec(path);
      if (!m) return [];
      const web = "https://" + (host === "papers.nips.cc" ? "proceedings.neurips.cc" : host);
      const [,year,id,suffix = ""] = m;
      return ["/paper_files/paper/", "/paper/"].flatMap(folder => [
        web + folder + year + "/hash/" + id + "-Abstract" + suffix + ".html",
        web + folder + year + "/file/" + id + "-Paper" + suffix + ".pdf"
      ]);
    }
    if (host === "proceedings.mlr.press") {
      const m = /^\/(v\d+)\/([\w-]+)(?:\/\2)?\.(?:html|pdf)$/.exec(path);
      if (!m) return [];
      const base = host + "/" + m[1] + "/" + m[2];
      return ["https://", "http://"].flatMap(protocol => [
        protocol + base + ".html", protocol + base + "/" + m[2] + ".pdf", protocol + base + ".pdf"
      ]);
    }
    if (host === "jmlr.org") {
      const m = /^\/papers\/v(?:olume)?(\d+)\/([\w-]+)(?:\/\2)?\.(?:html|pdf)$/.exec(path);
      if (!m) return [];
      const [,volume,id] = m;
      return ["https://", "http://"].flatMap(protocol => [
        protocol + host + "/papers/v" + volume + "/" + id + ".html",
        protocol + host + "/papers/volume" + volume + "/" + id + "/" + id + ".pdf"
      ]);
    }
    if (host === "aclanthology.org") {
      const m = /^\/((?:[A-Z]\d{2}-\d+|\d{4}\.[\w.-]+\.\d+))(?:\.pdf)?\/?$/i.exec(path);
      if (!m) return [];
      const id = m[1];
      const urls = ["https://" + host + "/" + id + "/", "https://" + host + "/" + id + ".pdf"];
      if (/^[A-Z]/.test(id)) {
        urls.push("http://anthology.aclweb.org/" + id[0] + "/" + id.slice(0, 3) + "/" + id + ".pdf");
      }
      return urls;
    }
    return [];
  }

  // Resolve an ambiguous identifier by source only. An arXiv URL in an
  // unrelated institutional repository is insufficient evidence on its own.
  function sourceMatches(paper, work, identifier) {
    if (!paper || !work || !identifier) return false;
    const urls = publicationURLs(paper);
    const isPublication = ["journalArticle", "conferencePaper"].includes(paper.itemType);
    if (isPublication || /^(?:URL:)?https?:\/\//i.test(identifier)) {
      const venueKey = s => normalizeTitle(s).replace(/ /g, "");
      const venues = [paper.publicationTitle, paper.proceedingsTitle, paper.conferenceName]
        .map(venueKey).filter(Boolean);
      return (work.locations || []).some(loc => loc?.version === "publishedVersion" && (
        urls.includes(loc.landing_page_url) || urls.includes(loc.pdf_url)
        || venues.includes(venueKey(loc.source?.display_name)) || venues.includes(venueKey(loc.raw_source_name))
      ));
    }
    const target = identifier.toLowerCase().replace(/^doi:10\.48550\/arxiv\./, "arxiv:");
    const own = identifiers({ DOI: work.ids?.doi || work.doi, archiveID: work.ids?.arxiv });
    return own.some(value => value.toLowerCase() === target);
  }

  function titlesEqual(left, right) {
    const title = plainTitle(left);
    return !!title && title.toLowerCase() === plainTitle(right).toLowerCase();
  }

  function titleOverlap(left, right) {
    const words = value => plainTitle(value).normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const a = words(left), b = words(right);
    if (!a.length || !b.length) return 0;
    // Consume each occurrence at most once, independently of word order.
    const counts = new Map();
    for (const word of a) counts.set(word, (counts.get(word) || 0) + 1);
    let common = 0;
    for (const word of b) {
      if (counts.get(word)) {
        counts.set(word, counts.get(word) - 1);
        common++;
      }
    }
    return common / Math.min(a.length, b.length);
  }

  const pinyin = root.CitationPinyin || (typeof require === "function" ? require("./pinyin.js") : null);

  function nameKey(name) {
    const parts = name.normalize("NFKC").split(",");
    if (parts.length === 2) name = parts[1] + " " + parts[0];
    else name = parts.join(",");
    return name.toLowerCase().replace(/\./g, "").replace(/’/g, "'").trim().replace(/\s+/g, " ");
  }

  function namesMatch(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    // Only a single omitted middle initial can differ. Two conflicting
    // initials, an initial in place of a given name, or a longer name fail.
    const [shorter, longer] = [a.split(" "), b.split(" ")].sort((x, y) => x.length - y.length);
    return shorter.length === 2 && longer.length === 3 && shorter[0].length > 1
      && /^[a-z]$/.test(longer[1]) && shorter[0] === longer[0] && shorter[1] === longer[2];
  }

  function authorMatches(paper, work) {
    const local = paper?.firstAuthor, primary = work?.authorships?.[0];
    if (!local || !primary || (primary.author_position && primary.author_position !== "first")) return false;
    const given = (local.firstName || "").trim(), family = (local.lastName || "").trim();
    const full = (local.name || "").trim() || (local.fieldMode === 1 ? family : "");
    if (!full && !(family && given)) return false;
    const candidates = [primary.raw_author_name, primary.author?.display_name]
      .filter(s => typeof s === "string" && s.trim());
    const localName = nameKey(full || given + " " + family);
    if (candidates.some(name => namesMatch(localName, nameKey(name)))) return true;
    // Single-field Chinese names are in family-first order. For structured
    // creators, retain the family/given boundary regardless of display order.
    const han = (full || family + given).replace(/\s+/g, "");
    if (!/^\p{Script=Han}{2,6}$/u.test(han)) return false;
    if (candidates.some(name => name.replace(/[\s,]/g, "") === han)) return true;
    if (!pinyin) return false;
    const roman = pinyin(han);
    if (!roman) return false;
    return candidates.some(name => {
      const latin = name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
      if (!/^[a-z\s,'’-]+$/.test(latin)) return false;
      const parts = latin.split(",");
      const letters = text => text.replace(/[^a-z]/g, "");
      if (parts.length === 2) return roman === letters(latin);
      const words = latin.split(/\s+/);
      return words.length >= 2 && (roman === letters(latin) || roman === letters(words.at(-1) + words.slice(0, -1).join("")));
    });
  }

  function chooseWork(paper, works, fuzzy = false) {
    let best = null;
    for (const work of works || []) {
      if (!work?.id || !authorMatches(paper, work)) continue;
      if (fuzzy ? titleOverlap(paper.title, work.title) < 0.75 : !titlesEqual(paper.title, work.title)) continue;
      if (!Number.isSafeInteger(work.cited_by_count) || work.cited_by_count < 0) {
        throw new Error("OpenAlex returned an invalid citation count.");
      }
      if (!best || work.cited_by_count > best.cited_by_count
          || (work.cited_by_count === best.cited_by_count && work.id < best.id)) best = work;
    }
    return best;
  }

  const api = Object.freeze({
    plainTitle, normalizeTitle, titlesEqual, identifiers, workIdentifiers, workURLs,
    publicationURLs, sourceMatches, titleOverlap, authorMatches, chooseWork
  });
  root.SSCitationMatch = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
