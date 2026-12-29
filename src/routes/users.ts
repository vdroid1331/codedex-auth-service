import { assignRolesSchema, type PublicUser, setStatusSchema } from 'codedex-shared/contracts';
import { checkPermissions, ForbiddenError, NotFoundError, parseBody } from 'codedex-shared/server';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { recordAction } from '../audit';
import { isSuspended, Users } from '../models';
import { ok, requireUser } from '../plugins';
import { permissionsOfRoles } from '../roles';
import { endAllSessions, renewAccessTokens } from '../sessions';

type Params = { Params: { id: string } };

/** Finds the user a request is about. Nobody can change themselves, or someone who may do more than they. */
async function findTarget(request: FastifyRequest<Params>) {
    const { id } = request.params;
    const actor = request.user!;
    if(id === actor.id) throw new ForbiddenError('You can\'t change your own account here');
    const target = /^[0-9a-f]{24}$/.test(id) ? await Users.findById(id) : null;
    if(!target) throw new NotFoundError('User', id);
    const permissions = await permissionsOfRoles(target.roles);
    if(!permissions.every(permission => actor.permissions.includes(permission))) throw new ForbiddenError();
    return target;
}

export default async function userRoutes(fastify: FastifyInstance) {
    /** What everyone can see of a user. Suspended users look as if they didn't exist. */
    fastify.get<{ Params: { username: string } }>('/by-name/:username', async request => {
        const { username } = request.params;
        const user = await Users.findOne({ usernameKey: username.toLowerCase() });
        if(!user || isSuspended(user)) throw new NotFoundError('User', username);
        return ok({ id: user.id, username: user.username, createdAt: user.createdAt.toISOString() } satisfies PublicUser);
    });

    const record = (request: FastifyRequest<Params>, action: string, before: unknown, after: unknown) =>
        recordAction({ actorId: request.user!.id, action, target: `user:${request.params.id}`, before, after, ip: request.ip });

    fastify.put<Params>('/:id/roles', { preHandler: requireUser }, async request => {
        checkPermissions(request.user!, 'role:assign');
        const roles = [...new Set(parseBody(assignRolesSchema, request.body).roles)];
        const target = await findTarget(request);
        // Before the change: if it can't be recorded, it doesn't happen
        await record(request, 'user.roles', target.roles, roles);
        await Users.updateOne({ _id: target._id }, { roles });
        await renewAccessTokens(target._id);
        return ok({ id: target.id, roles });
    });

    fastify.put<Params>('/:id/status', { preHandler: requireUser }, async request => {
        checkPermissions(request.user!, 'user:suspend');
        const { status, reason, until } = parseBody(setStatusSchema, request.body);
        const target = await findTarget(request);
        const suspension = status === 'suspended' ? { reason, ...(until && { until }) } : undefined;
        const describe = (state: string, details?: object | null) => ({ status: state, ...details });
        await record(request, status === 'suspended' ? 'user.suspend' : 'user.activate',
            describe(isSuspended(target) ? 'suspended' : 'active', target.toObject().suspension), describe(status, suspension));
        await Users.updateOne({ _id: target._id }, suspension ? { status, suspension } : { status, $unset: { suspension: 1 } });
        if(status === 'suspended') await endAllSessions(target._id);
        return ok({ id: target.id, status });
    });

    /** Logs the user out everywhere. They can log in again. */
    fastify.delete<Params>('/:id/sessions', { preHandler: requireUser }, async request => {
        checkPermissions(request.user!, 'user:suspend');
        const target = await findTarget(request);
        await record(request, 'user.log-out', undefined, undefined);
        await endAllSessions(target._id);
        return ok({ id: target.id });
    });
}
