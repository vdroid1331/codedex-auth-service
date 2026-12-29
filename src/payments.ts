import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import { ServiceUnavailableError, UnauthorizedError } from 'codedex-shared/server';
import { z } from 'zod';

import env from './env';
import logger from './logger';

export type Checkout = { orderId: string, amount: number, currency: string, description: string, email: string, returnUrl: string };
export type PaymentEvent = { orderId: string, status: 'paid' | 'failed' | 'refunded', amount: number, currency: string, at: Date };

/** All that billing needs to know about a payment provider. Razorpay or another one can be added by writing one more of these. */
export interface PaymentProvider {
    /** Part of the address of its webhook */
    name: string;
    /** If no money moves */
    isTest: boolean;
    /** Returns the page where the user pays. */
    createCheckout(checkout: Checkout): Promise<{ paymentId: string, url: string }>;
    /** Throws unless the provider has signed exactly this body. Returns null for news that don't matter here. */
    parseWebhook(body: string, headers: IncomingHttpHeaders): PaymentEvent | null;
}

const SIGNATURE_SECONDS = 5 * 60; // a request that someone has recorded is useless after this

const checkoutAnswer = z.object({ id: z.string().min(1), url: z.url({ protocol: /^https?$/ }) });
const mockEvent = z.object({
    orderId: z.string(), status: z.enum(['paid', 'failed', 'refunded']), amount: z.number().int(), currency: z.string(), at: z.iso.datetime()
});

/** Talks to mock-payments in codedex-infra. */
export const mockPayments = ({ url, key, webhookSecret }: { url: string, key: string, webhookSecret: string }): PaymentProvider => ({
    name: 'mock',
    isTest: true,
    async createCheckout(checkout) {
        try {
            const response = await fetch(`${url}/v1/checkouts`, {
                method: 'POST',
                headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
                body: JSON.stringify(checkout),
                signal: AbortSignal.timeout(10000)
            });
            if(!response.ok) throw new Error(`The payment provider answered ${response.status}`);
            const { id, url: page } = checkoutAnswer.parse(await response.json());
            return { paymentId: id, url: page };
        } catch(error) {
            logger.error({ err: error }, 'could not start a payment');
            throw new ServiceUnavailableError('payment provider');
        }
    },
    parseWebhook(body, headers) {
        const timestamp = String(headers['x-payment-timestamp']);
        const signature = Buffer.from(String(headers['x-payment-signature']));
        const expected = Buffer.from(createHmac('sha256', webhookSecret).update(`${timestamp}.${body}`).digest('hex'));
        const age = Math.abs(Date.now() / 1000 - Number(timestamp));
        if(signature.length !== expected.length || !timingSafeEqual(signature, expected) || !(age <= SIGNATURE_SECONDS)) {
            throw new UnauthorizedError('This webhook has no valid signature');
        }
        const event = mockEvent.parse(JSON.parse(body));
        return { ...event, at: new Date(event.at) };
    }
});

/** Without a key and a secret in .env, nothing can be bought. */
export const paymentProvider: PaymentProvider | undefined = env.PAYMENT_URL && env.PAYMENT_KEY && env.PAYMENT_WEBHOOK_SECRET
    ? mockPayments({ url: env.PAYMENT_URL, key: env.PAYMENT_KEY, webhookSecret: env.PAYMENT_WEBHOOK_SECRET })
    : undefined;
