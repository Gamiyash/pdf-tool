import { generateContent } from '../config/gemini.config';
import { loggerUtil } from '../utils/logger.util';
import { contextManager } from '../context/context-manager';

// ── Synthesis system prompt ─────────────────────────────────────────────────
// This AI's sole job: read the full conversation context and produce a single,
// dense, machine-readable paragraph describing exactly what the user wants to
// generate/edit, so the Document Generation API can act on it with precision.
const SYNTHESIS_SYSTEM_PROMPT = `You are a document-generation prompt synthesizer.
Your ONLY task is to read a conversation between a user and an AI document assistant, then
produce a single highly detailed paragraph that a separate Document Generation API will use
as its instructions.

RULES:
- Output MUST be a single dense paragraph (no headers, no bullet points, no multiple paragraphs).
- Include ALL specifics agreed upon in the conversation:
    • Document type (academic proposal, business report, technical spec, etc.)
    • Topic / title / subject matter
    • Target audience and tone (formal academic, casual business, technical, etc.)
    • Exact sections / headings required and their order
    • Formatting preferences: fonts, theme (Academic / Business / Technical), TOC, page numbers
    • Special components: tables, references, callout boxes, blockquotes, empty sections kept
    • Any content detail explicitly approved by the user
- DO NOT start with "The user wants..." or "This prompt is about...".
  Write it as a direct imperative instruction to the generator (e.g. "Create an academic proposal...").
- OMIT all chat meta-discussion, greetings, filler, and clarification questions.
- Output ONLY the prompt text. No preamble, no markdown fences, no labels.

INPUT BLOCKS:
- [CONVERSATION BRIEF] (if present): structured summary of the earlier conversation — goal, preferences, decisions,
  open items, facts. It is part of the conversation; include everything relevant from it.
- [DOCUMENT STATE]: the current document (version, title, heading outline, recent document events). For an edit,
  describe the change relative to this document; do not restate parts that should stay unchanged.
- [DOCUMENT EVENT] lines: changes already applied to the document at that point in the conversation.
- [USER]: / [ASSISTANT]: the recent messages, verbatim, oldest first. The LAST user message is the current request.
`;

export class PromptSynthesisService {
    /**
     * Synthesize a complete, detailed document generation prompt from the conversation context
     * (brief + document state + every message after the summary watermark), built by the ContextManager.
     * Read-only: never compacts.
     */
    async synthesizePrompt(conversationId: string, intent?: string): Promise<string> {
        const purpose = intent === 'edit' ? 'edit' : 'create';
        loggerUtil.info('Starting prompt synthesis', { conversationId, purpose });

        const built = await contextManager.build(conversationId, purpose, { systemInstruction: SYNTHESIS_SYSTEM_PROMPT });

        if (built.stats.windowMessages === 0 && built.stats.summaryTokens === 0) {
            // Edge-case: brand new conversation with no history yet
            loggerUtil.warn('Prompt synthesis called on empty conversation, using fallback', { conversationId });
            return 'Generate a professional document based on the conversation request.';
        }

        const contextText = contextManager.renderAsText(built);

        loggerUtil.info('Sending synthesis request to Gemini', {
            conversationId,
            contextLength: contextText.length,
            ...built.stats,
        });

        const result = await generateContent({
            contents: [{ role: 'user', parts: [{ text: contextText }] }],
            config: {
                systemInstruction: built.systemInstruction,
                temperature: 0.2, // factual extraction; dropped for Gemini 3+ (gemini.config.ts)
                maxOutputTokens: 4096, // one dense paragraph; caps a runaway generation
            },
        }, { tier: 'light', timeoutMs: 90_000 });

        const synthesized = (result.text ?? '').trim();

        loggerUtil.info('Prompt synthesis complete', {
            conversationId,
            synthesizedLength: synthesized.length,
        });

        return synthesized;
    }
}
