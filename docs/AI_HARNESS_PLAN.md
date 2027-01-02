# AI harness plan (edit first, create later)

Status: **H0–H5 built (2027-01-02); the harness is the default AI edit engine.** Plan date: 2026-12-30.
The bridge stays behind `AI_EDIT_ENGINE=bridge` until the user approves deleting it.

## As built (where it differs from the plan below)

| Plan | Built | Why |
|---|---|---|
| Ops run on the editor's headless engine (§3, §6) | Ops edit the WordprocessingML DOM (xmldom) in memory (`src/harness/draft.ts`, `xml.ts`, `ops.ts`); at commit the document goes **once** through the engine (`normalizeDocx`), so the stored file is serialized like an editor save | Raw engine ops lose bold (E1), drop footnotes (E1b), turn inserts after a heading into headings (E2), and have no table ops. Proven in `engine.findings.test.ts` |
| Verification G1 | At commit every top-level block not touched (and every untouched header/footer part) must be canonically identical to the original, else `verify-failed` and nothing is stored. The eval re-checks this independently | — |
| 8 tools incl. `doc_todo`, `doc_styles` | 6 tools: `doc_read`, `doc_outline`, `doc_search`, `doc_table`, `doc_apply`, `doc_finish` | the other two were not needed by any eval task; add when a task needs them |
| Op list §6.1 | `replaceText` (id `*` = whole doc), `setText`, `insert` (heading/paragraph/bullet/numbered/quote/callout/table), `delete`, `setKind`, `format` (font + paragraph), `move`, `addRow`, `deleteRow` | `setKind` covers heading level and list ↔ paragraph |
| Flat op schema | **Keyed** op items: `{"replaceText": {id, find, replace}}`, each op with its own `required` list (constrained decoding enforces them). Flat `{op, …}` still accepted | with the flat schema flash-lite mixed fields up (3 failed tries on a typo); keyed: 2 calls |
| Mandatory review round | none: `doc_finish` is refused in a turn where ops failed; repeated identical errors abort | the eval shows small edits finish in 2 calls |
| Header/footer | editable by id (`H1.0`, `F1.2`); fields read-only | — |
| Static TOC | refreshed at commit from the headings (bookmarks added as needed); TOC ids never reported as changed | — |
| Context | `[CONVERSATION BRIEF]` (context manager summary) + `[DOCUMENT]` view + `[TASK]` (the synthesized edit request) | — |
| Idempotency | `editId` = the triggering message id; a retry returns the stored version | — |
| Response | docx + `X-Edit-Status` (committed / no-change), `X-Edit-Summary`, `X-Edit-Changed`; the frontend shows the summary in the chat card and a note for no-change | — |

Eval: `npm run eval:harness` (see §8 and `tests/eval/harness.eval.ts`); results below in §9.
Depends on: `DOC_EDIT_FLOW_PLAN.md` (DOCX is the source of truth, paraId identity, engine wrapper, versions) and `CONTEXT_PLAN.md` (what conversation context the harness receives).
Replaces: the temporary AI-edit bridge (`ai-bridge.service.ts` → `mergeSections` → full rebuild).

---

## 1. Goal

One AI harness that lets Gemini change **exactly what the user asked** in the stored DOCX, without ever sending or rebuilding the whole document.

| # | Requirement | Measured by |
|---|---|---|
| G1 | Blocks the AI did not target stay canonically identical (incl. images, merged cells, alignment the JSON never modelled) | canonical XML compare per block (`tests/helpers/canon.ts`) |
| G2 | Formatting the user did not ask to change is kept (bold word stays bold after a rewrite) | `getFont` before/after per op test |
| G3 | Invalid AI output never reaches the stored file | atomic apply + commit only at `finish` |
| G4 | Small edits are cheap and fast | tokens/edit and latency recorded per run; targets in §9 |
| G5 | Same core later serves **create** | create = edit on a skeleton doc (§11) |

Non-goals now: create mode, tracked changes, progress streaming, multi-user.

---

## 2. What the research says (and what we take from it)

| Source | Finding | Decision for us |
|---|---|---|
| Microsoft Copilot Agent Mode in Word (third-party descriptions; no official internals) | Takes a goal → plans steps → edits inside the open file with native Word styles → reviews its own work against the request | Same loop: read → plan → apply → **verify** → finish. Edits use named styles, never ad-hoc formatting |
| OpenAI Canvas | Tuning "targeted edit vs full rewrite" was the core difficulty; targeted when the user selects text | Two edit ops: `replaceText` (targeted) and `setText` (rewrite one block). Selection from the editor = strong targeting hint (later) |
| Aider edit formats + Diff-XYZ paper | Search/replace is the best edit format for strong models; whole-file is reliable but expensive | `replaceText(id, find, replace)` = search/replace **scoped to one block id** (double anchor: id + text). No "return the whole document" |
| Anthropic, "Writing effective tools for agents" | Few well-chosen tools, clear namespaced names, token-efficient responses, error messages that tell the agent how to fix the call, evaluate with real multi-step tasks | 8 tools with a `doc_` prefix; compact text responses; structured errors with a hint; eval suite in §8 |
| Anthropic, "Effective context engineering" | Context is a finite attention budget; just-in-time retrieval; compaction; tool-result clearing; structured notes | Outline first, blocks on demand; clear old read results in long runs; a work list (todo) for big edits |
| Chroma "Context rot" | Accuracy drops as input grows, worse with distractors | Never paste the whole document "just in case" above a small size |
| Manus context engineering | KV-cache hit rate is the key cost/latency metric; stable prefix, append-only context, deterministic serialization; restorable compression; recitation of the plan | Stable prefix (system prompt + tool declarations) first; deterministic block-map serialization; append-only within a run; work list repeated in tool results |
| Gemini API: implicit caching | Automatic on 2.5+; needs a matching prefix of ≥ 4,096 tokens on Gemini 3.x Flash; discount on cached input | Order: system rules → tool declarations → conversation brief → outline → task. Log `cachedContentTokenCount` to verify |
| Gemini API: thought signatures (Gemini 3) | Function calls in the current turn must carry their thought signature or the request fails (400); the SDK handles it if the full model `Content` is appended back | The loop appends `response.candidates[0].content` unchanged. Never rebuild function-call parts by hand |

Sources: see §13.

---

## 3. Architecture

```
generate(intent=edit)                      src/controllers/document.controller.ts
  └─ HarnessService.runEdit(input)         src/harness/index.ts
       ├─ ContextManager.brief('edit')     (CONTEXT_PLAN.md) conversation brief + doc state
       ├─ EditSession.open(head docx)      src/harness/session.ts      engine host, id map, op log
       ├─ BlockView                        src/harness/blockview.ts    outline / blocks / search / table / styles
       ├─ Ops + Adapter                    src/harness/ops/*.ts        zod schemas, validate, apply (E1/E1b/E2)
       ├─ Fragments                        src/harness/fragments.ts    table / new list / TOC XML
       ├─ Tools                            src/harness/tools.ts        declarations + handlers
       ├─ Loop                             src/harness/loop.ts         function-calling loop, limits, trace
       ├─ ModelClient                      src/harness/model.ts        @google/genai adapter; FakeModel for tests
       └─ commit → document_versions N+1   (ops, summary, editId, usage)
```

Rules:
- `docx-engine.service.ts` stays the only importer of `@docx-editor.dev/core`.
- The loop knows nothing about DOCX; tools know nothing about Gemini. `ModelClient` is an interface, so every loop test runs with a scripted fake model (deterministic, no network).
- One source of truth for op/tool schemas: **zod** → JSON Schema for Gemini (`parametersJsonSchema`) and runtime validation of the AI's arguments.

---

## 4. The edit session

One in-memory working copy per AI edit (local, single user: at most one at a time per conversation).

```ts
class EditSession {
  static open(headDocx: Buffer, base: { version: number; headRevision: number }): EditSession
  view: BlockView              // read-only projections of the draft
  apply(ops: Op[]): ApplyResult   // atomic per call, applied to the draft immediately
  changedIds(): string[]
  opsLog(): Op[]
  commit(): Buffer             // engine save; only from finish()
  dispose(): void              // always called (finally)
}
```

- Open once (~1 s for 3000 paragraphs), each op ~ms, save ~0.4 s (measured in the P0 proof).
- The editor is read-only while the run lasts (already built). At commit, the head revision is checked again (compare-and-set); if the user's head changed anyway, the run is discarded and the user is told to retry.
- `editId` = the triggering assistant `messageId`. If a version with that `editId` exists, the run returns it instead of applying twice.

---

## 5. What the AI sees

### 5.1 Block view (compact, deterministic text — not JSON)

```
@doc v4 · 186 blocks · ~9.8k words · theme: Calibri 11, headings 1F3864
3F2A11C0 h1 Introduction
1A0B22D4 p  Climate change is the defining challenge of our… [412c]
5C7710AA ul ×3 Reduce emissions… | Invest in renewables… | Report yearly…
7E01B3F2 tbl 4×3 Year | Target | Status…
0D9A4C11 img [image, 640×320] caption: "Figure 1"
2B9910E7 p  As shown in Table 2 the… [880c] {fn:1, link:1}
```

- One line per block: `id kind text-preview [length] {marks}`. Kinds come from **named styles** (heading level, Normal, ListParagraph, Callout, Quote, References), never from text guessing.
- Marks tell the AI what must survive: `fn` footnote, `link`, `field`, `img`, `mixed` (several run formats in one paragraph).
- **Small doc** (block map ≤ ~6k tokens): first message contains the full text of all blocks — most edits then need zero reads.
- **Large doc**: first message contains the outline (headings + first ~80 chars per block); the AI reads what it needs.
- Serialization is deterministic (same draft → same bytes) so repeated prefixes stay cacheable.

### 5.2 First message order (cache-friendly)

1. System rules (`src/harness/prompts/edit.md`, static) — replaces `doc_edit_skills.md` / `academic_edit_skills.md`.
2. Tool declarations (static).
3. Conversation brief from the context manager (structured summary + recent turns + document event log).
4. Block view (outline or full).
5. The task: the user's latest request (+ editor selection ids when that exists).

---

## 6. Tools

Read tools (never change the draft):

| Tool | Args | Returns |
|---|---|---|
| `doc_outline` | `{ from?: id, to?: id }` | outline lines for the range |
| `doc_read` | `{ ids: id[] }` (max 40) | full text per block, list items with ids, marks, non-default formatting |
| `doc_search` | `{ text?: string, kind?: kind, regex?: boolean }` | ≤ 30 hits: `id kind …snippet…` |
| `doc_table` | `{ id }` | grid of `cellId text`, merged cells marked |
| `doc_styles` | `{}` | theme + named styles |

Write / control tools:

| Tool | Args | Returns |
|---|---|---|
| `doc_apply` | `{ ops: Op[] }` (max 50) | per op `ok` + new ids, or structured errors; atomic per call |
| `doc_todo` | `{ items: string[] }` or `{ done: number[] }` | the current work list (only for big, multi-part edits) |
| `doc_finish` | `{ summary: string }` | ends the run; the harness verifies and commits |

Tool mode: `ANY` (the model must call a tool every turn), so the run always ends through `doc_finish`, never with free text to parse. Several read calls may come in parallel in one turn.

Error format (actionable, per Anthropic guidance):
```json
{ "op": 2, "code": "find-not-found", "id": "2B9910E7",
  "hint": "text 'net-zero' not in block; block contains 'net zero' — use doc_read to see exact text" }
```

### 6.1 Operations (v1)

| Op | Meaning | Adapter rule |
|---|---|---|
| `replaceText { id, find, replace, all? }` | targeted change inside one block | `search` → keep font of the span (E1) → `replaceSpan` → `setFont` |
| `setText { id, text }` | rewrite one block's text | word diff → minimal `replaceSpan`s; footnotes / links / fields survive (E1b) |
| `insert { afterId, blocks: Block[] }` | new paragraphs, headings, lists, tables, callouts, quotes | named style set explicitly, neighbour body font (E2); lists via list ops / new `w:num`; tables via fragment |
| `delete { ids }` | remove blocks | blocks holding images/fields only when those ids were read or searched in this run |
| `setCell { id, text }` | table cell text | as `setText` on the cell paragraph |
| `addRow { tableId, afterRow?, cells[] }` / `deleteRow` | table rows | fragment XML copying the row's `trPr`/`tcPr` |
| `format { target, font?, paragraph? }` | bold/italic/colour/size; alignment/spacing/indent | `setFont` / `setParagraphFormat`; target = `{ ids }` or `{ id, find }` |
| `setHeading { id, level \| null }` | promote / demote / to body | `setStyle`; refresh TOC + bookmark |
| `move { ids, afterId }` | reorder blocks | engine move if available, else read-insert-delete with identical XML |
| `setHeaderFooter { part, slot, text }` | header/footer text | engine story + `setText` |
| `setTheme { font?, headingColor?, … }` | document-wide look | styles.xml + runs still carrying the old theme value (documented limit, plan §6.6) |

`Block` (for `insert`) is a cut-down version of today's section JSON: `heading{level,text}`, `paragraph{runs|text}`, `bullet|numbered{items[{text,level}]}`, `table{rows}`, `callout`, `quote`, `references{items}`. The model already writes this format well; create mode will reuse it.

Inline marks inside `text`: `**bold**`, `*italic*`, `[text](url)` — parsed by us into runs. This is cheaper and more reliable for the model than run arrays.

---

## 7. The loop

```
build first message (§5.2)
for step in 1..MAX_STEPS:
    resp = model.generate(history, tools, mode=ANY, thinking=level(task))
    history.append(resp.content)                    # unchanged → thought signatures kept
    for call in resp.functionCalls (parallel reads allowed):
        result = tools.run(call)                    # validate args with zod first
        history.append(functionResponse(result))
    if finish called: verify(); commit(); return
    if budget hit: abort
abort → dispose session, document unchanged, user sees "AI could not complete the edit: <reason>"
```

Limits (config, tuned by the eval): `MAX_STEPS = 12`, `MAX_TOOL_CALLS = 40`, `MAX_INPUT_TOKENS_PER_RUN = 250k`, wall time 120 s, `MAX_OPS_PER_RUN = 300`.

- **Verify before commit** (Copilot-style self-review, but deterministic): the harness checks invariants itself — every op succeeded, no untargeted block changed, tables well-formed, ids unique. It then returns to the model a compact **change report** (`id: before → after`, first 120 chars) once; the model can fix with more `doc_apply` or call `doc_finish` again to confirm. One review round max.
- **Retries**: transport retries are the SDK's (429/5xx). A tool error is not a retry — it is a normal tool result the model reacts to. Two consecutive invalid calls with the same error → abort.
- **Big edits** ("rewrite the whole report formally"): the model first writes a work list with `doc_todo` (one item per chapter/part; `doc_finish` is refused while items are open); the harness echoes the open items at the end of every tool result (recitation) and clears old `doc_read` results of finished chapters to a one-line stub (tool-result clearing).
- **Thinking**: low for short instructions on small docs, medium otherwise; configurable.
- **Trace**: every step → `logs/harness/<runId>.jsonl` (call, args, result size, tokens incl. cached + thinking, ms). Run totals on the version row.

---

## 8. Testing and evaluation

**Deterministic (in `npm test`)** — FakeModel replays scripted tool calls:
- Session: open/apply/commit/dispose; CAS failure on changed head; `editId` idempotency.
- BlockView: kinds from styles; marks; deterministic output; token size of outline vs today's JSON (sample, real report, 3000-paragraph doc).
- Every op: G1 (only targeted blocks differ) + G2 (format kept) + error cases. E1/E1b/E2 pinned tests switch from `it.failing` to `it`.
- Loop: unknown id → error → model fixes; limits abort with document unchanged; parallel reads; thought-signature content appended unchanged.
- Endpoint: `generate(intent=edit)` with FakeModel → version N+1 with ops + summary; N unchanged.

**Eval (separate, `npm run eval`, real Gemini, not in CI)** — 30–40 tasks on 4 fixture docs (sample, rich, real report, 3000 paragraphs). Each task = instruction + automatic checks (text contains / not contains, block count changes, untouched-block equality, format kept). Categories: typo fix, rewrite one section, shorten, add section after X, bullets ↔ paragraph, table cell/row, bold all occurrences, heading level, delete section, move section, header/footer, theme, ambiguous request ("make it better"), impossible request (should say so, not damage). Report pass rate, tokens, latency per category. Run before each prompt change.

---

## 9. Acceptance targets (first version)

| Metric | Target |
|---|---|
| Eval pass rate | ≥ 90 % overall, 100 % on "untouched blocks unchanged" |
| Small edit (typo / one paragraph) | ≤ 3 model calls, ≤ 8k input tokens, ≤ 15 s |
| Section rewrite on a 20-page doc | ≤ 6 calls |
| Failed run | document byte-identical to before (always) |
| Bridge | deleted |

**Result 2027-01-02** (`npm run eval:harness`, gemini-3.5-flash-lite, 39 tasks: sample report, rich doc, 3000-paragraph doc, 2 real documents):

| Metric | Result |
|---|---|
| Pass rate | **100 %** (39/39); first run 94.9 %: a move of plain blocks was reported as "no change" (fixed: moves are recorded and commit now also verifies block order) and the prompt made the model explore a long doc (7 calls → 3) |
| Untouched blocks unchanged | **100 %** (commit verification + independent re-check in the eval, content and order) |
| Small edits | all in 2 calls; 85 % inside every budget. Over: 4 runs by input tokens (8.5k on a 1.2k-token real doc: the 8k target only fits docs under ~1k tokens) and 1 by latency (18 s; Gemini latency varies 2–18 s for the same call) |
| Section rewrite on a 20-page doc | 3 calls (target ≤ 6) |
| Big doc (3000 paragraphs, headings view) | 2–4 calls |
| Latency | p50 9 s, p95 18 s |
| Failed run | never stores anything (aborted / no-change return no document) |
| Bridge | **not deleted yet**: waits for the user's OK |

Free-tier quota: a per-minute limit (429) is hit when tasks run in parallel; the eval runs one at a time and waits on 429.

---

## 10. Phases

Each phase: tests first, ends with `npm test` + `npx tsc --noEmit` green and this file updated.

| Phase | Content | Exit |
|---|---|---|
| H0 | `ModelClient` over `@google/genai` (function calling, `mode ANY`, thinking config, usage incl. cached/thinking tokens) + `FakeModel`; add `zod` | loop skeleton runs a scripted 2-step conversation |
| H1 | `EditSession` + `BlockView` (outline, read, search, table, styles); marks; size measurement | sizes recorded; kinds correct on all fixtures |
| H2 | Ops + adapter + fragments (tables, rows, new lists, TOC refresh, bookmarks); validation | per-op G1/G2 tests green; E1/E1b/E2 unpinned |
| H3 | Tools + loop + limits + verify/change report + trace + `prompts/edit.md` | FakeModel scenario tests green |
| H4 | Integrate in `generate(intent=edit)` behind `AI_EDIT_ENGINE=harness\|bridge` (default harness); store ops/summary/usage on the version; return changed ids; frontend highlights them | manual: user edit → AI edit → only asked blocks change; Word/LibreOffice open the file |
| H5 | Eval suite + tuning of prompt/limits | §9 targets met → delete bridge, `mergeSections`, edit skills files, parser path used only by the bridge |
| Later | styles-based formatting (plan §6.6), editor selection → target ids, AI edits as tracked changes, progress streaming (SSE), create mode (§11) | — |

---

## 11. Create mode (later, same core)

1. Builder writes a **skeleton** docx: theme, named styles, numbering, header/footer, page setup, title.
2. Model calls `doc_outline_plan` (chapters + purpose) → user-visible progress.
3. One `doc_apply({ ops: [insert …] })` per chapter; each chapter is retryable alone; no 95k-token single response.
4. Short documents (letter, one-pager): one insert call.
Same session, ops, adapter, verify, commit → version 1.

---

## 12. Open decisions

1. Small-doc threshold for sending full text instead of outline (start 6k tokens; tune with the eval).
2. Should `delete` of a whole chapter require the request to name it? (Default: allowed, but shown in the change report and the chat summary.)
3. Tracked changes for AI edits (accept/reject in the editor) — default **off** in v1.
4. Inline marks syntax vs run arrays in `insert` (default: inline marks).

---

## 13. Sources

- Anthropic — Effective context engineering for AI agents: https://anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Anthropic — Writing effective tools for agents: https://anthropic.com/engineering/writing-tools-for-agents
- Anthropic — Building effective agents: https://anthropic.com/engineering/building-effective-agents
- Anthropic cookbook — context engineering tools: https://platform.claude.com/cookbook/tool-use-context-engineering-context-engineering-tools
- Manus — Context engineering lessons: https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
- Chroma — Context rot: https://trychroma.com/research/context-rot
- OpenAI — Introducing canvas: https://openai.com/index/introducing-canvas/
- Aider — Edit formats: https://aider.chat/docs/more/edit-formats.html ; Diff-XYZ: https://arxiv.org/abs/2510.12487
- Copilot Agent Mode (third-party): https://alatirok.com/copilot-agent-mode/ , https://sagnikbhattacharya.com/blog/copilot-agentic-ga-2026
- Gemini — thought signatures: https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
- Gemini — context caching: https://ai.google.dev/gemini-api/docs/caching
- Gemini — tokens: https://ai.google.dev/gemini-api/docs/generate-content/tokens
