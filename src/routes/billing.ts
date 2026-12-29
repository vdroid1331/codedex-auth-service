import { type Billing, checkoutSchema, PLANS } from 'codedex-shared/contracts';
import { ConflictError, NotFoundError, parseBody } from 'codedex-shared/server';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { applyPayment, getOrder, listOrders, startCheckout } from '../billing';
import { countAttempt } from '../limits';
import type { PaymentProvider } from '../payments';
import { ok, pageSchema, requireUser } from '../plugins';

async function requireAccount(request: FastifyRequest) {
    await requireUser(request);
    // The tokens of check scripts have no account
    if(!/^[0-9a-f]{24}$/.test(request.user!.id)) throw new NotFoundError('User', request.user!.id);
}

export default async function billingRoutes(fastify: FastifyInstance, { payments }: { payments?: PaymentProvider }) {
    fastify.get('/', async () => ok({ isOpen: Boolean(payments), isTest: payments?.isTest ?? false, plans: PLANS } satisfies Billing));

    fastify.post('/checkout', { preHandler: requireAccount }, async (request, reply) => {
        const { plan } = parseBody(checkoutSchema, request.body);
        if(!payments) throw new ConflictError('Nothing can be bought at the moment');
        await countAttempt('checkout-user', request.user!.id);
        return reply.status(201).send(ok(await startCheckout(payments, request.user!.id, plan)));
    });

    fastify.get('/orders', { preHandler: requireAccount }, async request => {
        const { orders, pagination } = await listOrders(request.user!.id, parseBody(pageSchema, request.query));
        return { ...ok(orders), pagination };
    });
    fastify.get<{ Params: { id: string } }>('/orders/:id', { preHandler: requireAccount }, async request =>
        ok(await getOrder(request.user!.id, request.params.id)));

    await fastify.register(async webhooks => {
        // The signature is for these exact bytes, so nothing may parse them first
        webhooks.removeAllContentTypeParsers();
        webhooks.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 100_000 }, (_request, body, done) => done(null, body));
        webhooks.post<{ Params: { provider: string }, Body: string }>('/webhooks/:provider', async request => {
            if(payments?.name !== request.params.provider) throw new NotFoundError('Payment provider', request.params.provider);
            const event = payments.parseWebhook(request.body ?? '', request.headers);
            if(event) await applyPayment(payments, event);
            return ok({});
        });
    });
}
