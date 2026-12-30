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

export const geminiModelName = (): string => env.GEMINI_MODEL || 'gemini-2.5-flash';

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
        loggerUtil.info('Gemini AI client initialized', { model: geminiModelName() });
    }
    return client;
};

/** generateContent on the configured model. */
export const generateContent = (params: Omit<GenerateContentParameters, 'model'>): Promise<GenerateContentResponse> =>
    getGeminiClient().models.generateContent({ model: geminiModelName(), ...params });

/** True when Gemini is overloaded / rate-limited (after the SDK's own retries). */
export const isGeminiBusy = (err: unknown): boolean => {
    if (err instanceof ApiError) return err.status === 429 || err.status === 503;
    const msg = (err as Error)?.message || '';
    return msg.includes('503') || msg.includes('429') || msg.includes('high demand');
};
