import { Worker } from 'bullmq';
import { COIN_QUEUE, coinJobSchema } from 'codedex-shared/contracts';

import { earn } from './coins';
import env from './env';
import logger from './logger';

/** The submission service adds the jobs. One that runs again gives nothing twice. */
export function startCoinWorker() {
    const worker = new Worker(COIN_QUEUE, async ({ data }) => {
        const { userId, reason } = coinJobSchema.parse(data);
        await earn(userId, reason);
    }, {
        connection: { host: env.REDIS_HOST, port: env.REDIS_PORT, maxRetriesPerRequest: null }, concurrency: 5
    });
    worker.on('failed', (job, error) => logger.error({ err: error, jobId: job?.id }, 'coin job failed'));
    worker.on('error', error => logger.error({ err: error }, 'coin worker'));
    return worker;
}
