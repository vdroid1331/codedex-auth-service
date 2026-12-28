import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import { hash, verify } from '@node-rs/argon2';

import env from './env';

/** 256 random bits. Only the hash is stored, so reading the database gives no one a working token. */
export const randomToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

// The library uses Argon2id. These costs are what OWASP recommends
const COSTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
export const hashPassword = (password: string) => hash(password, COSTS);

const dummyHash = hashPassword(randomToken());

/** Takes as long without a hash, so that the time doesn't tell whether there is an account. */
export async function isPassword(password: string, passwordHash: string | null | undefined): Promise<boolean> {
    const matches = await verify(passwordHash ?? await dummyHash, password);
    return matches && Boolean(passwordHash);
}

const secretKey = createHash('sha256').update(`codedex-auth encryption ${env.AUTH_SECRET}`).digest();

export function encrypt(text: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secretKey, iv);
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decrypt(encrypted: string): string {
    const bytes = Buffer.from(encrypted, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', secretKey, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}
