/**
 * Probe eval: long scripted conversations through the real ChatService + real Gemini + throwaway MongoDB.
 * Run (from Backend/): npm run eval:context      Filter: EVAL_SCRIPTS=resume,business npm run eval:context
 */
const path = require('path');

/** @type {import('jest').Config} */
module.exports = {
    rootDir: path.join(__dirname, '..', '..'),
    preset: 'ts-jest',
    testEnvironment: 'node',
    roots: ['<rootDir>/tests/eval'],
    testMatch: ['**/*.eval.ts'],
    transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] },
    moduleDirectories: ['node_modules', 'src'],
    setupFiles: ['<rootDir>/tests/eval/env.ts'],
    setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
    testTimeout: 3 * 60 * 60 * 1000,
    maxWorkers: 1,
};
