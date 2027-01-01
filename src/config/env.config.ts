import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

interface EnvConfig {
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
    };
};

export const env = getEnvConfig();

