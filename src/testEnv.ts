// Import this before anything else in a test: other files read these when they are imported
process.env.AUTH_SECRET = 'only-for-tests-only-for-tests-only';
process.env.INTERNAL_API_KEY = 'only-for-tests-only-for-tests';
process.env.ATLAS_DB_URL = process.env.TEST_DB_URL ?? 'mongodb://127.0.0.1:1/unused';
process.env.REDIS_HOST = '127.0.0.1';
process.env.REDIS_PORT = process.env.TEST_REDIS_PORT ?? '1';
process.env.APP_URL = 'http://app.test';
process.env.AUTH_URL = 'http://app.test';

// Not from a .env file
process.env.PAYMENT_KEY = '';

export const hasDatabases = Boolean(process.env.TEST_DB_URL && process.env.TEST_REDIS_PORT);
