/**
 * WhatsApp connector companion-message policy: one picture = one turn.
 *
 * PURE & DEPENDENCY-FREE on purpose (imports nothing), so it is unit-tested without a socket.
 * `server.ts` unwraps the envelope with Baileys' own normalizeMessageContent, then asks this module:
 *   - does the message hold any content of its own?          → hasNoContent()
 *   - is it a second-quality copy of another message?        → associationOf()
 *   - who carries the turn when two copies arrive?           → PictureCopies.carry()
 *   - which field names go in the log for an unknown kind?   → describeFields() (NAMES only, never values)
 */

type Fields = Record<string, unknown>

/** Fields that say nothing to the reader by themselves: context, group key distribution, and an album's
 *  header (its pictures arrive as messages of their own). `protocolMessage` is deliberately NOT here. */
const NO_CONTENT_FIELDS = new Set([
  'messageContextInfo',
  'senderKeyDistributionMessage',
  'fastRatchetKeySenderKeyDistributionMessage',
  'albumMessage',
])

/** WAProto MessageAssociation.AssociationType values that mean "the same media again, in another
 *  quality". Every other association (album item, motion photo, poll…) is content of its own. */
const COPY_TYPES = new Set([
  5, // HD_VIDEO_DUAL_UPLOAD
  10, // HD_IMAGE_DUAL_UPLOAD
  19, // HEVC_VIDEO_DUAL_UPLOAD
])

/** Names of the fields set on a decoded message. */
export function fieldNames(message: object | null | undefined): string[] {
  if (!message) return []
  return Object.keys(message).filter((k) => (message as Fields)[k] != null)
}

/** True when the UNWRAPPED content holds nothing to show. Pass the raw message when unwrapping gave
 *  nothing: an envelope with no inside then counts as content we cannot read, and still surfaces. */
export function hasNoContent(content: object): boolean {
  return fieldNames(content).every((k) => NO_CONTENT_FIELDS.has(k))
}

/** Field NAMES of the message as received, of its unwrapped content, and of a protocolMessage inside it
 *  (whose own fields are what tells its kind). Never a value. */
export function describeFields(raw: object, content: object): string {
  const list = (m: object): string => fieldNames(m).join(', ') || 'none'
  let out = `fields: ${list(raw)}`
  if (content !== raw) out += `; unwrapped: ${list(content)}`
  const protocol = (content as Fields).protocolMessage
  if (protocol && typeof protocol === 'object') out += `; protocolMessage: ${list(protocol)}`
  return out
}

export interface Association {
  parentId: string
  /** WAProto MessageAssociation.AssociationType. */
  type: number
  /** True when this message is the parent's media again in another quality. */
  isCopy: boolean
}

/** The message this one is tied to, or null. The association is looked for at every
 *  level from the received message down to the unwrapped content (it normally sits beside the envelope). */
export function associationOf(raw: object, content: object): Association | null {
  let level: Fields | undefined = raw as Fields
  for (let i = 0; level && i < 6; i++) {
    const ctx = level.messageContextInfo as
      | { messageAssociation?: { associationType?: number | null; parentMessageKey?: { id?: string | null } | null } | null }
      | null
      | undefined
    const association = ctx?.messageAssociation
    const type = association?.associationType ?? 0
    const parentId = association?.parentMessageKey?.id
    if (parentId) return { parentId, type, isCopy: COPY_TYPES.has(type) }
    if (level === content) return null
    level = Object.values(level)
      .map((v) => (v as { message?: unknown } | null | undefined)?.message)
      .find((inner) => !!inner && typeof inner === 'object') as Fields | undefined
  }
  return null
}

/** How long a copy that arrives BEFORE its parent, without a caption, waits for the parent's caption.
 *  A picture sent from a phone can arrive as two messages about a second apart. */
export const CAPTION_WAIT_MS = 3000
/** Bounded memory (pictures). In memory only: across a restart the safe side is a second turn, not a loss. */
export const MAX_PICTURES = 300

export type CarryResult =
  /** This copy made the turn. */
  | 'carried'
  /** The other copy already made the turn; drop this one. */
  | 'duplicate'
  /** As 'duplicate', but this copy holds a caption the turn went out without: the caption must still surface. */
  | 'duplicate-with-missed-caption'

interface Outcome {
  shown: boolean
  caption: string
}

export class PictureCopies {
  private claims = new Map<string, Promise<Outcome>>()
  private captions = new Map<string, string>()
  private waiters = new Map<string, Array<(caption: string) => void>>()

  constructor(private readonly captionWaitMs = CAPTION_WAIT_MS, private readonly max = MAX_PICTURES) {}

  /** The parent's caption is known ('' = it has none). Called for a whole batch before its messages are
   *  handled one by one, so a copy never waits for a parent that stands behind it in the same batch. */
  offerCaption(key: string, caption: string): void {
    this.captions.delete(key)
    this.captions.set(key, caption)
    this.trim(this.captions)
    for (const wake of this.waiters.get(key) ?? []) wake(caption)
    this.waiters.delete(key)
  }

  /**
   * Let the first copy of a picture carry the turn. `send` does the delivery and answers whether the media
   * was really shown; when it was not (download failed), the other copy may still carry it.
   */
  async carry(
    key: string,
    copy: { isCopy: boolean; caption: string },
    send: (caption: Promise<string>) => Promise<boolean>,
  ): Promise<CarryResult> {
    if (!copy.isCopy) this.offerCaption(key, copy.caption)
    for (let prior = this.claims.get(key); prior; prior = this.claims.get(key)) {
      const outcome = await prior
      if (outcome.shown) return copy.caption && !outcome.caption ? 'duplicate-with-missed-caption' : 'duplicate'
      if (this.claims.get(key) === prior) this.claims.delete(key)
    }
    // No await between the last look above and this set: two copies can never both claim.
    let settle!: (o: Outcome) => void
    this.claims.set(key, new Promise<Outcome>((r) => { settle = r }))
    this.trim(this.claims)
    let outcome: Outcome = { shown: false, caption: '' }
    try {
      const caption = copy.isCopy && !copy.caption ? this.parentCaption(key) : Promise.resolve(copy.caption)
      const shown = await send(caption)
      outcome = { shown, caption: await caption }
      return 'carried'
    } finally {
      settle(outcome)
    }
  }

  private parentCaption(key: string): Promise<string> {
    const known = this.captions.get(key)
    if (known !== undefined) return Promise.resolve(known)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(''), this.captionWaitMs)
      const wake = (caption: string): void => { clearTimeout(timer); resolve(caption) }
      this.waiters.set(key, [...(this.waiters.get(key) ?? []), wake])
      this.trim(this.waiters)
    })
  }

  private trim(map: Map<string, unknown>): void {
    if (map.size <= this.max) return
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}
