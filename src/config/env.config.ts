import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

export interface EnvConfig {
    // Server
    PORT: number;
    NODE_ENV: string;

    // CORS
    ALLOWED_ORIGINS: string[];

    // MongoDB
    MONGODB_URI: string;

    // Logging
    LOG_LEVEL: string;

    // Gemini AI
    GEMINI_API_KEY: string;
    GEMINI_MODEL: string;

    // Google Auth
    GOOGLE_CLIENT_ID: string;
    GOOGLE_CLIENT_SECRET: string;

    // Sessions: signs the session cookie. Required in production (see validateEnv).
    SESSION_SECRET: string;

    /** Public base URL of this backend, e.g. https://api.example.com ('' = unset; see publicUrl). */
    PUBLIC_URL: string;
}

const getEnvConfig = (): EnvConfig => {
    return {
        // Server
        PORT: parseInt(process.env.PORT || '3001', 10),
        NODE_ENV: process.env.NODE_ENV || 'development',

        // CORS
        ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:5173'],

        // MongoDB
        MONGODB_URI: process.env.MONGODB_URI || 'mongodb://localhost:27017/pdf-tools',

        // Logging
        LOG_LEVEL: process.env.LOG_LEVEL || 'info',

        // Gemini AI
        GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
        GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-2.5-flash',

        // Google Auth
        GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || '',
        GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || '',

        SESSION_SECRET: process.env.SESSION_SECRET || '',
        PUBLIC_URL: (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    };
};

export const env = getEnvConfig();

/** Only for development / tests: production refuses to start without a real secret. */
const DEV_SESSION_SECRET = 'dev-only-session-secret-not-for-production';
const PLACEHOLDER_SECRETS = new Set(['change-me', 'replace-with-a-long-random-string', DEV_SESSION_SECRET]);
export const MIN_SESSION_SECRET_LENGTH = 32;

/** The secret that signs session cookies: the configured one, or a dev-only fallback outside production. */
export const sessionSecret = (e: EnvConfig = env): string => e.SESSION_SECRET || DEV_SESSION_SECRET;

/** Base URL the outside world reaches this backend at; localhost when PUBLIC_URL is unset (development). */
export const publicUrl = (e: EnvConfig = env): string => e.PUBLIC_URL || `http://localhost:${e.PORT}`;

/** Where Google sends the user back after sign-in (must also be listed in the Google Cloud console). */
export const googleCallbackUrl = (e: EnvConfig = env): string => `${publicUrl(e)}/api/auth/google/callback`;

/**
 * Settings that are unsafe or broken in production. Empty outside production (local defaults are fine).
 * server.ts refuses to start when this returns anything.
 */
export const validateEnv = (e: EnvConfig = env): string[] => {
    if (e.NODE_ENV !== 'production') return [];
    const problems: string[] = [];
    if (!e.SESSION_SECRET) problems.push('SESSION_SECRET is not set (anyone could forge login sessions with the built-in fallback)');
    else if (PLACEHOLDER_SECRETS.has(e.SESSION_SECRET)) problems.push('SESSION_SECRET is still the example value');
    else if (e.SESSION_SECRET.length < MIN_SESSION_SECRET_LENGTH) problems.push(`SESSION_SECRET is shorter than ${MIN_SESSION_SECRET_LENGTH} characters`);
    if (e.GOOGLE_CLIENT_ID) {
        if (!e.PUBLIC_URL) problems.push('PUBLIC_URL is not set: the Google sign-in callback would point to localhost');
        else if (!/^https:\/\//.test(e.PUBLIC_URL)) problems.push('PUBLIC_URL must start with https:// in production');
    }
    return problems;
};

