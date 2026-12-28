import assert from 'node:assert';
import test from 'node:test';

import { codeAt, findStep, stepAt, toBase32 } from './totp';

// From RFC 6238, appendix B, with the last 6 of 8 digits
const secret = toBase32(Buffer.from('12345678901234567890'));

test('makes the codes from the standard', () => {
    for(const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [20000000000, '353130']] as const) {
        assert.strictEqual(codeAt(secret, stepAt(seconds * 1000)), code);
    }
});

test('accepts one step of difference, and no code twice', () => {
    for(const [step, expected] of [[8, null], [9, 9], [10, 10], [11, 11], [12, null]] as const) {
        assert.strictEqual(findStep(secret, codeAt(secret, step), 0, 10), expected);
    }
    assert.strictEqual(findStep(secret, codeAt(secret, 10), 10, 10), null);
    assert.strictEqual(findStep(secret, 'abcdef', 0, 10), null);
});
