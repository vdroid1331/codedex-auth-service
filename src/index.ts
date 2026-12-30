import mongoose from 'mongoose';

import { signingKey } from './accessTokens';
import createApp from './app';
import { startCoinWorker } from './coinWorker';
import env from './env';
import logger from './logger';
import { startNotificationWorker } from './notificationWorker';
import { addMissingRoles } from './roles';
import { shareSettings } from './settings';

async function start() {
    await mongoose.connect(env.ATLAS_DB_URL);
    await addMissingRoles();
    await shareSettings();
    await signingKey(); // or fail now, if it can't be decrypted
    const app = await createApp();
    // Every interface: in a container, localhost can't be reached from outside
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    startNotificationWorker();
    startCoinWorker();
    logger.info(`Listening on port ${env.PORT}`);
}

start().catch(error => {
    logger.error({ err: error }, 'Could not start');
    process.exit(1);
});
