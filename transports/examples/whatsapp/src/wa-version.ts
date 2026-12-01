/**
 * Which WhatsApp Web client version the connector announces at sign-in (2026-12-01).
 *
 * WhatsApp closes a sign-in with 405 when the announced client version is too old. Baileys' own
 * repository file lags behind what WhatsApp actually serves, so the order is:
 *   1. live     — WhatsApp's own web client (`fetchLatestWaWebVersion`, reads web.whatsapp.com/sw.js)
 *   2. repo     — the Baileys repository version file (`fetchLatestBaileysVersion`)
 *   3. fallback — the hard-coded FALLBACK_WA_VERSION below
 *
 * Both Baileys helpers NEVER throw on a failed fetch: they return Baileys' bundled version with
 * `isLatest: false` and an `error` field. A result only counts when `isLatest === true`, there is no
 * `error`, and the version is three non-negative integers with a positive revision — otherwise the
 * next source is tried. Each fetch has its own timeout (a slow fetch cannot stall a reconnect).
 *
 * Dependency-free (no Baileys import) so it is unit-tested with stubbed fetches; server.ts passes the
 * real Baileys helpers in. Called on EVERY startSocket (first connect and every reconnect), so a
 * version that goes stale while the connector runs is refreshed on the next attempt.
 */

export type WaVersion = [number, number, number]
export type WaVersionSource = 'live WhatsApp Web' | 'Baileys repository' | 'hard-coded fallback'

/** Shape both Baileys helpers resolve to (fetchLatestWaWebVersion / fetchLatestBaileysVersion). */
export interface FetchedVersion {
  version?: unknown
  isLatest?: unknown
  error?: unknown
}

/** A fetcher receives an AbortSignal; helpers that ignore it are still cut off by the race timer. */
export type VersionFetcher = (opts: { signal: AbortSignal }) => Promise<FetchedVersion>

export const FALLBACK_WA_VERSION: WaVersion = [2, 3000, 1033846690]
export const VERSION_FETCH_TIMEOUT_MS = 5_000

export interface ResolvedWaVersion {
  version: WaVersion
  source: WaVersionSource
  /** Why earlier sources were skipped (empty when the live version was used). */
  skipped: string[]
}

/** A valid announced version: exactly three non-negative safe integers, revision > 0. */
export function isValidWaVersion(v: unknown): v is WaVersion {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) &&
    (v[2] as number) > 0
  )
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message)
  return String(e)
}

async function tryFetch(
  name: string,
  fetcher: VersionFetcher,
  timeoutMs: number,
): Promise<{ ok: true; version: WaVersion } | { ok: false; why: string }> {
  const ac = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      ac.abort()
      resolve('timeout')
    }, timeoutMs)
  })
  try {
    const r = await Promise.race([fetcher({ signal: ac.signal }), timeout])
    if (r === 'timeout') return { ok: false, why: `${name} timed out after ${timeoutMs}ms` }
    if (!r || typeof r !== 'object') return { ok: false, why: `${name} returned nothing` }
    if (r.error !== undefined && r.error !== null) return { ok: false, why: `${name} failed: ${describeError(r.error)}` }
    if (r.isLatest !== true) return { ok: false, why: `${name} not confirmed latest` }
    if (!isValidWaVersion(r.version)) return { ok: false, why: `${name} returned a bad version ${JSON.stringify(r.version)}` }
    return { ok: true, version: [r.version[0], r.version[1], r.version[2]] }
  } catch (e) {
    return { ok: false, why: `${name} threw: ${describeError(e)}` }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function resolveWaVersion(deps: {
  fetchLive: VersionFetcher
  fetchRepo: VersionFetcher
  fallback?: WaVersion
  timeoutMs?: number
}): Promise<ResolvedWaVersion> {
  const timeoutMs = deps.timeoutMs ?? VERSION_FETCH_TIMEOUT_MS
  const skipped: string[] = []

  const live = await tryFetch('live WhatsApp Web', deps.fetchLive, timeoutMs)
  if (live.ok) return { version: live.version, source: 'live WhatsApp Web', skipped }
  skipped.push(live.why)

  const repo = await tryFetch('Baileys repository', deps.fetchRepo, timeoutMs)
  if (repo.ok) return { version: repo.version, source: 'Baileys repository', skipped }
  skipped.push(repo.why)

  const fallback = deps.fallback ?? FALLBACK_WA_VERSION
  return { version: [fallback[0], fallback[1], fallback[2]], source: 'hard-coded fallback', skipped }
}

/** The one plain log line: which source, which version, and why earlier sources were skipped. */
export function describeWaVersion(r: ResolvedWaVersion): string {
  const base = `[whatsapp] announcing WhatsApp Web version ${r.version.join('.')} (source: ${r.source})`
  return r.skipped.length ? `${base} — skipped: ${r.skipped.join('; ')}` : base
}
