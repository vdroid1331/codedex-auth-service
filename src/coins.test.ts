// Needs a MongoDB and Redis that may be emptied: see README.md
import { hasDatabases } from './testEnv';

import assert from 'node:assert';
import test, { after, before, beforeEach } from 'node:test';

import { serviceTokenHeader } from 'codedex-shared/server';
import mongoose from 'mongoose';

import { createUser } from './accounts';
import createApp from './app';
import { buy, earn, getWallet, listFilledDays, visit } from './coins';
import { CoinEntries, Users } from './models';
import redis from './redis';
import { addMissingRoles } from './roles';
import { startSession } from './sessions';

if(!hasDatabases) redis.disconnect();

test('coins', { skip: !hasDatabases && 'set TEST_DB_URL and TEST_REDIS_PORT' }, async t => {
    let app: Awaited<ReturnType<typeof createApp>>, token: string, userId: string;
    const on = (day: string) => new Date(`${day}T12:00:00Z`);
    const balance = async () => (await getWallet(userId)).balance;
    /** From nowhere, to have something to spend. */
    const give = (amount: number) => CoinEntries.create({ userId, key: `test:${amount}`, amount, reason: { kind: 'visits', date: '2026-01-01' }, at: new Date() });

    before(async () => {
        await mongoose.connect(process.env.ATLAS_DB_URL!, { dbName: 'codedex_coins_test' });
        app = await createApp();
    });
    beforeEach(async () => {
        await mongoose.connection.dropDatabase();
        await Promise.all([CoinEntries.syncIndexes(), addMissingRoles()]);
        const user = await createUser({ email: 'ann@example.com', username: 'Ann' });
        userId = user.id;
        token = (await startSession(user, '')).answer.accessToken;
    });
    after(async () => {
        await app.close();
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
        await redis.quit();
    });
    async function call(method: 'GET' | 'POST', path: string, body?: object, headers: Record<string, string> = { authorization: `Bearer ${token}` }) {
        const response = await app.inject({ method, url: `/api/v1/coins${path}`, payload: body, headers });
        return { status: response.statusCode, body: response.json(), data: response.json().data };
    }

    await t.test('a visit counts once a day, and 30 in a row give more', async () => {
        await Promise.all([1, 2, 3].map(() => visit(userId, on('2026-01-01'))));
        assert.strictEqual(await balance(), 1);
        for(let i = 1; i < 29; i++) await visit(userId, new Date(on('2026-01-01').getTime() + i * 86400000));
        assert.strictEqual((await getWallet(userId, on('2026-01-30'))).visitsInRow, 29, 'today is still missing');
        await visit(userId, on('2026-01-30'));
        await visit(userId, on('2026-01-30'));
        assert.strictEqual(await balance(), 60);
        const next = await getWallet(userId, on('2026-01-31'));
        assert.deepStrictEqual([next.visitsInRow, next.hasVisitedToday], [0, false]);
        await visit(userId, on('2026-01-31'));
        await visit(userId, on('2026-02-02'));
        assert.strictEqual((await getWallet(userId, on('2026-02-02'))).visitsInRow, 1, 'a day is missing');
    });

    await t.test('days begin at midnight in India', async () => {
        await visit(userId, new Date('2026-01-31T18:29:59Z'));
        const before = await getWallet(userId, new Date('2026-01-31T18:29:59Z'));
        const after = await getWallet(userId, new Date('2026-01-31T18:30:00Z'));
        assert.deepStrictEqual([before.hasVisitedToday, after.hasVisitedToday, after.visitsInRow], [true, false, 1]);
        await visit(userId, new Date('2026-01-31T18:30:00Z'));
        assert.strictEqual(await balance(), 2);

        // Days that were filled in count for the month in India, too
        await give(1000);
        await buy(userId, { item: 'missed-day', date: '2026-01-20' }, new Date('2026-01-31T18:29:59Z'));
        assert.strictEqual((await getWallet(userId, new Date('2026-01-31T18:29:59Z'))).fillsLeft, 2);
        assert.strictEqual((await getWallet(userId, new Date('2026-01-31T18:30:00Z'))).fillsLeft, 3);
    });

    await t.test('daily problems count once, and a full month gives more', async () => {
        for(let day = 1; day <= 28; day++) {
            if(day === 28) assert.strictEqual(await balance(), 270);
            await earn(userId, { kind: 'daily', date: `2026-02-${String(day).padStart(2, '0')}` });
        }
        await earn(userId, { kind: 'daily', date: '2026-02-28' });
        assert.strictEqual(await balance(), 330);
        assert.strictEqual((await getWallet(userId, on('2026-02-28'))).dailyThisMonth, 28);
        await earn('user-of-a-script', { kind: 'daily', date: '2026-02-28' });
        await earn('a'.repeat(24), { kind: 'daily', date: '2026-02-28' });
        assert.strictEqual(await CoinEntries.countDocuments({ userId: { $ne: userId } }), 0);
    });

    await t.test('contests give more to the first three, if there are enough others', async () => {
        const contest = (letter: string, rank: number, participants: number) =>
            earn(userId, { kind: 'contest', contestId: letter.repeat(24), title: 'Weekly', rank, participants });
        await contest('a', 1, 9);
        await contest('a', 1, 9);
        assert.strictEqual(await balance(), 5);
        await contest('b', 2, 10);
        assert.strictEqual(await balance(), 110);
        await contest('c', 4, 10);
        assert.strictEqual(await balance(), 115);
        await assert.rejects(earn(userId, { kind: 'visits', date: '2026-01-01' }));
    });

    await t.test('nobody can spend more than they have, also at the same time', async () => {
        assert.strictEqual((await call('POST', '/purchases', { item: 'premium-month' })).status, 409);
        await give(4100);
        const answers = await Promise.allSettled([1, 2, 3, 4, 5].map(() => buy(userId, { item: 'premium-month' })));
        assert.strictEqual(answers.filter(({ status }) => status === 'fulfilled').length, 2);
        assert.strictEqual(await balance(), 100);
        const { premiumUntil } = await Users.findById(userId).orFail();
        const days = (premiumUntil!.getTime() - Date.now()) / 86400000;
        assert.ok(days > 57 && days < 63, 'two months');
        assert.strictEqual((await call('GET', '')).status, 401, 'access tokens from before have no premium');
    });

    await t.test('missed days: only recent ones, each once, and 3 a month', async () => {
        await give(1000);
        const now = on('2026-03-20');
        const fill = (date: string) => buy(userId, { item: 'missed-day', date }, now);
        for(const day of ['2026-03-21', '2026-03-20', '2026-02-17']) await assert.rejects(fill(day), { statusCode: 400 });
        await fill('2026-03-10');
        await assert.rejects(fill('2026-03-10'), /already/);
        const answers = await Promise.allSettled(['2026-03-11', '2026-03-12', '2026-03-13', '2026-03-14'].map(fill));
        assert.strictEqual(answers.filter(({ status }) => status === 'fulfilled').length, 2);
        assert.deepStrictEqual([await balance(), (await getWallet(userId, now)).fillsLeft, (await listFilledDays(userId)).length], [850, 0, 3]);
        await buy(userId, { item: 'missed-day', date: '2026-03-15' }, on('2026-04-01'));

        const inject = async (headers: object) => app.inject({ url: `/internal/users/${userId}/filled-days`, headers: { ...headers } });
        assert.strictEqual((await inject({})).statusCode, 401);
        const { data } = (await inject(await serviceTokenHeader(process.env.INTERNAL_API_KEY!, 'auth'))).json();
        assert.strictEqual(data.length, 4);
    });

    await t.test('users see their own coins, in pages', async () => {
        assert.strictEqual((await call('GET', '', undefined, {})).status, 401);
        assert.deepStrictEqual((await call('GET', '')).data, { balance: 0, hasVisitedToday: false, visitsInRow: 0, dailyThisMonth: 0, fillsLeft: 3 });
        assert.strictEqual((await call('POST', '/visits')).data.balance, 1);
        await earn(userId, { kind: 'daily', date: '2026-02-28' });
        const { body, data } = await call('GET', '/entries?limit=1');
        assert.deepStrictEqual([data[0].amount, data[0].reason, body.pagination.total], [10, { kind: 'daily', date: '2026-02-28' }, 2]);
        assert.strictEqual((await call('POST', '/purchases', { item: 'car' })).status, 400);
        assert.strictEqual((await call('POST', '/purchases', { item: 'missed-day', date: 'x' })).status, 400);
    });
});
