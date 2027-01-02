# Round-trip bug report (editor -> save-edits -> parser -> reconciler -> builder)

## Status after Phase 3 (2026-12-30)
User saves now store the editor's DOCX bytes as-is (no parse, no reconcile, no rebuild); the reconciler and its tests are deleted.
AI edits go through the **AI harness** (`src/harness/`, default since 2027-01-02). The old bridge (stored docx -> parser -> JSON -> AI -> builder) is still reachable with `AI_EDIT_ENGINE=bridge` until it is deleted; tests: `bridge.roundtrip.test.ts`.

| Bugs | Status |
|---|---|
| B0, B16, B19, B20, B22, B23, B28, B29, B30, B31, B32 | **Fixed** (tests in `builder`, `audit.bugs`, `saveEdits.endpoint`, `bridge.roundtrip`) |
| B1, B4, B5, B7, B8, B9, B17, B18, B21, perf | **Removed**: they lived in the reconcile step, which no longer exists |
| B2, B3, B6, B10, B11, B12, B13, B24, B25, B26, B27 | **Removed for user edits** (bytes stored as-is) |
| B10, B11, B12, B13, B15 (text) | **Fixed on the bridge** too: blank lines, page breaks, heading levels, link text survive an AI edit |
| B2 (alignment), B15 (link URL), B24 (merged cells), B25 (nested lists), B26 (images) | **Fixed for AI edits by the harness** (2027-01-02, default engine): tests in `bridge.roundtrip` ("what the bridge loses, the harness keeps") |
| B3/B6 (containers, cell formatting), B14 (references heuristic), B27 (split list numbering), soft line break | **Not applicable with the harness**: it edits the DOCX in place and verifies every block it did not edit is byte-identical at commit. They remain bridge limits (`AI_EDIT_ENGINE=bridge`) until the bridge is deleted |

The sections below are the original findings (2026-12-29), kept for reference.

Found by tests, **not fixed yet**. Every bug below is pinned by an `it.failing` / `expectKnownBug` test tagged `[Bn]`.
When you fix one, its test starts failing with "expected to fail" — switch it back to a normal `it`.
Run `npm test` in `Backend/`. Dev diagnostics: `npx ts-node --transpile-only tests/tools/diagnose-*.ts`.

## Root cause #1 — identity is broken at the source
| ID | Bug | Evidence |
|----|-----|----------|
| **B0** ✅ fixed 2026-12-30 (`docx-postprocess.ts` renumbers bookmark pairs) | **Every `sec_` bookmark in the generated docx has `w:id="1"`** (31 bookmarks, 1 distinct id). Duplicate ids are invalid OOXML, and the editor's bookmark pass skips ids it has already seen. Consistent with the logs: after an edit/paste `matched 260 → 2`, i.e. section identity vanishes and the reconciler falls back to fuzzy text matching. | `builder.test` "bookmark names and ids are unique"; logs 21:32:38, 21:36:21, 21:37:16, 22:03:53 |

## What a save does to the document
| ID | Bug | Effect for the user |
|----|-----|---------------------|
| B1 | A **no-edit** save rewrites every section (`changedSections ≈ total-9` in every log line): parser run props (font/size/colour) are baked into `textRuns/itemRuns`. | JSON polluted; autosave (fires on any click/key) rewrites the stored version each time |
| B4 | **References duplicated** each time the doc is reloaded: items remain in `references` and also become extra paragraphs (+10 sections per session; real doc 119 → 271). | Document grows with phantom paragraphs |
| **B16** ✅ fixed 2026-12-30 (only real emphasis markers at word boundaries are stripped; identifiers, globs, maths kept) | **Builder strips `_x_` and `*x*` as markdown**: `snake_case_names` → `snakecasenames`, `*.ts` → `.ts`, `2 * 3 * 4` → `2  3  4` (`normalizeText` in `document.service.ts`). | Corrupts any technical content (code, file names, maths) |
| B17 | `docLevelChanged: true` on **every** save (logs): header/footer runs from the parser never equal the stored JSON. | Header/footer rewritten constantly |
| B18 ✅ fixed 2026-12-30 (Phase 1: user saves store the editor bytes as-is in `document_versions`; AI edits create a new version, old versions keep their bytes) | Design: version is overwritten **in place** (`updateDocumentVersion`), editor keeps its own state, so the JSON can be wrong while the screen looks right (your screenshot 2 vs 3). No backup, no rollback. | A single bad save is permanent |

## What the parser/reconciler cannot represent
| ID | Bug | User-visible symptom |
|----|-----|----------------------|
| B2 | `w:jc`, `w:spacing`, `w:ind` never read; new blocks inherit nothing. | **Reported:** "Hello" inserted in the centered block becomes left-aligned; alignment changes are dropped |
| B3 | `section_block` returns as a `table`; `two_column` container lost, children flattened. | Layout lost |
| B5 | Tables gain a `content` string, callouts gain `rows`. | JSON pollution |
| B6 | Table cell edit drops header shading/bold (cells become `{text}`). | Formatting loss on any table edit |
| B7 | Editing text inside `section_block`, `two_column` child or a reference item is saved as an **added duplicate**; the original stays. | Duplicated text |
| B8 | With bookmarks gone (the editor's real state after a paste) a **no-edit** save destroys `blockquote`, `callout`, `horizontal_rule` (disappears), `section_block`, `two_column`. | Components silently replaced/deleted |
| B9 | Adjacent same-type lists merge into one when bookmarks are gone. | Lists merge |
| B10 | **Blank paragraphs are dropped** (`runs.length > 0` guard). | User cannot add vertical space |
| B11 | Page-break paragraph not preserved. | Manual page breaks vanish |
| B12 | Heading level change (H2 -> H3) ignored for non-H1 headings. | Style change lost |
| B13 | Paragraph -> heading (apply Heading style) ignored when the section is matched by id. | Style change lost |
| B14 | Any paragraph starting with the word "References…" is typed `references`. | Wrong component |
| B15 | Runs inside `w:hyperlink` are skipped entirely (text lost); URL never stored. | Links delete their own text |

## Found in the REAL editor captures (DEBUG_CAPTURE_SAVES, 14 saves, 2026-12-29)
| ID | Bug | Evidence |
|----|-----|----------|
| **B19** ✅ fixed 2026-12-30 (parser keeps `bold:false`; builder heading runs use `run.bold`, plain runs inherit bold from the Heading style) | **Paragraph turns bold.** Editor writes body runs with explicit `<w:b w:val="0"/>`; parser stores that as `bold: undefined` (`bold || undefined`), and `buildHeading` renders `run.bold ?? true` => bold. Hits any body text inside a heading-styled paragraph. | `edit.headingruns` [B19] ×2; capture 16-54-03 p#92 |
| **B20** ✅ fixed in builder + parser 2026-12-30 (inner `\n` rendered as `<w:br/>`, only outer edges trimmed); old reconciler in `document.controller.ts` still trims heading runs, `[B20]` reconcile test stays pinned | **Heading glued to the end of the paragraph.** Inside a heading paragraph, `<w:br/>` line breaks become `\n`, then heading cleanup replaces them with a space and trims every run => runs join as "…environmen1.3 Internship…". | `edit.headingruns` [B20]; screenshot 8 |
| B21 | **Section ids get re-used for other content.** The 1.2 heading's id (`9bd520c7`) now holds the body paragraph text as a `heading`; the paragraph "Legal practitioners…" exists 3×; each reference item exists 20×. Consequence of B0 + B4 + fuzzy alignment. | capture replay (`captured.replay.test`, all 14 saves violate "no more copies than the document shows") |

## Endpoint & less common content
| ID | Bug | Evidence |
|----|-----|----------|
| B22 ✅ fixed 2026-12-30 (zip + `word/document.xml` check → 400) | A corrupt / non-docx upload crashes with 500 instead of a 400. | `saveEdits.endpoint` [B22] |
| B23 ✅ fixed 2026-12-30 (`baseRevision` compare-and-swap → 409 `stale`) | **Last write wins, in arrival order.** No revision check: an older autosave that finishes after a newer one overwrites it (two tabs, slow network, retries). | `saveEdits.endpoint` [B23] |
| B24 | Merged table cells (`gridSpan`) are lost (schema has no colspan). | `edit.advanced` |
| B25 | Nested list level (`ilvl`) is lost: every item rebuilt at level 0. | `edit.advanced` |
| B26 | Images (`w:drawing`) are dropped on save; only their caption text survives. | `edit.advanced` |
| B27 | A numbered list split by a paragraph restarts at 1 after the save (two numbering instances). | `edit.advanced` |
| **B28** ✅ fixed 2026-12-30 (`docx-postprocess.ts` `realTabs` turns tab chars in `<w:t>` into `<w:tab/>` in body, headers, footers) | A tab is stored as `\t` and rebuilt as a raw tab char inside `<w:t>` (renders as a space), not `<w:tab/>`. | `edit.advanced` |
| — | Each save is CPU-heavy on the API thread: `save-edits` took 987 ms and 1346 ms for a 271-section doc (app log). Blocks the Node event loop for every other user during that time. | logs 22:04:07, 22:04:14 |

## Found in the architecture audit (2026-12-29)
Pinned in `audit.bugs.test.ts`. Fixed in Phase 1 of `docs/DOC_EDIT_FLOW_PLAN.md`.
| ID | Bug | Evidence |
|----|-----|----------|
| B29 ✅ backend fixed 2026-12-30 (`baseVersion`/`baseRevision` required → 400; old version → 409); frontend: old versions open read-only (`mode="view"`), never autosaved | **Viewing an old version overwrites the latest one.** `handleViewHistorical` loads an old version into the editor in `mode="edit"`; autosave sends no version, so the server writes into `currentVersion`. | `Dashboard.tsx:499`, `:1042`, `:138`; `document.controller.ts:828-830`; `audit.bugs` [B29] |
| B30 ✅ backend fixed 2026-12-30 (AI edit reads the stored head docx; late save on the old version → 409); frontend: pending save flushed + editor read-only during the AI call | **Pending autosave vs AI edit.** The debounced save is neither flushed nor cancelled before `generate`: the AI reads content without the user's last edit, and the late save lands on the new AI version. | `Dashboard.tsx:130-151`, generate handler ~`:404`; `audit.bugs` [B30] |
| B31 ✅ fixed 2026-12-30 (route limit 15 MB, oversize → 413) | Save route accepts **25 MB** but a MongoDB document holds at most **16 MB**: a large docx cannot be stored once docx bytes are persisted. | `document.routes.ts:26`; `audit.bugs` [B31] |
| **B32** ✅ fixed 2026-12-30 (Heading1–3 overridden via `styles.default.headingN`; `Normal` (default), `Callout`, `Quote`, `References` added and applied by name) | Builder `styles.xml` defines `Heading1`–`Heading3` **twice** and has **no `Normal` style** (the engine refuses `setStyle('Normal')`). | `audit.bugs` [B32] |

Engine findings for the new flow (not bugs of today's code; handled and tested in Phase 3): **E1** replacing a word loses its formatting; **E1b** replacing a whole paragraph deletes its footnote; **E2** a paragraph inserted after a heading becomes a heading and gets no body font. Details: plan §4.

### How the 1.2/1.3 damage happened (from the captured XML)
1. The stored JSON was already wrong: body paragraph `75c4affc` typed `heading` with the "1.3" run inside it (origin predates the captures; consistent with a paste being merged + B0 bookmark loss).
2. Builder renders it as ONE `Heading2` paragraph; editor shows body text + heading in one paragraph.
3. User fixes it visually in the editor with line breaks: editor saves ONE `Heading2` paragraph = body runs (`w:b=0`) + `<w:br/><w:br/>` + "1.3" run.
4. Save: B20 removes the breaks and glues the text, B19 makes the body bold, the version is overwritten in place (B18) => screenshot 8. Every later save repeats it.
5. Tables are NOT affected (8/8 same id, text, shading, bold).

## Still unexplained
**Original trigger** of the paragraph->heading merge: not reproduced with clean documents, with or without bookmarks (tests `edit.nobookmarks` "REPORTED CASE" pass). The stored JSON shows the 1.3 heading's run appended inside the body paragraph (typed `heading`). Most likely the combination of B0 (bookmark loss) + two identical paragraphs/headings + DP alignment. **Needs the real editor output**: run the backend with `DEBUG_CAPTURE_SAVES=1`, repeat the paste once, and the exact docx + the stored JSON it was reconciled against are written to `tests/fixtures/docx/captured/`.

## Suggested fix order (decide before coding)
1. **B0** unique bookmark ids (post-process document.xml after `Packer`) — likely removes most of the identity loss; retest all `[B…]` tests.
2. **B1/B4/B17/B5** make a no-edit save a true no-op (compare normalised text, keep old objects; recognise reference items; skip unchanged header/footer).
3. **B16** only strip markdown when the AI actually emitted markdown markers around words, never inside identifiers/globs.
4. **B10/B11/B2/B12/B13/B15** teach the parser blank lines, page breaks, `w:jc/spacing/ind`, heading style changes, hyperlinks.
5. **B3/B7/B8/B9/B14** containers + bookmark-less alignment (baseline-diff design).
6. **B18** snapshot before in-place overwrite; stop autosave on pure `mouseup`.
