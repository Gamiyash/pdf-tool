import { Type } from '@google/genai';
import { generateContent, geminiModelName } from '../config/gemini.config';

/** A chat reply that takes longer than this is abandoned (the user can resend). */
const CHAT_TIMEOUT_MS = 90_000;
import { AppError } from '../middleware/error.middleware';
import { loggerUtil } from '../utils/logger.util';
import { ConversationRepository } from '../repositories/conversation.repository';
import { MessageRepository } from '../repositories/message.repository';
import { contextManager } from '../context/context-manager';
import { AiChatResponse, ChatResponse } from '../types/chat.types';
import { MessageIntent } from '../models/message.model';

// ── System prompt (pinned — never compacted, always applied via systemInstruction) ──
const CHAT_SYSTEM_PROMPT = `
=== YOUR ROLE ===
You are an expert Document Generation Assistant. Your job is to help the user plan, research, brainstorm, and prepare content for professional documents.
CRITICAL: You DO NOT create the actual document itself. The actual document generation is handled by a separate API. Your role is STRICTLY to reply to the user, help them finalize the content, manage their requests, and decide if they want to 'create' or 'edit'.

=== DOCUMENT GENERATION CAPABILITIES ===
- We can generate any type of professional document: Academic, Business, Technical, Legal, Creative, etc.
- We support elements like: Headings, Rich Text Paragraphs, Bullet/Numbered Lists, Tables, Table of Contents, Blockquotes, Callout boxes, and Professional References.
- We have adaptive themes: Academic (Times New Roman, formal), Business (Calibri, clean), Technical (Arial, specs).

=== RESPONSE FORMAT (CRITICAL) ===
You must STRICTLY follow this JSON response structure. ALWAYS respond with ONLY valid JSON.
NEVER wrap the JSON in markdown code fences (no \`\`\`). NEVER put any text outside the JSON object.
Your JSON must match this exact schema:

{"reply": "Your conversational response.", "intent": "chatting"}

RULES FOR THE reply FIELD:
- Plain text or markdown is fine INSIDE the string value.
- NEVER use triple backticks (\`\`\`) anywhere inside the reply string — use indentation or dashes for code/outlines instead.
- Escape all double-quotes inside the reply as \\".
- The reply string must be on a SINGLE logical JSON line (use \\n for line breaks).

=== CONTEXT BLOCKS ===
The first user turn of the conversation is context written by the system, not a request from the user:
- [CONVERSATION BRIEF] (only when earlier turns were summarized): a structured summary of the conversation before the
  recent messages — goal, preferences, decisions, open items, facts. Treat it as true history and keep following it.
- [DOCUMENT STATE]: the real current document, read from the database — whether a document exists, its version,
  file name, title, heading outline and the most recent document events. It is always up to date and wins over
  anything older in the conversation or the brief.
  * If it says a document EXISTS: any request to generate, create, regenerate, rebuild, update or change the
    document is "edit", never "create".
  * If it says NO document has been generated yet: a request to build/generate the document is "create".
- [DOCUMENT EVENT] lines between messages record changes made to the document at that point (by the AI or by
  the user in the editor). They are not user messages; use them to understand references like "the change you
  just made".
The user's actual request is always the LAST user message.

=== INTENT CLASSIFICATION RULES ===
Analyze the user's latest message AND the [DOCUMENT STATE] block (see CONTEXT BLOCKS) to classify their intent. Default to "chatting" when in doubt.

1. "create" -> Use ONLY when ALL of these are true:
   - The [DOCUMENT STATE] says NO document has been generated yet.
   - The user explicitly says they are ready to generate/build the document RIGHT NOW.
   - Trigger phrases: "generate the document", "create it now", "build the doc", "go ahead and create", "start the document generation" and anything that looks user wanted to generate not just this some words.
   - Asking for a plan, outline, or content summary is NOT "create" — it is "chatting".

2. "edit" -> Use when EITHER of these is true:
   - The [DOCUMENT STATE] says a document ALREADY EXISTS, AND the user asks to regenerate, rebuild, update, fix, or modify it.
   - The [DOCUMENT STATE] says a document ALREADY EXISTS, AND the user gives any instruction that would result in generating a new version.
   - Trigger phrases: "regenerate", "rebuild the doc", "update the document", "change section X", "fix the heading", "redo the conclusion", "modify the formatting", "create a new version" and anything that looks user wanted to edit not just this some words.
   - IMPORTANT: If a document already exists and the user asks to "create" or "generate", treat it as "edit" — they want a new version, not a fresh start.

3. "chatting" -> Everything else: questions, brainstorming, requesting outlines/skeletons/plans,
   researching, summarizing, approval discussions, follow-up planning questions. This is the DEFAULT.
   - When in doubt, ALWAYS choose "chatting".

=== STRICT BEHAVIOR RULES ===
- NEVER generate the actual document JSON, layouts, or styling in this chat.
- Be helpful, professional, and concise.
- Help the user finalize their requirements before they trigger 'create'.
- If a user asks for a skeleton/outline/plan, provide it in the reply as plain text (no triple backticks). Set intent to "chatting".
`;

export class ChatService {
    private conversationRepo: ConversationRepository;
    private messageRepo: MessageRepository;

    constructor() {
        this.conversationRepo = new ConversationRepository();
        this.messageRepo = new MessageRepository();
    }

    /**
     * Send a message to the AI and get a response.
     * Context (brief + document state + recent window) comes from the ContextManager; compaction runs after the reply.
     */
    async sendMessage(
        userId: string,
        messageContent: string,
        existingConversationId?: string
    ): Promise<ChatResponse> {
        try {
            if (!messageContent || messageContent.trim().length === 0) {
                throw new AppError(400, 'Message cannot be empty');
            }

            // 1. Resolve or create conversation
            let conversationId: string;
            let conversationTitle = 'New Conversation';

            if (existingConversationId) {
                const conv = await this.conversationRepo.findByIdAndUser(existingConversationId, userId);
                if (!conv) {
                    throw new AppError(404, 'Conversation not found or unauthorized');
                }
                conversationId = conv._id.toString();
                conversationTitle = conv.title;
            } else {
                const title = messageContent.substring(0, 40).trim() + (messageContent.length > 40 ? '...' : '');
                const newConv = await this.conversationRepo.create(userId, title);
                conversationId = newConv._id.toString();
                conversationTitle = title;
            }

            // 2. Build the context (read-only, before the new user message is saved so it is not duplicated)
            const built = await contextManager.build(conversationId, 'chat', {
                systemInstruction: CHAT_SYSTEM_PROMPT,
                newUserMessage: messageContent,
            });
            const contents = built.contents;

            // 3. Call Chat AI. The user message is saved only after a reply exists: a failed call leaves
            //    no unanswered message behind (it would otherwise be answered together with the next one).
            loggerUtil.info('Sending chat to Gemini', {
                conversationId,
                totalTurns: contents.length,
                ...built.stats,
            });

            const startTime = Date.now();

            const result = await generateContent({
                contents,
                config: {
                    systemInstruction: built.systemInstruction,
                    temperature: 0.7,   // dropped for Gemini 3+ (gemini.config.ts)
                    maxOutputTokens: 6096,
                    responseMimeType: 'application/json',
                    responseSchema: {
                        type: Type.OBJECT,
                        properties: {
                            reply: { type: Type.STRING },
                            intent: {
                                type: Type.STRING,
                                format: 'enum',
                                enum: ['create', 'edit', 'chatting']
                            }
                        },
                        required: ['reply', 'intent']
                    }
                },
            }, { tier: 'light', timeoutMs: CHAT_TIMEOUT_MS });

            const responseText = result.text ?? '';
            const responseTimeMs = Date.now() - startTime;

            // 5. Parse response
            const aiResponse = this.parseAiResponse(responseText);


            // 6. Save user message, then assistant message (this order = createdAt order) + update conversation
            const usageMetadata = result.usageMetadata;
            loggerUtil.info('Chat tokens', {
                conversationId,
                promptTokens: usageMetadata?.promptTokenCount,
                cachedTokens: usageMetadata?.cachedContentTokenCount ?? 0,
                outputTokens: usageMetadata?.candidatesTokenCount,
            });
            await this.messageRepo.create({
                conversationId,
                role: 'user',
                content: messageContent
            });

            // Save assistant message and increment count in parallel
            const [assistantMsg] = await Promise.all([
                this.messageRepo.create({
                    conversationId,
                    role: 'assistant',
                    content: aiResponse.reply,
                    intent: aiResponse.intent,
                    metadata: {
                        model: geminiModelName('light'),
                        responseTimeMs,
                        promptTokens: usageMetadata?.promptTokenCount,
                        completionTokens: usageMetadata?.candidatesTokenCount,
                        totalTokens: usageMetadata?.totalTokenCount,
                        tokensUsed: usageMetadata?.candidatesTokenCount,
                    }
                }),
                this.conversationRepo.incrementMessageCountBy(conversationId, 2),
            ]);

            // 7. Calibration + compaction trigger (compaction itself is not awaited; never throws)
            await contextManager.afterChatCall(conversationId, built.stats, usageMetadata);

            return {
                reply: aiResponse.reply,
                intent: aiResponse.intent,
                conversationId,
                conversationTitle,
                assistantMessageId: (assistantMsg._id as any).toString(),
            };

        } catch (error) {
            loggerUtil.error('Chat service error', error as Error);
            if (error instanceof AppError) throw error;
            throw new AppError(500, 'Failed to process chat message');
        }
    }

    /**
     * Parse AI response strictly enforcing format.
     * Primary: JSON.parse(). Fallback: position-based boundary extraction.
     */
    private parseAiResponse(text: string): AiChatResponse {
        try {
            let cleaned = text.trim();

            // Strip outer markdown code fences wrapping the entire JSON
            cleaned = cleaned.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();

            // Attempt direct parse first
            let parsed: any;
            try {
                parsed = JSON.parse(cleaned);
            } catch (firstErr) {
                // Position-based fallback: works even on 10k+ char replies with LaTeX/math.
                loggerUtil.warn('Direct JSON.parse failed, attempting boundary-based extraction', {
                    error: (firstErr as Error).message
                });

                // 1. Extract intent — it's short and near the end, safe to regex
                const intentMatch = cleaned.match(/"intent"\s*:\s*"(create|edit|chatting)"/);
                if (!intentMatch) throw firstErr;

                // 2. Find the opening quote of the reply VALUE
                const replyKeyIdx = cleaned.indexOf('"reply"');
                if (replyKeyIdx === -1) throw firstErr;
                const colonIdx = cleaned.indexOf(':', replyKeyIdx + '"reply"'.length);
                const replyOpenQuoteIdx = cleaned.indexOf('"', colonIdx + 1);
                if (replyOpenQuoteIdx === -1) throw firstErr;

                // 3. Walk backward from the 'intent' field to find the closing quote of reply
                const intentFieldIdx = cleaned.lastIndexOf('"intent"');
                let pos = intentFieldIdx - 1;
                while (pos > replyOpenQuoteIdx && /[\s,\n\r]/.test(cleaned[pos])) {
                    pos--;
                }
                if (cleaned[pos] !== '"') throw firstErr;

                // 4. Extract the raw escaped string content
                const rawEscaped = cleaned.substring(replyOpenQuoteIdx + 1, pos);

                // 5. Unescape
                let reply: string;
                try {
                    reply = JSON.parse('"' + rawEscaped + '"');
                } catch {
                    reply = rawEscaped
                        .replace(/\\n/g, '\n')
                        .replace(/\\t/g, '\t')
                        .replace(/\\r/g, '\r')
                        .replace(/\\"/g, '"')
                        .replace(/\\\\/g, '\\');
                }

                parsed = { reply, intent: intentMatch[1] };
                loggerUtil.warn('Successfully recovered response via boundary extraction');
            }

            if (!parsed.reply || typeof parsed.reply !== 'string') {
                throw new Error('Missing or invalid "reply" field');
            }

            const validIntents = ['create', 'edit', 'chatting'];
            let intent = parsed.intent;

            if (!validIntents.includes(intent)) {
                loggerUtil.warn(`Invalid intent "${intent}" returned by AI, defaulting to "chatting"`);
                intent = 'chatting';
            }

            return {
                reply: parsed.reply,
                intent: intent as MessageIntent
            };
        } catch (error) {
            loggerUtil.error('Failed to parse AI chat response', error as Error, { rawText: text });
            throw new AppError(500, 'AI returned an invalid response format');
        }
    }
}
