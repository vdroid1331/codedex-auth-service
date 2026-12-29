import type { CurrentUser, Permission, Role } from 'codedex-shared/contracts';

import { Roles, type User } from './models';

const user: Permission[] = ['submission:create', 'submission:read:own', 'ai:use'];
const setter: Permission[] = [...user, 'problem:create', 'problem:update:own'];
const moderator: Permission[] = [...user, 'submission:read:any', 'discussion:moderate', 'user:suspend'];
const admin: Permission[] = [
    ...new Set([...setter, ...moderator]),
    'problem:publish', 'problem:update:any', 'problem:archive', 'submission:rejudge', 'queue:manage', 'audit:read', 'contest:manage', 'premium:use'
];

/** What the database starts with. After that, the database counts. */
export const DEFAULT_ROLES: Record<Role, { permissions: Permission[], needsTwoFactor: boolean }> = {
    user: { permissions: user, needsTwoFactor: false },
    setter: { permissions: setter, needsTwoFactor: false },
    moderator: { permissions: moderator, needsTwoFactor: true },
    admin: { permissions: admin, needsTwoFactor: true },
    'super-admin': { permissions: [...admin, 'role:assign', 'settings:manage'], needsTwoFactor: true }
};

/** Permissions that came later, for databases from before. Each is added once, so it can be taken away again. */
const ADDED_PERMISSIONS: { roles: Role[], permission: Permission }[] = [
    { roles: ['admin', 'super-admin'], permission: 'contest:manage' },
    { roles: ['admin', 'super-admin'], permission: 'premium:use' },
    { roles: ['user', 'setter', 'moderator', 'admin', 'super-admin'], permission: 'ai:use' }
];

export async function addMissingRoles() {
    await Roles.bulkWrite(Object.entries(DEFAULT_ROLES).map(([name, role]) => ({
        updateOne: { filter: { _id: name }, update: { $setOnInsert: { ...role, revision: ADDED_PERMISSIONS.length } }, upsert: true }
    })));
    for(const [index, { roles, permission }] of ADDED_PERMISSIONS.entries()) {
        // Roles from before have no revision
        const isOlder = { $or: [{ revision: { $exists: false } }, { revision: { $lte: index } }] };
        await Roles.updateMany({ _id: { $in: roles }, ...isOlder }, { $addToSet: { permissions: permission } });
        await Roles.updateMany(isOlder, { revision: index + 1 });
    }
}

/** Everything these roles allow, whether or not two-factor login is on. */
export async function permissionsOfRoles(names: string[]): Promise<string[]> {
    const roles = await Roles.find({ _id: { $in: names } }).lean();
    return [...new Set(roles.flatMap(role => role.permissions))];
}

export async function describeUser(user: User): Promise<CurrentUser> {
    const roles = await Roles.find({ _id: { $in: user.roles } }).lean();
    const twoFactor = user.twoFactor?.enabled === true;
    const usable = roles.filter(role => twoFactor || !role.needsTwoFactor);
    // Someone with only admin roles can still use the site before setting up two-factor login
    const base = usable.length ? [] : await permissionsOfRoles(['user']);
    const hasPremium = Boolean(user.premiumUntil && user.premiumUntil > new Date());
    return {
        id: user.id,
        email: user.email,
        username: user.username,
        roles: user.roles,
        permissions: [...new Set([...base, ...usable.flatMap(role => role.permissions), ...(hasPremium ? ['premium:use'] : [])])],
        twoFactor,
        needsTwoFactor: usable.length < roles.length,
        hasPassword: Boolean(user.passwordHash),
        ...(hasPremium && { premiumUntil: user.premiumUntil!.toISOString() })
    };
}
