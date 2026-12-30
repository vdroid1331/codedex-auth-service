import { buyItemSchema } from 'codedex-shared/contracts';
import { parseBody } from 'codedex-shared/server';
import type { FastifyInstance } from 'fastify';

import { buy, getWallet, listEntries, visit } from '../coins';
import { ok, pageSchema, requireAccount } from '../plugins';

/** The coins of the user. Each answer to a change has the new balance. */
export default async function coinRoutes(fastify: FastifyInstance) {
    fastify.addHook('preHandler', requireAccount);

    fastify.get('/', async request => ok(await getWallet(request.user!.id)));
    fastify.get('/entries', async request => {
        const { entries, pagination } = await listEntries(request.user!.id, parseBody(pageSchema, request.query));
        return { ...ok(entries), pagination };
    });
    fastify.post('/visits', async request => {
        await visit(request.user!.id);
        return ok(await getWallet(request.user!.id));
    });
    fastify.post('/purchases', async (request, reply) => {
        await buy(request.user!.id, parseBody(buyItemSchema, request.body));
        return reply.status(201).send(ok(await getWallet(request.user!.id)));
    });
}
