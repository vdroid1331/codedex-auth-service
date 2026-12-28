import Redis from 'ioredis';

import env from './env';
import logger from './logger';

const redis = new Redis({ host: env.REDIS_HOST, port: env.REDIS_PORT, maxRetriesPerRequest: 2 });
redis.on('error', error => logger.error({ err: error }, 'redis'));

export default redis;
