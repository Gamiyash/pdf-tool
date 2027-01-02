/**
 * The model behind the loop. The loop only sees this interface, so every loop test runs with a
 * scripted FakeModel (deterministic, no network); production uses Gemini function calling.
 *
 * Gemini 3: the model's Content is appended back to the history UNCHANGED (thought signatures
 * live in its parts; rebuilt function-call parts would be rejected).
 */
import { Content, FunctionCallingConfigMode, FunctionDeclaration, ThinkingLevel } from '@google/genai';
import { generateContent, geminiModelName, ModelTier } from '../config/gemini.config';

export interface ToolCall { id?: string; name: string; args: Record<string, unknown> }
export interface Usage { input: number; output: number; thoughts: number; cached: number }
export type Thinking = 'minimal' | 'low' | 'medium' | 'high';

export interface ModelRequest {
    system: string;
    contents: Content[];
    tools: FunctionDeclaration[];
    /** Restrict the calls to these tools (e.g. only doc_finish on the last step). */
    only?: string[];
    thinking: Thinking;
    timeoutMs: number;
}

export interface ModelTurn { content: Content; calls: ToolCall[]; usage: Usage; finishReason?: string }

export interface ModelClient {
    readonly name: string;
    generate(req: ModelRequest): Promise<ModelTurn>;
}

const LEVEL: Record<Thinking, ThinkingLevel> = {
    minimal: ThinkingLevel.MINIMAL, low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH,
};

export class GeminiModel implements ModelClient {
    constructor(private readonly tier: ModelTier = 'main') {}
    get name(): string { return geminiModelName(this.tier); }

    async generate(req: ModelRequest): Promise<ModelTurn> {
        const r = await generateContent({
            contents: req.contents,
            config: {
                systemInstruction: req.system,
                tools: [{ functionDeclarations: req.tools }],
                toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY, ...(req.only ? { allowedFunctionNames: req.only } : {}) } },
                thinkingConfig: { thinkingLevel: LEVEL[req.thinking] },
            },
        }, { tier: this.tier, timeoutMs: req.timeoutMs });
        const cand = r.candidates?.[0];
        const content: Content = cand?.content ?? { role: 'model', parts: [] };
        if (!content.role) content.role = 'model';
        const u = r.usageMetadata;
        return {
            content,
            calls: (r.functionCalls ?? []).map(c => ({ id: c.id, name: c.name ?? '', args: (c.args ?? {}) as Record<string, unknown> })),
            usage: { input: u?.promptTokenCount ?? 0, output: u?.candidatesTokenCount ?? 0, thoughts: u?.thoughtsTokenCount ?? 0, cached: u?.cachedContentTokenCount ?? 0 },
            finishReason: cand?.finishReason,
        };
    }
}

/** Scripted model for tests: `script(step, contents)` returns the calls for that step. */
export class FakeModel implements ModelClient {
    readonly name = 'fake';
    readonly requests: ModelRequest[] = [];
    constructor(private readonly script: (step: number, contents: Content[], req: ModelRequest) => ToolCall[] | Error) {}

    async generate(req: ModelRequest): Promise<ModelTurn> {
        this.requests.push({ ...req, contents: [...req.contents] });
        const out = this.script(this.requests.length, req.contents, req);
        if (out instanceof Error) throw out;
        const calls = out.map((c, i) => ({ ...c, id: c.id ?? `call_${this.requests.length}_${i}` }));
        return {
            content: { role: 'model', parts: calls.map(c => ({ functionCall: { id: c.id, name: c.name, args: c.args }, thoughtSignature: 'sig' })) },
            calls,
            usage: { input: JSON.stringify(req.contents).length / 4 | 0, output: 20, thoughts: 0, cached: 0 },
        };
    }
}
