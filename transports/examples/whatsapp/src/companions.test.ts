/**
 * Companion-message tests: one picture = one turn, envelopes unwrapped, unknown kinds named in the log.
 *   node_modules/.bin/tsx src/companions.test.ts      (esbuild comes with tsx)
 * Exits non-zero on a failed check. No network, no WhatsApp.
 *
 * server.ts opens the MCP server when imported, so the REAL intake code (handleUpsert … extractEditedText)
 * is cut from its source and run here with the outside world stubbed. The library's own proto and
 * normalizeMessageContent are used, and every message goes through a real encode/decode round trip.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { jidNormalizedUser, normalizeMessageContent, proto } from '@whiskeysockets/baileys'
import { isForwardedWaMessage } from './inbound-marks.js'
import { PictureCopies, associationOf, describeFields, fieldNames, hasNoContent } from './companions.js'

let failures = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) console.log(`  ok  ${name}`)
  else { failures++; console.log(`  FAIL ${name} ${JSON.stringify(detail)}`) }
}

// ── The real intake code, with stubs ────────────────────────────────────────────────────────
const source = readFileSync(fileURLToPath(new URL('./server.ts', import.meta.url)), 'utf8')
const start = source.indexOf('const pictureCopies = new PictureCopies()')
const end = source.indexOf('/** Handle `messages.update`')
if (start < 0 || end < start) throw new Error('intake code not found in server.ts')
const intake = transformSync(source.slice(start, end), { loader: 'ts' }).code

type Turn = { from: string; content: string; media?: unknown[]; kind?: string; providerMessageId?: string; groupId?: string; forwarded?: true; targetMessageId?: string }
type Msg = { key: { id: string; remoteJid: string; fromMe: boolean; participant?: string }; message: proto.IMessage | null; messageTimestamp: number }

const allLogs: string[] = []
const SMALL_WAIT_MS = 150

function connector(opts: { download?: (msg: Msg) => Promise<boolean> } = {}) {
  const turns: Turn[] = []
  const logs: string[] = []
  const read: string[] = []
  const remembered = new Map<string, unknown>()
  const handled: string[] = []
  const texts = new Map<string, string>()
  const env: Record<string, unknown> = {
    PictureCopies: class extends PictureCopies { constructor() { super(SMALL_WAIT_MS) } },
    associationOf, describeFields, hasNoContent, normalizeMessageContent, jidNormalizedUser, proto,
    inboundCatchup: { select: (u: { messages: Msg[] }) => ({ deliver: u.messages, catchup: null }), markHandled: (m: Msg) => { handled.push(m.key.id) } },
    inboundQueue: { noteReceived: () => {} },
    persistCursorState: () => {},
    rememberMessage: (id: string, m: unknown) => { remembered.set(id, m) },
    rememberInboundKey: () => {},
    rememberMessageText: (id: string, t: string) => { texts.set(id, t) },
    reactionSnippet: (id: string) => texts.get(id) ?? null,
    isForwardedWaMessage,
    degradeContent: (kind: string, caption: string) => (caption ? `${caption}\n[${kind}]` : `[${kind}]`),
    downloadToHandle: async (msg: Msg, o: { kind: string }) => ((await (opts.download ?? (async () => true))(msg)) ? { id: `h-${msg.key.id}`, kind: o.kind } : null),
    enqueue: (t: Turn) => { turns.push(t) },
    sock: { readMessages: async (keys: Array<{ id: string }>) => { for (const k of keys) read.push(k.id) } },
    seenSet: new Set<string>(),
    console: { ...console, warn: (line: string) => { logs.push(line); allLogs.push(line) } },
  }
  const handleUpsert = new Function(...Object.keys(env), `let seen = [];\n${intake}\nreturn handleUpsert`)(...Object.values(env)) as (u: unknown) => Promise<void>
  return { turns, logs, read, remembered, handled, push: (...messages: Msg[]) => handleUpsert({ type: 'notify', messages }) }
}

// ── Messages ────────────────────────────────────────────────────────────────────────────────
const SENDER = '000000000000001@lid'
const SECRET = 'SECRETWORDS' // stands in every caption, text, url and key below; must never reach a log line
const roundTrip = (m: object): proto.IMessage => proto.Message.decode(proto.Message.encode(proto.Message.fromObject(m)).finish())
const msg = (id: string, m: object, key: object = {}): Msg => ({ key: { id, remoteJid: SENDER, fromMe: false, ...key }, message: roundTrip(m), messageTimestamp: 1700000000 })
const image = (caption = ''): object => ({ url: `https://${SECRET}/x`, mimetype: 'image/jpeg', mediaKey: Buffer.from(SECRET), ...(caption ? { caption } : {}) })
const CAPTION = `look ${SECRET}`
const parent = (id = 'P', caption = CAPTION): Msg => msg(id, { imageMessage: image(caption), messageContextInfo: { messageSecret: Buffer.from(SECRET) } })
const tied = (id: string, parentId: string, type: number, inner: object, key: object = {}): Msg =>
  msg(id, { messageContextInfo: { messageAssociation: { associationType: type, parentMessageKey: { id: parentId, remoteJid: SENDER } } }, associatedChildMessage: { message: inner } }, key)
const HD = proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD
const child = (id = 'C', parentId = 'P', caption = ''): Msg => tied(id, parentId, HD, { imageMessage: image(caption) })
const later = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const onePicture = (t: Turn[], caption = CAPTION): boolean => t.length === 1 && t[0].content === caption && t[0].media?.length === 1

// ── 1. Envelopes ────────────────────────────────────────────────────────────────────────────
for (const envelope of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'associatedChildMessage', 'groupStatusMessage', 'groupStatusMessageV2']) {
  const c = connector()
  await c.push(msg('E', { [envelope]: { message: { imageMessage: image(CAPTION) } } }))
  check(`image with caption inside ${envelope} → image with its caption`, onePicture(c.turns), c.turns)
}
{
  const c = connector()
  await c.push(msg('T', { ephemeralMessage: { message: { extendedTextMessage: { text: 'hello' } } } }))
  await c.push(msg('R', { ephemeralMessage: { message: { reactionMessage: { key: { id: 'T' }, text: '👍' } } } }))
  await c.push(msg('D', { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a.pdf', caption: 'doc' } } } }))
  check('enveloped text, reaction and captioned document keep their kinds', c.turns.length === 3 && c.turns[0].content === 'hello' && c.turns[1].kind === 'reaction' && c.turns[1].targetMessageId === 'T' && c.turns[2].content === 'doc' && c.turns[2].media?.length === 1, c.turns)
}
{
  const c = connector()
  const m = msg('F', { ephemeralMessage: { message: { imageMessage: { ...image(CAPTION), contextInfo: { isForwarded: true } } } } })
  await c.push(m)
  check('forward mark read inside an envelope', c.turns[0]?.forwarded === true)
  check('the remembered message (used for edits) is the one received, envelope included', c.remembered.get('F') === m.message)
}

// ── 2. Two copies, one turn ─────────────────────────────────────────────────────────────────
{
  const c = connector()
  await c.push(parent()); await c.push(child())
  check('parent then higher-quality child → one turn, picture and caption', onePicture(c.turns), c.turns)
  check('the dropped copy is one log line naming both ids and the kind', c.logs.length === 1 && /message C: second copy of P.*HD_IMAGE_DUAL_UPLOAD/.test(c.logs[0]), c.logs)
  check('both copies are marked read and handled', c.read.join() === 'P,C' && c.handled.join() === 'P,C', [c.read, c.handled])
}
{
  const c = connector()
  const first = c.push(child()); await later(30); await c.push(parent()); await first
  check('child then parent → one turn, with the caption only the parent has', onePicture(c.turns), c.turns)
  check('… carried by the child, parent dropped in one line', c.turns[0]?.providerMessageId === 'C' && c.logs.filter((l) => /message P: second copy/.test(l)).length === 1, c.logs)
}
{
  const c = connector()
  await c.push(child(), parent())
  check('child then parent in one batch → one turn with the caption', onePicture(c.turns), c.turns)
}
{
  const c = connector({ download: async () => { await later(40); return true } })
  await Promise.all([c.push(parent()), c.push(child())])
  check('child arriving while the parent still downloads → one turn', onePicture(c.turns), c.turns)
}
{
  const c = connector()
  const first = c.push(child()); await later(20); await c.push(parent('P', '')); await first
  check('no caption on either copy → one turn, no caption', onePicture(c.turns, ''), c.turns)
}
{
  const c = connector()
  await c.push(child())
  check('child whose parent never comes → still delivered', onePicture(c.turns, ''), c.turns)
  await c.push(parent())
  check('parent later than the wait: its caption still surfaces, the picture does not repeat', c.turns.length === 2 && c.turns[1].content === CAPTION && !c.turns[1].media, c.turns)
}
{
  const c = connector({ download: async (m) => m.key.id !== 'P' })
  await c.push(parent()); await c.push(child())
  check('first copy could not be downloaded → the second still brings the picture', c.turns.length === 2 && c.turns[1].media?.length === 1, c.turns)
}
{
  const c = connector()
  await c.push(msg('P', { videoMessage: { caption: CAPTION } }))
  await c.push(tied('C', 'P', proto.MessageAssociation.AssociationType.HD_VIDEO_DUAL_UPLOAD, { videoMessage: {} }))
  check('two copies of a video → one turn', c.turns.length === 1 && c.turns[0].content.startsWith(CAPTION), c.turns)
}

// ── 3. Different pictures are never merged ──────────────────────────────────────────────────
{
  const c = connector()
  const ALBUM = proto.MessageAssociation.AssociationType.MEDIA_ALBUM
  const item = (id: string): Msg => msg(id, { imageMessage: image(id), messageContextInfo: { messageAssociation: { associationType: ALBUM, parentMessageKey: { id: 'A' } } } })
  await c.push(msg('A', { albumMessage: { expectedImageCount: 2 } }), item('A1'), item('A2'))
  check('album: header makes no turn, each picture makes one', c.turns.length === 2 && c.turns.every((t) => t.media?.length === 1), c.turns)
}
{
  const c = connector()
  const G = '000000000000000000@g.us'
  await c.push(msg('P', { imageMessage: image('theirs') }, { remoteJid: G, participant: '1@lid' }))
  await c.push(tied('C', 'P', HD, { imageMessage: image('other') }, { remoteJid: G, participant: '2@lid' }))
  check('a copy claiming another member\'s picture as parent is not dropped', c.turns.length === 2 && c.turns.every((t) => t.groupId === G), c.turns)
}

// ── 4. No content → no turn ─────────────────────────────────────────────────────────────────
for (const [name, m] of Object.entries({
  'album header': { albumMessage: { expectedImageCount: 1 }, messageContextInfo: { deviceListMetadataVersion: 2 } },
  'context only': { messageContextInfo: { deviceListMetadataVersion: 2 } },
  'key distribution only': { senderKeyDistributionMessage: { groupId: SECRET } },
  'empty message': {},
  'envelope around context only': { associatedChildMessage: { message: { messageContextInfo: { deviceListMetadataVersion: 2 } } } },
})) {
  const c = connector()
  await c.push(msg('N', m))
  check(`${name} → no turn, one log line, marked read`, c.turns.length === 0 && c.logs.length === 1 && c.logs[0].includes('no turn for message N') && c.read.join() === 'N', [c.turns, c.logs])
}

// ── 5. Unknown kinds still surface, and are named ───────────────────────────────────────────
{
  const c = connector()
  await c.push(msg('U', { locationMessage: { name: SECRET, degreesLatitude: 12.34 }, messageContextInfo: { deviceListMetadataVersion: 2 } }))
  check('unknown kind surfaces as before', c.turns.length === 1 && c.turns[0].content === '[unsupported message]', c.turns)
  check('its field names are logged once', c.logs.length === 1 && c.logs[0].includes('locationMessage') && c.logs[0].includes('messageContextInfo'), c.logs)
}
{
  const c = connector()
  await c.push(msg('U', { ephemeralMessage: { message: { contactMessage: { displayName: SECRET } } } }))
  check('unknown kind in an envelope: both levels named', c.turns.length === 1 && /ephemeralMessage; unwrapped: contactMessage/.test(c.logs[0] ?? ''), c.logs)
}
{
  const c = connector()
  await c.push(msg('U', { viewOnceMessage: {} }))
  check('envelope with nothing inside is not silently dropped', c.turns.length === 1 && c.turns[0].content === '[unsupported message]' && c.logs[0].includes('viewOnceMessage'), [c.turns, c.logs])
}
{
  const c = connector()
  await c.push(msg('U', { protocolMessage: { type: 20, mediaNotifyMessage: { expressPathUrl: SECRET } } }))
  check('protocol message other than an edit surfaces as before, its own fields named', c.turns.length === 1 && /protocolMessage: .*mediaNotifyMessage/.test(c.logs[0] ?? ''), c.logs)
}

// ── 6. Unchanged paths ──────────────────────────────────────────────────────────────────────
{
  const c = connector()
  await c.push(msg('X', { conversation: 'first' }))
  const edit = { protocolMessage: { type: 14, key: { id: 'X' }, editedMessage: { conversation: 'second' } } }
  await c.push(msg('Y', edit)); await c.push(msg('Z', { editedMessage: { message: edit } }))
  check('edit delivered once, bare and enveloped', c.turns.length === 2 && c.turns[1].kind === 'edit' && c.turns[1].content === 'second' && c.turns[1].targetMessageId === 'X', c.turns)
  await c.push(msg('M', { conversation: 'mine' }, { fromMe: true }))
  check('own messages skipped', c.turns.length === 2)
}
check('fieldNames ignores unset fields', fieldNames({ a: null, b: undefined, c: 0 }).join() === 'c')
check('no content, caption, number or key in any log line', allLogs.length > 0 && !allLogs.some((l) => l.includes(SECRET) || l.includes('000000000000001') || l.includes(Buffer.from(SECRET).toString('base64')) || l.includes('12.34')), allLogs)

if (failures > 0) { console.log(`${failures} failure(s)`); process.exit(1) }
console.log('all companion checks passed')
