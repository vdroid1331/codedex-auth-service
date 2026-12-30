import {
    type BuyItem, type CoinEntry, type CoinReason, coinsFor, MAX_FILLED_DAYS, MISSED_DAYS_BACK, VISITS_IN_A_ROW, type Wallet
} from 'codedex-shared/contracts';
import { BadRequestError, ConflictError } from 'codedex-shared/server';
import { Types } from 'mongoose';

import { updatePremium } from './billing';
import { CoinEntries, duplicateField, Users } from './models';

const DAY_MS = 24 * 3600 * 1000;
const isId = (id: string) => /^[0-9a-f]{24}$/.test(id);
const toDay = (date: Date | number) => new Date(date).toISOString().slice(0, 10);
const addDays = (day: string, days: number) => toDay(Date.parse(day) + days * DAY_MS);

/** Coins for the same key count once. */
function keyOf(reason: Exclude<CoinReason, { kind: 'premium-month' }>) {
    switch(reason.kind) {
        case 'daily-month': return `daily-month:${reason.month}`;
        case 'contest': return `contest:${reason.contestId}`;
        default: return `${reason.kind}:${reason.date}`;
    }
}

async function add(userId: string, reason: Exclude<CoinReason, { kind: 'premium-month' }>, at: Date) {
    await CoinEntries.updateOne(
        { userId, key: keyOf(reason) }, { $setOnInsert: { amount: coinsFor(reason), reason, at } }, { upsert: true }
    ).catch(error => {
        if(duplicateField(error) === null) throw error; // two at the same time
    });
}

/** What another service reports. Can run again for the same reason. */
export async function earn(userId: string, reason: CoinReason, at = new Date()) {
    if(reason.kind !== 'daily' && reason.kind !== 'contest') throw new BadRequestError('This is not earned like that');
    if(!isId(userId) || !await Users.exists({ _id: userId })) return; // such as those of check scripts
    await add(userId, reason, at);
    if(reason.kind === 'daily') {
        const month = reason.date.slice(0, 7);
        const [year, number] = month.split('-').map(Number);
        const days = new Date(Date.UTC(year!, number!, 0)).getUTCDate();
        if(await countDailies(userId, month) === days) await add(userId, { kind: 'daily-month', month }, at);
    }
}

const countDailies = (userId: string, month: string) => CoinEntries.countDocuments({ userId, key: { $regex: `^daily:${month}-` } });

/** The first one of a day gives a coin, and 30 days in a row give more. */
export async function visit(userId: string, now = new Date()) {
    const date = toDay(now);
    await add(userId, { kind: 'visit', date }, now);
    if(await countVisits(userId, date) >= VISITS_IN_A_ROW) await add(userId, { kind: 'visits', date }, now);
}

/** Days in a row since the last reward for them. Today may still be missing. */
async function countVisits(userId: string, today: string) {
    const since = addDays(today, -VISITS_IN_A_ROW - 1);
    const recent = await CoinEntries.find({
        userId, $or: [{ key: { $gte: `visit:${since}`, $lte: `visit:${today}` } }, { key: { $gte: `visits:${since}`, $lte: `visits:${today}` } }]
    }).select('key').lean();
    const keys = new Set(recent.map(({ key }) => key));
    let day = keys.has(`visit:${today}`) ? today : addDays(today, -1);
    let count = 0;
    while(keys.has(`visit:${day}`) && !keys.has(`visits:${day}`)) {
        count++;
        day = addDays(day, -1);
    }
    return count;
}

async function readTotals(userId: string) {
    const [totals] = await CoinEntries.aggregate<{ balance: number, purchases: number }>([
        { $match: { userId: new Types.ObjectId(userId) } },
        { $group: { _id: null, balance: { $sum: '$amount' }, purchases: { $max: '$purchase' } } }
    ]);
    return { balance: totals?.balance ?? 0, purchases: totals?.purchases ?? 0 };
}

const startOfMonth = (now: Date) => new Date(`${toDay(now).slice(0, 7)}-01`);
const countFills = (userId: string, now: Date) => CoinEntries.countDocuments({ userId, 'reason.kind': 'missed-day', at: { $gte: startOfMonth(now) } });

export async function getWallet(userId: string, now = new Date()): Promise<Wallet> {
    const today = toDay(now);
    // In case the service stopped between taking the coins and giving premium
    if(await CoinEntries.exists({ userId, 'reason.kind': 'premium-month' })) await updatePremium(new Types.ObjectId(userId));
    const [{ balance }, visitToday, visitsInRow, dailyThisMonth, fills] = await Promise.all([
        readTotals(userId),
        CoinEntries.exists({ userId, key: `visit:${today}` }),
        countVisits(userId, today),
        countDailies(userId, today.slice(0, 7)),
        countFills(userId, now)
    ]);
    return { balance, hasVisitedToday: Boolean(visitToday), visitsInRow, dailyThisMonth, fillsLeft: Math.max(0, MAX_FILLED_DAYS - fills) };
}

/** One page, newest first. */
export async function listEntries(userId: string, { page, limit }: { page: number, limit: number }) {
    const [rows, total] = await Promise.all([
        CoinEntries.find({ userId }).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), CoinEntries.countDocuments({ userId })
    ]);
    const entries = rows.map(({ _id, amount, reason, at }): CoinEntry => ({ id: String(_id), amount, reason: reason as CoinReason, at: at.toISOString() }));
    return { entries, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

/** The days a user has filled in, for their streak. */
export async function listFilledDays(userId: string): Promise<string[]> {
    if(!isId(userId)) return [];
    const entries = await CoinEntries.find({ userId, 'reason.kind': 'missed-day' }).select('reason').lean();
    return entries.map(({ reason }) => (reason as { date: string }).date);
}

/**
 * The number of the purchase is what makes this safe: it is read together with the balance, and
 * is unique. If another purchase was faster, saving this one fails, and it looks at the balance again.
 */
export async function buy(userId: string, wanted: BuyItem, now = new Date()) {
    const reason: CoinReason = wanted.item === 'missed-day' ? { kind: 'missed-day', date: wanted.date } : { kind: 'premium-month' };
    if(reason.kind === 'missed-day') checkMissedDay(reason.date, now);
    const amount = coinsFor(reason);
    for(;;) {
        const { balance, purchases } = await readTotals(userId);
        if(reason.kind === 'missed-day' && await countFills(userId, now) >= MAX_FILLED_DAYS) {
            throw new ConflictError(`You can fill in ${MAX_FILLED_DAYS} days a month`);
        }
        if(balance + amount < 0) throw new ConflictError(`This costs ${-amount} coins, and you have ${balance}`);
        const purchase = purchases + 1;
        const key = reason.kind === 'missed-day' ? keyOf(reason) : `premium-month:${purchase}`;
        try {
            await CoinEntries.create({ userId, key, amount, reason, purchase, at: now });
            break;
        } catch(error) {
            if(duplicateField(error) === null) throw error;
            if(await CoinEntries.exists({ userId, key }) && reason.kind === 'missed-day') throw new ConflictError('You have filled in this day already');
        }
    }
    if(reason.kind === 'premium-month') await updatePremium(new Types.ObjectId(userId));
}

/** Where the user is, it can be a day earlier or later than in UTC. */
function checkMissedDay(day: string, now: Date) {
    const today = toDay(now);
    if(day > today) throw new BadRequestError('This day is not over yet');
    if(day < addDays(today, -MISSED_DAYS_BACK - 1)) throw new BadRequestError(`Only the last ${MISSED_DAYS_BACK} days can be filled in`);
}
