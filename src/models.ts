import { ORDER_STATUSES } from 'codedex-shared/contracts';
import { type HydratedDocument, type InferSchemaType, model, Schema } from 'mongoose';

const userSchema = new Schema({
    email: { type: String, required: true, unique: true },
    username: { type: String, required: true },
    /** In lower case, so that "Ann" and "ann" can't both exist */
    usernameKey: { type: String, required: true, unique: true },
    /** Missing for users who only log in with Google or GitHub */
    passwordHash: String,
    roles: { type: [String], default: ['user'] },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    /** Of a suspended user. Without `until`, it doesn't end by itself. Check it with isSuspended */
    suspension: { type: new Schema({ reason: String, until: Date }, { _id: false }) },
    /** There are no accounts with an unverified email: see registrations in accounts.ts */
    emailVerifiedAt: { type: Date, required: true },
    /** Goes up to make all access tokens from before invalid */
    tokenVersion: { type: Number, default: 1 },
    twoFactor: {
        type: new Schema({
            /** Encrypted */
            secret: { type: String, required: true },
            enabled: { type: Boolean, default: false },
            /** The time step of the last code, so that no code works twice */
            lastStep: { type: Number, default: 0 },
            /** Hashes. Each is removed when it is used */
            recoveryCodes: [String]
        }, { _id: false })
    },
    /** Only what the user has changed: see settingsOf in notifications.ts */
    notifications: Schema.Types.Mixed,
    /** Follows from the paid orders and what was bought with coins: see billing.ts */
    premiumUntil: Date
}, { timestamps: true });

export type User = HydratedDocument<InferSchemaType<typeof userSchema>>;
export const Users = model('User', userSchema);

export const isSuspended = ({ status, suspension }: Pick<User, 'status' | 'suspension'>) =>
    status === 'suspended' && !(suspension?.until && suspension.until <= new Date());

/** What someone has bought, or tried to buy. */
const orderSchema = new Schema({
    userId: { type: Schema.Types.ObjectId, required: true },
    plan: { type: String, required: true },
    months: { type: Number, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    provider: { type: String, required: true },
    /** The id that the provider gave it */
    paymentId: String,
    status: { type: String, enum: ORDER_STATUSES, default: 'open', required: true },
    paidAt: Date
}, { timestamps: true });
orderSchema.index({ userId: 1, _id: -1 });
export const Orders = model('Order', orderSchema);

/** Coins that a user earned or spent. The balance is the sum, so one insert is all it takes. */
const coinEntrySchema = new Schema({
    userId: { type: Schema.Types.ObjectId, required: true },
    /** Of the reason, so that nothing counts twice */
    key: { type: String, required: true },
    amount: { type: Number, required: true },
    reason: { type: Schema.Types.Mixed, required: true },
    /** 1 for the first thing a user bought, and so on. Of two at the same time, only one can have it */
    purchase: Number,
    at: { type: Date, required: true }
});
coinEntrySchema.index({ userId: 1, key: 1 }, { unique: true });
coinEntrySchema.index({ userId: 1, purchase: 1 }, { unique: true, partialFilterExpression: { purchase: { $exists: true } } });
coinEntrySchema.index({ userId: 1, at: -1, _id: -1 });
export const CoinEntries = model('CoinEntry', coinEntrySchema);

/** One login on one device. */
const sessionSchema = new Schema({
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    userAgent: { type: String, default: '' },
    lastUsedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, expires: 0 },
    revokedAt: { type: Date, default: null }
}, { timestamps: { createdAt: true, updatedAt: false } });
export const Sessions = model('Session', sessionSchema);

/** Every refresh token a session ever had, by its hash. Old ones show when a stolen token is used. */
const refreshTokenSchema = new Schema({
    _id: { type: String, required: true },
    sessionId: { type: Schema.Types.ObjectId, required: true, index: true },
    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, expires: 0 }
});
export const RefreshTokens = model('RefreshToken', refreshTokenSchema);

/** Links in emails, and logins that wait for a code. By the hash of the token. */
const oneTimeTokenSchema = new Schema({
    _id: { type: String, required: true },
    purpose: { type: String, enum: ['register', 'reset', 'two-factor'], required: true },
    userId: Schema.Types.ObjectId,
    registration: {
        type: new Schema({ email: String, username: String, passwordHash: String }, { _id: false })
    },
    expiresAt: { type: Date, required: true, expires: 0 }
});
export const OneTimeTokens = model('OneTimeToken', oneTimeTokenSchema);

const oauthAccountSchema = new Schema({
    provider: { type: String, required: true },
    providerId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, required: true, index: true }
}, { timestamps: true });
oauthAccountSchema.index({ provider: 1, providerId: 1 }, { unique: true });
export const OAuthAccounts = model('OAuthAccount', oauthAccountSchema);

const roleSchema = new Schema({
    _id: { type: String, required: true },
    permissions: { type: [String], required: true },
    /** Its permissions only count for users with two-factor login */
    needsTwoFactor: { type: Boolean, default: false },
    /** Which of ADDED_PERMISSIONS it has got */
    revision: { type: Number, default: 0 }
});
export const Roles = model('Role', roleSchema);

const auditLogSchema = new Schema({
    actorId: { type: String, required: true },
    action: { type: String, required: true },
    target: { type: String, required: true },
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    ip: String,
    at: { type: Date, default: Date.now, index: true }
});
auditLogSchema.index({ actorId: 1, at: -1 });
auditLogSchema.index({ target: 1, at: -1 });
export const AuditLogs = model('AuditLog', auditLogSchema);

const NOTIFICATION_DAYS = 90;
const notificationSchema = new Schema({
    userId: { type: Schema.Types.ObjectId, required: true },
    /** Of the event, so that a job that runs again tells nobody twice */
    key: { type: String, required: true },
    content: { type: Schema.Types.Mixed, required: true },
    /** False for users who only want an email */
    isShown: { type: Boolean, required: true },
    email: { type: String, enum: ['none', 'waiting', 'sent', 'skipped'], required: true },
    readAt: { type: Date, default: null },
    createdAt: { type: Date, required: true, expires: NOTIFICATION_DAYS * 24 * 3600 }
});
notificationSchema.index({ userId: 1, key: 1 }, { unique: true });
notificationSchema.index({ userId: 1, isShown: 1, readAt: 1, _id: -1 });
export const Notifications = model('Notification', notificationSchema);

/** One document. Only what an admin has changed: the rest has defaults. */
const settingsSchema = new Schema({ _id: { type: String, required: true }, values: { type: Schema.Types.Mixed, default: {} } }, { timestamps: true });
export const Settings = model('Settings', settingsSchema);

const signingKeySchema = new Schema({
    _id: { type: String, required: true },
    kid: { type: String, required: true },
    publicJwk: { type: Schema.Types.Mixed, required: true },
    /** Encrypted */
    privateJwk: { type: String, required: true }
}, { timestamps: true });
export const SigningKeys = model('SigningKey', signingKeySchema);

/** The field that broke a unique index, or null if it was another error. */
export function duplicateField(error: unknown): string | null {
    const { code, keyPattern } = error as { code?: number, keyPattern?: Record<string, unknown> };
    return code === 11000 ? Object.keys(keyPattern ?? {})[0] ?? '' : null;
}
