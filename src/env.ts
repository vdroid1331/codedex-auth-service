import { envTypes, loadEnv } from 'codedex-shared/server';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const env = loadEnv({
    PORT: envTypes.port(3004),
    ATLAS_DB_URL: envTypes.mongoUrl(),
    REDIS_HOST: envTypes.text().default('127.0.0.1'),
    REDIS_PORT: envTypes.port(6379),
    /** Encrypts signing keys and two-factor secrets in the database. If it is lost, so are they. */
    AUTH_SECRET: envTypes.text().min(32),
    /** Other services write to the audit log with it */
    INTERNAL_API_KEY: envTypes.internalKey(),
    /** Where the browser opens the app */
    APP_URL: envTypes.url().default('http://localhost:5173'),
    /** Where the browser reaches this service. Google and GitHub send users back here */
    AUTH_URL: envTypes.url().default('http://localhost:3004'),
    /** Behind the gateway, the address of a user is in a header */
    TRUST_PROXY: envTypes.text().default('false').transform(value => value === 'true'),
    /** Without it, emails are only logged */
    SMTP_URL: envTypes.url().optional(),
    MAIL_FROM: envTypes.text().default('CodeDex <no-reply@codedex.localhost>'),
    GOOGLE_CLIENT_ID: envTypes.text().optional(),
    GOOGLE_CLIENT_SECRET: envTypes.text().optional(),
    GITHUB_CLIENT_ID: envTypes.text().optional(),
    GITHUB_CLIENT_SECRET: envTypes.text().optional(),
    /** Where this service reaches the payment provider. Without these three, premium can't be bought */
    PAYMENT_URL: envTypes.url().optional(),
    PAYMENT_KEY: envTypes.text().optional(),
    PAYMENT_WEBHOOK_SECRET: envTypes.text().optional()
});

export default env;
