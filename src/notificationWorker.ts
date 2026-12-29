import { Worker } from 'bullmq';
import { NOTIFICATION_QUEUE, notificationJobSchema } from 'codedex-shared/contracts';

import env from './env';
import logger from './logger';
import { deliver } from './notifications';

/** Other services add the jobs. One that fails is tried again, which tells nobody twice. */
export function startNotificationWorker() {
    const worker = new Worker(NOTIFICATION_QUEUE, async ({ data }) => deliver(notificationJobSchema.parse(data)), {
        connection: { host: env.REDIS_HOST, port: env.REDIS_PORT, maxRetriesPerRequest: null }, concurrency: 5
    });
    worker.on('failed', (job, error) => logger.error({ err: error, jobId: job?.id }, 'notification job failed'));
    worker.on('error', error => logger.error({ err: error }, 'notification worker'));
    return worker;
}
