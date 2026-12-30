import { auditEntrySchema } from 'codedex-shared/contracts';
import { parseBody, requireServiceToken } from 'codedex-shared/server';
import type { FastifyInstance } from 'fastify';

import { recordAction } from '../audit';
import { listFilledDays } from '../coins';
import env from '../env';
import { ok } from '../plugins';

const checkToken = requireServiceToken(env.INTERNAL_API_KEY, 'auth');

/** Only for our other services. */
export default async function internalRoutes(fastify: FastifyInstance) {
    fastify.addHook('onRequest', (request, reply, done) => checkToken(request.raw, reply.raw, error => done(error as Error | undefined)));

    fastify.post('/audit-logs', async (request, reply) => {
        await recordAction(parseBody(auditEntrySchema, request.body));
        return reply.status(201).send(ok({}));
    });

    /** For the streaks of the submission service. */
    fastify.get<{ Params: { id: string } }>('/users/:id/filled-days', async request => ok(await listFilledDays(request.params.id)));
}
