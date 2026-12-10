/**
 * Logic test for inbound-marks.ts (contract 0.3 forward mark). Run:
 *   ../../../packages/core/node_modules/.bin/tsx src/inbound-marks.test.ts
 * Exits non-zero on the first failed assertion.
 */
import assert from 'node:assert/strict'
import { isForwardedWaMessage } from './inbound-marks.js'

assert.equal(isForwardedWaMessage(undefined), false)
assert.equal(isForwardedWaMessage({ conversation: 'hi' }), false)
assert.equal(isForwardedWaMessage({ extendedTextMessage: { text: 'hi', contextInfo: {} } }), false)
assert.equal(isForwardedWaMessage({ extendedTextMessage: { text: 'hi', contextInfo: { isForwarded: false } } }), false)
assert.equal(isForwardedWaMessage({ extendedTextMessage: { text: 'hi', contextInfo: { isForwarded: null } } }), false)
// forwardingScore alone is not the service's mark; only isForwarded counts.
assert.equal(isForwardedWaMessage({ extendedTextMessage: { text: 'hi', contextInfo: { forwardingScore: 3 } } }), false)
assert.equal(isForwardedWaMessage({ extendedTextMessage: { text: 'hi', contextInfo: { isForwarded: true } } }), true)
assert.equal(isForwardedWaMessage({ imageMessage: { caption: 'x', contextInfo: { isForwarded: true } } }), true)
assert.equal(isForwardedWaMessage({ audioMessage: { ptt: true, contextInfo: { isForwarded: true } } }), true)
assert.equal(isForwardedWaMessage({ documentWithCaptionMessage: { message: { documentMessage: { contextInfo: { isForwarded: true } } } } }), true)
// messageContextInfo is a different field and never counts.
assert.equal(isForwardedWaMessage({ conversation: 'hi', messageContextInfo: { contextInfo: { isForwarded: true } } }), false)
console.log('inbound-marks: all assertions passed')
