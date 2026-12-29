import { TooManyRequestsError } from 'codedex-shared/server';

import { hashToken } from './crypto';
import redis from './redis';

const MINUTE = 60;

/** How often something may happen: `max` times in `seconds`. */
const LIMITS = {
    'register-ip': { max: 20, seconds: 60 * MINUTE },
    'login-ip': { max: 50, seconds: 15 * MINUTE },
    'login-account': { max: 10, seconds: 15 * MINUTE },
    'two-factor': { max: 10, seconds: 15 * MINUTE },
    'email-ip': { max: 20, seconds: 60 * MINUTE },
    /** To one address, whether or not it has an account */
    'email-address': { max: 5, seconds: 60 * MINUTE },
    'checkout-user': { max: 20, seconds: 60 * MINUTE }
};
type LimitName = keyof typeof LIMITS;

// Hashed, so that no email addresses end up in Redis
const toKey = (name: LimitName, who: string) => `auth:limit:${name}:${hashToken(who)}`;

/** Counts one attempt, and throws if there were too many. */
export async function countAttempt(name: LimitName, who: string) {
    const { max, seconds } = LIMITS[name];
    const key = toKey(name, who);
    const results = await redis.multi().incr(key).expire(key, seconds, 'NX').exec();
    const count = results?.[0]?.[1];
    if(typeof count !== 'number') throw new Error('Could not count an attempt');
    if(count > max) throw new TooManyRequestsError();
}

/** After a success, so that only failures add up. */
export const forgetAttempts = (name: LimitName, who: string) => redis.del(toKey(name, who));
