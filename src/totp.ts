// Codes of authenticator apps: RFC 6238, with the settings all apps support
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const STEP_SECONDS = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function toBase32(bytes: Buffer): string {
    const bits = [...bytes].map(byte => byte.toString(2).padStart(8, '0')).join('');
    return (bits.match(/.{1,5}/g) ?? []).map(group => ALPHABET[parseInt(group.padEnd(5, '0'), 2)]).join('');
}

function fromBase32(text: string): Buffer {
    const bits = [...text].map(letter => ALPHABET.indexOf(letter).toString(2).padStart(5, '0')).join('');
    return Buffer.from((bits.match(/.{8}/g) ?? []).map(byte => parseInt(byte, 2)));
}

export const createSecret = () => toBase32(randomBytes(20));

export function codeAt(secret: string, step: number): string {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac('sha1', fromBase32(secret)).update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const stepAt = (time = Date.now()) => Math.floor(time / 1000 / STEP_SECONDS);

/**
 * Returns the time step a code belongs to, or null if it is wrong. Clocks may be one step off.
 * Steps up to `lastStep` were used already.
 */
export function findStep(secret: string, code: string, lastStep: number, now = stepAt()): number | null {
    if(!/^\d{6}$/.test(code)) return null;
    for(const step of [now, now - 1, now + 1]) {
        if(step > lastStep && timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) return step;
    }
    return null;
}

/** What the QR code contains. */
export function toUri(secret: string, email: string): string {
    return `otpauth://totp/CodeDex:${encodeURIComponent(email)}?secret=${secret}&issuer=CodeDex`;
}
