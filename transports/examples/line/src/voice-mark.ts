/**
 * Contract 0.3 voice mark for a LINE inbound message. LINE's own message type is the mark: type
 * "audio" is what the LINE app's microphone sends; an attached file arrives as type "file".
 * Dependency-free so the logic test runs under plain tsx.
 */
export function isVoiceMessageType(type: string | undefined): boolean {
  return type === 'audio'
}
