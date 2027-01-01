# Context manager plan

Status: **built; mechanics proven; summary quality NOT yet acceptable — fix list below.** Date: 2027-01-01.

## Status 2027-01-01 (read first) — part A DONE

Built: `src/context/*` (tokens, summary, window, memory.store, compactor, context-manager, doc-outline, salient), wired into chat / synthesis / generate / saveUserEdits; `memory.service.ts` deleted.

**Verified (real Mongo + real Gemini, model `gemini-3.5-flash-lite`):**
- Unit `npx jest tests/unit`: 277/277, `tsc --noEmit` clean (src and tests/e2e).
- E2E `npm run test:e2e`: 16/16 (was 11/16).
- Probe eval `npm run eval:context` (3 scripts × 40 turns, 15 compactions, 170 Gemini calls, 0 failed): 30/30 probes, answer recall 100 %, memory recall 100 %, recall of facts already behind the watermark 100 %, 0 real contradictions (was academic 8/10, 80 %, an invented budget). The one flag in `reports/context-2027-01-01.md` was a checker false positive (`/\b12\b/` hit "12 percent headcount growth"; the stored item was "10 pages (changed from 12)"); probe regex narrowed to page counts.

**Fix list — all done:**
1. Gemini 3 calls drop `temperature` (default 1.0), compaction `maxOutputTokens` 4096 / consolidation 8192, per-call `AbortSignal` timeout (chat 90 s, synthesis 90 s, compaction `COMPACT_TIMEOUT_MS`).
2. Prompt + required schema: specifics go to `facts`, decisions keep their reason, corrections update the old item with "changed from". Plus a salient-terms check (`salient.ts`): if numbers/dates/names from the folded user messages are missing, ONE repair call (`CONTEXT_COMPACT_REPAIR=0` disables). Consolidation is rejected if it loses a digit-containing term; `consolidateFloor` stops retry loops.
3. `applyChanges`: unknown-id update → add to its prefix's section; `cleanText` strips copied `[id]`/`id:` prefixes, rejects id-only text.
4. Document events behind the watermark are folded into `facts` by code (`eventsUntil`); no event is shown twice (window vs. state block).
5. User message is saved only after a successful reply — no orphan on Gemini failure.
6. user_edit coalescing keeps first `at` + `lastAt`; lenient parse + exponential backoff on repeated failures; `[NOTE]` when the window is capped; outline reads `word/styles.xml` (Title, localized/custom heading styles); dead repository code removed; `ai_edit` text = prompt clipped at a word (real result comes with the harness).
7. New optional env `GEMINI_MODEL_LIGHT` (chat, synthesis, compaction); defaults to `GEMINI_MODEL`. Generation stays on `GEMINI_MODEL`.

Known / not done: implicit cache hits are 0 (prompts are below the 4096-token minimum for 3.x Flash) — expected, not a bug. Next: the AI harness (`AI_HARNESS_PLAN.md`), which calls `contextManager.build('edit')`.
Replaces: `src/services/memory.service.ts` (rolling char-based compaction) and, for edits, `prompt-synthesis.service.ts`.
Used by: chat (`chat.service.ts`), the AI harness (`AI_HARNESS_PLAN.md`), later create.

---

## 1. What the code does today

```
every chat request (before the reply):
  state = { compactedMemory, compactedMessageCount }
  uncompacted = messages after compactedMessageCount (skip/limit 200)
  if chars(summary + uncompacted) > 21,000 (≈ 7k tokens at 3 chars/token):
      summary = AI( old summary + uncompacted minus last 2 )   ← whole summary rewritten
  if a summary exists: send summary + LAST 2 uncompacted messages
  else:                send all messages
generate (create/edit): synthesizePrompt() calls the same getContextForRequest() again
```

### Problems (from reading the code)

| # | Problem | Where | Effect |
|---|---|---|---|
| M1 | **Messages are silently lost.** Once any summary exists, only the last 2 uncompacted messages are sent. Messages 3…N after the summary are neither in the summary nor sent, until the next compaction at ~21k chars | `memory.service.ts:115-118` | The AI "forgets" what was said 3+ turns ago after the first compaction — the behaviour you see |
| M2 | Size is guessed from characters (3 chars = 1 token) | `memory.service.ts:9` | Wrong for code, tables, non-English text; the real count is returned free by every Gemini call (`usageMetadata.promptTokenCount`) and is already stored on assistant messages but unused |
| M3 | The whole summary is regenerated on each compaction, free-form, capped at 3,000 chars | `memory.service.ts:142`, prompt | Details drift and drop each time; a long project cannot fit 3,000 chars |
| M4 | Compaction runs inside the chat request | `getContextForRequest` | The user waits for an extra AI call |
| M5 | Chat and synthesis can both compact the same conversation at nearly the same time (the frontend calls generate right after the chat reply); the offset is a message **count** written without a check | `memory.service.ts`, `prompt-synthesis.service.ts:52` | Possible double compaction / wrong offset (plausible, not reproduced) |
| M6 | What the AI actually did to the document is never recorded in the conversation (only the chat's reply *before* the edit) | `document.controller.ts` generate | Later turns cannot refer to "the change you just made" reliably |
| M7 | Document facts live in the chat summary, not in the document | — | The summary can contradict the real document after user edits |
| M8 | Context data is injected as fake user/model turns ("Understood…") | `chat.service.ts` | Wastes tokens; the varying parts sit before stable parts, so implicit caching cannot hit |

---

## 2. What the research says

| Source | Finding | Decision for us |
|---|---|---|
| Factory.ai compression evaluation (36k production messages) | **Anchored iterative summarization** — summarize only the newly dropped span and merge it into a persistent, **sectioned** summary — scored best (3.70 vs 3.44 / 3.35 for full-regeneration approaches) at the same compression; all methods were weak at tracking artifacts | Structured summary with fixed sections, incremental merge, never full regeneration; artifacts (the document) tracked by code, not by the summary |
| Google ADK context compaction | Sliding window: compact every N events with an **overlap**, or by token threshold (token-based wins if both set); summary stored as an event; runs **after** the invocation | Token-based trigger with hysteresis, runs after the reply, keeps an overlap of recent turns |
| Claude Code auto-compact | Triggers on real context usage near a threshold, keeps a reserve, replaces history with a summary | Trigger on the **real** `promptTokenCount` of the last call |
| Anthropic context engineering | Context = attention budget; compaction + tool-result clearing + structured notes (memory outside the window) | Summary + document state are "notes" stored in MongoDB; raw messages stay in MongoDB forever (restorable) |
| Manus | Stable prefix for cache hits; restorable compression; append-only | Order: static system prompt → summary → document state → recent turns → new message. Summary changes only at compaction, so the prefix is stable between compactions |
| Chroma context rot | Long inputs degrade accuracy | Budget well below the model maximum even though Gemini accepts ~1M tokens |
| Gemini implicit caching | Prefix ≥ 4,096 tokens on 3.x Flash; `cachedContentTokenCount` reports hits | Measure hits; do not chase cache on short chats |

---

## 3. Target design

### 3.1 What every AI call receives (one builder for all consumers)

```
[system instruction]   static per purpose (chat / edit / create)        ← cacheable prefix
[conversation brief]   structured summary of everything before the window
[document state]       from the DB, never from the summary:
                       version, title, outline (top headings), last 5 document events
[recent window]        ALL messages after the summary watermark, verbatim
[new user message]
```

`ContextManager.build(conversationId, purpose)` returns `{ systemInstruction, contents, stats }`. Chat, the harness and later create all use it — no other code reads `compactedMemory`.

### 3.2 Structured summary (anchored, incremental)

Stored on the conversation:

```ts
memory: {
  sections: {
    goal:        Item[]   // what the user is making and why
    preferences: Item[]   // tone, style, fonts, length, audience, "always/never" rules
    decisions:   Item[]   // agreed structure, choices, rejected options
    openItems:   Item[]   // asked but not done, questions waiting for the user
    facts:       Item[]   // names, numbers, references the user supplied
  }
  watermark: ObjectId     // last message included in the summary (by _id, not by count)
  summarizedCount: number
  tokens: number          // size of the rendered summary
  updatedAt: Date
}
Item = { id: string; text: string; from: ObjectId }   // from = source message
```

Compaction call (temperature 0.2, low thinking, JSON schema output) gets the **current sections** + the **span being dropped** and returns only changes:

```json
{ "add":    { "decisions": ["Use APA 7 for references"] },
  "update": [{ "id": "p3", "text": "Tone: formal, but short sentences" }],
  "remove": ["o2"] }
```

The code applies the changes. Items not mentioned are kept word for word → no drift. If the rendered summary exceeds its budget, a rare **consolidate** pass merges items within each section.

### 3.3 When to compact (token-based, with hysteresis)

| Setting | Start value | Meaning |
|---|---|---|
| `WINDOW_HIGH` | 16k tokens | compact when the recent window is larger than this |
| `WINDOW_LOW` | 8k tokens | compact the oldest messages until the window is below this |
| `MIN_RECENT` | 6 messages | never compact the newest 6 (overlap, like ADK) |
| `SUMMARY_MAX` | 3k tokens | above this → consolidate pass |

- Signal: the real `promptTokenCount` of the last chat call (stored on the assistant message) minus the known static parts. Per-message size for picking the span = stored estimate, calibrated by that real count.
- Runs **after** the reply is sent (not in the request path), single-flight per conversation (in-process lock; local single user) and written with compare-and-set on `watermark`. A crash or failure leaves the old summary and the full window → nothing is lost, the next run retries.
- This fixes M1 (no gap: everything after the watermark is always sent), M2, M3, M4, M5, and compaction repeats as often as needed.

### 3.4 Document events (fixes M6, M7)

Every document change writes a short event message (`role: 'system'`, `kind: 'doc_event'`):
`v5 · AI edit · "Shortened the conclusion; added 3 next steps" · changed 4 blocks`
`v5 · user edits saved` (one per editing session, not per autosave).
Events are part of the window like messages, and the last 5 also go into the document state block. The harness summary (`doc_finish`) is the AI event text.

### 3.5 Prompt synthesis

- **Edit**: removed. The harness gets the context pack directly (brief + window + the request). One fewer AI call per edit, no information squeezed into one paragraph.
- **Create**: kept until the create harness exists, but built on `ContextManager.build('create')`.

---

## 4. Testing

**Deterministic (`npm test`, fake model):**
- No gap: after a compaction, every message after the watermark is in `contents` (M1 regression test, written first, red today).
- Hysteresis: a 60-turn scripted chat compacts several times; window always ≤ HIGH after a turn; never fewer than `MIN_RECENT`.
- Anchored merge: items not in `update`/`remove` are byte-identical after compaction.
- Concurrency: two compactions at once → one wins, the other no-ops; no lost messages.
- Failure: compaction AI error → old summary kept, window unchanged.
- Order: static system instruction first; summary unchanged between compactions (stable prefix).
- Document events appear after AI edits and user save sessions.

**Probe eval (`npm run eval:context`, real Gemini):** scripted long conversations with facts planted early ("the client is Acme, budget 40k, use APA"); after several compactions ask probe questions; score recall and contradictions (Factory-style). Compare old vs new memory on the same scripts.

---

## 5. Phases

| Phase | Content | Exit |
|---|---|---|
| C1 (quick fix, ~½ day) | Fix M1 now: always send every message after the summary offset; trigger on stored real `promptTokenCount`; compaction after the reply, single-flight | M1 regression test green; no message lost in a 60-turn scripted chat |
| C2 | Structured anchored summary + hysteresis + watermark by `_id` + CAS; migrate the old `compactedMemory` string into `facts` once | §4 deterministic tests green |
| C3 | `ContextManager.build()` used by chat (remove fake "Understood" turns) + document state block + document events | chat works through the new builder; cache hits logged |
| C4 | Harness uses `build('edit')`; synthesis removed for edit | part of harness phase H4 |
| C5 | Probe eval; tune HIGH/LOW/MIN_RECENT | recall ≥ old memory on every script, no lost facts |

Order with the harness: **C1 → C2 → H0 → H1 → H2 → H3 → C3 → H4 (+C4) → H5 → C5.**

---

## 6. Open decisions

1. Budgets (`WINDOW_HIGH/LOW`): start 16k/8k; cheaper with less, better recall with more — tune in C5.
2. Store a history of summaries (for debugging), or only the current one (default: only current; raw messages are kept anyway).
3. Should the user see / edit the summary ("what the AI remembers")? Default: not in v1.

---

## 7. Sources

- Factory.ai — Evaluating context compression: https://factory.ai/news/evaluating-compression
- Google ADK — Context compaction: https://adk.dev/context/compaction/ ; Google Developers Blog — context-aware multi-agent framework: https://developers.googleblog.com/en/architecting-efficient-context-aware-multi-agent-framework-for-production/
- Claude Code — context window docs: https://code.claude.com/docs/en/context-window.md
- Anthropic — Effective context engineering for AI agents: https://anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Manus — Context engineering lessons: https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
- Chroma — Context rot: https://trychroma.com/research/context-rot
- Gemini — context caching: https://ai.google.dev/gemini-api/docs/caching ; tokens: https://ai.google.dev/gemini-api/docs/generate-content/tokens
