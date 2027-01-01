// Silence the app logger (and its file transports) during tests.
jest.mock('../src/utils/logger.util', () => ({
    loggerUtil: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn() },
}));
