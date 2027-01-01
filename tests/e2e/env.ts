import './undici-realm';
/**
 * Runs before any module is imported (jest setupFiles): throwaway DB + small context limits so a
 * 20–30 turn conversation compacts several times. dotenv (env.config) never overrides these.
 * Override any of them from the shell, e.g. CONTEXT_WINDOW_HIGH=2000 npm run test:e2e
 */
const dbName = `pdf-tools-e2e-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
process.env.E2E_DB_NAME = dbName;
process.env.MONGODB_URI = `mongodb://localhost:27017/${dbName}`;
// Small on purpose: compaction every ~2-3 turns keeps the suite inside a free-tier daily request quota.
process.env.CONTEXT_WINDOW_HIGH ??= '500';
process.env.CONTEXT_WINDOW_LOW ??= '250';
process.env.CONTEXT_MIN_RECENT ??= '4';
export {};
