// For whoever runs the server, because there is no admin yet who could do it:
//   npm run cli -- roles <email> <role> [<role>...]   for example: roles me@example.com super-admin
//   npm run cli -- check-token [<role> [<name>]]      an access token for the check scripts, for 15 minutes
import { ROLES, type Role } from 'codedex-shared/contracts';
import { hideSecrets } from 'codedex-shared/server';
import mongoose from 'mongoose';

import { signAccessToken } from './accessTokens';
import env from './env';
import { AuditLogs, Users } from './models';
import redis from './redis';
import { addMissingRoles, permissionsOfRoles } from './roles';
import { renewAccessTokens } from './sessions';

const isRole = (name: string): name is Role => (ROLES as readonly string[]).includes(name);

async function main([command, ...args]: string[]) {
    await mongoose.connect(env.ATLAS_DB_URL);
    await addMissingRoles();

    if(command === 'roles' && args.length > 1) {
        const [email, ...roles] = args;
        if(!roles.every(isRole)) throw new Error(`Roles are: ${ROLES.join(', ')}`);
        const user = await Users.findOne({ email: email.toLowerCase() });
        if(!user) throw new Error(`${email} has no account`);
        await AuditLogs.create({ actorId: 'cli', action: 'user.roles', target: `user:${user.id}`, before: user.roles, after: roles });
        await Users.updateOne({ _id: user._id }, { roles });
        await renewAccessTokens(user._id);
        console.log(`${user.username} now has: ${roles.join(', ')}. Except for user and setter, roles work once two-factor login is on.`);
    } else if(command === 'check-token') {
        const [role = 'user', name = role] = args;
        if(!isRole(role)) throw new Error(`Roles are: ${ROLES.join(', ')}`);
        // Not a real account: the other services only look at the token
        console.log(await signAccessToken({ userId: `check-${name}`, username: `check-${name}`, sessionId: 'check', version: 1, permissions: await permissionsOfRoles([role]) }));
    } else {
        throw new Error('Usage: roles <email> <role>... | check-token [<role> [<name>]]');
    }
}

main(process.argv.slice(2))
    .catch(error => {
        console.error(hideSecrets(error.message)); // it can have the address of the database in it
        process.exitCode = 1;
    })
    .finally(() => Promise.all([mongoose.disconnect(), redis.quit()]));
