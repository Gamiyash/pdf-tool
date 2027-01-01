# Document edit flow: current state, decision, and implementation plan

Status: **Phases 0–3 implemented (2026-12-30). Next: the AI harness plan.** Date: 2026-12-30.
Related: `tests/BUGS.md` (bugs B0–B32 with evidence), `tests/EDITOR_XML_NOTES.md` (what the editor writes).

> **Scope decision (2026-12-30).** Now: fix user edits completely (P0, P1) and keep AI edits working through a **temporary bridge** (P2) that sends the whole document as today. The AI side (block map, operations, adapter — §6.3–§6.6, §6.10) moves to a **separate, detailed harness plan** written after P2; the harness then replaces the bridge.

---

## 1. Goal

1. **100% fidelity for user edits.** What the user sees in the editor is exactly what is saved and what comes back on reload or download.
2. **AI builds on top of the user.** An AI edit always starts from the user's latest document, changes only what it was asked to change, and never undoes or reformats user edits.
3. **User can edit everything the AI makes**, in the same editor, with the same fidelity.
4. **Low token use**, because AI edits will be more frequent than user edits.
5. **Ready for the future**: versions (1.1, 1.1.2, ...) and an AI tool harness for edit and create that never needs the full document.

Scope: local, single user. No multi-user scaling, CRDT/OT, or object storage.

---

## 2. Current flow (what the code does today)

```
CREATE    chat → PromptSynthesisService → AiService → DocumentStructure JSON
          → assign UUIDs → save versions[N+1].structure → DocumentService.buildDocx → stream .docx
USER EDIT browser DocxEditor (@docx-editor.dev 2.17) → autosave every keyup/mouseup (3 s debounce)
          → POST /document/conversations/:id/save-edits (whole .docx, no version / revision sent)
          → extractSectionsFromDocx (docx-parser.service.ts)
          → reconcileSectionsHeadingAnchored (fuzzy DP alignment, document.controller.ts)
          → overwrite versions[current].structure in place
AI EDIT   generate(intent=edit) → full latest JSON in prompt → AI returns partial sections
          → mergeSections (by UUID / afterId) → versions[N+1].structure → buildDocx
DOWNLOAD  GET /download → buildDocx(structure)   (docx is rebuilt from JSON every time)
```

Source of truth today: **the JSON**. User edits are reverse-engineered from the editor's XML back into JSON.

### Why it cannot reach 100%
- The JSON schema models 12 section types with limited formatting. Anything else the editor can produce (alignment, spacing, blank lines, page breaks, merged cells, nested lists, images, links, tabs, style changes) is **lost or changed when the docx is rebuilt**.
- Mapping edited XML back to JSON needs identity. Our bookmarks all share `w:id="1"` (B0); in real browser captures the editor kept 3 of ~340 bookmarks after an edit, so the reconciler falls back to fuzzy text alignment → merges, duplicates, type changes.
- A save with no edit still rewrites the JSON (B1, B17) and every rebuild re-applies the damage (real chat grew 119 → 325 sections; each reference ×20).
- Each save costs ~1–1.3 s CPU on the API thread.

---

## 3. Decision

**The DOCX is the source of truth. Edits are block-level operations on blocks identified by `w14:paraId`. The operations run on the editor's own headless engine (`@docx-editor.dev/core`), the same code and serializer the browser editor uses. JSON is only the AI's language: for creating new content, and as a temporary read-only block map.**

| Option | Fidelity | Versions | AI harness | Verdict |
|---|---|---|---|---|
| A. Keep JSON as truth, fix bugs | Capped by schema | Hard | Possible | Rejected |
| B. JSON truth + baseline diff + raw-XML passthrough | Close, complex | Possible | Possible | Rejected |
| C1. DOCX truth + our own XML op engine | High | Natural | Natural | Superseded by C2 |
| **C2. DOCX truth + editor's headless engine for ops (+ our XML only where it has no op)** | **Same serializer as the browser** | **Natural** | **Natural** | **Chosen** |
| D. CRDT/OT stream | 100% | Yes | Hard | Overkill locally |

Why C2 over C1: the headless engine already provides paraId identity, atomic batches, stale-revision refusal, conflict detection, id de-duplication and bounded package reading. It produces exactly what the browser editor produces. Writing our own engine would duplicate all of that and serialize differently from the editor.

---

## 4. Proof-of-concept results (2026-12-29)

Probes ran the headless engine (`createServerAutomationHost` from `@docx-editor.dev/core/automation`, v2.17.0) on Node 20.14 against (a) a docx from our `DocumentService` (sample doc, 22 sections, all 12 types) and (b) a feature-rich docx (image, merged + nested table, TOC field, footnote, hyperlink, DATE field, PAGE fields in header/footer, landscape section, 3-level numbered list, nested bullets, tab, line break). Scripts were kept outside the repo; they are rewritten as Jest tests in P0/P2.

**Proven (headless):**

| Test | Result |
|---|---|
| No-edit save, our doc | Every part semantically identical; only attribute order, `xml:space`, XML header changed, and paraIds added. Leading/trailing spaces kept. Second save identical to the first. |
| No-edit save, rich doc | Zero semantic differences in every part; image bytes identical. |
| paraIds | Minted deterministically (same on every open), written on save, stable across save/reopen. Our own ids are kept. An invalid id (≥ 0x80000000) is replaced. |
| Duplicate paraId (paste) | First copy keeps the id, the copy gets a fresh one, automatically on open. |
| One edit | Only the targeted block changes; all other blocks and parts canonically equal. |
| Atomic batch | One invalid op → `ok:false`, other ops `skipped`, revision unchanged. |
| Stale revision | `expectedRevision` mismatch → `stale-revision`, nothing applied. |
| Conflicting ops | Two ops restructuring one paragraph in a batch → `conflicting-operations`. |
| Performance, 3000 paragraphs | open 1.0 s, read ids+text 0.25 s, edit 0.06 s, save 0.43 s, sha256 2 ms, 126 MB RSS. |
| Tokens, sample doc | Text-only map = 38% of today's JSON (~360 vs ~950 tokens). |

**Problems found (must be handled by our layer):**

| Id | Finding | Handling |
|---|---|---|
| E1 | `replaceSpan` of a bold word → plain text (takes the format of the previous character). | `replaceText` = `getFont(span)` → `replaceSpan` → `setFont(newSpan, font)`. Proven to restore bold. |
| E1b | Replacing a whole paragraph's text deletes its footnote (also from `footnotes.xml`). | `setText` never replaces whole paragraphs: word-level diff → minimal `replaceSpan`s. |
| E2 | `insertParagraph` after a heading creates another Heading 1; after a body paragraph it copies alignment/spacing but **not the font**. | `insertBlocks` anchors on the right neighbour, sets the style explicitly, copies the neighbour body font via `setFont`. |
| S1 | Our `styles.xml` defines `Heading1`–`Heading3` twice and has no `Normal` style → `setStyle('Normal')` refused. | Builder fix (P1). |
| S2 | Headless edits kept all bookmarks even with duplicate `w:id`, but real browser captures lost them. | The browser editing layer normalizes more. Must be tested in the browser (P0). |

**Not tested yet:** opening the saved files in Word / LibreOffice; paste and editing in the real browser; OOXML features outside the test docs (equations, text boxes, SmartArt, content controls).

**Confirmed bugs in the current code (new):**

| Id | Bug | Where |
|---|---|---|
| B29 | Viewing an old version opens it in `mode="edit"`; the next autosave (no version sent) writes it into the **latest** version. | `frontend/src/pages/Dashboard.tsx:499` (`handleViewHistorical`), `:1042`, `:138`; `document.controller.ts:828-830` |
| B30 | A pending autosave is neither flushed nor cancelled before an AI edit: the AI reads stale content and the late save lands on the new AI version. | `Dashboard.tsx:130-151`, generate handler around `:404` |
| B31 | Upload limit 25 MB but a MongoDB document holds at most 16 MB. | `src/routes/document.routes.ts:26` |
| B32 | Builder: duplicate heading style definitions, no `Normal` style (S1). | `src/services/document.service.ts` (styles) |

---

## 5. Target flow

```
CREATE    AI → JSON → builder (unique bookmark ids, named styles incl. Normal / Callout / Quote /
          References, no duplicate style definitions) → open + save once through the engine
          (normalizes, mints paraIds) → document_versions { v1, docx }
USER EDIT editor → POST bytes + baseVersion + baseRevision → 409 if stale
          → cheap validation (zip opens, word/document.xml exists, ≤ 15 MB)
          → skip if hash unchanged → store head bytes, headRevision++
          frontend: one save in flight; flush before AI edit; read-only during AI edit and for old versions
AI EDIT   head docx → engine host → block map (paraId, kind from style, text, list level, table cells;
          outline + previews when large) → AI → our ops → adapter → engine batches on ONE in-memory host
          (+ our XML for tables, new numbered lists, TOC refresh, heading bookmarks, styles.xml theme)
          → all ok → save → new version (author ai, editId, ops)
          → any error → discard host, return errors to the AI (one retry), document unchanged
DOWNLOAD  stream the stored bytes (no rebuild)
```

User autosaves never open the engine (≈1 s on 3000 paragraphs); the editor already normalizes and de-duplicates on its side.

**Interim AI edit (temporary bridge, until the harness exists):**
```
AI EDIT   freeze head as version N → parse the stored head docx into JSON (fresh, every time;
          never an old JSON copy) → full JSON to the AI (as today) → AI returns sections (as today)
          → mergeSections → buildDocx → engine normalize → version N+1
```
- The AI always sees the user's latest edits; version N stays restorable.
- **Known limit:** the bridge rebuilds the docx from JSON, so an **AI edit** can still lose what JSON does not model (custom alignment, images, merged cells, ...). User saves are never affected. Removed when the harness replaces the bridge.
- No fuzzy reconcile: the parse result is used directly as the AI's input.

---

## 6. Components

### 6.1 Document engine service (`src/services/docx-engine.service.ts`)
- The only place that imports `@docx-editor.dev/core/automation`. Pinned to **exactly the frontend's version (2.17.0)** so both serialize alike. Requires Node ≥ 20.16 (upgrade in P0).
- `open(bytes)`, `paragraphs()` → `{ paraId, handle }[]`, `execute(batch)`, `save()`, `dispose()`. Maps paraId → handle per open (handles are valid only in one host).
- Knows nothing about the AI.

### 6.2 Block identity
- Block id = `w14:paraId`. The engine mints, persists and de-duplicates them (proven headless; browser check in P0).
- Table = paraId of its first cell paragraph; cell = its own paraId; image = the paragraph that holds it; header/footer = section index + variant (engine addressing). Split: original keeps its id; merge: the survivor keeps its id.
- **No identity registry, no bookmark ids for identity.** Bookmarks stay only as TOC anchors, with unique `w:id` (B0).
- Block kind for the AI comes from **named paragraph styles** written by the builder (`Heading1–3`, `Normal`, `Callout`, `Quote`, `References`, `ListParagraph`), read with `getParagraphFormat`. No text heuristics, no bookmark markers.
- Fallback if P0 shows the browser rewrites paraIds: unique bookmarks `blk_<n>` (decided in P0 only).

### 6.3 Extractor (docx → block map, read-only) — *harness plan*
```ts
interface BlockMap { styleTable; header?; footer?; blocks: Block[] }
interface Block {
  id: string; kind: 'heading' | 'paragraph' | 'bullet' | 'numbered' | 'table' | 'callout' | 'quote'
                  | 'references' | 'toc' | 'spacer' | 'image' | 'field' | 'unknown';
  level?: number; text: string;
  items?: { id: string; text: string; level: number }[];   // lists
  cells?: { id: string; text: string }[][];                // tables (structure read from XML)
  fmt?: Partial<Font & ParagraphFormat>;                    // only where it differs from styleTable
  mixed?: true;                                              // paragraph has mixed run formatting
}
```
- `styleTable`: the usual font/size/colour/bold per kind and heading level.
- Images, fields, footnotes and unknown content are reported as placeholders with any text, so the AI knows they exist. Fields are read-only.
- **Large documents** (map > ~8k tokens): send an outline (id, kind, level, first ~80 characters) instead of the full map; the AI asks for blocks by id (harness, §10.2). "Rewrite the whole document" runs chapter by chapter: outline + one full chapter per step.

### 6.4 Operations (what the AI emits) and adapter — *harness plan*
| Status | Operation | Implementation |
|---|---|---|
| Essential | `replaceText(id, find, replace)` | `search` → `getFont` → `replaceSpan` → `setFont` (E1) |
| Essential | `setText(id, text)` | word-level diff → minimal `replaceSpan`s; footnotes, images, links kept (E1b) |
| Essential | `insertBlocks(afterId, blocks[])` (paragraph, heading n, bullets / numbers with level, table) | paragraphs: `insertParagraph` + explicit `setStyle` + neighbour font (E2); lists: existing list via list ops, new numbered list via our `w:num` XML; tables: our XML |
| Essential | `delete(ids)` | `deleteParagraph` / our XML for whole tables |
| Essential | `setCell(id, text)` | as `setText` on the cell paragraph |
| Essential | `setFont(target, font, range?)` | `setFont` on paragraph or found span |
| Essential | `setParagraphFormat(target, format)` | `setParagraphFormat` (alignment, spacing, indent) |
| Essential | `setHeading(id, level \| null)` | `setStyle` |
| Essential | `setHeaderFooter(part, slot, text)` | engine header/footer story + `setText` |
| Essential | `setTheme(theme)` | our XML on `styles.xml` + `setFont` on runs that still carry the old theme value |
| Useful (late P3) | `addRow` / `deleteRow`, `move(id, afterId)`, `setHyperlink`, `setPageSetup` | our XML / engine ops |
| Future | merge/split cells, columns, images, section breaks, comments, AI edits as tracked changes (`proposeReplacement`) | — |

Target forms: `{ ids: string[] }`, `{ kind, level? }`, `{ all: true }`. Today's `EditDocumentResult` (`updatedSections`, `afterId`, `deletedIds`) is mapped to these, so the AI output format barely changes.

**Execution rules:**
- **Validate first**: ids exist, op allowed for the block kind, sections pass the schema, styles exist. Invalid → errors back to the AI (one retry), nothing applied.
- **Atomic**: all batches of one AI edit run on one in-memory host; the result is stored only if every batch succeeds, otherwise the host is discarded. Ops on the same paragraph that the engine refuses as conflicting are split into sequential batches on that same host.
- **Apply to the latest head**, not the snapshot the AI read; ops on ids deleted in the meantime are skipped and reported.
- **Idempotent**: every AI edit has an `editId`, stored on its version; a retry with the same id does nothing.
- **Deterministic**: same input bytes + same ops → same output (engine ids are deterministic).
- **Unsupported content is never destroyed by accident**: `setText` keeps non-text runs; deleting a block that holds an image or field is allowed only when the request targets that block.
- After heading changes: refresh the static TOC entries and create bookmarks for new headings (our XML; the engine has no TOC or bookmark-create op).
- Our XML insertions are always followed by a save through the engine, so the output is normalized like the editor's.

### 6.5 Fragment XML (only where the engine has no op) — *harness plan*
No temporary docx and no package merge (avoids conflicts in styles, numbering, relationships and content types). Small generators write:
- tables (`w:tbl` with our table style / copied `tblPr` from an existing table; no relationships needed);
- one new `w:num` per new numbered list (reusing the existing `abstractNum`);
- TOC entry paragraphs and heading bookmarks;
- theme values in `styles.xml`.
The AI does not insert images.

### 6.6 Formatting and theme
- `getFont` returns `null` for inherited values, so the engine can tell direct formatting from style formatting. Our current builder writes direct formatting on every run, so in existing documents everything looks direct.
- **Builder writes formatting into styles** (named paragraph + character styles per kind and heading level) instead of on every run: moved from future work into **P1**. Then `setTheme` is a change to `styles.xml`, and an explicit run property always means the user (or a targeted AI op) set it.
- Old documents keep the `setTheme` rule above, with the known limit: a run deliberately set to exactly the old theme value changes too.
- No extra ops such as `clearDirectFormatting` / `updateNamedStyle`: `setFont`, `setParagraphFormat`, `setHeading` and `setTheme` cover the needs.

### 6.7 Storage and versions
- New collection `document_versions` (MongoDB, docx as binary):
  ```ts
  { conversationId, version: number, label: string, parent?: number, author: 'ai' | 'user',
    docx: Buffer, headRevision: number, bytesHash: string, editId?: string, ops?: Op[],
    createJson?: object, createdAt, updatedAt }
  ```
- Conversation keeps `document: { currentVersion }` only.
- **Full snapshots** (docx ~15–40 KB; 100 versions ≈ 4 MB). Deltas only if ever needed. GridFS only if documents above 15 MB are needed.
- Upload cap **15 MB** (B31).
- Autosaves update the head of the current version (`headRevision++`). The head is frozen into a version when an AI edit starts and when the user's editing session closes (idle). AI result = new version N+1.
- Restore = copy an old version's bytes into a new head version (non-destructive).
- Crash safety: write the version document first, then move `currentVersion`. No transaction needed.

### 6.8 Concurrency (B23, B29, B30)
- Save request carries `baseVersion` + `baseRevision`; mismatch → **409**, nothing stored; the frontend reloads the head.
- Frontend: one save in flight (queue the latest only); `flush()` the pending save before an AI edit; editor read-only while the AI runs; old versions open in `mode="view"`; skip the upload if the bytes hash is unchanged.
- AI apply uses the head at apply time (§6.4).

### 6.9 Validation and security (local, low risk)
- On save: zip opens, `word/document.xml` exists, size ≤ 15 MB → otherwise **400** (B22).
- On AI edit: the engine's bounded reader (zip size, compression ratio, XML element budget) rejects hostile packages. xmldom does not load external entities. Hyperlink targets are sanitized by the engine.

### 6.10 AI prompt — *harness plan*
Send the block map (or outline for large docs) instead of the full JSON; ask for the ops in §6.4 or today's `EditDocumentResult`. Rules in `doc_edit_skills.md` / `academic_edit_skills.md`: target blocks only by id, never restyle untouched blocks, use `replaceText` for small fixes.

---

## 7. Risks and limits (what "100%" means)

**Guaranteed by our code (deterministic, tested):**
- user edits: the stored docx is the editor's own bytes, so reload/download show exactly what the user saw;
- AI edits: untargeted blocks stay canonically identical; `replaceText` / `setText` / `setFont` keep formatting they were not asked to change;
- invalid AI output never reaches the document (validation, atomic apply).

**Not guaranteeable — the AI itself:** it can misread a request or target the wrong block. Limited by validation + one retry, atomic apply, apply-to-latest-head and undo via versions.

| # | Risk | Check / fallback |
|---|---|---|
| R1 | Browser editor rewrites or drops paraIds or bookmarks (S2) | P0 browser test; fallback ids = unique bookmarks |
| R2 | Numbering of new lists (restart, bullets, nested levels) | Largest P3 test set |
| R3 | `replaceText` across several runs / partial overlaps | Dedicated P3 tests |
| R4 | `setTheme` on old documents cannot tell a deliberate theme-equal value from an untouched run | Documented; removed for new docs by §6.6 |
| R5 | Token savings measured only on the sample doc | P2 measurement on a real report + size budget test |
| R6 | Engine library is young (2.x); an upgrade may change output | Pin exact version on both sides; no-edit regression test as a guard; all access through §6.1 |
| R7 | Word / LibreOffice open the files without a repair prompt | P0 manual check, repeated in P3 |
| R8 | Static TOC has no page numbers | By design |

---

## 8. Implementation phases

Each phase ends green on `npm test`.

### Phase 0 — Environment + browser proof (1 day)
- Upgrade Node to ≥ 20.16; add `@docx-editor.dev/core@2.17.0` (exact) to the backend; `docx-engine.service.ts` skeleton.
- Jest tests from the PoC: no-edit canonical equality (our doc + rich doc), paraId stability, duplicate de-dup, atomic / stale / conflict behaviour.
- **Browser**: generate a doc with unique bookmark ids; in the app edit a word, paste a block, change a heading, delete a block, then download the stored file (`GET …/download`, identical to the bytes the editor saved) and inspect it: paraIds kept? paste ids? bookmarks and TOC anchors kept?
- Open the captured files in Word and LibreOffice.
- **Exit:** id mechanism confirmed (paraId or bookmark fallback); results recorded in `tests/EDITOR_XML_NOTES.md`.

### Phase 1 — Store and serve the docx as-is; concurrency; builder fixes (2–3 days)
- `document_versions` model + repository (`createVersion`, `getVersion`, `updateHead` with revision check, `restore`).
- `saveUserEdits`: validation (400), `baseVersion`/`baseRevision` (409), hash skip, store bytes. Remove reconcile, bookmark-fallback and orphan code from the save path.
- `download`: stream stored bytes. `generate` (create): build → engine normalize → store.
- Legacy conversations (only `structure`): build docx once on first access and store it.
- Upload limit 15 MB (B31).
- Frontend: B29 (old versions `mode="view"`), B30 (flush before AI, read-only during AI), one save in flight, send base revision, handle 409.
- Builder: B0 unique bookmark ids; B16 markdown stripping only for real `**x**`/`__x__`; B19 heading bold; B20 heading spacing; B28 `\t` → `<w:tab/>`; B32 no duplicate styles, add `Normal`, `Callout`, `Quote`, `References` styles; formatting in styles instead of on every run (§6.6).
- **Exit tests:** save stores exact bytes; no-edit save writes nothing; stale save → 409 and AI version intact; old version cannot be written; download = stored bytes; corrupt upload → 400.

### Phase 2 — Temporary AI bridge (½–1 day)
- `generate(intent=edit)`: freeze head as version N → `extractSectionsFromDocx(head docx)` → full JSON to the AI (prompt as today) → `mergeSections` → `buildDocx` → engine normalize → version N+1.
- Cheap parser fixes that only matter for the bridge: hyperlink text (B15), blank paragraphs (B10), tabs (B28 read side).
- **Exit tests:** AI edit (AI mocked) starts from the user's saved docx, not from old JSON; version N restorable with identical bytes; frontend reloads N+1.

### Phase 3 — Remove the old save path (½ day)
- Delete `reconcileSectionsHeadingAnchored` + helpers, orphan-block types and the reconciler tests (`roundtrip.*`, `edit.*`); keep `extractSectionsFromDocx` (used by the bridge) and `mergeSections` until the harness replaces them.
- Update `tests/BUGS.md` (removed / fixed / "bridge only, fixed by harness").
- **Exit:** no user save path parses or rebuilds the docx.

### Next — AI harness (separate plan, written after Phase 3)
Detailed design and phases for §6.3–§6.6 and §6.10: block map / outline, tools (`getDocumentOutline`, `searchDocument`, `getBlocks`, `getTable`, `getDocumentStyles`, `applyOperations`, `finish`), the operation adapter with the E1 / E1b / E2 rules, fragment XML, validation, retry, `editId`, chapter-by-chapter create, token measurement. It replaces the bridge (§5) and removes its limit.

Dependencies: P0 → P1 → P2 → P3 → harness.

---

## 9. Bug list → where each one goes

| Bug | Summary | Resolution |
|---|---|---|
| B0 | all bookmarks `w:id="1"` | Fixed P1 |
| B1, B5, B17, B21 | no-edit save rewrites JSON / pollution / id reuse | **Removed** (no reconcile) |
| B2, B10, B11, B12, B13 | alignment, blank lines, page breaks, style changes lost | **Removed** for user edits; reported to the AI by the harness |
| B3, B7, B8, B9 | containers lost / duplicated / lists merged | **Removed**; kinds from named styles (P1; harness) |
| B4 | references duplicated each reload | **Removed**; `References` style (P1; harness) |
| B6 | table cell formatting lost | **Removed** for user; `setCell` keeps cell props (harness) |
| B14 | "References…" sentence typed as references | Bridge: still heuristic; fixed by the harness (style, not text) |
| B15 | hyperlink text lost | **Removed** for user; bridge parser fixed P2 |
| B16 | builder strips `_x_`/`*x*` | Fixed P1 |
| B18 | in-place overwrite, no history | Versions + restore (P1/P2) |
| B19 | body text in heading turns bold | Fixed P1 |
| B20 | heading line breaks glued | **Removed** for user; builder fix P1 |
| B22 | corrupt upload → 500 | Fixed P1 (400) |
| B23 | older autosave overwrites newer | Fixed P1 (base revision, 409, one save in flight) |
| B24, B25, B26 | merged cells, nested lists, images lost | **Removed** for user edits; reported by the extractor (harness) |
| B27 | split numbered list restarts | **Removed** for user; adapter numbering rule (harness) |
| B28 | tab rebuilt as raw char | Fixed P1 |
| B29 | viewing an old version overwrites the latest | Fixed P1 (view mode + base version) |
| B30 | pending autosave vs AI edit | Fixed P1 (flush, read-only during AI) |
| B31 | 25 MB upload vs 16 MB MongoDB limit | Fixed P1 (15 MB cap) |
| B32 | duplicate style definitions, no `Normal` style | Fixed P1 |
| perf | 1–1.3 s per save | **Removed** (save = validate + store, no engine) |

---

## 10. Future work (compatible by design)

### 10.1 Versions as deltas (only if snapshots become too large)
Version tree `{ id, parentId, label, author, ops[], snapshot? }`; snapshot every N versions; rebuild = snapshot + replay ops. AI versions already store `ops[]`; user versions would need a differ (old vs new block list by paraId + canonical XML hash).

### 10.2 AI harness (edit)
Tools on top of the extractor and adapter: `getDocumentOutline()`, `searchDocument(text | kind)`, `getBlocks(ids)`, `getTable(id)`, `getDocumentStyles()`, `applyOperations(ops)`, `finish(summary)`. Write tools = the §6.4 ops. Gemini SDK supports function calling.

### 10.3 AI harness (create)
`createOutline` → `insertBlocks` per chapter: incremental, retryable per chapter, streamable progress, no single huge JSON response.

### 10.4 AI edits as tracked changes (optional)
The engine supports `proposeInsertion` / `proposeDeletion` / `proposeReplacement`, so the user could accept or reject each AI change in the editor.

---

## 11. Testing strategy and acceptance criteria

**Fixtures:** builder sample doc; rich doc (image, merged + nested tables, TOC, fields, footnote, hyperlink, sections, nested lists); 3000-paragraph doc; a real captured report; one Word-made file with an equation, a text box and content controls (unsupported features). Real-data fixtures stay local and gitignored.

| Check | Acceptance criterion |
|---|---|
| No-edit save | Canonical XML of every part equal (ignoring attribute order, `xml:space`, paraIds); binary parts byte-identical |
| One AI op | Exactly the targeted blocks differ; all other blocks and parts canonically equal |
| `replaceText` | `getFont` of the replaced text equals the value before |
| `setText` | Footnote, image and hyperlink counts unchanged |
| Insert | Style and font equal the neighbour's; numbering correct |
| Paste / duplicates | All paraIds unique after save; the original keeps its id |
| Concurrency | Stale save → 409 and AI version intact; old version cannot be written |
| Restore | Restored bytes hash-match the old version |
| Performance | User save < 100 ms server time; AI apply < 2 s for 3000 paragraphs |
| Size | Block map ≤ 40% of today's JSON for the sample doc |
| Compatibility | Final files open in Word and LibreOffice without a repair prompt |

- Unit: builder, engine wrapper, extractor, adapter (per op).
- Endpoint: save / 409 / 400 / download / AI edit with a user save in between / restore.
- Real data: download the stored file (`GET …/download[?version=N]`; stored bytes = editor bytes) into `tests/fixtures/`.
- Manual per phase: generate → edit in browser → reload → AI edit → reload → open in Word and LibreOffice.

## 12. Execution checklist (end to end)

Rules for every phase:
- Start: `npm test` green (pinned bugs pass as `it.failing`). Write the phase's tests first; new-behaviour tests start red.
- During: code only what the phase lists; old path keeps working until P5.
- Finish: `npm test` green, `npx tsc --noEmit` clean, every pinned bug the phase fixes switched from `it.failing` to `it`, `tests/BUGS.md` and this plan updated (status + measured numbers), manual check done.

### P0 — environment + browser proof
- [x] Node ≥ 20.16 installed; `node -v` recorded. *(2026-12-30: Node 24.22.3 LTS, npm 11.19.1; also needed by `@google/genai` ≥ 22. Backend 127/127 tests + tsc green, frontend build green.)*
- [x] `npm i -E @docx-editor.dev/core@2.17.0` in `Backend/`; same version as `frontend/package.json` (frontend also pinned exact).
- [x] `src/services/docx-engine.service.ts` (open / paragraphs / execute / save / dispose).
- [x] Test fixtures: `tests/fixtures/static/rich.docx` generator (`tests/helpers/richDoc.ts`) + 3000-paragraph generator; canonical XML compare helper (`tests/helpers/canon.ts`).
- [x] `tests/unit/engine.fidelity.test.ts`: no-edit canonical equality (sample + rich), binary parts identical, `xml:space` loss = 0.
- [x] `tests/unit/engine.ids.test.ts`: paraIds deterministic, persisted, own ids kept, invalid replaced, duplicate → first keeps id.
- [x] `tests/unit/engine.batch.test.ts`: atomic, stale revision, conflicting ops; one edit changes one block.
- [x] Pin E1 / E1b / E2 as `it.failing` in `engine.findings.test.ts` (fixed by the harness adapter).
- [x] B0 fixed early (needed for the browser bookmark check): `src/services/docx-postprocess.ts`.
- [x] `tests/tools/p0-report.ts` for the browser captures (removed 2027-01-01 with the `DEBUG_CAPTURE_SAVES` switch; the download endpoint returns the same bytes).
- [x] Browser (4 saves): paraIds on every paragraph, no duplicates, paste gets fresh ids, bookmarks + TOC anchors survive, browser ids = backend ids. Word edit / heading change / delete not captured yet.
- [x] Browser (remaining, chat 6af84e84): word edit, style change, delete, merge keep ids correctly. Old path lost a heading + 3 blank paragraphs on reload (recorded).
- [ ] Open captures in Word and LibreOffice: no repair prompt.
- [x] Record results in `tests/EDITOR_XML_NOTES.md`; decide open decision 1 (paraId).

### P1 — storage, concurrency, builder
- [x] Backend storage tests: `document-versions.repo.test.ts` (create / get / getLatest / updateHead CAS), `saveEdits.endpoint.test.ts` rewritten (exact bytes, hash skip, 400, 409, 413, B23 overlap, debug capture), `download.endpoint.test.ts` (bytes + headers, legacy migration once); write order (row → currentVersion) checked in `aiBridge.endpoint.test.ts`. *`restore` not built yet (no endpoint asks for it; old versions stay downloadable by `?version=N`).*
- [x] Builder tests for B0, B16, B19, B20, B28, B32 (builder track). *Styles-based formatting deferred to the harness plan.*
- [x] `src/models/document-version.model.ts`, `src/repositories/document-version.repository.ts`.
- [x] `saveUserEdits` new path (no parse, no engine, no reconcile); `download` sends stored bytes + `X-Doc-Version`/`X-Doc-Revision` (CORS-exposed); `generate` (create) stores normalized docx; lazy migration of legacy conversations (`storedVersion()` helper in the controller).
- [x] Route limit 15 MB (B31); oversize → 413.
- [x] Frontend (`Dashboard.tsx`, `api.ts`): old versions `mode="view"` (B29); send `baseVersion`/`baseRevision`; one save in flight; skip unchanged hash; handle 409 (reload head); `flush()` + read-only around AI edit (B30). *(code done, `npm run build` green; manual browser check pending with the backend side)*
- [x] Builder fixes + named styles (B16, B19, B20, B28, B32; `Normal` / `Callout` / `Quote` / `References` styles applied by name, look unchanged). *Formatting in styles (§6.6) is **deferred to the harness plan**.* B20 is fixed in builder + parser; the old reconciler (`document.controller.ts`) still trims heading runs, so the `[B20]` reconcile test stays pinned until that path is replaced.
- [x] Pinned tests switched to `it` for B0, B16, B19, B22, B23, B28, B29, B30, B31, B32; B20 builder/parser parts switched, its reconcile test stays pinned until P3. *(Marking reconciler-only bugs "removed" happens in P3.)*
- [x] Manual: generate → edit → reload → identical; view old version → cannot write; edit while AI runs → blocked (user check 2026-12-30).
- [x] `DEBUG_CAPTURE_SAVES` switch removed from the code (2027-01-01); the `.env` line is now ignored.

> **Scope note (2026-12-30):** P2 (bridge) was implemented together with P1, because without it an AI edit after a user save would read stale JSON.

### P2 — temporary AI bridge
- [x] Tests first: `aiBridge.endpoint.test.ts` (AI mocked): input JSON comes from the stored head docx; version N frozen with identical bytes; result stored as N+1. *(B10 / B15 parser tests: not part of this step.)*
- [x] `generate(intent=edit)` bridge path (`src/services/ai-bridge.service.ts` → `structureFromDocx`). *Parser fixes B10, B15, tab read still open.*
- [x] Manual: user edits → AI edit → AI sees the edits; old version N still opens read-only with its bytes (user check 2026-12-30). *(Restore endpoint moved to the harness plan.)*

### P3 — remove the old save path
- [x] Parser fixes for the bridge input: runs inside hyperlinks / smart tags / insertions / simple fields are read (B15 text); blank paragraphs, page breaks and tabs already survived (tests in `bridge.roundtrip.test.ts`). Soft line breaks come back as paragraph breaks (harness item).
- [x] Delete reconciler code + its tests (incl. `captured.replay`, old `inspect-capture`, `diagnose-*` tools, `scenario`/`assertions`/`fixtures`/`known` helpers); `npm test` + `tsc` green; `BUGS.md` final status for this stage.

### Harness — separate plan
- [x] Write `docs/AI_HARNESS_PLAN.md` (detailed) before any harness code. *(2026-12-30; context side in `docs/CONTEXT_PLAN.md`)*

## 13. Open decisions
1. ~~P0 result: paraId vs bookmark fallback~~ → **paraId** (browser check 2026-12-30).
2. Keep the v1 AI JSON (`createJson`) or drop it (default: keep, small, useful for debugging).
3. When the user's editing session is frozen into a version (idle time; default 10 minutes or before an AI edit).
