import { notificationSettingsSchema } from 'codedex-shared/contracts';
import { NotFoundError, parseBody } from 'codedex-shared/server';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { Users } from '../models';
import { countUnread, listNotifications, markAllRead, markRead, settingsOf } from '../notifications';
import { ok, pageSchema, requireUser } from '../plugins';

const querySchema = pageSchema.extend({ unread: z.enum(['true', 'false']).default('false').transform(value => value === 'true') });

/** Each user only has their own. */
export default async function notificationRoutes(fastify: FastifyInstance) {
    fastify.addHook('preHandler', async request => {
        await requireUser(request);
        // The tokens of check scripts have no account
        if(!/^[0-9a-f]{24}$/.test(request.user!.id)) throw new NotFoundError('User', request.user!.id);
    });

    fastify.get('/', async request => {
        const { notifications, pagination } = await listNotifications(request.user!.id, parseBody(querySchema, request.query));
        return { ...ok(notifications), pagination };
    });
    fastify.get('/unread-count', async request => ok({ count: await countUnread(request.user!.id) }));

    fastify.put('/read', async request => {
        await markAllRead(request.user!.id);
        return ok({});
    });
    fastify.put<{ Params: { id: string } }>('/:id/read', async request => {
        if(!await markRead(request.user!.id, request.params.id)) throw new NotFoundError('Notification', request.params.id);
        return ok({});
    });

    fastify.get('/settings', async request => ok(settingsOf(await Users.findById(request.user!.id).orFail(() => new NotFoundError('User', request.user!.id)))));
    fastify.put('/settings', async request => {
        const notifications = parseBody(notificationSettingsSchema, request.body);
        await Users.updateOne({ _id: request.user!.id }, { notifications });
        return ok(notifications);
    });
}
