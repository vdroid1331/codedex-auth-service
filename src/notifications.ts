import {
    DEFAULT_NOTIFICATION_SETTINGS, describeNotification, type Notification, NOTIFICATION_CHANNEL, type NotificationContent, type NotificationJob,
    type NotificationMessage, type NotificationSettings, topicOf
} from 'codedex-shared/contracts';
import { Types } from 'mongoose';

import logger from './logger';
import { mail } from './mail';
import { isSuspended, Notifications, Users } from './models';
import redis from './redis';

const DAY_MS = 24 * 3600 * 1000;

type Row = { _id: Types.ObjectId, content: NotificationContent, createdAt: Date, readAt?: Date | null };

export const settingsOf = (user: { notifications?: unknown }): NotificationSettings =>
    ({ ...DEFAULT_NOTIFICATION_SETTINGS, ...user.notifications as Partial<NotificationSettings> });

const toNotification = ({ _id, content, createdAt, readAt }: Row): Notification =>
    ({ id: String(_id), content, createdAt: createdAt.toISOString(), isRead: Boolean(readAt) });

/** Saves a notification for everyone who wants it, shows it in their open tabs and sends the emails. */
export async function deliver({ key, userIds, content }: NotificationJob) {
    if(content.kind === 'contest-soon' && new Date(content.startsAt) <= new Date()) return; // it was in the queue for too long

    const users = await Users.find({ _id: { $in: userIds.filter(id => /^[0-9a-f]{24}$/.test(id)) } }).select('email status suspension notifications');
    const recipients = users.filter(user => !isSuspended(user))
        .map(user => ({ user, wants: settingsOf(user)[topicOf(content)] }))
        .filter(({ wants }) => wants.app || wants.email);
    if(recipients.length === 0) return;

    const createdAt = new Date();
    const { upsertedIds } = await Notifications.bulkWrite(recipients.map(({ user, wants }) => ({
        updateOne: {
            filter: { userId: user._id, key },
            update: { $setOnInsert: { content, isShown: wants.app, email: wants.email ? 'waiting' : 'none', readAt: null, createdAt } },
            upsert: true
        }
    })), { ordered: false });
    for(const [index, id] of Object.entries(upsertedIds)) {
        const { user, wants } = recipients[Number(index)]!;
        if(!wants.app) continue;
        const message: NotificationMessage = { userId: user.id, notification: toNotification({ _id: id, content, createdAt }) };
        await redis.publish(NOTIFICATION_CHANNEL, JSON.stringify(message));
    }
    await sendEmails(key, content, new Map(users.map(user => [user.id as string, user.email])));
}

/** Also those that an earlier try has left. One address that fails doesn't stop the others. */
async function sendEmails(key: string, content: NotificationContent, addresses: Map<string, string>) {
    const waiting = await Notifications.find({ userId: { $in: [...addresses.keys()] }, key, email: 'waiting' }).select('userId').lean();
    const { text, path } = describeNotification(content);
    let failed = 0;
    for(const { _id, userId } of waiting) {
        try {
            const isKnown = await wasToldLately(userId, content);
            if(!isKnown) await mail.notification(addresses.get(String(userId))!, text, path);
            await Notifications.updateOne({ _id }, { email: isKnown ? 'skipped' : 'sent' });
        } catch(error) {
            failed++;
            logger.error({ err: error, notificationId: String(_id) }, 'could not send a notification by email');
        }
    }
    if(failed > 0) throw new Error(`${failed} of ${waiting.length} emails could not be sent`);
}

/** Whether there was an email about the same post today that the user has not followed yet. A busy one would fill the mailbox. */
async function wasToldLately(userId: Types.ObjectId, content: NotificationContent) {
    if(content.kind !== 'comment' && content.kind !== 'reply') return false;
    return Boolean(await Notifications.exists({
        userId, 'content.kind': { $in: ['comment', 'reply'] }, 'content.postId': content.postId,
        email: 'sent', readAt: null, createdAt: { $gt: new Date(Date.now() - DAY_MS) }
    }));
}

/** One page, newest first. */
export async function listNotifications(userId: string, { page, limit, unread }: { page: number, limit: number, unread: boolean }) {
    const filter = { userId, isShown: true, ...(unread && { readAt: null }) };
    const [rows, total] = await Promise.all([
        Notifications.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).lean<Row[]>(),
        Notifications.countDocuments(filter)
    ]);
    return { notifications: rows.map(toNotification), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export const countUnread = (userId: string) => Notifications.countDocuments({ userId, isShown: true, readAt: null });

/** Returns false if this user has no such notification. */
export async function markRead(userId: string, id: string) {
    if(!Types.ObjectId.isValid(id)) return false;
    const { matchedCount } = await Notifications.updateOne({ _id: id, userId }, [{ $set: { readAt: { $ifNull: ['$readAt', '$$NOW'] } } }], { updatePipeline: true });
    return matchedCount > 0;
}

export const markAllRead = (userId: string) => Notifications.updateMany({ userId, readAt: null }, { readAt: new Date() });
