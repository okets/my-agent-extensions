/**
 * test-knock.ts — the LINE connector's `transport/test_knock` control tool (connector contract 0.2,
 * `inbound_proof: test_knock`; docs/design/webhook-ingress.md §3.8).
 *
 * The framework calls the tool (15 s tool timeout, 3 rounds) and then watches ITS OWN door for a
 * public-origin knock. This module only ASKS LINE to send that knock: LINE's "test webhook endpoint"
 * call (POST /v2/bot/channel/webhook/test with body `{}` — no `endpoint` field, so LINE tests the
 * webhook address it actually holds for this channel). It NEVER knocks on the door itself: no request
 * to WEBHOOK_PUBLIC_BASE, /hook/line, the public hostname or the dashboard port, ever.
 *
 * Answer: `{ requested, detail? }` (wire-protocol TestKnockToolOutputSchema).
 *   - certificate run (TRANSPORT_CONFORMANCE=1 only) → `{ requested: false, detail: 'certificate run' }`,
 *     at once, no network, no secrets.
 *   - LINE accepted the call (HTTP 2xx: it attempted the knock) → `requested: true`; when LINE's own
 *     answer is success:false, its reason in plain words goes in `detail`.
 *   - the call itself failed (no token, 401/403, 429, 5xx, network, timeout) → `requested: false` +
 *     a plain-words `detail` naming the cause.
 * Never throws, never hangs (client timeout 12 s, under the framework's 15 s). Never logs the token.
 */
import { callLine, CheckHttpError, plainLineReason, type LineTestResult } from './inbound-check.js'

export const TEST_KNOCK_PATH = '/v2/bot/channel/webhook/test'
/** Comfortably under the framework's 15 s PROOF_TOOL_TIMEOUT_MS. */
export const TEST_KNOCK_TIMEOUT_MS = 12_000
export const CERT_RUN_DETAIL = 'certificate run'

export interface TestKnockAnswer {
  requested: boolean
  detail?: string
}

export interface TestKnockOptions {
  /** ONLY `process.env.TRANSPORT_CONFORMANCE === '1'` — never a traffic signal or a latched loopback. */
  certRun: boolean
  apiBase: string
  token: string | undefined
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const ASK_FAILED = "couldn't ask LINE to send a test knock"

function failedCallDetail(err: unknown): string {
  if (err instanceof CheckHttpError) {
    const s = err.status
    if (s === 401) return `${ASK_FAILED}: LINE rejected my access token`
    if (s === 403) return `${ASK_FAILED}: LINE refused the request (error 403)`
    if (s === 429) return `${ASK_FAILED}: LINE is limiting requests right now (error 429)`
    if (s >= 500) return `${ASK_FAILED}: LINE's servers were not available (error ${s})`
    return `${ASK_FAILED}: LINE refused the request (error ${s})`
  }
  const name = err instanceof Error ? err.name : 'Error'
  if (name === 'TimeoutError' || name === 'AbortError') return `${ASK_FAILED}: LINE's servers did not answer in time`
  return `${ASK_FAILED}: LINE's servers could not be reached`
}

/** Ask LINE to send a signed test knock to the webhook address it holds. Never throws. */
export async function requestTestKnock(o: TestKnockOptions): Promise<TestKnockAnswer> {
  if (o.certRun) return { requested: false, detail: CERT_RUN_DETAIL }
  if (!o.token) return { requested: false, detail: `${ASK_FAILED}: I have no LINE channel access token` }
  let raw: unknown
  try {
    raw = await callLine(
      { apiBase: o.apiBase, token: o.token, fetchImpl: o.fetchImpl, timeoutMs: o.timeoutMs ?? TEST_KNOCK_TIMEOUT_MS },
      'POST',
      TEST_KNOCK_PATH,
      {},
    )
  } catch (err) {
    // callLine reads the JSON only after a 2xx: an unreadable 2xx body still means LINE took the request.
    if (err instanceof SyntaxError) return { requested: true }
    return { requested: false, detail: failedCallDetail(err) }
  }
  const t = (raw ?? {}) as Partial<LineTestResult>
  if (t.success === false) {
    const reason = plainLineReason({
      success: false,
      ...(typeof t.reason === 'string' ? { reason: t.reason } : {}),
      ...(typeof t.statusCode === 'number' ? { statusCode: t.statusCode } : {}),
    })
    return { requested: true, detail: `LINE's test knock did not get through: ${reason}` }
  }
  return { requested: true }
}
