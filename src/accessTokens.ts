import { ACCESS_TOKEN, createAuthenticator } from 'codedex-shared/server';
import { type CryptoKey, exportJWK, generateKeyPair, importJWK, type JWK, SignJWT } from 'jose';

import { decrypt, encrypt, randomToken } from './crypto';
import { duplicateField, SigningKeys } from './models';
import redis from './redis';

type SigningKey = { kid: string, privateKey: CryptoKey, publicJwk: JWK };
let loaded: Promise<SigningKey> | undefined;

async function createKey() {
    const { publicKey, privateKey } = await generateKeyPair(ACCESS_TOKEN.algorithm, { extractable: true });
    const kid = randomToken().slice(0, 12);
    try {
        await SigningKeys.create({
            _id: 'current',
            kid,
            publicJwk: { ...await exportJWK(publicKey), kid, alg: ACCESS_TOKEN.algorithm, use: 'sig' },
            privateJwk: encrypt(JSON.stringify(await exportJWK(privateKey)))
        });
    } catch(error) {
        if(duplicateField(error) === null) throw error; // otherwise another instance was faster
    }
}

async function load(): Promise<SigningKey> {
    if(!await SigningKeys.exists({ _id: 'current' })) await createKey();
    const key = await SigningKeys.findById('current').orFail().lean();
    let privateJwk: JWK;
    try {
        privateJwk = JSON.parse(decrypt(key.privateJwk));
    } catch {
        throw new Error('Could not decrypt the signing key. Is AUTH_SECRET the same as when the database was made?');
    }
    return { kid: key.kid, publicJwk: key.publicJwk, privateKey: await importJWK(privateJwk, ACCESS_TOKEN.algorithm) as CryptoKey };
}

/** The key is made at the first start and kept in the database, so that all instances share it. */
export function signingKey(): Promise<SigningKey> {
    loaded ??= load().catch(error => {
        loaded = undefined;
        throw error;
    });
    return loaded;
}

export async function signAccessToken(claims: { userId: string, username: string, sessionId: string, version: number, permissions: string[] }) {
    const { kid, privateKey } = await signingKey();
    return new SignJWT({ sid: claims.sessionId, ver: claims.version, name: claims.username, permissions: claims.permissions })
        .setProtectedHeader({ alg: ACCESS_TOKEN.algorithm, kid })
        .setSubject(claims.userId)
        .setIssuer(ACCESS_TOKEN.issuer)
        .setAudience(ACCESS_TOKEN.audience)
        .setIssuedAt()
        .setExpirationTime(`${ACCESS_TOKEN.seconds}s`)
        .sign(privateKey);
}

/** What other services fetch from /.well-known/jwks.json. */
export const publicKeys = async () => ({ keys: [(await signingKey()).publicJwk] });

export const authenticate = createAuthenticator({
    keys: async () => importJWK((await signingKey()).publicJwk, ACCESS_TOKEN.algorithm) as Promise<CryptoKey>,
    redis
});
