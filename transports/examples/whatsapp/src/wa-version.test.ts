/**
 * Focused logic test for the announced WhatsApp Web version (2026-12-01, the 405-at-sign-in fix).
 *
 * Pure assertion script (same pattern as watchdog.test.ts): no Baileys, no network — both fetches are
 * stubbed. Run with a tsx binary, e.g.:
 *   ../../../packages/core/node_modules/.bin/tsx src/wa-version.test.ts
 * Exits non-zero on the first failed assertion set.
 *
 * Proves: live WhatsApp Web first, Baileys repository second, hard-coded fallback last; bad shapes and
 * Baileys' "failed but returned the bundled version" results are rejected; a hung fetch is cut off by
 * the timeout; and server.ts wires the real helpers in this order on every startSocket.
 */
import {
  resolveWaVersion,
  describeWaVersion,
  isValidWaVersion,
  FALLBACK_WA_VERSION,
  type FetchedVersion,
  type VersionFetcher,
} from './wa-version.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

let failures = 0
function check(name: string, cond: boolean): void {
  if (cond) {
    console.log(`  ok  ${name}`)
  } else {
    failures++
    console.error(`FAIL  ${name}`)
  }
}
function eq(name: string, actual: unknown, expected: unknown): void {
  check(`${name} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`, JSON.stringify(actual) === JSON.stringify(expected))
}

const LIVE: [number, number, number] = [2, 3000, 1056616254]
const REPO: [number, number, number] = [2, 3000, 1043857760]
const BUNDLED: [number, number, number] = [2, 3000, 1035194821]

/** A stub that records whether it was called. */
function stub(result: FetchedVersion | (() => Promise<FetchedVersion>)): VersionFetcher & { calls: number } {
  const f = (async () => {
    f.calls++
    return typeof result === 'function' ? result() : result
  }) as unknown as VersionFetcher & { calls: number }
  f.calls = 0
  return f
}
const ok = (version: unknown): FetchedVersion => ({ version, isLatest: true })
// What both Baileys helpers return on a failed fetch: the bundled version, isLatest false, an error.
const failed = (msg: string): FetchedVersion => ({ version: BUNDLED, isLatest: false, error: { message: msg } })

async function main(): Promise<void> {
  // ── 1. Live first: when WhatsApp answers, the repo is never asked ───────────────────────────────
  {
    const live = stub(ok(LIVE)); const repo = stub(ok(REPO))
    const r = await resolveWaVersion({ fetchLive: live, fetchRepo: repo })
    eq('live ok → live version', r.version, LIVE)
    eq('live ok → source live', r.source, 'live WhatsApp Web')
    eq('live ok → repo not asked', repo.calls, 0)
    eq('live ok → nothing skipped', r.skipped, [])
    eq('log line names source and version', describeWaVersion(r), '[whatsapp] announcing WhatsApp Web version 2.3000.1056616254 (source: live WhatsApp Web)')
  }

  // ── 2. Live fails (Baileys-style error result) → repo ────────────────────────────────────────────
  {
    const live = stub(failed('Failed to fetch sw.js: Forbidden')); const repo = stub(ok(REPO))
    const r = await resolveWaVersion({ fetchLive: live, fetchRepo: repo })
    eq('live error → repo version (never the bundled one it carries)', r.version, REPO)
    eq('live error → source repo', r.source, 'Baileys repository')
    check('live error reason is logged', describeWaVersion(r).includes('live WhatsApp Web failed: Failed to fetch sw.js: Forbidden'))
  }

  // ── 3. Live "client revision not found" (isLatest:false, error) → repo ─────────────────────────
  {
    const r = await resolveWaVersion({
      fetchLive: stub(failed('Could not find client revision in the fetched content')),
      fetchRepo: stub(ok(REPO)),
    })
    eq('live parse miss → repo', r.source, 'Baileys repository')
  }

  // ── 4. Live throws (defensive: a helper that does throw) → repo ─────────────────────────────────
  {
    const r = await resolveWaVersion({
      fetchLive: stub(() => Promise.reject(new Error('boom'))),
      fetchRepo: stub(ok(REPO)),
    })
    eq('live throws → repo', r.version, REPO)
    check('throw reason logged', r.skipped[0]?.includes('threw: boom') === true)
  }

  // ── 5. Bad shapes from live are rejected → repo ─────────────────────────────────────────────────
  const badShapes: Array<[string, FetchedVersion]> = [
    ['two numbers', ok([2, 3000])],
    ['four numbers', ok([2, 3000, 1, 4])],
    ['string revision', ok([2, 3000, '1056616254'])],
    ['NaN revision', ok([2, 3000, NaN])],
    ['zero revision', ok([2, 3000, 0])],
    ['negative number', ok([2, -1, 1056616254])],
    ['fractional number', ok([2, 3000, 1.5])],
    ['not an array', ok('2.3000.1056616254')],
    ['missing version', { isLatest: true }],
    ['isLatest missing', { version: LIVE }],
    ['isLatest false, no error', { version: LIVE, isLatest: false }],
    ['valid version but error set', { version: LIVE, isLatest: true, error: 'x' }],
    ['null result', null as unknown as FetchedVersion],
  ]
  for (const [name, bad] of badShapes) {
    const r = await resolveWaVersion({ fetchLive: stub(bad), fetchRepo: stub(ok(REPO)) })
    eq(`live bad shape (${name}) → repo`, r.source, 'Baileys repository')
  }

  // ── 6. Both fail → hard-coded fallback, last ────────────────────────────────────────────────────
  {
    const r = await resolveWaVersion({ fetchLive: stub(failed('down')), fetchRepo: stub(failed('down too')) })
    eq('both fail → fallback version', r.version, FALLBACK_WA_VERSION)
    eq('both fail → source fallback', r.source, 'hard-coded fallback')
    eq('both reasons recorded', r.skipped.length, 2)
  }
  {
    const r = await resolveWaVersion({ fetchLive: stub(ok([2, 3000])), fetchRepo: stub(ok([2, 3000, 'x'])) })
    eq('both bad shapes → fallback', r.source, 'hard-coded fallback')
  }
  eq('fallback constant unchanged', FALLBACK_WA_VERSION, [2, 3000, 1033846690])

  // ── 7. Timeout: a hung fetch is cut off and the next source is used ─────────────────────────────
  {
    let aborted = false
    const hang: VersionFetcher = ({ signal }) =>
      new Promise<FetchedVersion>(() => { signal.addEventListener('abort', () => { aborted = true }) })
    const t0 = Date.now()
    const r = await resolveWaVersion({ fetchLive: hang, fetchRepo: stub(ok(REPO)), timeoutMs: 50 })
    const took = Date.now() - t0
    eq('hung live → repo', r.source, 'Baileys repository')
    check(`hung live cut off quickly (${took}ms < 1000ms)`, took < 1000)
    check('hung live fetch was aborted', aborted)
    check('timeout reason logged', r.skipped[0]?.includes('timed out after 50ms') === true)
  }
  {
    // A helper that IGNORES the signal (fetchLatestBaileysVersion does not pass it on) is still cut off.
    const ignore: VersionFetcher = () => new Promise<FetchedVersion>(() => {})
    const t0 = Date.now()
    const r = await resolveWaVersion({ fetchLive: ignore, fetchRepo: ignore, timeoutMs: 30 })
    eq('both hung (signal ignored) → fallback', r.source, 'hard-coded fallback')
    check(`both hung resolved within budget (${Date.now() - t0}ms < 1000ms)`, Date.now() - t0 < 1000)
  }

  // ── 8. Each call resolves afresh (no caching across reconnects) ─────────────────────────────────
  {
    let n = 0
    const changing: VersionFetcher = async () => ok([2, 3000, 1000 + ++n])
    const a = await resolveWaVersion({ fetchLive: changing, fetchRepo: stub(ok(REPO)) })
    const b = await resolveWaVersion({ fetchLive: changing, fetchRepo: stub(ok(REPO)) })
    eq('second call sees the newer live version', [a.version[2], b.version[2]], [1001, 1002])
  }

  // ── 9. isValidWaVersion ─────────────────────────────────────────────────────────────────────────
  eq('valid live version accepted', isValidWaVersion(LIVE), true)
  eq('undefined rejected', isValidWaVersion(undefined), false)

  // ── 10. server.ts wiring (source read): live helper first, repo second, on every startSocket ────
  {
    const src = readFileSync(fileURLToPath(new URL('./server.ts', import.meta.url)), 'utf8')
    const fn = src.slice(src.indexOf('async function getWaVersion'), src.indexOf('async function startSocket'))
    check('getWaVersion uses resolveWaVersion', fn.includes('resolveWaVersion('))
    check('fetchLive is fetchLatestWaWebVersion', /fetchLive:[^\n]*fetchLatestWaWebVersion/.test(fn))
    check('fetchRepo is fetchLatestBaileysVersion', /fetchRepo:[^\n]*fetchLatestBaileysVersion/.test(fn))
    check('getWaVersion logs the chosen version', fn.includes('describeWaVersion('))
    const start = src.slice(src.indexOf('async function startSocket'), src.indexOf('const s = makeWASocket('))
    check('startSocket resolves the version on every (re)connect', start.includes('await getWaVersion()'))
    check('browser identity unchanged', src.includes("browser: Browsers.ubuntu('Chrome')"))
  }

  if (failures) {
    console.error(`\n${failures} assertion(s) failed`)
    process.exit(1)
  }
  console.log('\nwa-version: all assertions passed')
}

void main()
