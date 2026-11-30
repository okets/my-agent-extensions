/**
 * Stand-in tests for the real inbound check. Run: npx tsx --test src/inbound-check.test.ts
 * No network: a fake fetch plays LINE.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  runInboundCheck,
  healthFieldsFor,
  InboundTracker,
  startInboundChecks,
  waitForDoor,
  probeLocalService,
  localServiceProbeUrl,
  assertSafeProbeUrl,
  doorNotReadyResult,
  isDoorNotReady,
  DOOR_PROBE_PATH,
  type InboundCheckResult,
} from './inbound-check.js'

const DOOR = 'https://door.example/hook/line'
const SECRET = 'tok-SECRET-123'

type Route = { status: number; body?: unknown } | Error
function fakeLine(endpoint: Route, testRes: Route): { fetchImpl: typeof fetch; calls: { url: string; auth: string; method: string }[] } {
  const calls: { url: string; auth: string; method: string }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>
    calls.push({ url, auth: h.Authorization, method: String(init.method) })
    const r = url.endsWith('/webhook/endpoint') ? endpoint : testRes
    if (r instanceof Error) throw r
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}
const run = (f: typeof fetch) => runInboundCheck({ apiBase: 'https://api.example', token: SECRET, expectedEndpoint: DOOR, fetchImpl: f })

test('reachable: LINE holds my address, active, test succeeds → healthy, connected', async () => {
  const { fetchImpl, calls } = fakeLine(
    { status: 200, body: { endpoint: DOOR, active: true } },
    { status: 200, body: { success: true, timestamp: '2026-11-21T03:00:00Z', statusCode: 200, reason: 'OK', detail: '200' } },
  )
  const r = await run(fetchImpl)
  assert.equal(r.state, 'healthy')
  assert.equal(r.endpointMatches, true)
  assert.deepEqual(healthFieldsFor(r), { upstreamConnected: true })
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[1].method, 'POST')
  assert.ok(calls[1].url.endsWith('/v2/bot/channel/webhook/test'))
  assert.equal(calls[0].auth, `Bearer ${SECRET}`)
  assert.ok(!JSON.stringify(r).includes(SECRET), 'token never in the result')
})

test('not reachable: LINE test says could not connect → inbound_unreachable with plain detail', async () => {
  const { fetchImpl } = fakeLine(
    { status: 200, body: { endpoint: DOOR, active: true } },
    { status: 200, body: { success: false, timestamp: '2026-11-21T03:00:00Z', statusCode: 0, reason: 'COULD_NOT_CONNECTION', detail: 'Connection refused' } },
  )
  const r = await run(fetchImpl)
  assert.equal(r.state, 'error')
  assert.equal(r.detail, 'LINE cannot reach me: could not connect')
  assert.deepEqual(healthFieldsFor(r), { upstreamConnected: false, reason: 'inbound_unreachable', detail: 'LINE cannot reach me: could not connect' })
  assert.equal(r.test?.detail, 'Connection refused')
})

test('not reachable: endpoint switched off → error even when the test succeeds', async () => {
  const { fetchImpl } = fakeLine({ status: 200, body: { endpoint: DOOR, active: false } }, { status: 200, body: { success: true, statusCode: 200, reason: 'OK' } })
  const r = await run(fetchImpl)
  assert.equal(r.state, 'error')
  assert.equal(r.detail, 'LINE cannot reach me: its webhook switch is off')
})

test('not reachable: LINE holds another address → error naming it', async () => {
  const { fetchImpl } = fakeLine({ status: 200, body: { endpoint: 'https://old-host/hook/line', active: true } }, { status: 200, body: { success: true, statusCode: 200 } })
  const r = await run(fetchImpl)
  assert.equal(r.state, 'error')
  assert.equal(r.endpointMatches, false)
  assert.match(r.detail, /not mine \(https:\/\/old-host\/hook\/line\)/)
})

test('not reachable: trailing slash / case differences are still my address', async () => {
  const { fetchImpl } = fakeLine({ status: 200, body: { endpoint: 'https://DOOR.example/hook/line/', active: true } }, { status: 200, body: { success: true, statusCode: 200 } })
  assert.equal((await run(fetchImpl)).state, 'healthy')
})

test('not reachable: a non-door error status from my address is named with its code', async () => {
  const { fetchImpl } = fakeLine({ status: 200, body: { endpoint: DOOR, active: true } }, { status: 200, body: { success: false, statusCode: 404, reason: 'ERROR_STATUS_CODE', detail: '404' } })
  assert.equal((await run(fetchImpl)).detail, 'LINE cannot reach me: my address answered with status 404')
})

test('not reachable: no webhook address at all', async () => {
  const { fetchImpl, calls } = fakeLine({ status: 200, body: { endpoint: '', active: false } }, new Error('must not be called'))
  const r = await run(fetchImpl)
  assert.equal(r.state, 'error')
  assert.equal(calls.length, 1)
})

test('could not check: LINE API unreachable → transient, never healthy, never "cannot reach me"', async () => {
  const { fetchImpl } = fakeLine(new TypeError('fetch failed'), new TypeError('fetch failed'))
  const r = await run(fetchImpl)
  assert.equal(r.state, 'unchecked')
  assert.equal(r.uncheckedCause, 'api')
  const h = healthFieldsFor(r)
  assert.equal(h.upstreamConnected, false)
  assert.equal(h.reason, 'transient')
  assert.notEqual(h.reason, 'inbound_unreachable')
  assert.match(h.detail!, /^Could not check/)
  assert.doesNotMatch(h.detail!, /LINE cannot reach me/)
})

test('could not check: token rejected (401) → credential, distinct wording', async () => {
  const { fetchImpl } = fakeLine({ status: 401, body: { message: 'Authentication failed' } }, { status: 200 })
  const r = await run(fetchImpl)
  assert.equal(r.state, 'unchecked')
  assert.equal(r.uncheckedCause, 'credential')
  assert.equal(healthFieldsFor(r).reason, 'credential')
  assert.match(r.detail, /rejected my access token/)
  assert.ok(!JSON.stringify(r).includes(SECRET))
})

test('could not check: 5xx on the test call keeps the endpoint facts, still unchecked', async () => {
  const { fetchImpl } = fakeLine({ status: 200, body: { endpoint: DOOR, active: true } }, { status: 500 })
  const r = await run(fetchImpl)
  assert.equal(r.state, 'unchecked')
  assert.equal(r.endpoint?.endpoint, DOOR)
  assert.equal(healthFieldsFor(r).reason, 'transient')
})

test('could not check: a timeout is a verdict, not a throw', async () => {
  const e = new Error('timed out'); e.name = 'TimeoutError'
  const { fetchImpl } = fakeLine(e, e)
  const r = await run(fetchImpl)
  assert.equal(r.state, 'unchecked')
  assert.match(r.detail, /did not answer in time/)
})

test('no verdict yet → reported as before (process up), not as an invented state', () => {
  assert.deepEqual(healthFieldsFor(undefined), { upstreamConnected: true })
})

const mk = (state: InboundCheckResult['state'], detail = ''): InboundCheckResult => ({ state, detail, checkedAt: 'x', ...(state === 'unchecked' ? { uncheckedCause: 'api' as const } : {}) })

test('alert once per change: healthy→error→error→error→healthy→healthy signals exactly 3 times (start, down, up)', () => {
  const changes: string[] = []
  const t = new InboundTracker((from, to) => changes.push(`${from ?? 'start'}>${to}`))
  for (const s of ['healthy', 'error', 'error', 'error', 'healthy', 'healthy'] as const) t.apply(mk(s, s === 'error' ? 'LINE cannot reach me: could not connect' : ''))
  assert.deepEqual(changes, ['start>healthy', 'healthy>error', 'error>healthy'])
})

test('alert once per change: a changed error wording inside one incident is not a new alert', () => {
  const changes: string[] = []
  const t = new InboundTracker((from, to) => changes.push(`${from}>${to}`))
  t.apply(mk('error', 'a')); t.apply(mk('error', 'b')); t.apply(mk('error', 'a'))
  assert.equal(changes.length, 1)
  assert.equal(t.current?.detail, 'a')
})

test('alert once per change: a throwing listener never breaks tracking', () => {
  const t = new InboundTracker(() => { throw new Error('boom') })
  assert.equal(t.apply(mk('error')), true)
  assert.equal(t.apply(mk('error')), false)
})

test('scheduler: runs at start, then hourly; unchecked re-tries sooner; stop clears the timer; a throwing run is not a crash', async () => {
  const timers: { ms: number; fn: () => void; cleared: boolean }[] = []
  const results: InboundCheckResult[] = [mk('error'), mk('unchecked')]
  let calls = 0
  const seen: string[] = []
  const h = startInboundChecks({
    run: async () => {
      calls++
      if (calls === 3) throw new Error('unexpected')
      return results[calls - 1] ?? mk('healthy')
    },
    onResult: (r) => seen.push(r.state),
    intervalMs: 3_600_000,
    retryMs: 600_000,
    setTimer: (fn, ms) => { const t = { ms, fn, cleared: false }; timers.push(t); return t },
    clearTimer: (x) => { (x as { cleared: boolean }).cleared = true },
  })
  await h.firstRun
  assert.equal(calls, 1)
  assert.equal(timers.at(-1)!.ms, 3_600_000)
  timers.at(-1)!.fn(); await new Promise((r) => setImmediate(r))
  assert.equal(timers.at(-1)!.ms, 600_000) // unchecked → sooner
  timers.at(-1)!.fn(); await new Promise((r) => setImmediate(r))
  assert.deepEqual(seen, ['error', 'unchecked', 'unchecked']) // the throw became a verdict
  const last = timers.at(-1)!
  h.stop()
  assert.equal(last.cleared, true)
  assert.equal(h.stopped, true)
  const n = timers.length
  last.fn(); await new Promise((r) => setImmediate(r))
  assert.equal(timers.length, n, 'no new timer after stop')
})

// ── 2026-11-21: start-up check waits for the public door; a door 5xx is never LINE's fault ──────

test('door 5xx: LINE test answered 502 from the door → unchecked/door (transient), never "LINE cannot reach me"', async () => {
  for (const code of [502, 503, 504]) {
    const { fetchImpl } = fakeLine(
      { status: 200, body: { endpoint: DOOR, active: true } },
      { status: 200, body: { success: false, statusCode: code, reason: 'ERROR_STATUS_CODE', detail: String(code) } },
    )
    const r = await run(fetchImpl)
    assert.equal(r.state, 'unchecked', `status ${code}`)
    assert.equal(r.uncheckedCause, 'door')
    assert.match(r.detail, /public door was not answering yet/)
    assert.doesNotMatch(r.detail, /LINE cannot reach me/)
    const h = healthFieldsFor(r)
    assert.equal(h.reason, 'transient')
    assert.notEqual(h.reason, 'inbound_unreachable')
    assert.equal(r.test?.statusCode, code, 'LINE’s raw answer kept for the log')
  }
})

test('door 5xx with a real LINE-side problem too (switch off) → still error, on the switch only', async () => {
  const { fetchImpl } = fakeLine(
    { status: 200, body: { endpoint: DOOR, active: false } },
    { status: 200, body: { success: false, statusCode: 502, reason: 'ERROR_STATUS_CODE', detail: '502' } },
  )
  const r = await run(fetchImpl)
  assert.equal(r.state, 'error')
  assert.equal(r.detail, 'LINE cannot reach me: its webhook switch is off')
})

test('a real "could not connect" from LINE stays degraded (inbound_unreachable), unchanged', async () => {
  const { fetchImpl } = fakeLine(
    { status: 200, body: { endpoint: DOOR, active: true } },
    { status: 200, body: { success: false, statusCode: 0, reason: 'COULD_NOT_CONNECT', detail: 'Session protocol negotiation failure' } },
  )
  const r = await run(fetchImpl)
  assert.equal(r.state, 'error')
  assert.equal(healthFieldsFor(r).reason, 'inbound_unreachable')
  assert.equal(isDoorNotReady(r.test!), false)
  assert.equal(isDoorNotReady({ success: false, reason: 'REQUEST_TIMEOUT', statusCode: 0 }), false)
  assert.equal(isDoorNotReady({ success: true, reason: 'OK', statusCode: 200 }), false)
})

function fakeClock() {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => { t += ms } }
}

test('door wait: polls until the door answers, logs start / progress / answered-after-N-s', async () => {
  const c = fakeClock()
  const lines: string[] = []
  let n = 0
  const w = await waitForDoor({ probe: async () => ++n >= 5, log: (l) => lines.push(l), pollMs: 3_000, limitMs: 300_000, logEvery: 2, ...c })
  assert.equal(w.ready, true)
  assert.equal(w.attempts, 5)
  assert.equal(w.waitedMs, 12_000)
  assert.match(lines[0], /waiting for the public door/)
  assert.ok(lines.some((l) => /still waiting for the public door \(2 attempts, 3 s\)/.test(l)))
  assert.match(lines.at(-1)!, /the public door answered after 12 s \(5 attempts\); running the first check/)
})

test('door wait: an already-up door answers at once (0 s) and a throwing probe counts as not up', async () => {
  const c = fakeClock()
  const lines: string[] = []
  let n = 0
  const w = await waitForDoor({ probe: async () => { if (++n === 1) throw new Error('boom'); return true }, log: (l) => lines.push(l), ...c })
  assert.equal(w.ready, true)
  assert.equal(w.attempts, 2)
  const c2 = fakeClock()
  const w2 = await waitForDoor({ probe: async () => true, log: () => {}, ...c2 })
  assert.deepEqual(w2, { ready: true, attempts: 1, waitedMs: 0 })
})

test('door wait: gives up after the limit → unchecked on the door, not degraded on LINE', async () => {
  const c = fakeClock()
  const lines: string[] = []
  const w = await waitForDoor({ probe: async () => false, log: (l) => lines.push(l), pollMs: 3_000, limitMs: 300_000, ...c })
  assert.equal(w.ready, false)
  assert.ok(w.waitedMs <= 300_000)
  assert.ok(w.attempts >= 100 && w.attempts <= 101)
  assert.match(lines.at(-1)!, /still not answering after \d+ s/)
  const r = doorNotReadyResult(w.waitedMs)
  assert.equal(r.state, 'unchecked')
  assert.equal(r.uncheckedCause, 'door')
  assert.match(r.detail, /the public door was not answering yet/)
  assert.doesNotMatch(r.detail, /LINE cannot reach me/)
  assert.deepEqual(healthFieldsFor(r), { upstreamConnected: false, reason: 'transient', detail: r.detail })
})

test('scheduler: the first check waits for the door; LINE is not asked until it answers; later ticks do not wait', async () => {
  const timers: { ms: number; fn: () => void }[] = []
  const order: string[] = []
  let doorUp = false
  let release!: () => void
  const doorGate = new Promise<void>((r) => { release = r })
  let waits = 0
  const h = startInboundChecks({
    beforeFirst: async () => {
      waits++
      order.push('wait-start')
      await doorGate
      doorUp = true
      order.push('door-answered')
      return undefined
    },
    run: async () => { order.push(doorUp ? 'check(door up)' : 'check(door DOWN)'); return mk('healthy') },
    onResult: (r) => order.push(`result:${r.state}`),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimer: () => {},
  })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(order, ['wait-start'], 'no LINE check while the door is down')
  release()
  await h.firstRun
  assert.deepEqual(order, ['wait-start', 'door-answered', 'check(door up)', 'result:healthy'])
  assert.equal(timers.at(-1)!.ms, 3_600_000, 'hourly schedule unchanged')
  timers.at(-1)!.fn(); await new Promise((r) => setImmediate(r))
  assert.equal(waits, 1, 'only the first check waits')
  h.stop()
})

test('scheduler: door never answered → first verdict is unchecked/door, LINE not asked, retry-after-unchecked path', async () => {
  const timers: { ms: number; fn: () => void }[] = []
  const seen: InboundCheckResult[] = []
  let runs = 0
  const h = startInboundChecks({
    beforeFirst: async () => doorNotReadyResult(300_000),
    run: async () => { runs++; return mk('healthy') },
    onResult: (r) => seen.push(r),
    intervalMs: 3_600_000,
    retryMs: 600_000,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimer: () => {},
  })
  await h.firstRun
  assert.equal(runs, 0)
  assert.equal(seen[0].state, 'unchecked')
  assert.equal(seen[0].uncheckedCause, 'door')
  assert.equal(timers.at(-1)!.ms, 600_000, 'retried soon')
  timers.at(-1)!.fn(); await new Promise((r) => setImmediate(r))
  assert.equal(runs, 1, 'the retry runs the real check')
  h.stop()
})

test('scheduler: stop during the door wait → no check, no timer', async () => {
  const timers: unknown[] = []
  let runs = 0
  let h!: ReturnType<typeof startInboundChecks>
  h = startInboundChecks({
    beforeFirst: async (stopped) => { await new Promise((r) => setImmediate(r)); h.stop(); assert.equal(stopped(), true); return undefined },
    run: async () => { runs++; return mk('healthy') },
    onResult: () => {},
    setTimer: (fn, ms) => { timers.push(ms); return ms },
    clearTimer: () => {},
  })
  await h.firstRun
  assert.equal(runs, 0)
  assert.equal(timers.length, 0)
})

test('door probe: loopback read-only GET on the status route; never /hook, never the public hostname', async () => {
  const url = localServiceProbeUrl({ MEDIA_ENDPOINT: 'http://127.0.0.1:4321' })
  assert.equal(url, `http://127.0.0.1:4321${DOOR_PROBE_PATH}`)
  assert.equal(localServiceProbeUrl({}), `http://127.0.0.1:4321${DOOR_PROBE_PATH}`)
  assert.equal(localServiceProbeUrl({ PORT: '5555' }), `http://127.0.0.1:5555${DOOR_PROBE_PATH}`)
  // a non-loopback MEDIA_ENDPOINT is ignored — the probe never leaves the machine
  assert.equal(localServiceProbeUrl({ MEDIA_ENDPOINT: 'https://public-host.example' }), `http://127.0.0.1:4321${DOOR_PROBE_PATH}`)
  assert.doesNotMatch(DOOR_PROBE_PATH, /^\/hook/i)

  assert.throws(() => assertSafeProbeUrl('https://public-host.example/api/debug/brain/status'), /loopback/)
  assert.throws(() => assertSafeProbeUrl('http://127.0.0.1:4321/hook/line'), /\/hook/)
  assert.throws(() => assertSafeProbeUrl('http://127.0.0.1:4321/HOOK'), /\/hook/)

  const calls: { url: string; method: string; body: unknown }[] = []
  const ok = (async (u: string, init: RequestInit) => { calls.push({ url: u, method: String(init.method), body: init.body }); return new Response('nope', { status: 404 }) }) as unknown as typeof fetch
  assert.equal(await probeLocalService(url, ok), true, 'any HTTP answer, even 404, means the service is up')
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].body, undefined)
  assert.ok(new URL(calls[0].url).hostname === '127.0.0.1')
  assert.ok(!new URL(calls[0].url).pathname.startsWith('/hook'))

  const refused = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
  assert.equal(await probeLocalService(url, refused), false, 'refused/reset = not ready')

  let hit = false
  const spy = (async () => { hit = true; return new Response('') }) as unknown as typeof fetch
  await assert.rejects(probeLocalService('http://127.0.0.1:4321/hook/line', spy))
  await assert.rejects(probeLocalService('https://public-host.example/x', spy))
  assert.equal(hit, false, 'an unsafe probe URL never sends anything')
})
