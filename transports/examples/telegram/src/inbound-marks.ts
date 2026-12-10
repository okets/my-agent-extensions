/**
 * Pure helpers for the chat-contract 0.3 marks on a Telegram inbound message: the forward mark and
 * the group mark. Dependency-free (no MCP import) so the logic test runs under plain tsx.
 *
 * Only what Telegram itself says counts, never a guess from the text.
 */

/** The Bot API `MessageOrigin` of a forwarded message (Bot API 7.0+, field `forward_origin`). */
export interface TelegramForwardOrigin {
  type: 'user' | 'hidden_user' | 'chat' | 'channel' | string
  /** type 'user': the original sender. */
  sender_user?: { id: number }
}

export interface MarkableMessage {
  from?: { id: number }
  chat: { id: number; type: string }
  forward_origin?: TelegramForwardOrigin
}

/**
 * True only when Telegram marks the message as a forward AND it is not a forward of the sender's
 * own words (origin type 'user' whose sender_user is the person who forwarded it: a forward of his
 * own words is not marked). hidden_user / chat / channel origins are always marked: the original
 * author is someone else (or hidden), so the text is not the sender's own sentence.
 */
export function isForwardedMessage(msg: MarkableMessage): boolean {
  const origin = msg.forward_origin
  if (!origin || typeof origin.type !== 'string') return false
  if (origin.type === 'user' && origin.sender_user && msg.from && origin.sender_user.id === msg.from.id) return false
  return true
}

/** The group mark: the chat id for a group or supergroup (or channel) chat, undefined for a private chat. */
export function groupIdOf(chat: { id: number; type: string }): string | undefined {
  return chat.type === 'private' ? undefined : String(chat.id)
}
