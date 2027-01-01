// Needs a MongoDB and Redis that may be emptied: see README.md
import { hasDatabases } from './testEnv';

import assert from 'node:assert';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, beforeEach } from 'node:test';

import { DEFAULT_NOTIFICATION_SETTINGS, DEFAULT_SETTINGS, NOTIFICATION_CHANNEL, ROLES } from 'codedex-shared/contracts';
import { serviceTokenHeader, SETTINGS_KEY } from 'codedex-shared/server';
import mongoose from 'mongoose';

import { signingKey } from './accessTokens';
import createApp from './app';
import { mail } from './mail';
import { AuditLogs, Notifications, RefreshTokens, Roles, Users } from './models';
import { deliver } from './notifications';
import redis from './redis';
import { addMissingRoles, DEFAULT_ROLES } from './roles';
import { startSession } from './sessions';
import { codeAt, stepAt } from './totp';

const PASSWORD = 'correct horse battery';

if(!hasDatabases) redis.disconnect();

/* eslint-disable @typescript-eslint/no-explicit-any */
test('the API', { skip: !hasDatabases && 'set TEST_DB_URL and TEST_REDIS_PORT' }, async t => {
    let app: Awaited<ReturnType<typeof createApp>>;
    const sent: { kind: string, to: string, token?: string }[] = [];
    for(const kind of Object.keys(mail) as (keyof typeof mail)[]) {
        mail[kind] = async (to: string, token?: string) => void sent.push({ kind, to, token });
    }

    // Plays the part of Google
    let profile: { id: string, name: string, email: string | null } = { id: 'g1', name: 'Zoë Q', email: 'zoe@example.com' };
    let tokenRequest: URLSearchParams | undefined;
    const provider = createServer((request, response) => {
        let body = '';
        request.on('data', chunk => body += chunk).on('end', () => {
            tokenRequest = new URLSearchParams(body);
            response.setHeader('content-type', 'application/json');
            response.end('{"access_token":"provider-token"}');
        });
    });

    before(async () => {
        await mongoose.connect(process.env.ATLAS_DB_URL!);
        // Each test empties it, and other files are tested at the same time
        await redis.select(1);
        await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
        app = await createApp({ providers: { google: {
            clientId: 'id', clientSecret: 'secret', authorizeUrl: `${url}/authorize`, tokenUrl: `${url}/token`, scope: 'email',
            fetchProfile: async () => profile
        } } });
    });
    beforeEach(async () => {
        await mongoose.connection.dropDatabase();
        await Promise.all(Object.values(mongoose.models).map(model => model.init().then(() => model.syncIndexes())));
        await redis.flushdb();
        await addMissingRoles();
        sent.length = 0;
    });
    after(async () => {
        await app.close();
        provider.close();
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
        await redis.quit();
    });

    type Options = { body?: object, token?: string, cookie?: string, origin?: string, ip?: string };
    async function call(method: string, path: string, { body, token, cookie, origin, ip }: Options = {}) {
        const response = await app.inject({
            method: method as 'GET', url: path.startsWith('/oauth') || !path.startsWith('/api') && !path.startsWith('/.') ? `/api/v1/auth${path}` : path,
            payload: body, remoteAddress: ip,
            headers: { ...(token && { authorization: `Bearer ${token}` }), ...(cookie && { cookie }), ...(origin && { origin }) }
        });
        const cookies = Object.fromEntries(response.cookies.map(({ name, value }) => [name, value]));
        const isJson = String(response.headers['content-type']).includes('json');
        return {
            status: response.statusCode, headers: response.headers, setCookies: response.cookies,
            body: isJson ? response.json() : null, data: isJson ? response.json().data : null,
            cookie: cookies.codedex_refresh ? `codedex_refresh=${cookies.codedex_refresh}` : '', cookies
        };
    }

    async function signUp(name: string, roles?: string[]) {
        const email = `${name}@example.com`;
        assert.strictEqual((await call('POST', '/register', { body: { email, username: name, password: PASSWORD } })).status, 202);
        const { token } = sent.findLast(message => message.to === email)!;
        assert.strictEqual((await call('POST', '/verify-email', { body: { token } })).status, 200);
        if(roles) await Users.updateOne({ email }, { roles });
        return email;
    }
    const logIn = (email: string, password = PASSWORD) => call('POST', '/login', { body: { email, password } });
    const currentCode = (secret: string, offset = 0) => codeAt(secret, stepAt() + offset);

    async function turnOnTwoFactor(token: string) {
        const { secret } = (await call('POST', '/2fa/enable', { token })).data;
        const confirmed = await call('POST', '/2fa/confirm', { token, body: { code: currentCode(secret, -1) } });
        assert.strictEqual(confirmed.status, 200);
        return { secret, recoveryCodes: confirmed.data.recoveryCodes as string[] };
    }

    /** Logs in with two-factor login already on. */
    async function logInWithCode(email: string) {
        const user = await Users.findOne({ email }).orFail();
        const { answer } = await startSession(
            Object.assign(user, { twoFactor: { secret: 'x', enabled: true, lastStep: 0, recoveryCodes: [] } }), '');
        return { token: answer.accessToken, id: user.id as string, user: answer.user };
    }

    await t.test('an account exists only after its email address was confirmed', async () => {
        await call('POST', '/register', { body: { email: 'Ann@Example.com', username: 'Ann', password: PASSWORD } });
        assert.strictEqual((await logIn('ann@example.com')).status, 401);
        const { token } = sent[0];
        assert.strictEqual((await call('POST', '/verify-email', { body: { token } })).status, 200);
        assert.strictEqual((await call('POST', '/verify-email', { body: { token } })).status, 400, 'works once');

        const login = await logIn('ann@example.com');
        assert.strictEqual(login.status, 200);
        assert.deepStrictEqual(login.data.user.permissions, ['submission:create', 'submission:read:own', 'ai:use']);
        const cookie = login.setCookies[0] as any;
        assert.deepStrictEqual([cookie.httpOnly, cookie.sameSite, cookie.path], [true, 'Lax', '/api/v1/auth']);
        assert.strictEqual((await call('GET', '/me', { token: login.data.accessToken })).data.username, 'Ann');

        const stored = JSON.stringify([await Users.find().lean(), await RefreshTokens.find().lean()]);
        assert.ok(!stored.includes(PASSWORD) && !stored.includes(cookie.value), 'only hashes are stored');
    });

    await t.test('answers do not tell whether an address has an account', async () => {
        await signUp('ann');
        const register = (email: string, username: string) => call('POST', '/register', { body: { email, username, password: PASSWORD } });
        const [known, unknown] = [await register('ann@example.com', 'other1'), await register('new@example.com', 'other2')];
        assert.deepStrictEqual([known.status, known.body], [unknown.status, unknown.body]);
        assert.deepStrictEqual(sent.slice(-2).map(({ kind }) => kind), ['alreadyRegistered', 'verifyEmail']);

        const forgot = (email: string) => call('POST', '/password/forgot', { body: { email } });
        const [a, b] = [await forgot('ann@example.com'), await forgot('nobody@example.com')];
        assert.deepStrictEqual([a.status, a.body], [b.status, b.body]);
        const [c, d] = [await logIn('ann@example.com', 'wrong password'), await logIn('nobody@example.com', 'wrong password')];
        assert.deepStrictEqual([c.status, c.body], [401, d.body]);
    });

    await t.test('a username taken in the meantime can be replaced', async () => {
        for(const email of ['a@example.com', 'b@example.com']) {
            await call('POST', '/register', { body: { email, username: 'same', password: PASSWORD } });
        }
        const [first, second] = sent.map(({ token }) => token);
        assert.strictEqual((await call('POST', '/verify-email', { body: { token: first } })).status, 200);
        assert.strictEqual((await call('POST', '/verify-email', { body: { token: second } })).status, 409);
        assert.strictEqual((await call('POST', '/verify-email', { body: { token: second, username: 'other' } })).status, 200);
        assert.strictEqual((await call('POST', '/register', { body: { email: 'c@example.com', username: 'SAME', password: PASSWORD } })).status, 409);
    });

    await t.test('using an old refresh token ends the whole session', async () => {
        const first = await logIn(await signUp('ann'));
        const second = await call('POST', '/refresh', { cookie: first.cookie });
        assert.strictEqual(second.status, 200);
        assert.notStrictEqual(second.cookie, first.cookie);

        // Right away it is a page that was reloaded. Later, it is a thief
        assert.strictEqual((await call('POST', '/refresh', { cookie: first.cookie })).status, 200);
        await RefreshTokens.updateMany({ usedAt: { $ne: null } }, { usedAt: new Date(Date.now() - 60_000) });
        assert.strictEqual((await call('POST', '/refresh', { cookie: first.cookie })).status, 401);
        assert.strictEqual((await call('POST', '/refresh', { cookie: second.cookie })).status, 401, 'the newest one is ended too');
        assert.strictEqual((await call('GET', '/me', { token: second.data.accessToken })).status, 401, 'and access tokens');
    });

    await t.test('refresh and logout refuse other sites', async () => {
        const { cookie, data } = await logIn(await signUp('ann'));
        assert.strictEqual((await call('POST', '/refresh', { cookie, origin: 'http://evil.test' })).status, 403);
        assert.strictEqual((await call('POST', '/logout', { cookie, origin: 'http://evil.test' })).status, 403);
        assert.strictEqual((await call('POST', '/logout', { cookie, origin: 'http://app.test' })).status, 200);
        assert.strictEqual((await call('POST', '/refresh', { cookie })).status, 401);
        assert.strictEqual((await call('GET', '/me', { token: data.accessToken })).status, 401);
        assert.strictEqual((await call('POST', '/refresh')).status, 401);
    });

    await t.test('a new password logs out all devices', async () => {
        const email = await signUp('ann');
        const { cookie, data } = await logIn(email);
        await call('POST', '/password/forgot', { body: { email } });
        while(sent.at(-1)!.kind !== 'resetPassword') await new Promise(resolve => setTimeout(resolve, 5));
        const { token } = sent.at(-1)!;
        const reset = () => call('POST', '/password/reset', { body: { token, password: 'another password' } });
        assert.deepStrictEqual([(await reset()).status, (await reset()).status], [200, 400]);
        assert.strictEqual((await call('POST', '/refresh', { cookie })).status, 401);
        assert.strictEqual((await call('GET', '/me', { token: data.accessToken })).status, 401);
        assert.deepStrictEqual([(await logIn(email)).status, (await logIn(email, 'another password')).status], [401, 200]);
    });

    await t.test('users see and end their own sessions only', async () => {
        const [ann, bob] = [await signUp('ann'), await signUp('bob')];
        const [laptop, phone, other] = [await logIn(ann), await logIn(ann), await logIn(bob)];
        const token = laptop.data.accessToken;
        const { data: sessions } = await call('GET', '/sessions', { token });
        assert.strictEqual(sessions.length, 2);
        const phoneId = sessions.find((session: any) => !session.current).id;
        assert.strictEqual((await call('DELETE', `/sessions/${phoneId}`, { token: other.data.accessToken })).status, 404);
        assert.strictEqual((await call('DELETE', `/sessions/${phoneId}`, { token })).status, 200);
        assert.strictEqual((await call('POST', '/refresh', { cookie: phone.cookie })).status, 401);
        assert.strictEqual((await call('GET', '/me', { token })).status, 200);
    });

    await t.test('sessions come in pages, the current one first', async () => {
        const email = await signUp('ann');
        const { accessToken: token } = (await logIn(email)).data;
        for(let i = 0; i < 4; i++) await startSession(await Users.findOne({ email }).orFail(), `device ${i}`);
        const pages = [];
        for(const page of [1, 2, 3, 4]) pages.push(await call('GET', `/sessions?page=${page}&limit=2`, { token }));
        assert.deepStrictEqual(pages.map(({ data }) => data.length), [2, 2, 1, 0]);
        assert.deepStrictEqual(pages[0].body.pagination, { page: 1, limit: 2, total: 5, totalPages: 3 });
        const sessions = pages.flatMap(({ data }) => data);
        assert.strictEqual(new Set(sessions.map(({ id }) => id)).size, 5);
        assert.deepStrictEqual(sessions.map(({ current }) => current), [true, false, false, false, false]);
        for(const query of ['page=0', 'page=x', 'limit=101']) assert.strictEqual((await call('GET', `/sessions?${query}`, { token })).status, 400);
    });

    await t.test('two-factor login needs a code, and every code works once', async () => {
        const email = await signUp('ann');
        const { data } = await logIn(email);
        const { secret, recoveryCodes } = await turnOnTwoFactor(data.accessToken);
        const verify = async (code: string) => {
            const login = await logIn(email);
            assert.ok(!login.cookie && !login.data.accessToken);
            return call('POST', '/2fa/verify', { body: { challenge: login.data.challenge, code } });
        };
        const code = currentCode(secret);
        assert.deepStrictEqual([(await verify(code)).status, (await verify(code)).status], [200, 401]);
        const typed = recoveryCodes[0].toLowerCase().replaceAll('-', ' ');
        assert.deepStrictEqual([(await verify(typed)).status, (await verify(typed)).status], [200, 401]);
        assert.ok(!JSON.stringify(await Users.find().lean()).includes(secret), 'the secret is encrypted');

        assert.strictEqual((await call('POST', '/2fa/disable', { token: data.accessToken, body: { code: recoveryCodes[1] } })).status, 200);
        assert.ok((await logIn(email)).data.accessToken);
    });

    await t.test('guessing passwords and codes is stopped', async () => {
        const email = await signUp('ann');
        const { data } = await logIn(email);
        await turnOnTwoFactor(data.accessToken);
        const { challenge } = (await logIn(email)).data;
        const codes = [];
        for(let i = 0; i < 11; i++) codes.push((await call('POST', '/2fa/verify', { body: { challenge, code: 'AAAAAAAA' } })).status);
        assert.deepStrictEqual([codes[9], codes[10]], [401, 429]);

        const statuses = [];
        for(let i = 0; i < 11; i++) statuses.push((await call('POST', '/login', { body: { email, password: 'wrong' }, ip: `10.0.0.${i}` })).status);
        assert.deepStrictEqual([statuses[9], statuses[10]], [401, 429]);
    });

    await t.test('login with a provider', async () => {
        const start = async () => {
            const response = await call('GET', '/oauth/google?next=/problems');
            const url = new URL(response.headers.location as string);
            assert.ok(url.searchParams.get('code_challenge') && !url.search.includes('secret'));
            return { state: url.searchParams.get('state')!, cookie: `codedex_oauth=${response.cookies.codedex_oauth}` };
        };
        const finish = async ({ state, cookie }: { state: string, cookie?: string }) => {
            const response = await call('GET', `/oauth/google/callback?code=c&state=${state}`, { cookie });
            return { ...response, hash: Object.fromEntries(new URLSearchParams(new URL(response.headers.location as string).hash.slice(1))) };
        };

        const started = await start();
        const done = await finish(started);
        assert.deepStrictEqual(done.hash, { done: '1', next: '/problems' });
        assert.ok(tokenRequest!.get('code_verifier'));
        const { data } = await call('POST', '/refresh', { cookie: done.cookie });
        assert.deepStrictEqual([data.user.username, data.user.hasPassword], ['ZoeQ', false]);
        assert.strictEqual((await finish(started)).hash.error, 'failed', 'a state works once');
        assert.strictEqual((await finish({ state: (await start()).state })).hash.error, 'cancelled', 'only in the same browser');

        // An existing account is only used if the provider has verified the address
        await signUp('ann');
        profile = { id: 'g2', name: 'x', email: null };
        assert.strictEqual((await finish(await start())).hash.error, 'unverified');
        profile = { id: 'g2', name: 'x', email: 'ann@example.com' };
        await finish(await start());
        assert.strictEqual(await Users.countDocuments(), 2);

        for(const next of ['//evil.test', '/\\evil.test', 'https://evil.test']) {
            const { cookies, headers } = await call('GET', `/oauth/google?next=${encodeURIComponent(next)}`);
            const state = new URL(headers.location as string).searchParams.get('state')!;
            assert.strictEqual((await finish({ state, cookie: `codedex_oauth=${cookies.codedex_oauth}` })).hash.next, '/');
        }
        assert.strictEqual((await call('GET', '/oauth/github')).status, 404, 'without credentials');
    });

    await t.test('roles that can do harm need two-factor login', async () => {
        const email = await signUp('ann', ['admin']);
        const { data } = await logIn(email);
        assert.deepStrictEqual([data.user.needsTwoFactor, data.user.permissions], [true, DEFAULT_ROLES.user.permissions]);
        assert.ok((await logInWithCode(email)).user.permissions.includes('problem:publish'));
    });

    await t.test('roles from before get new permissions once', async () => {
        await Roles.collection.updateOne({ _id: 'admin' as never }, { $set: { permissions: ['audit:read'] }, $unset: { revision: 1 } });
        await addMissingRoles();
        assert.deepStrictEqual((await Roles.findById('admin').orFail()).permissions, ['audit:read', 'contest:manage', 'premium:use', 'ai:use']);
        await Roles.updateOne({ _id: 'admin' }, { permissions: ['audit:read'] });
        await addMissingRoles();
        assert.deepStrictEqual((await Roles.findById('admin').orFail()).permissions, ['audit:read']);
        await Roles.updateOne({ _id: 'admin' }, { permissions: DEFAULT_ROLES.admin.permissions });
    });

    await t.test('every role against the endpoints for users', async () => {
        const victim = await signUp('victim');
        const { _id } = await Users.findOne({ email: victim }).orFail();
        for(const role of ROLES) {
            const { token } = await logInWithCode(await signUp(role, [role]));
            const { permissions } = DEFAULT_ROLES[role];
            const attempts = [
                ['roles', { roles: ['user'] }, permissions.includes('role:assign')],
                ['status', { status: 'suspended' }, permissions.includes('user:suspend')]
            ] as const;
            for(const [path, body, allowed] of attempts) {
                const { status } = await call('PUT', `/api/v1/users/${_id}/${path}`, { token, body });
                assert.strictEqual(status, allowed ? 200 : 403, `${role}: ${path}`);
            }
            const { announcement, maintenance, registration, submissions, runs, languages } = DEFAULT_SETTINGS;
            const others = [
                ['DELETE', `/api/v1/users/${_id}/sessions`, undefined, 'user:suspend'],
                ['GET', '/api/v1/admin/users', undefined, 'user:suspend'],
                ['GET', `/api/v1/admin/users/${_id}`, undefined, 'user:suspend'],
                ['GET', '/api/v1/admin/audit-logs', undefined, 'audit:read'],
                ['GET', '/api/v1/admin/audit-logs/export', undefined, 'audit:read'],
                ['PUT', '/api/v1/admin/settings', { announcement, maintenance, registration, submissions, runs }, 'settings:manage'],
                ['PUT', '/api/v1/admin/languages', { languages }, 'queue:manage']
            ] as const;
            for(const [method, path, body, permission] of others) {
                assert.strictEqual((await call(method, path, { token, body })).status, permissions.includes(permission) ? 200 : 403, `${role}: ${method} ${path}`);
                assert.strictEqual((await call(method, path, { body })).status, 401, `guest: ${method} ${path}`);
            }
        }
        for(const path of ['roles', 'status']) assert.strictEqual((await call('PUT', `/api/v1/users/${_id}/${path}`, { body: {} })).status, 401);
    });

    await t.test('role changes and suspensions apply at once and are recorded', async () => {
        const boss = await logInWithCode(await signUp('boss', ['super-admin']));
        const moderator = await logInWithCode(await signUp('mod', ['moderator']));
        const email = await signUp('ann');
        const ann = await logIn(email);
        const annId = ann.data.user.id;

        assert.strictEqual((await call('PUT', `/api/v1/users/${annId}/roles`, { token: boss.token, body: { roles: ['user', 'setter'] } })).status, 200);
        assert.strictEqual((await call('GET', '/me', { token: ann.data.accessToken })).status, 401, 'the old token');
        const renewed = await call('POST', '/refresh', { cookie: ann.cookie });
        assert.ok(renewed.data.user.permissions.includes('problem:create'));

        const suspend = (id: string, token: string) => call('PUT', `/api/v1/users/${id}/status`, { token, body: { status: 'suspended' } });
        assert.strictEqual((await suspend(annId, moderator.token)).status, 403, 'a setter can do things a moderator cannot');
        assert.strictEqual((await suspend(boss.id, moderator.token)).status, 403);
        assert.strictEqual((await suspend(boss.id, boss.token)).status, 403, 'not yourself');
        assert.strictEqual((await suspend(annId, boss.token)).status, 200);
        assert.strictEqual((await call('GET', '/me', { token: renewed.data.accessToken })).status, 401);
        assert.strictEqual((await call('POST', '/refresh', { cookie: renewed.cookie })).status, 401);
        assert.strictEqual((await logIn(email)).status, 403);

        const logs = await AuditLogs.find().sort({ at: 1 }).lean();
        assert.deepStrictEqual(logs.map(({ action, before, after }) => [action, before, after]),
            [['user.roles', ['user'], ['user', 'setter']], ['user.suspend', { status: 'active' }, { status: 'suspended', reason: '' }]]);
    });

    await t.test('a suspension tells its reason and ends by itself', async () => {
        const boss = await logInWithCode(await signUp('boss', ['super-admin']));
        const email = await signUp('ann');
        const { id } = await Users.findOne({ email }).orFail();
        const suspend = (until: string) => call('PUT', `/api/v1/users/${id}/status`, { token: boss.token, body: { status: 'suspended', reason: 'Spam', until } });
        assert.strictEqual((await suspend(new Date(0).toISOString())).status, 400);
        assert.strictEqual((await suspend('2999-01-02T03:04:00Z')).status, 200);
        assert.strictEqual((await logIn(email)).body.message, 'This account is suspended until 2999-01-02 08:34 IST. Reason: Spam');
        const list = (query: string) => call('GET', `/api/v1/admin/users?${query}`, { token: boss.token });
        assert.deepStrictEqual((await list('status=suspended')).data[0].suspension, { reason: 'Spam', until: '2999-01-02T03:04:00.000Z' });

        await Users.updateOne({ _id: id }, { 'suspension.until': new Date(Date.now() - 1000) });
        assert.strictEqual((await logIn(email)).status, 200);
        assert.strictEqual((await list('status=suspended')).data.length, 0);
        assert.strictEqual((await list('status=active&search=ANN')).data[0].suspension, undefined);
    });

    await t.test('users come in pages, and can be searched', async () => {
        const boss = await logInWithCode(await signUp('boss', ['super-admin']));
        for(let i = 0; i < 4; i++) await signUp(`user${i}`);
        const list = (query: string) => call('GET', `/api/v1/admin/users?${query}`, { token: boss.token });
        const pages = await Promise.all([1, 2, 3].map(page => list(`limit=2&page=${page}`)));
        assert.deepStrictEqual(pages.flatMap(({ data }) => data.map((user: { username: string }) => user.username)), ['user3', 'user2', 'user1', 'user0', 'boss']);
        assert.deepStrictEqual(pages[0].body.pagination, { page: 1, limit: 2, total: 5, totalPages: 3 });
        assert.strictEqual((await list('search=user')).body.pagination.total, 4);
        assert.strictEqual((await list('search=.*')).body.pagination.total, 0);
        assert.strictEqual((await list('role=super-admin')).data[0].username, 'boss');
        assert.ok(!JSON.stringify(pages[0].body).includes('passwordHash'));
    });

    await t.test('settings are shared, recorded, and can close registration', async () => {
        const boss = await logInWithCode(await signUp('boss', ['super-admin']));
        const { languages, ...rest } = DEFAULT_SETTINGS;
        const save = (changes: object) => call('PUT', '/api/v1/admin/settings', { token: boss.token, body: { ...rest, ...changes } });
        await call('PUT', '/api/v1/admin/languages', { token: boss.token, body: { languages: ['CPP'] } });
        assert.deepStrictEqual((await save({ registration: false })).data, { ...DEFAULT_SETTINGS, languages: ['CPP'], registration: false });
        assert.deepStrictEqual((await save({ registration: false })).status, 200); // changes nothing
        assert.deepStrictEqual(JSON.parse((await redis.get(SETTINGS_KEY))!), { ...DEFAULT_SETTINGS, languages: ['CPP'], registration: false });

        const logs = await AuditLogs.find().sort({ at: 1 }).lean();
        assert.deepStrictEqual(logs.map(({ action, before, after }) => [action, before, after]), [
            ['settings.languages', { languages }, { languages: ['CPP'] }],
            ['settings.save', { registration: true }, { registration: false }]
        ]);

        await new Promise(resolve => setTimeout(resolve, 3100)); // settings are read again every 3 seconds
        assert.strictEqual((await call('GET', '/api/v1/settings')).data.registration, false);
        const refused = await call('POST', '/register', { body: { email: 'bob@example.com', username: 'bob', password: PASSWORD } });
        assert.strictEqual(refused.status, 503);
        await save({});
        await new Promise(resolve => setTimeout(resolve, 3100));
    });

    await t.test('services add to the audit log, and admins read and export it', async () => {
        const boss = await logInWithCode(await signUp('boss', ['super-admin']));
        const entry = { actorId: boss.id, action: 'problem.save', target: 'problem:1', after: { title: '=1+1', note: 'a "quoted", text' } };
        const add = (headers: Record<string, string>, payload: object = entry) => app.inject({ method: 'POST', url: '/internal/audit-logs', payload, headers });
        assert.strictEqual((await add({})).statusCode, 401);
        assert.strictEqual((await add(await serviceTokenHeader(process.env.INTERNAL_API_KEY!, 'problem'))).statusCode, 401, 'a token for another service');
        const header = await serviceTokenHeader(process.env.INTERNAL_API_KEY!, 'auth');
        for(let i = 0; i < 3; i++) assert.strictEqual((await add(header)).statusCode, 201);
        await add(header, { ...entry, action: 'user.x', after: '=cmd()' });

        const read = (query: string) => call('GET', `/api/v1/admin/audit-logs?${query}`, { token: boss.token });
        const { data, body } = await read('action=problem&limit=2&page=2');
        assert.deepStrictEqual([data.length, data[0].actorName, body.pagination.total], [1, 'boss', 3]);
        assert.strictEqual((await read(`from=${encodeURIComponent('2999-01-01T00:00:00Z')}`)).data.length, 0);
        assert.strictEqual((await read('from=yesterday')).status, 400);

        const csv = (await app.inject({ url: '/api/v1/admin/audit-logs/export', headers: { authorization: `Bearer ${boss.token}` } })).body;
        const lines = csv.trimEnd().split('\r\n');
        assert.strictEqual(lines.length, 1 + 4 + 1, 'the export is recorded too');
        assert.match(csv, /"'=cmd\(\)"/, 'spreadsheets must not run it');
        for(const method of ['PUT', 'DELETE'] as const) {
            assert.strictEqual((await call(method, `/api/v1/admin/audit-logs/${data[0].id}`, { token: boss.token })).status, 404);
        }
    });

    await t.test('everyone can look up a username, but sees little', async () => {
        const email = await signUp('ann');
        const { status, data } = await call('GET', '/api/v1/users/by-name/ANN');
        assert.deepStrictEqual([status, data.username, Object.keys(data).sort()], [200, 'ann', ['createdAt', 'id', 'username']]);
        assert.strictEqual((await call('GET', '/api/v1/users/by-name/nobody')).status, 404);
        await Users.updateOne({ email }, { status: 'suspended' });
        assert.strictEqual((await call('GET', '/api/v1/users/by-name/ann')).status, 404);
    });

    const POST = 'a'.repeat(24);
    const comment = (by: string, postId = POST) => ({ kind: 'comment' as const, postId, title: 'Hello', by });
    async function member(name: string) {
        const { data } = await logIn(await signUp(name));
        return { id: data.user.id as string, token: data.accessToken as string };
    }

    await t.test('a notification arrives once, live and in the list of its user', async () => {
        const [ann, bob] = [await member('ann'), await member('bob')];
        const subscriber = redis.duplicate();
        const live: any[] = [];
        await subscriber.subscribe(NOTIFICATION_CHANNEL);
        subscriber.on('message', (_channel, message) => live.push(JSON.parse(message)));

        const job = { key: 'k1', userIds: [ann.id, 'not-an-id', POST], content: comment('bob') };
        await deliver(job);
        await deliver(job); // as after a crash
        await deliver({ ...job, key: 'k2', content: comment('cat') });
        const { data, body } = await call('GET', '/api/v1/notifications?limit=1', { token: ann.token });
        assert.deepStrictEqual([data[0].content.by, data[0].isRead, body.pagination], ['cat', false, { page: 1, limit: 1, total: 2, totalPages: 2 }]);
        await subscriber.ping(); // everything from before has arrived
        assert.deepStrictEqual(live.map(({ userId, notification }) => [userId, notification.content.by]), [[ann.id, 'bob'], [ann.id, 'cat']]);
        await subscriber.quit();

        const count = async () => (await call('GET', '/api/v1/notifications/unread-count', { token: ann.token })).data.count;
        assert.strictEqual(await count(), 2);
        const read = (token: string, id: string) => call('PUT', `/api/v1/notifications/${id}/read`, { token });
        assert.deepStrictEqual([(await read(bob.token, data[0].id)).status, (await read(ann.token, 'x')).status], [404, 404]);
        assert.strictEqual((await read(ann.token, data[0].id)).status, 200);
        assert.strictEqual(await count(), 1);
        assert.deepStrictEqual((await call('GET', '/api/v1/notifications?unread=true', { token: ann.token })).data.map((item: any) => item.content.by), ['bob']);
        await call('PUT', '/api/v1/notifications/read', { token: ann.token });
        assert.strictEqual(await count(), 0);
        assert.strictEqual((await call('GET', '/api/v1/notifications', { token: bob.token })).data.length, 0);
        assert.strictEqual((await call('GET', '/api/v1/notifications')).status, 401);
    });

    await t.test('users choose what they are told, and by email', async () => {
        const ann = await member('ann');
        const url = '/api/v1/notifications/settings';
        assert.deepStrictEqual((await call('GET', url, { token: ann.token })).data, DEFAULT_NOTIFICATION_SETTINGS);
        const settings = { ...DEFAULT_NOTIFICATION_SETTINGS, discussions: { app: false, email: true }, ratings: { app: false, email: false } };
        assert.strictEqual((await call('PUT', url, { token: ann.token, body: settings })).status, 200);
        assert.deepStrictEqual((await call('GET', url, { token: ann.token })).data, settings);
        assert.strictEqual((await call('PUT', url, { token: ann.token, body: { ...settings, moderation: { app: false, email: false } } })).status, 400);

        sent.length = 0;
        const tell = (key: string, content: any) => deliver({ key, userIds: [ann.id], content });
        await tell('1', comment('bob'));
        await tell('2', comment('cat')); // about the same post
        await tell('3', comment('dan', 'b'.repeat(24)));
        await tell('4', { kind: 'rating', contestId: POST, title: 'Weekly', rank: 1, before: 1500, after: 1510 });
        assert.deepStrictEqual(sent.map(({ to, token }) => [to, token]), [['ann@example.com', 'bob commented on “Hello”'], ['ann@example.com', 'dan commented on “Hello”']]);
        assert.strictEqual((await call('GET', '/api/v1/notifications', { token: ann.token })).data.length, 0);

        // Neither too late, nor to someone who can't log in
        const soon = (startsAt: number) => ({ kind: 'contest-soon' as const, contestId: POST, title: 'Weekly', startsAt: new Date(startsAt).toISOString() });
        await tell('5', soon(Date.now() - 1000));
        assert.strictEqual(await Notifications.countDocuments({ key: '5' }), 0);
        await tell('6', soon(Date.now() + 60000));
        assert.strictEqual(await Notifications.countDocuments({ key: '6' }), 1);
        await Users.updateOne({ _id: ann.id }, { status: 'suspended' });
        await tell('7', comment('eve', 'c'.repeat(24)));
        assert.strictEqual(await Notifications.countDocuments({ key: '7' }), 0);
    });

    await t.test('an email that fails is tried again, without telling others twice', async () => {
        const [ann, bob] = [await member('ann'), await member('bob')];
        await Users.updateMany({}, { notifications: { discussions: { app: true, email: true } } });
        sent.length = 0;
        const send = mail.notification;
        mail.notification = async (to, text, path) => {
            if(to === 'ann@example.com') throw new Error('no mail server');
            return send(to, text, path);
        };
        const job = { key: 'k', userIds: [ann.id, bob.id], content: comment('cat') };
        await assert.rejects(deliver(job), /1 of 2 emails/);
        mail.notification = send;
        await deliver(job);
        assert.deepStrictEqual(sent.map(({ to }) => to), ['bob@example.com', 'ann@example.com']);
        assert.strictEqual(await Notifications.countDocuments({ key: 'k' }), 2);
    });

    await t.test('publishes only the public key', async () => {
        const { body } = await call('GET', '/.well-known/jwks.json');
        assert.strictEqual(body.keys[0].kid, (await signingKey()).kid);
        assert.strictEqual(body.keys[0].d, undefined);
    });
});
