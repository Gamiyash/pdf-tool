/** Production safety of the env config: session secret and public URL (Google callback). */
import { env, validateEnv, sessionSecret, googleCallbackUrl, publicUrl, type EnvConfig } from '../../src/config/env.config';

const cfg = (over: Partial<EnvConfig>): EnvConfig => ({ ...env, SESSION_SECRET: '', PUBLIC_URL: '', GOOGLE_CLIENT_ID: '', PORT: 3001, ...over });
const GOOD_SECRET = 'a'.repeat(48);

describe('validateEnv', () => {
    it('development: no requirements (local defaults are fine)', () => {
        expect(validateEnv(cfg({ NODE_ENV: 'development' }))).toEqual([]);
    });

    it('production: a missing, example or short SESSION_SECRET is refused', () => {
        expect(validateEnv(cfg({ NODE_ENV: 'production' }))).toEqual([expect.stringMatching(/SESSION_SECRET is not set/)]);
        expect(validateEnv(cfg({ NODE_ENV: 'production', SESSION_SECRET: 'change-me' }))).toEqual([expect.stringMatching(/example value/)]);
        expect(validateEnv(cfg({ NODE_ENV: 'production', SESSION_SECRET: 'short-secret' }))).toEqual([expect.stringMatching(/shorter than 32/)]);
        expect(validateEnv(cfg({ NODE_ENV: 'production', SESSION_SECRET: GOOD_SECRET }))).toEqual([]);
    });

    it('production with Google sign-in: PUBLIC_URL is required and must be https', () => {
        const base = { NODE_ENV: 'production', SESSION_SECRET: GOOD_SECRET, GOOGLE_CLIENT_ID: 'id' };
        expect(validateEnv(cfg(base))).toEqual([expect.stringMatching(/PUBLIC_URL is not set/)]);
        expect(validateEnv(cfg({ ...base, PUBLIC_URL: 'http://api.example.com' }))).toEqual([expect.stringMatching(/https/)]);
        expect(validateEnv(cfg({ ...base, PUBLIC_URL: 'https://api.example.com' }))).toEqual([]);
    });
});

describe('session secret and callback URL', () => {
    it('the configured secret is used; the fallback only fills in when unset', () => {
        expect(sessionSecret(cfg({ SESSION_SECRET: GOOD_SECRET }))).toBe(GOOD_SECRET);
        expect(sessionSecret(cfg({}))).toMatch(/dev-only/);
    });

    it('Google callback: PUBLIC_URL when set, localhost:PORT otherwise', () => {
        expect(googleCallbackUrl(cfg({ PUBLIC_URL: 'https://api.example.com' }))).toBe('https://api.example.com/api/auth/google/callback');
        expect(googleCallbackUrl(cfg({ PORT: 4000 }))).toBe('http://localhost:4000/api/auth/google/callback');
        expect(publicUrl(cfg({}))).toBe('http://localhost:3001');
    });
});
