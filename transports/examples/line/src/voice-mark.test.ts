/** Run: npx tsx --test src/voice-mark.test.ts */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isVoiceMessageType } from './voice-mark.js'

test('type audio is a voice message (ptt)', () => assert.equal(isVoiceMessageType('audio'), true))
for (const t of ['file', 'image', 'video', 'text', 'sticker', 'location', undefined]) {
  test(`type ${t} is not a voice message`, () => assert.equal(isVoiceMessageType(t), false))
}
