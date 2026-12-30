// Tests must never write capture files, whatever .env says (dotenv does not override an existing var).
process.env.DEBUG_CAPTURE_SAVES = '0';

// Silence the app logger (and its file transports) during tests.
jest.mock('../src/utils/logger.util', () => ({
    loggerUtil: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn() },
}));
