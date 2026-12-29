// Needs a MongoDB and Redis that may be emptied: see README.md
import { hasDatabases } from './testEnv';

import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';

import mongoose from 'mongoose';

import { createUser } from './accounts';
import createApp from './app';
import { premiumEnd } from './billing';
import { Orders, Users } from './models';
import { type Checkout, mockPayments } from './payments';
import redis from './redis';
import { addMissingRoles } from './roles';
import { startSession } from './sessions';

test('premium adds up, and months end on a day that exists', () => {
    const paid = (paidAt: string, months: number) => ({ paidAt: new Date(paidAt), months });
    const end = (...payments: { paidAt: Date, months: number }[]) => premiumEnd(payments)?.toISOString().slice(0, 10);
    assert.strictEqual(end(), undefined);
    assert.strictEqual(end(paid('2026-01-31', 1)), '2026-02-28');
    assert.strictEqual(end(paid('2027-12-31', 12)), '2028-12-31');
    assert.strictEqual(end(paid('2026-03-10', 1), paid('2026-03-01', 1)), '2026-05-01', 'the second month starts after the first');
    assert.strictEqual(end(paid('2026-01-01', 1), paid('2026-06-01', 1)), '2026-07-01', 'the time between them is not made up for');
});

if(!hasDatabases) redis.disconnect();

test('billing', { skip: !hasDatabases && 'set TEST_DB_URL and TEST_REDIS_PORT' }, async t => {
    const SECRET = 'webhook-secret';
    const payments = mockPayments({ url: 'http://unused', key: 'key', webhookSecret: SECRET });
    let checkout: Checkout;
    payments.createCheckout = async wanted => (checkout = wanted, { paymentId: 'p1', url: 'http://pay.test/p1' });
    let app: Awaited<ReturnType<typeof createApp>>, token: string, userId: string;

    before(async () => {
        await mongoose.connect(process.env.ATLAS_DB_URL!, { dbName: 'codedex_billing_test' });
        app = await createApp({ payments });
    });
    beforeEach(async () => {
        await mongoose.connection.dropDatabase();
        await addMissingRoles();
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

    async function call(method: 'GET' | 'POST', path: string, body?: object, headers = { authorization: `Bearer ${token}` }) {
        const response = await app.inject({ method, url: `/api/v1/billing${path}`, payload: body, headers });
        return { status: response.statusCode, body: response.json(), data: response.json().data };
    }
    async function webhook(changes: object = {}, { secret = SECRET, at = Date.now(), provider = 'mock' } = {}) {
        const body = JSON.stringify({
            orderId: checkout.orderId, status: 'paid', amount: checkout.amount, currency: checkout.currency, at: new Date().toISOString(), ...changes
        });
        const timestamp = String(Math.floor(at / 1000));
        const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
        const response = await app.inject({
            method: 'POST', url: `/api/v1/billing/webhooks/${provider}`, payload: body,
            headers: { 'content-type': 'application/json', 'x-payment-timestamp': timestamp, 'x-payment-signature': signature }
        });
        return response.statusCode;
    }
    const buy = async (plan = 'monthly') => (await call('POST', '/checkout', { plan })).data.orderId as string;
    const renew = async () => {
        const { answer } = await startSession(await Users.findById(userId).orFail(), '');
        token = answer.accessToken;
        return answer.user;
    };

    await t.test('paying gives premium, once per order', async () => {
        assert.strictEqual((await call('POST', '/checkout', { plan: 'forever' })).status, 400);
        assert.strictEqual((await call('POST', '/checkout', { plan: 'monthly' }, { authorization: '' })).status, 401);
        const id = await buy();
        assert.deepStrictEqual([checkout.amount, checkout.returnUrl], [49900, `http://app.test/premium?order=${id}`]);
        assert.strictEqual((await call('GET', `/orders/${id}`)).data.status, 'open');
        assert.deepStrictEqual((await call('GET', '/orders')).data, [], 'orders nobody paid are not listed');

        assert.strictEqual(await webhook(), 200);
        assert.strictEqual((await call('GET', `/orders/${id}`)).status, 401, 'access tokens from before have no premium');
        const { permissions, premiumUntil } = await renew();
        assert.ok(permissions.includes('premium:use'));
        assert.strictEqual(await webhook({ at: new Date(Date.now() + 5000).toISOString() }), 200, 'the same news again');
        assert.strictEqual(await webhook({ status: 'failed' }), 200, 'old news');
        assert.strictEqual((await renew()).premiumUntil, premiumUntil);

        const { data: [order], body } = await call('GET', '/orders');
        assert.deepStrictEqual([order.id, order.status, body.pagination.total], [id, 'paid', 1]);

        await Users.updateOne({ _id: userId }, { premiumUntil: new Date(Date.now() - 1000) });
        const expired = await renew();
        assert.deepStrictEqual([expired.permissions.includes('premium:use'), expired.premiumUntil], [false, undefined]);
    });

    await t.test('a refund takes only its own months back', async () => {
        await buy();
        await webhook();
        const { premiumUntil } = await renew();
        await buy('yearly');
        const yearly = checkout;
        await webhook();
        assert.ok((await renew()).premiumUntil! > premiumUntil!);
        assert.strictEqual(await webhook({ orderId: yearly.orderId, status: 'refunded' }), 200);
        assert.strictEqual((await renew()).premiumUntil, premiumUntil);
        assert.strictEqual(await webhook({ orderId: yearly.orderId }), 200);
        assert.strictEqual((await renew()).premiumUntil, premiumUntil, 'a refunded order stays refunded');
    });

    await t.test('payments at the same time all count', async () => {
        const orders = [];
        for(let i = 0; i < 4; i++) orders.push(await buy());
        const at = '2099-01-01T00:00:00.000Z';
        assert.deepStrictEqual(await Promise.all(orders.map(orderId => webhook({ orderId, at }))), [200, 200, 200, 200]);
        assert.strictEqual((await renew()).premiumUntil, '2099-05-01T00:00:00.000Z');
    });

    await t.test('only the provider can say that something was paid', async () => {
        await buy();
        assert.strictEqual(await webhook({}, { secret: 'guess' }), 401);
        assert.strictEqual(await webhook({}, { at: Date.now() - 6 * 60_000 }), 401, 'recorded earlier');
        assert.strictEqual(await webhook({}, { provider: 'other' }), 404);
        assert.strictEqual(await webhook({ amount: 1 }), 400);
        assert.strictEqual(await webhook({ orderId: 'a'.repeat(24) }), 404);
        assert.strictEqual(await Orders.countDocuments({ status: 'open' }), 1);
        assert.strictEqual((await app.inject({ method: 'POST', url: '/api/v1/billing/webhooks/mock' })).statusCode, 401);
        assert.ok(!(await renew()).permissions.includes('premium:use'));
    });

    await t.test('users see only their own orders', async () => {
        const id = await buy();
        await webhook();
        token = (await startSession(await createUser({ email: 'bob@example.com', username: 'Bob' }), '')).answer.accessToken;
        assert.strictEqual((await call('GET', `/orders/${id}`)).status, 404);
        assert.deepStrictEqual((await call('GET', '/orders')).data, []);
    });
});
