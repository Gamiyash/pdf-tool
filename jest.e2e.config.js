/**
 * E2E suite: real MongoDB (throwaway DB per file) + REAL Gemini. Not part of `npm test`.
 * Run: npm run test:e2e   (serial; each file drops its own DB in afterAll)
 */
/** @type {import('jest').Config} */
module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    roots: ['<rootDir>/tests/e2e'],
    testMatch: ['**/*.e2e.ts'],
    transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] },
    moduleDirectories: ['node_modules', 'src'],
    setupFiles: ['<rootDir>/tests/e2e/env.ts'],
    setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
    testTimeout: 30 * 60 * 1000,
    maxWorkers: 1,
};
