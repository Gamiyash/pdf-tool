import '../e2e/undici-realm';
/** Runs before any module import (jest setupFiles): throwaway DB + eval context limits. */
const dbName = `pdf-tools-eval-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
process.env.E2E_DB_NAME = dbName;
process.env.MONGODB_URI = `mongodb://localhost:27017/${dbName}`;
process.env.CONTEXT_WINDOW_HIGH ??= '1000';   // small so a 40-turn chat with short replies compacts ~5x
process.env.CONTEXT_WINDOW_LOW ??= '500';
process.env.CONTEXT_MIN_RECENT ??= '6';
export {};
