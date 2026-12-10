/**
 * Pure helper for the chat-contract 0.3 forward mark on a WhatsApp inbound message.
 * Dependency-free (no Baileys / MCP import) so the logic test runs under plain tsx.
 *
 * Only what WhatsApp itself says counts: `contextInfo.isForwarded` on the message-type object that
 * carries the content (verified in the installed Baileys typings, WAProto `IContextInfo.isForwarded`,
 * a `boolean|null`). Never guessed from the text.
 */

type Loose = Record<string, unknown> | null | undefined

/** True when any message-type object in `message` carries `contextInfo.isForwarded === true`.
 *  Looks one wrapper deep (documentWithCaptionMessage, ephemeralMessage, viewOnceMessage, … hold an inner `message`). */
export function isForwardedWaMessage(message: Loose, depth = 0): boolean {
  if (!message || typeof message !== 'object') return false
  for (const [key, value] of Object.entries(message)) {
    if (key === 'messageContextInfo' || !value || typeof value !== 'object') continue
    const v = value as Record<string, unknown>
    const ctx = v.contextInfo as { isForwarded?: boolean | null } | null | undefined
    if (ctx && ctx.isForwarded === true) return true
    if (depth < 2 && v.message && typeof v.message === 'object' && isForwardedWaMessage(v.message as Loose, depth + 1)) return true
  }
  return false
}
