import { createHash, randomInt } from 'node:crypto';

import { type OAuthProvider, registerSchema } from 'codedex-shared/contracts';
import { checkOpen, UnauthorizedError } from 'codedex-shared/server';

import { createUser } from './accounts';
import { randomToken } from './crypto';
import env from './env';
import { duplicateField, OAuthAccounts, type User, Users } from './models';
import redis from './redis';
import { currentSettings } from './settings';

export const STATE_SECONDS = 10 * 60;

export type Profile = { id: string, name: string, email: string | null };

export type Provider = {
    clientId: string,
    clientSecret: string,
    authorizeUrl: string,
    tokenUrl: string,
    scope: string,
    /** `email` only if the provider says that it is verified */
    fetchProfile(get: (url: string) => Promise<unknown>): Promise<Profile>
};

const google = (clientId: string, clientSecret: string): Provider => ({
    clientId, clientSecret,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    async fetchProfile(get) {
        const user = await get('https://openidconnect.googleapis.com/v1/userinfo') as { sub: string, name?: string, email?: string, email_verified?: boolean };
        return { id: user.sub, name: user.name ?? '', email: user.email_verified === true ? user.email ?? null : null };
    }
});

const github = (clientId: string, clientSecret: string): Provider => ({
    clientId, clientSecret,
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    async fetchProfile(get) {
        const [user, emails] = await Promise.all([get('https://api.github.com/user'), get('https://api.github.com/user/emails')]) as
            [{ id: number, login: string }, { email: string, primary: boolean, verified: boolean }[]];
        return { id: String(user.id), name: user.login, email: emails.find(({ primary, verified }) => primary && verified)?.email ?? null };
    }
});

/** Only those that have credentials in .env. */
export const providers: Partial<Record<OAuthProvider, Provider>> = {
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && { google: google(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET) }),
    ...(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && { github: github(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET) })
};

const redirectUri = (name: OAuthProvider) => `${env.AUTH_URL}/api/v1/auth/oauth/${name}/callback`;
const stateKey = (state: string) => `auth:oauth:${state}`;

type Pending = { name: OAuthProvider, verifier: string, next: string };

/** `state` also goes into a cookie, so that a login can only be finished in the browser that started it. */
export async function startOAuth(name: OAuthProvider, provider: Provider, next: string) {
    const state = randomToken();
    const verifier = randomToken();
    await redis.set(stateKey(state), JSON.stringify({ name, verifier, next } satisfies Pending), 'EX', STATE_SECONDS);
    const url = new URL(provider.authorizeUrl);
    url.search = new URLSearchParams({
        response_type: 'code',
        client_id: provider.clientId,
        redirect_uri: redirectUri(name),
        scope: provider.scope,
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256'
    }).toString();
    return { state, url: url.toString() };
}

export async function finishOAuth(name: OAuthProvider, provider: Provider, code: string, state: string): Promise<{ user: User | null, next: string }> {
    const saved = await redis.getdel(stateKey(state));
    const pending = saved && JSON.parse(saved) as Pending;
    if(!pending || pending.name !== name) throw new UnauthorizedError('Please log in again');

    const accessToken = await exchangeCode(name, provider, code, pending.verifier);
    const profile = await provider.fetchProfile(async url => {
        const response = await fetch(url, {
            headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'user-agent': 'CodeDex' },
            signal: AbortSignal.timeout(10000)
        });
        if(!response.ok) throw new Error(`${name} answered ${response.status} for a profile`);
        return response.json();
    });
    return { user: await findOrCreateUser(name, profile), next: pending.next };
}

async function exchangeCode(name: string, provider: Provider, code: string, verifier: string): Promise<string> {
    const response = await fetch(provider.tokenUrl, {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: provider.clientId,
            client_secret: provider.clientSecret,
            redirect_uri: redirectUri(name as OAuthProvider),
            code,
            code_verifier: verifier
        }),
        signal: AbortSignal.timeout(10000)
    });
    // GitHub answers 200 for errors too
    const { access_token: token } = await response.json() as { access_token?: string };
    if(!response.ok || !token) throw new Error(`${name} refused the code of a login: ${response.status}`);
    return token;
}

/**
 * An account with the same address is used, which is safe because both sides have verified it.
 * Returns null if there is no verified address to go by.
 */
async function findOrCreateUser(provider: OAuthProvider, { id: providerId, name, email }: Profile): Promise<User | null> {
    const linked = await OAuthAccounts.findOne({ provider, providerId });
    if(linked) return Users.findById(linked.userId);
    const parsed = registerSchema.shape.email.safeParse(email);
    if(!parsed.success) return null;

    const user = await Users.findOne({ email: parsed.data }) ?? await createWithFreeName(parsed.data, name);
    await OAuthAccounts.updateOne({ provider, providerId }, { $setOnInsert: { userId: user._id } }, { upsert: true });
    return user;
}

async function createWithFreeName(email: string, name: string): Promise<User> {
    checkOpen(await currentSettings(), 'registration');
    const letters = name.normalize('NFKD').replace(/[^a-zA-Z0-9]/g, '').slice(0, 14);
    const base = letters.length >= 3 ? letters : `coder${letters}`;
    for(let attempt = 0; attempt < 10; attempt++) {
        try {
            return await createUser({ email, username: attempt === 0 ? base : `${base}-${randomInt(1000, 100000)}` });
        } catch(error) {
            const field = duplicateField(error);
            if(field === 'email') return Users.findOne({ email }).orFail(); // the same login in two tabs
            if(field === null) throw error;
        }
    }
    throw new Error('Could not find a free username');
}
