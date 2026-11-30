/**
 * inbound-check.ts — the LINE connector's REAL inbound check (2026-11-21).
 *
 * Why: a webhook connector's process can run perfectly while LINE cannot deliver a single message to
 * it (seen live after a machine move). "Process up" is not "LINE can reach me". This module asks LINE
 * itself, with the connector's own channel access token:
 *   1. GET  /v2/bot/channel/webhook/endpoint → { endpoint, active } — the address LINE holds;
 *   2. POST /v2/bot/channel/webhook/test     → { success, timestamp, statusCode, reason, detail } —
 *      LINE's own "test webhook endpoint" call against that address.
 * Read-only toward LINE: it never changes the stored webhook address and never sends a message.
 *
 * The verdict maps onto the framework's `transport/health` contract (wire-protocol.ts HealthToolOutput,
 * docs/sprints/inbound-unreachable/DESIGN.md), using only documented reasons:
 *   - reachable          → { upstreamConnected: true }                                   (green)
 *   - unreachable        → { upstreamConnected: false, reason: 'inbound_unreachable', detail }
 *                          (amber with the plain cause; never recycled; the framework's pager tells
 *                          the owner once per incident and clears on recovery)
 *   - could not check    → token rejected (401): reason 'credential' (a human must re-enter the token;
 *                          the framework holds restart — no loop). LINE's API unreachable / refusing:
 *                          reason 'transient' (the framework defers any recycle and keeps re-probing;
 *                          the connector re-tries the check itself on a shorter wait). Never healthy,
 *                          never "LINE cannot reach me".
 *
 * SELF-CONTAINED: Node built-ins + global fetch only. No framework import. Never logs the token.
 */

export const CHECK_INTERVAL_MS = 60 * 60 * 1000 // once an hour after the start check
export const RETRY_AFTER_UNCHECKED_MS = 10 * 60 * 1000 // a check that could not run is re-tried sooner
export const REQUEST_TIMEOUT_MS = 20_000 // LINE's test call itself waits on our door; give it room

export interface LineEndpointInfo {
  endpoint: string
  active: boolean
}

/** LINE's answer to "test webhook endpoint", as LINE gave it. */
export interface LineTestResult {
  success: boolean
  timestamp?: string
  statusCode?: number
  reason?: string
  detail?: string
}

export type InboundState = 'healthy' | 'error' | 'unchecked'

export interface InboundCheckResult {
  state: InboundState
  /** Plain words for the owner (empty for healthy). */
  detail: string
  /** For 'unchecked' only: why the check could not run. 'door' = the public door was not answering yet
   *  (the agent's own web service behind it not up) — never LINE's fault. */
  uncheckedCause?: 'credential' | 'api' | 'door'
  checkedAt: string
  endpoint?: LineEndpointInfo
  expectedEndpoint?: string
  endpointMatches?: boolean
  test?: LineTestResult
  /** Machine detail for the connector's own log (HTTP status / error name) — never a secret. */
  diagnostic?: string
}

export interface RunCheckOptions {
  apiBase: string
  token: string
  /** `${WEBHOOK_PUBLIC_BASE}/line` — the address LINE should hold. Undefined → address not compared. */
  expectedEndpoint?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => Date
}

/** LINE's `reason` codes → plain words. Unknown codes are passed through in lower case. */
const REASON_WORDS: Record<string, string> = {
  COULD_NOT_CONNECTION: 'could not connect',
  COULD_NOT_CONNECT: 'could not connect',
  REQUEST_TIMEOUT: 'the request timed out',
  ERROR_STATUS_CODE: 'my address answered with an error',
  UNCLASSIFIED: 'an unknown error',
}

export function plainLineReason(t: LineTestResult): string {
  const code = (t.reason ?? '').trim()
  let words = REASON_WORDS[code] ?? (code ? code.toLowerCase().replace(/_/g, ' ') : 'no reason given')
  if (code === 'ERROR_STATUS_CODE' && typeof t.statusCode === 'number' && t.statusCode > 0) {
    words = `my address answered with status ${t.statusCode}`
  }
  return words
}

/** The door's own "nothing behind me" statuses (Tailscale Funnel answers 502 when 127.0.0.1:4321 is down). */
const DOOR_NOT_READY_STATUSES = new Set([502, 503, 504])

/** True when LINE's test answer is the DOOR saying it has nothing behind it — not LINE failing to connect. */
export function isDoorNotReady(t: LineTestResult): boolean {
  return (
    !t.success &&
    (t.reason ?? '').trim() === 'ERROR_STATUS_CODE' &&
    typeof t.statusCode === 'number' &&
    DOOR_NOT_READY_STATUSES.has(t.statusCode)
  )
}

export const DOOR_5XX_DETAIL =
  'Could not check whether LINE can reach me: the public door was not answering yet (nothing behind it); will try again soon'
export const DOOR_WAIT_GAVE_UP_DETAIL =
  'Could not check whether LINE can reach me: the public door was not answering yet; will try again soon'

function normUrl(u: string): string {
  return u.trim().replace(/\/+$/, '').toLowerCase()
}

/** Exported for test-knock.ts (2026-11-21, contract 0.2): one HTTP client toward LINE, not two. */
export class CheckHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

export async function callLine(
  opts: RunCheckOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<unknown> {
  const f = opts.fetchImpl ?? fetch
  const res = await f(`${opts.apiBase.replace(/\/+$/, '')}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${opts.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) {
    try { await res.text() } catch { /* drain only */ }
    throw new CheckHttpError(res.status)
  }
  return res.json()
}

function uncheckedFrom(err: unknown, checkedAt: string, step: string): InboundCheckResult {
  if (err instanceof CheckHttpError) {
    if (err.status === 401) {
      return {
        state: 'unchecked',
        uncheckedCause: 'credential',
        detail: 'Could not check whether LINE can reach me: LINE rejected my access token',
        checkedAt,
        diagnostic: `${step}: HTTP 401`,
      }
    }
    return {
      state: 'unchecked',
      uncheckedCause: 'api',
      detail:
        err.status >= 500 || err.status === 429
          ? `Could not check whether LINE can reach me: LINE's servers were not available (error ${err.status})`
          : `Could not check whether LINE can reach me: LINE refused the check (error ${err.status})`,
      checkedAt,
      diagnostic: `${step}: HTTP ${err.status}`,
    }
  }
  const name = err instanceof Error ? err.name : 'Error'
  const timedOut = name === 'TimeoutError' || name === 'AbortError'
  return {
    state: 'unchecked',
    uncheckedCause: 'api',
    detail: timedOut
      ? "Could not check whether LINE can reach me: LINE's servers did not answer in time"
      : "Could not check whether LINE can reach me: LINE's servers could not be reached",
    checkedAt,
    diagnostic: `${step}: ${name}${err instanceof Error && err.message ? ` (${err.message.slice(0, 120)})` : ''}`,
  }
}

/** Run the two LINE calls and reach a verdict. Never throws. */
export async function runInboundCheck(opts: RunCheckOptions): Promise<InboundCheckResult> {
  const checkedAt = (opts.now ?? (() => new Date()))().toISOString()
  try {
    let endpoint: LineEndpointInfo
    try {
      const raw = (await callLine(opts, 'GET', '/v2/bot/channel/webhook/endpoint')) as Partial<LineEndpointInfo>
      endpoint = { endpoint: typeof raw?.endpoint === 'string' ? raw.endpoint : '', active: raw?.active === true }
    } catch (err) {
      return uncheckedFrom(err, checkedAt, 'get-endpoint')
    }

    const expected = opts.expectedEndpoint
    const matches = expected === undefined ? undefined : normUrl(endpoint.endpoint) === normUrl(expected)
    const base = { checkedAt, endpoint, ...(expected !== undefined ? { expectedEndpoint: expected, endpointMatches: matches } : {}) }

    if (!endpoint.endpoint) {
      return { ...base, state: 'error', detail: 'LINE cannot reach me: it holds no webhook address for me' }
    }

    let test: LineTestResult
    try {
      const raw = (await callLine(opts, 'POST', '/v2/bot/channel/webhook/test', {})) as Partial<LineTestResult>
      test = {
        success: raw?.success === true,
        ...(typeof raw?.timestamp === 'string' ? { timestamp: raw.timestamp } : {}),
        ...(typeof raw?.statusCode === 'number' ? { statusCode: raw.statusCode } : {}),
        ...(typeof raw?.reason === 'string' ? { reason: raw.reason } : {}),
        ...(typeof raw?.detail === 'string' ? { detail: raw.detail } : {}),
      }
    } catch (err) {
      return { ...uncheckedFrom(err, checkedAt, 'test-endpoint'), endpoint, ...(expected !== undefined ? { expectedEndpoint: expected, endpointMatches: matches } : {}) }
    }

    // Every cause in one plain line, LINE's own test answer first.
    // 2026-11-21: a 502/503/504 in LINE's test answer came from OUR door (Tailscale Funnel reached, nothing
    // behind it — the agent's web service not up yet). That is not LINE failing to reach us: it is left out
    // of LINE's causes and, when it is the only problem, the check counts as not run (door not ready).
    const doorDown = isDoorNotReady(test)
    const causes: string[] = []
    if (!test.success && !doorDown) causes.push(plainLineReason(test))
    if (!endpoint.active) causes.push('its webhook switch is off')
    if (matches === false) causes.push(`it holds an address that is not mine (${endpoint.endpoint})`)
    if (causes.length > 0) {
      return { ...base, test, state: 'error', detail: `LINE cannot reach me: ${causes.join('; ')}`.slice(0, 190) }
    }
    if (doorDown) {
      return {
        ...base,
        test,
        state: 'unchecked',
        uncheckedCause: 'door',
        detail: DOOR_5XX_DETAIL,
        diagnostic: `test-endpoint: door answered ${test.statusCode}`,
      }
    }
    return { ...base, test, state: 'healthy', detail: '' }
  } catch (err) {
    return uncheckedFrom(err, checkedAt, 'check')
  }
}

// ── Mapping onto the framework's transport/health contract ─────────────────────────────────────

/** The health fields (minus counters) the connector reports for a verdict. `undefined` = no verdict yet. */
export function healthFieldsFor(result: InboundCheckResult | undefined): {
  upstreamConnected: boolean
  reason?: 'inbound_unreachable' | 'credential' | 'transient'
  detail?: string
} {
  // Before the first verdict lands (a few seconds after start) the process is up and nothing is known
  // to be wrong yet: report as before rather than invent an unknown state the contract does not have.
  if (!result || result.state === 'healthy') return { upstreamConnected: true }
  if (result.state === 'error') return { upstreamConnected: false, reason: 'inbound_unreachable', detail: result.detail }
  return {
    upstreamConnected: false,
    reason: result.uncheckedCause === 'credential' ? 'credential' : 'transient',
    detail: result.detail,
  }
}

// ── State change tracking (one signal per change, never per check) ─────────────────────────────

export type ChangeListener = (from: InboundState | undefined, to: InboundState, result: InboundCheckResult) => void

export class InboundTracker {
  private last: InboundCheckResult | undefined
  constructor(private readonly onChange: ChangeListener) {}

  get current(): InboundCheckResult | undefined {
    return this.last
  }

  /** Record a verdict; calls onChange only when the state differs from the previous one. */
  apply(result: InboundCheckResult): boolean {
    const from = this.last?.state
    this.last = result
    if (from === result.state) return false
    try {
      this.onChange(from, result.state, result)
    } catch {
      /* a listener fault never breaks the check loop */
    }
    return true
  }
}

// ── Wait for the public door before the FIRST check (2026-11-21) ──────────────────────────────
// After an agent restart the connector starts before the agent's web service (127.0.0.1:4321, the thing
// the Tailscale Funnel door forwards to) is listening, so LINE's test reached a door with nothing behind
// it (HTTP 502). Readiness = that LOCAL service answers any HTTP response to a read-only GET.
// The probe is NEVER a knock: GET only (the door ledger counts POST/PUT/PATCH on /hook/* with the
// public-origin marker), loopback only (never the public Funnel hostname), never a /hook path.

export const DOOR_PROBE_PATH = '/api/debug/brain/status' // the agent's read-only status route (loopback-only)
export const DOOR_POLL_MS = 3_000
export const DOOR_WAIT_LIMIT_MS = 5 * 60 * 1000
export const DOOR_PROBE_TIMEOUT_MS = 2_500
export const DOOR_LOG_EVERY = 10 // attempts (~30 s at 3 s)

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** The local service the door forwards to: MEDIA_ENDPOINT when it is loopback, else 127.0.0.1:${PORT||4321}. */
export function localServiceProbeUrl(env: { MEDIA_ENDPOINT?: string; PORT?: string }): string {
  let base = `http://127.0.0.1:${(env.PORT ?? '').trim() || '4321'}`
  const m = (env.MEDIA_ENDPOINT ?? '').trim()
  if (m) {
    try {
      const u = new URL(m)
      if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)) base = `${u.protocol}//${u.host}`
    } catch { /* keep the default */ }
  }
  return `${base}${DOOR_PROBE_PATH}`
}

/** Throws unless the URL is a loopback http(s) address outside /hook — the probe can never be a knock. */
export function assertSafeProbeUrl(url: string): void {
  const u = new URL(url)
  if (!LOOPBACK_HOSTS.has(u.hostname)) throw new Error(`door probe must stay on loopback, not ${u.hostname}`)
  if (/^\/hook(\/|$)/i.test(u.pathname)) throw new Error('door probe must never touch a /hook path')
}

/** One read-only GET to the local service. Any HTTP answer = up; refused/reset/timeout = not up. */
export async function probeLocalService(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DOOR_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  assertSafeProbeUrl(url)
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    try { await res.body?.cancel() } catch { /* drain only */ }
    return true
  } catch {
    return false
  }
}

export interface DoorWaitOptions {
  probe: () => Promise<boolean>
  log: (line: string) => void
  pollMs?: number
  limitMs?: number
  logEvery?: number
  /** Monotonic ms. */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  stopped?: () => boolean
  /** Named in the "waiting" line. */
  target?: string
}

export interface DoorWaitResult {
  ready: boolean
  attempts: number
  waitedMs: number
}

const unrefSleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })

/** Poll until the door answers or the limit runs out. Never throws. */
export async function waitForDoor(o: DoorWaitOptions): Promise<DoorWaitResult> {
  const pollMs = o.pollMs ?? DOOR_POLL_MS
  const limitMs = o.limitMs ?? DOOR_WAIT_LIMIT_MS
  const logEvery = o.logEvery ?? DOOR_LOG_EVERY
  const now = o.now ?? (() => performance.now())
  const sleep = o.sleep ?? unrefSleep
  const stopped = o.stopped ?? (() => false)
  const t0 = now()
  const secs = () => Math.round((now() - t0) / 1000)
  o.log(`start-up check: waiting for the public door to answer before the first check${o.target ? ` (local service ${o.target})` : ''}`)
  let attempts = 0
  for (;;) {
    if (stopped()) return { ready: false, attempts, waitedMs: now() - t0 }
    attempts++
    let up = false
    try { up = await o.probe() } catch { up = false }
    if (up) {
      o.log(`start-up check: the public door answered after ${secs()} s (${attempts} attempt${attempts === 1 ? '' : 's'}); running the first check`)
      return { ready: true, attempts, waitedMs: now() - t0 }
    }
    if (now() - t0 + pollMs > limitMs) {
      o.log(`start-up check: the public door was still not answering after ${secs()} s (${attempts} attempts); first check counted as not run, not as LINE's fault`)
      return { ready: false, attempts, waitedMs: now() - t0 }
    }
    if (attempts % logEvery === 0) o.log(`start-up check: still waiting for the public door (${attempts} attempts, ${secs()} s)`)
    await sleep(pollMs)
  }
}

/** The verdict when the door never answered within the limit: unchecked on the door's account. */
export function doorNotReadyResult(waitedMs: number, at: Date = new Date()): InboundCheckResult {
  return {
    state: 'unchecked',
    uncheckedCause: 'door',
    detail: DOOR_WAIT_GAVE_UP_DETAIL,
    checkedAt: at.toISOString(),
    diagnostic: `door-wait: no answer from the local service in ${Math.round(waitedMs / 1000)} s`,
  }
}

// ── Scheduler: at start, then hourly; self-rescheduling, never overlapping, stoppable ─────────

export interface SchedulerOptions {
  run: () => Promise<InboundCheckResult>
  onResult: (r: InboundCheckResult) => void
  /**
   * Runs once, before the FIRST check only. Return a verdict to use INSTEAD of the first check (e.g. the
   * door never answered → unchecked/door, which takes the retry-after-unchecked path), or undefined to go on.
   */
  beforeFirst?: (stopped: () => boolean) => Promise<InboundCheckResult | undefined>
  intervalMs?: number
  retryMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
}

export interface SchedulerHandle {
  /** Resolves when the in-flight (or start) check completes. */
  readonly firstRun: Promise<void>
  stop(): void
  readonly stopped: boolean
}

export function startInboundChecks(o: SchedulerOptions): SchedulerHandle {
  const interval = o.intervalMs ?? CHECK_INTERVAL_MS
  const retry = o.retryMs ?? RETRY_AFTER_UNCHECKED_MS
  const setT = o.setTimer ?? ((fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  })
  const clearT = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  let timer: unknown
  let stopped = false
  let first = true

  const tick = async (): Promise<void> => {
    if (stopped) return
    let r: InboundCheckResult | undefined
    if (first) {
      first = false
      if (o.beforeFirst) {
        try {
          r = await o.beforeFirst(() => stopped)
        } catch {
          r = undefined // a fault in the wait never blocks the check itself
        }
        if (stopped) return
      }
    }
    if (!r) {
      try {
        r = await o.run()
      } catch (err) {
        r = uncheckedFrom(err, new Date().toISOString(), 'check')
      }
    }
    if (stopped) return
    try {
      o.onResult(r)
    } catch {
      /* never let a reporting fault stop the schedule */
    }
    if (stopped) return
    timer = setT(() => { void tick() }, r.state === 'unchecked' ? retry : interval)
  }

  const firstRun = tick()
  return {
    firstRun,
    stop() {
      stopped = true
      if (timer !== undefined) clearT(timer)
      timer = undefined
    },
    get stopped() {
      return stopped
    },
  }
}
