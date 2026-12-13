/**
 * Logic test for inbound-marks.ts (contract 0.3 forward + group marks). Run:
 *   ../../../packages/core/node_modules/.bin/tsx src/inbound-marks.test.ts
 * Exits non-zero on the first failed assertion.
 */
import assert from 'node:assert/strict'
import { isForwardedMessage, groupIdOf } from './inbound-marks.js'

const dm = { id: 7, type: 'private' }
const grp = { id: -100123, type: 'supergroup' }

// No forward_origin: not forwarded.
assert.equal(isForwardedMessage({ from: { id: 7 }, chat: dm }), false)
// Forward of someone else's words.
assert.equal(isForwardedMessage({ from: { id: 7 }, chat: dm, forward_origin: { type: 'user', sender_user: { id: 8 } } }), true)
// Forward of his own words: not marked.
assert.equal(isForwardedMessage({ from: { id: 7 }, chat: dm, forward_origin: { type: 'user', sender_user: { id: 7 } } }), false)
// Hidden sender, chat and channel origins: marked.
for (const type of ['hidden_user', 'chat', 'channel']) {
  assert.equal(isForwardedMessage({ from: { id: 7 }, chat: dm, forward_origin: { type } }), true, type)
}
// Group mark.
assert.equal(groupIdOf(dm), undefined)
assert.equal(groupIdOf(grp), '-100123')
assert.equal(groupIdOf({ id: -5, type: 'group' }), '-5')
console.log('inbound-marks: all assertions passed')
