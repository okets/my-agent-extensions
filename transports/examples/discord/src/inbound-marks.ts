/**
 * Pure helpers for the chat-contract 0.3 marks on a Discord MESSAGE_CREATE frame: the forward mark
 * and the voice-message mark. Dependency-free so the logic test runs under plain tsx.
 *
 * Only what Discord itself says counts. A forward is a message whose `message_reference.type` is 1
 * (FORWARD; 0 is DEFAULT, a reply). The forwarded content does NOT sit in the top-level `content`:
 * it arrives in `message_snapshots[].message` (a partial message: content, attachments, flags, ...).
 * A voice recording is a message with the IS_VOICE_MESSAGE flag (1 << 13) in `flags`.
 */

export const MESSAGE_REFERENCE_TYPE_FORWARD = 1
export const IS_VOICE_MESSAGE_FLAG = 1 << 13

export interface SnapshotMessage {
  content?: string
  attachments?: unknown[]
  flags?: number
}

export interface MarkableFrame {
  message_reference?: { type?: number } | null
  message_snapshots?: Array<{ message?: SnapshotMessage }> | null
}

/** True only when Discord marks the message a forward (`message_reference.type === 1`). */
export function isForwardedFrame(frame: MarkableFrame): boolean {
  return frame.message_reference?.type === MESSAGE_REFERENCE_TYPE_FORWARD
}

/** The forwarded messages' own parts (empty unless the frame is a forward). */
export function forwardSnapshots(frame: MarkableFrame): SnapshotMessage[] {
  if (!isForwardedFrame(frame) || !Array.isArray(frame.message_snapshots)) return []
  return frame.message_snapshots.map((s) => s?.message).filter((m): m is SnapshotMessage => !!m && typeof m === 'object')
}

/** True when `flags` carries Discord's own voice-message flag. */
export function isVoiceMessageFlag(flags: unknown): boolean {
  return typeof flags === 'number' && (flags & IS_VOICE_MESSAGE_FLAG) !== 0
}
