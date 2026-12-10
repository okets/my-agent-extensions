/**
 * Logic test for inbound-marks.ts (contract 0.3 forward + voice marks). Run:
 *   ../../../packages/core/node_modules/.bin/tsx src/inbound-marks.test.ts
 * Exits non-zero on the first failed assertion.
 */
import assert from 'node:assert/strict'
import { isForwardedFrame, forwardSnapshots, isVoiceMessageFlag } from './inbound-marks.js'

assert.equal(isForwardedFrame({}), false)
assert.equal(isForwardedFrame({ message_reference: null }), false)
assert.equal(isForwardedFrame({ message_reference: { type: 0 } }), false) // a reply is not a forward
assert.equal(isForwardedFrame({ message_reference: {} }), false) // no type = default
assert.equal(isForwardedFrame({ message_reference: { type: 1 } }), true)

// Snapshots count only when the frame is marked a forward.
const snap = [{ message: { content: 'original words', attachments: [{}], flags: 8192 } }]
assert.deepEqual(forwardSnapshots({ message_snapshots: snap }), [])
assert.deepEqual(forwardSnapshots({ message_reference: { type: 0 }, message_snapshots: snap }), [])
assert.equal(forwardSnapshots({ message_reference: { type: 1 }, message_snapshots: snap })[0]?.content, 'original words')
assert.deepEqual(forwardSnapshots({ message_reference: { type: 1 } }), [])
assert.deepEqual(forwardSnapshots({ message_reference: { type: 1 }, message_snapshots: [{}] }), [])

assert.equal(isVoiceMessageFlag(undefined), false)
assert.equal(isVoiceMessageFlag(0), false)
assert.equal(isVoiceMessageFlag(1 << 12), false)
assert.equal(isVoiceMessageFlag(1 << 13), true)
assert.equal(isVoiceMessageFlag((1 << 13) | 4), true)
console.log('inbound-marks: all assertions passed')
