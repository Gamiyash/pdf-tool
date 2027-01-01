import { ApiError, GoogleGenAI, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';
import { env } from './env.config';
import { loggerUtil } from '../utils/logger.util';

/**
 * Gemini client (Google Gen AI SDK, `@google/genai`). The only place that creates the client.
 *
 * Retries are done by the SDK: up to 3 attempts with exponential backoff on 408, 429, 500,
 * 502, 503, 504.
 */
let client: GoogleGenAI | null = null;

/**
 * Model tiers:
 * - 'main'  → GEMINI_MODEL: document create / edit (quality matters, few calls).
 * - 'light' → GEMINI_MODEL_LIGHT, falling back to GEMINI_MODEL: chat, prompt synthesis, memory
 *             compaction (many small calls; keeps the main model's quota for documents).
 */
export type ModelTier = 'main' | 'light';

export const geminiModelName = (tier: ModelTier = 'main'): string => {
    const main = env.GEMINI_MODEL || 'gemini-2.5-flash';
    if (tier === 'light') return process.env.GEMINI_MODEL_LIGHT || main;
    return main;
};

export const getGeminiClient = (): GoogleGenAI => {
    if (!client) {
        if (!env.GEMINI_API_KEY) {
            throw new Error('GEMINI_API_KEY is not defined in environment variables');
        }
        client = new GoogleGenAI({
            apiKey: env.GEMINI_API_KEY,
            httpOptions: {
                retryOptions: { attempts: 3, initialDelay: 1, maxDelay: 8, httpStatusCodes: [408, 429, 500, 502, 503, 504] },
            },
        });
        loggerUtil.info('Gemini AI client initialized', { model: geminiModelName('main'), lightModel: geminiModelName('light') });
    }
    return client;
};

/**
 * Gemini 3+ is tuned for the default temperature (1.0); Google warns that lower values can cause
 * looping and degraded output (Gemini 3 developer guide). For those models an explicit temperature
 * is dropped; older models keep the caller's value.
 */
export const usesDefaultTemperature = (model: string): boolean => {
    const m = /^gemini-(\d+)/.exec(model);
    return !!m && Number(m[1]) >= 3;
};

export interface GenerateOptions {
    tier?: ModelTier;
    /** Abort the request after this many ms (the SDK's retries share the budget). */
    timeoutMs?: number;
}

/** generateContent on the model of the given tier. */
export const generateContent = (
    params: Omit<GenerateContentParameters, 'model'>,
    opts: GenerateOptions = {},
): Promise<GenerateContentResponse> => {
    const model = geminiModelName(opts.tier ?? 'main');
    const config = { ...(params.config ?? {}) };
    if (config.temperature !== undefined && usesDefaultTemperature(model)) delete config.temperature;
    if (opts.timeoutMs && !config.abortSignal) config.abortSignal = AbortSignal.timeout(opts.timeoutMs);
    return getGeminiClient().models.generateContent({ model, ...params, config });
};

/** True when Gemini is overloaded / rate-limited (after the SDK's own retries). */
export const isGeminiBusy = (err: unknown): boolean => {
    if (err instanceof ApiError) return err.status === 429 || err.status === 503;
    const msg = (err as Error)?.message || '';
    return msg.includes('503') || msg.includes('429') || msg.includes('high demand');
};
