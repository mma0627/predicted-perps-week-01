// Offline self-test: z-score reversion logic + bind nonce. No network.
import assert from 'node:assert';
import { zScore, reversionTarget } from './bot.mjs';
import { nonce } from './bind.mjs';
const calm = Array.from({ length: 60 }, (_, i) => 100 + (i % 2 ? 1 : -1));
assert.ok(Math.abs(zScore(calm)) < 1.5, 'calm tape small z');
const dipped = [...calm.slice(0, 59), 90];
assert.ok(zScore(dipped) < -2, 'sharp dip reads stretched');
assert.equal(zScore([1, 2, 3]), null, 'short series null');
assert.equal(reversionTarget(0.5), 0, 'above mean: no buy');
assert.equal(reversionTarget(-0.5), 0, 'mild dip: no buy');
assert.equal(reversionTarget(-1.5), 0.5, 'stretched: half size');
assert.equal(reversionTarget(-2.5), 1, 'very stretched: full size');
assert.equal(reversionTarget(null), null, 'warmup null');
const n = nonce('predicted-perps-week-01', 'acct_test', 'agt_test');
assert.match(n, /^mf1:[a-z2-7]{40}$/, 'nonce shape');
console.log('all tests passed');
