# PDF_Tool backend

Node 24 + Express + TypeScript + MongoDB backend of the AI document generator. Gemini (`@google/genai`) writes and edits DOCX documents; the React frontend edits them with `@docx-editor.dev/react`. Local, single-user.

## Setup
1. `npm install`
2. Copy `.env.example` to `.env`, then set `GEMINI_API_KEY` and `MONGODB_URI`.
3. `npm run dev` starts it on http://localhost:3001.

## Scripts
- `npm run dev`: dev server with reload (nodemon + ts-node)
- `npm run build` / `npm start`: compile to `dist/` and run it
- `npm test`: unit tests (Jest, with a throwaway local MongoDB for the context store tests)
- `npm run test:e2e`: end to end against real MongoDB and real Gemini (uses API quota)
- `npm run eval:context`: context-manager recall eval, 3 scripts × 40 turns (uses API quota); report in `tests/eval/reports/`
- `npm run eval:harness`: AI edit harness eval, ~40 edit tasks on test documents (uses API quota); report in `tests/eval/reports/`

## Layout
- `src/routes`, `src/controllers`: HTTP (`/api/auth`, `/api/chat`, `/api/document`, `/api/health`)
- `src/services`: AI generation (`ai.service`), chat, DOCX build/parse, headless editor engine (`docx-engine.service`)
- `src/harness`: AI edits (tools + operations on the DOCX, verified commit); see `docs/AI_HARNESS_PLAN.md`
- `src/context`: conversation memory (structured summary, window, compaction); see `docs/CONTEXT_PLAN.md`
- `src/repositories`, `src/models`: MongoDB access
- `src/skills`: prompt skill files per template

## Production settings
In `NODE_ENV=production` the server refuses to start unless `SESSION_SECRET` is a real secret (32+ chars, not the example) and, when Google sign-in is on, `PUBLIC_URL` is an https URL. It also trusts one proxy hop (`trust proxy`) so the secure session cookie works behind a TLS-terminating proxy. Register `PUBLIC_URL/api/auth/google/callback` in the Google Cloud console.

## API
- `POST /api/chat/send`; `GET|DELETE /api/chat/conversations/:id`; `GET /api/chat/conversations/:id/messages`
- `POST /api/document/generate` (create or AI edit; edits answer with `X-Edit-Status`, `X-Edit-Summary`, `X-Edit-Changed`), `POST /api/document/preview`
- `GET /api/document/conversations/:id/download[?version=N]`: stored DOCX bytes
- `POST /api/document/conversations/:id/save-edits?baseVersion=N&baseRevision=R`: raw DOCX from the editor, stored as-is; 409 if stale
- `GET /api/health`, `GET /api/health/info`

## Docs
- `docs/DOC_EDIT_FLOW_PLAN.md`: DOCX as source of truth, edit flow
- `docs/CONTEXT_PLAN.md`: context manager (done)
- `docs/AI_HARNESS_PLAN.md`: AI edit harness (built; default AI edit engine)
- `tests/BUGS.md`: known bugs (`it.failing` tagged `[Bn]`)
