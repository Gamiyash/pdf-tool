# What the browser editor does to the docx

Library: `@docx-editor.dev/react` + `@docx-editor.dev/core` **2.17.0** (frontend, `Dashboard.tsx` `<DocxEditor … mode="edit">`).
`editorRef.current.save()` re-serialises the editor's own OOXML tree (`ArrayBuffer`), it does not patch our XML.
Autosave fires on every `keyup`/`mouseup` (3 s debounce) and uploads the whole file to `POST /document/conversations/:id/save-edits`.
Per its README unknown OOXML is carried through verbatim; bookmarks/hyperlinks/content-controls/fields are first-class nodes;
the bundle drops unpaired bookmark start/end and de-duplicates bookmark ids/names (so our `sec_<uuid>` bookmarks are not a reliable identity).

## Still to capture (needs the running UI, Tier 1 of the plan)
For each scenario save two files into `tests/fixtures/docx/`: `<name>.before.docx` (from `GET …/download`) and `<name>.after.docx` (editor File → Save).
Scenarios: A insert "Hello" in cover block · B duplicate 1.1 heading+paragraph · C edit a word · D edit a table cell · E add list item · F change alignment · G delete a block · H paste a table · I click-only (no edit) save.
Then record here the before/after XML of the affected paragraph(s): `w:pPr` (jc/spacing/ind/pStyle), run splitting, bookmarks, numbering ids, paraId/rsid attributes.

## Capturing real editor output (switch added to `saveUserEdits`)
1. Start the backend with `DEBUG_CAPTURE_SAVES=1` (PowerShell: `$env:DEBUG_CAPTURE_SAVES='1'; npm run dev`).
2. Reproduce the scenario in the UI (it auto-saves).
3. Every save writes `tests/fixtures/docx/captured/<chat>-v<N>-<time>.after.docx` (what the editor sent) and `.before.structure.json` (the stored JSON it was reconciled against). Fixtures are gitignored.
4. Tell me which timestamp is the interesting one; it becomes a permanent regression test.

## Log-derived facts about editor output (no capture needed)
- Normal saves return all `sec_` bookmarks (`matched 250/250`); after a paste they drop to 2 (`matched 2/260`) and stay dropped until the document is rebuilt from JSON.
- Our builder writes every bookmark with `w:id="1"` (bug B0); the editor bundle skips bookmarks whose id it has already seen.

## Facts from 14 captured saves (2026-12-29, chat 6b33d59f)
- Two output shapes: **full** (~39 KB, ~340 bookmarks, all still `w:id="1"` as we wrote them) right after the document is (re)loaded, and **stripped** (~30 KB, only 3-4 bookmarks survive, renumbered) as soon as the user edits.
- Editor keeps `w14:paraId/textId` on every paragraph, writes explicit `<w:b w:val="0"/>`, `w:bCs`, `w:iCs`, `w:szCs`, full `w:rFonts` (ascii/cs/eastAsia/hAnsi), empty `<w:r><w:t/></w:r>` runs where our bookmark runs were.
- Soft line breaks are `<w:br/>` INSIDE the run; a visually separate heading can be the same `w:p` as the body text above it.
- TOC entries come back as `w:hyperlink w:anchor="heading_N"` with a dotted right tab.

## Headless engine facts (Phase 0, 2026-12-30; tests `engine.*.test.ts`)
Engine: `@docx-editor.dev/core` 2.17.0 `createServerAutomationHost`, wrapped by `src/services/docx-engine.service.ts`.
- No-edit save is canonically identical for our builder docs and a rich doc (image, merged/nested table, TOC field, footnote, hyperlink, DATE/PAGE fields, landscape section, nested lists); image bytes identical; spaces preserved; second save identical.
- paraIds: minted deterministically, written on save, stable on reopen; our own ids kept; ids >= 0x80000000 replaced; duplicate paraId -> first keeps it, copy gets a fresh one.
- Batches are atomic; `expectedRevision` refuses stale batches; two ops restructuring one paragraph in one batch are refused.
- One edit changes exactly one body block; other parts unchanged.
- 3000 paragraphs: open ~1.0 s, ids+text ~0.25 s, edit ~0.06 s, save ~0.43 s.
- Pinned findings for the harness: E1 (replace loses run formatting), E1b (whole-paragraph replace deletes footnote), E2 (insert after heading inherits Heading 1, no body font).
- **Open (browser):** headless edits keep all bookmarks even with duplicate ids, but real browser captures lost them. Check with `tests/tools/p0-report.ts` now that B0 is fixed.

## Browser check (Phase 0, 2026-12-30, 4 saves of chat 6b33d59f, after the B0 fix; `tests/tools/p0-report.ts`)
- **Every paragraph has a paraId, zero duplicates** in all 4 saves (537–549 paragraphs).
- **Paste:** a pasted heading + paragraph + blank lines got fresh ids; all 545 existing ids kept.
- **Bookmarks survive editing now:** 382–392 bookmarks, all ids unique, all 44 TOC anchors resolve (before B0: 3–4 bookmarks left after an edit).
- **Browser ids = backend ids:** 535/535 unchanged paragraphs carry the same paraId the headless engine mints for the same file (same engine, same algorithm).
- **Ids are minted fresh on every load today**, because the server rebuilds the docx from JSON without paraIds; when content shifts (B4 added 10 paragraphs on reload) ids move to other paragraphs. P1 fixes this: the stored file carries its ids and is never rebuilt.
- **Split at the start of a paragraph** (Enter before "Hello"): the first, now empty paragraph keeps the id; the text moves to a new id.
- Old save path still damages the JSON while testing: 336 → 346 → 346 → 356 sections over 4 saves (B4).
- Not yet seen in captures: single-word edit, heading level change, delete. Word / LibreOffice open not checked yet.
- **Decision 1: paraId confirmed as block id.** Bookmark fallback not needed.

### Remaining browser steps (chat 6af84e84, 11 saves, 2026-12-30)
- **Word edit:** id kept, text changed (15:49:36).
- **Style change** (Heading 1 → normal → Heading 1): id kept (15:50:55 → 15:50:58).
- **Delete:** deleted paragraph's id gone, every other id kept (15:50:58).
- **Merge** (Delete/Backspace joining a paragraph into the heading above): the surviving paragraph keeps its id, the absorbed one disappears (15:50:55, 15:51:21). The text and style are exactly what the editor showed.
- All saves: every paragraph has an id, zero duplicates, all bookmark ids unique, all TOC anchors resolve.
- **Old path loses content on reload (proof for P1):** user save 15:51:21 had 48 paragraphs; the reload at 15:52:45 (docx rebuilt from the reconciled JSON) had 44: the "Key Environmental Benefits" Heading 2, three blank paragraphs and the TOC entry "Introduction to Renewable" were gone, and the merged heading text came back as two different paragraphs.
- Chat 6b33d59f: after a reload, one TOC anchor (of 45) no longer resolves; caused by the reconciled JSON (B21), not the editor.
- **Phase 0 result: paraId is a reliable block id in the browser** for edit, paste, style change, delete, merge and split. Word / LibreOffice check pending.
