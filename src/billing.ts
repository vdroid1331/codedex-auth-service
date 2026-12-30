import { type Order, type OrderStatus, type PlanId, PLANS } from 'codedex-shared/contracts';
import { BadRequestError, NotFoundError } from 'codedex-shared/server';
import { type HydratedDocument, type InferSchemaType, Types } from 'mongoose';

import env from './env';
import logger from './logger';
import { CoinEntries, Orders, Users } from './models';
import type { PaymentEvent, PaymentProvider } from './payments';
import { renewAccessTokens } from './sessions';

type OrderDocument = HydratedDocument<InferSchemaType<typeof Orders.schema>>;

function addMonths(date: Date, months: number) {
    const later = new Date(date);
    later.setUTCMonth(later.getUTCMonth() + months);
    // A month after January 31 is the end of February, not in March
    if(later.getUTCDate() !== date.getUTCDate()) later.setUTCDate(0);
    return later;
}

/** Each payment adds its months to what is left at that time. */
export function premiumEnd(paid: { paidAt: Date, months: number }[]): Date | undefined {
    let end: Date | undefined;
    for(const { paidAt, months } of paid.toSorted((a, b) => a.paidAt.getTime() - b.paidAt.getTime())) {
        end = addMonths(end && end > paidAt ? end : paidAt, months);
    }
    return end;
}

export async function startCheckout(provider: PaymentProvider, userId: string, planId: PlanId): Promise<{ orderId: string, url: string }> {
    const user = await Users.findById(userId).orFail();
    const { id: plan, name, months, amount, currency } = PLANS.find(({ id }) => id === planId)!;
    // With the price, because plans can change
    const order = await Orders.create({ userId: user._id, plan, months, amount, currency, provider: provider.name });
    const { paymentId, url } = await provider.createCheckout({
        orderId: order.id, amount, currency, description: `CodeDex premium: ${name.toLowerCase()}`, email: user.email, returnUrl: `${env.APP_URL}/premium?order=${order.id}`
    });
    await Orders.updateOne({ _id: order._id }, { paymentId });
    return { orderId: order.id, url };
}

const toOrder = ({ id, plan, amount, currency, status, createdAt, paidAt }: OrderDocument): Order => ({
    id, plan: plan as PlanId, amount, currency, status, createdAt: createdAt.toISOString(), ...(paidAt && { paidAt: paidAt.toISOString() })
});

/** Without those that were never paid. */
export async function listOrders(userId: string, { page, limit }: { page: number, limit: number }) {
    const filter = { userId: new Types.ObjectId(userId), status: { $ne: 'open' as const } };
    const [orders, total] = await Promise.all([
        Orders.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit), Orders.countDocuments(filter)
    ]);
    return { orders: orders.map(toOrder), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export async function getOrder(userId: string, id: string) {
    const order = Types.ObjectId.isValid(id) ? await Orders.findOne({ _id: id, userId }) : null;
    if(!order) throw new NotFoundError('Order', id);
    return toOrder(order);
}

/** From which status an order can get to another. News can come twice, or in the wrong order. */
const BEFORE: Record<PaymentEvent['status'], OrderStatus[]> = { failed: ['open'], paid: ['open', 'failed'], refunded: ['open', 'failed', 'paid'] };

/** Can run again for the same event, for example after a crash. */
export async function applyPayment(provider: PaymentProvider, { orderId, status, amount, currency, at }: PaymentEvent) {
    const order = Types.ObjectId.isValid(orderId) ? await Orders.findOne({ _id: orderId, provider: provider.name }) : null;
    if(!order) throw new NotFoundError('Order', orderId);
    if(order.amount !== amount || order.currency !== currency) {
        logger.error({ orderId, amount, currency }, 'a payment has another amount than its order');
        throw new BadRequestError('This is not the amount of the order');
    }
    await Orders.updateOne({ _id: order._id, status: { $in: BEFORE[status] } }, { status, ...(status === 'paid' && { paidAt: at }) });
    await updatePremium(order.userId);
}

/** Can run again at any time. */
export async function updatePremium(userId: Types.ObjectId) {
    const user = await Users.findById(userId).orFail();
    let saved = user.premiumUntil?.getTime();
    let hasChanged = false;
    // Until nothing is different, in case another payment arrives at the same time
    for(;;) {
        const [paid, withCoins] = await Promise.all([
            Orders.find({ userId, status: 'paid' }).lean(), CoinEntries.find({ userId, 'reason.kind': 'premium-month' }).lean()
        ]);
        const end = premiumEnd([...paid.map(({ paidAt, months }) => ({ paidAt: paidAt!, months })), ...withCoins.map(({ at }) => ({ paidAt: at, months: 1 }))]);
        if(end?.getTime() === saved) break;
        await Users.updateOne({ _id: userId }, end ? { premiumUntil: end } : { $unset: { premiumUntil: 1 } });
        saved = end?.getTime();
        hasChanged = true;
    }
    if(hasChanged) await renewAccessTokens(userId); // they contain what users may do
}
