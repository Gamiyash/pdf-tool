/**
 * Jest runs tests in a vm context whose globalThis is NOT Node's real global. @google/genai (≥3.x) builds a
 * per-request undici dispatcher from globalThis[Symbol.for('undici.globalDispatcher.1')], which only exists
 * on the real global → every real Gemini call fails with "fetch failed: Undici globalDispatcher is not
 * available" under Jest. Copy the real global's dispatcher into the sandbox global (test-only fix;
 * plain Node / the app server is not affected).
 */
const SYM = Symbol.for('undici.globalDispatcher.1');
const outer = (fetch as any).constructor('return globalThis')();    // fetch comes from the real realm
if (!outer[SYM] && typeof outer.Headers === 'function') new outer.Headers();   // lazy undici init
if (outer[SYM] && !(globalThis as any)[SYM]) (globalThis as any)[SYM] = outer[SYM];
export {};
