import { type AdminUser, type AdminUserDetails, ROLES, saveLanguagesSchema, saveSettingsSchema, type SiteSettings } from 'codedex-shared/contracts';
import { checkPermissions, NotFoundError, parseBody } from 'codedex-shared/server';
import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { z } from 'zod';

import { exportActions, listActions, recordAction } from '../audit';
import { isSuspended, OAuthAccounts, Sessions, type User, Users } from '../models';
import { ok, pageSchema, requireUser } from '../plugins';
import { changeSettings, readSettings } from '../settings';

const text = z.string().trim().max(200).optional().transform(value => value || undefined);
const date = z.union([z.literal(''), z.iso.datetime()]).optional().transform(value => value || undefined);

const userQuerySchema = pageSchema.extend({
    search: text,
    role: z.enum(ROLES).optional(),
    status: z.enum(['active', 'suspended']).optional(),
    ids: z.string().regex(/^[0-9a-f]{24}(,[0-9a-f]{24}){0,99}$/).optional()
});
const auditQuerySchema = z.object({ actorId: text, action: text, target: text, from: date, to: date });

const escapeRegex = (value: string) => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

function describe(user: User): AdminUser {
    const { suspension } = user;
    return {
        id: user.id, username: user.username, email: user.email, roles: user.roles,
        createdAt: user.createdAt.toISOString(), twoFactor: user.twoFactor?.enabled === true,
        ...(isSuspended(user) && { suspension: { reason: suspension?.reason ?? '', until: suspension?.until?.toISOString() } })
    };
}

/** For the admin panel. What changes a user is in users.ts. */
export default async function adminRoutes(fastify: FastifyInstance) {
    fastify.addHook('preHandler', requireUser);

    fastify.get('/users', async request => {
        checkPermissions(request.user!, 'user:suspend');
        const { page, limit, search, role, status, ids } = parseBody(userQuerySchema, request.query);
        const now = new Date();
        const suspended = { status: 'suspended', $or: [{ 'suspension.until': null }, { 'suspension.until': { $gt: now } }] };
        const conditions: object[] = [];
        if(ids) conditions.push({ _id: { $in: ids.split(',') } });
        if(search) {
            const start = { $regex: `^${escapeRegex(search.toLowerCase())}` };
            conditions.push({ $or: [{ usernameKey: start }, { email: start }] });
        }
        if(role) conditions.push({ roles: role });
        if(status) conditions.push(status === 'suspended' ? suspended : { $nor: [suspended] });
        const filter = conditions.length ? { $and: conditions } : {};
        const [users, total] = await Promise.all([
            Users.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit),
            Users.countDocuments(filter)
        ]);
        return { ...ok(users.map(describe)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    });

    fastify.get<{ Params: { id: string } }>('/users/:id', async request => {
        checkPermissions(request.user!, 'user:suspend');
        const { id } = request.params;
        const user = /^[0-9a-f]{24}$/.test(id) ? await Users.findById(id) : null;
        if(!user) throw new NotFoundError('User', id);
        const [sessions, accounts] = await Promise.all([
            Sessions.countDocuments({ userId: user._id, revokedAt: null, expiresAt: { $gt: new Date() } }),
            OAuthAccounts.find({ userId: user._id }).lean()
        ]);
        return ok({ ...describe(user), sessions, providers: accounts.map(({ provider }) => provider) } satisfies AdminUserDetails);
    });

    fastify.get('/audit-logs', async request => {
        checkPermissions(request.user!, 'audit:read');
        const { page, limit } = parseBody(pageSchema, request.query);
        const { entries, pagination } = await listActions(parseBody(auditQuerySchema, request.query), { page, limit });
        return { ...ok(entries), pagination };
    });

    fastify.get('/audit-logs/export', async (request, reply) => {
        checkPermissions(request.user!, 'audit:read');
        const query = parseBody(auditQuerySchema, request.query);
        await recordAction({ actorId: request.user!.id, action: 'audit.export', target: 'audit', after: query, ip: request.ip });
        reply.header('content-type', 'text/csv; charset=utf-8');
        return reply.send(Readable.from(exportActions(query)));
    });

    /** Records only what changes, then changes it. */
    async function save(action: string, actorId: string, ip: string, changes: Partial<SiteSettings>) {
        const now = await readSettings();
        const names = (Object.keys(changes) as (keyof SiteSettings)[]).filter(name => JSON.stringify(now[name]) !== JSON.stringify(changes[name]));
        if(names.length === 0) return now;
        const pick = (from: Partial<SiteSettings>) => Object.fromEntries(names.map(name => [name, from[name]]));
        await recordAction({ actorId, action, target: 'settings', before: pick(now), after: pick(changes), ip });
        return changeSettings(changes);
    }

    fastify.put('/settings', async request => {
        checkPermissions(request.user!, 'settings:manage');
        return ok(await save('settings.save', request.user!.id, request.ip, parseBody(saveSettingsSchema, request.body)));
    });

    fastify.put('/languages', async request => {
        checkPermissions(request.user!, 'queue:manage');
        const { languages } = parseBody(saveLanguagesSchema, request.body);
        return ok(await save('settings.languages', request.user!.id, request.ip, { languages: [...new Set(languages)].sort() }));
    });
}
