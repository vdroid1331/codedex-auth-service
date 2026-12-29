import { DEFAULT_SETTINGS, type SiteSettings, siteSettingsSchema } from 'codedex-shared/contracts';
import { createSettingsReader, SETTINGS_KEY } from 'codedex-shared/server';

import { Settings } from './models';
import redis from './redis';

export async function readSettings(): Promise<SiteSettings> {
    const saved = await Settings.findById('site').lean();
    return siteSettingsSchema.parse({ ...DEFAULT_SETTINGS, ...saved?.values });
}

/** Where the other services look. Also done at the start, in case Redis lost its data. */
export async function shareSettings() {
    await redis.set(SETTINGS_KEY, JSON.stringify(await readSettings()));
}

export async function changeSettings(changes: Partial<SiteSettings>) {
    const fields = Object.fromEntries(Object.entries(changes).map(([name, value]) => [`values.${name}`, value]));
    await Settings.updateOne({ _id: 'site' }, { $set: fields }, { upsert: true });
    await shareSettings();
    return readSettings();
}

export const currentSettings = createSettingsReader(redis);
