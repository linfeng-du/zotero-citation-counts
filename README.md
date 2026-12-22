# Zotero Citation Counts

A minimalist Zotero plugin for citation counts, powered exclusively by **OpenAlex**. Install it and start using it. An API key is optional.

## Install or upgrade

Requires **Zotero 10**. Download the `.xpi` from the [latest release](https://github.com/linfeng-du/zotero-citation-counts/releases/latest) and choose **Tools → Plugins → gear menu → Install Plugin From File…**.

**Upgrading from Semantic Scholar Citations?** Versions 1.0.2 and later support **Check for Updates** in the same menu. The plugin changes its name in place. For 1.0.0 or 1.0.1, install the latest file manually.

Version 2 keeps the old **Semantic Scholar Citation Data** note intact. The columns start blank until you update existing items or sync OpenAlex results from another device. To populate them, select the papers and choose **Zotero Citation Counts → Update citation count** from the right-click menu.

## Usage

- **Cited By** shows a sortable count. **Citations Updated** uses Zotero’s local date and time format. Enable either column from the column header menu.
- **Update citation count** refreshes one or more selected papers. With the item list focused, press **Ctrl+Shift+U** on Windows or **⌘⇧U** on macOS.
- **New imports** are queued automatically after two seconds without another import. Syncing or opening a library does not trigger a scan.
- **Link with record** accepts an OpenAlex work URL or ID such as `W4403703650`. Confirm the record to use its count once. Each subsequent update searches again.
- **Sync** uses one standalone **OpenAlex Citation Data** note per library, created on the first saved result. Keep this note intact. The plugin leaves Extra and bibliographic fields unchanged.

For larger batches, enter a [free OpenAlex API key](https://openalex.org/settings/api-key) under **Settings → Zotero Citation Counts → OpenAlex API Key**. The key stays in local settings on each device and is sent only to OpenAlex. The old Semantic Scholar key is never used.

## How matching works

1. **Identifiers and publication links.** Try DOI, then an arXiv ID present in the item’s URL, archive fields or `10.48550/arXiv.…` DOI, then supported publication links (OpenReview, ICLR, NeurIPS, PMLR, JMLR and ACL Anthology). A single hit wins. For multiple hits, the source must identify one record. Otherwise the lookup ends with `-`.
2. **Exact title.** If no identifier or link resolves, compare the full title, ignoring formatting tags, extra whitespace and capitalization.
3. **Similar title.** If no exact match qualifies, search by title phrases and check up to 100 results. At least 75% of the words in the shorter title must occur in the other title. Word order is ignored and each occurrence counts once.

Both title steps require a matching first author, even for a single candidate. The comparison allows an omitted middle initial and supports Chinese names in pinyin. Within each step, the record with the highest citation count wins. A conference paper can therefore match a preprint. Counts from different records are never added together.

`0` means zero citations, `-` means no acceptable match, and a blank means the item has no saved result. Request errors preserve previous results. Identifier and exact-title queries are batched. Temporary failures share a one-minute retry budget per update. Exhausting the [daily OpenAlex budget](https://help.openalex.org/api/authentication/) stops the run.

Primarily tested on **LLM-related literature**. [Issues and feedback](https://github.com/linfeng-du/zotero-citation-counts/issues) are welcome.

## Development

Run the offline tests and build with Node.js and Python 3.

```sh
node tests/test-matching.cjs
node tests/test-openalex.cjs
node tests/test-main.cjs
node tests/test-note-store.cjs
python3 scripts/build.py
```

The build writes the XPI and `updates.json` to `dist/`. To publish, bump the version in `src/manifest.json` and push an annotated `vX.Y.Z` tag. GitHub Actions checks the version, runs the tests, builds both files and publishes a release using the tag message.
