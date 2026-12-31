/**
 * Disposable headless-browser daily check-in via the official Doubao activity page.
 *
 * WHY: plain HTTP POSTs to `/alice/ug/campaign/landing/checkin` frequently fail
 * with `710010702` when sent outside the official web runtime/page context.
 * Running the official `/pc/agent-explore` page in a fresh, disposable Chromium
 * profile lets Doubao's own SDK build the request and lets CDP emit a trusted
 * click on the unique「立即签到」button.
 *
 * SAFETY GUARANTEES:
 *   - Never reads or modifies the user's daily browser profile.
 *   - Injects saved cookies via CDP `Network.setCookies` only (never in JS/logs).
 *   - Reads `campaign/v3/detail/` before clicking; skips immediately if already
 *     signed today, unavailable, or reward failed.
 *   - Intercepts `/alice/ug/campaign/landing/checkin*` with `Fetch.requestPaused`
 *     and allows AT MOST ONE matching POST per run.
 *   - After a claim is forwarded, any timeout/disconnect/unexpected payload
 *     returns `reason: 'unconfirmed'` so auto-checkin stops for the day instead
 *     of double-submitting.
 *   - Confirms `checked_in_today === true` via a follow-up `detail` response.
 *   - Always kills the child process tree and removes the temp profile directory.
 *
 * @module dsh-connect-doubao-mac/browser-checkin
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { DoubaoCredentials } from './doubao-auth.ts'
import { findBrowser, openSocket, type SocketLike } from './doubao-auth-browser.ts'
import type { DoubaoSigninResult } from './doubao-checkin.ts'

export const ACTIVITY_ORIGIN = 'https://www.doubao.com'
export const ACTIVITY_PATH = '/pc/agent-explore'
export const ACTIVITY_PAGE_URL = `${ACTIVITY_ORIGIN}${ACTIVITY_PATH}?enter_method=fixed_entry`
export const CAMPAIGN_DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
export const CAMPAIGN_CHECKIN_PATH = '/alice/ug/campaign/landing/checkin'
export const CAMPAIGN_GROUP_CODE = 'pc_incentive_task_mvp_v3'

const COMPATIBILITY_MARKER = 'SamanthaDoubao/2.38.18'
const DEFAULT_TIMEOUT_MS = 90_000
const STARTUP_TIMEOUT_MS = 20_000
const PAGE_READY_TIMEOUT_MS = 12_000
const DETAIL_VERIFY_FALLBACK_MS = 6_000

export type BrowserCheckinReason =
  | 'login_expired'
  | 'risk_control'
  | 'client_required'
  | 'campaign_changed'
  | 'reward_failed'
  | 'unconfirmed'
  | 'browser_missing'
  | 'page_changed'
  | 'button_unconfirmed'
  | 'navigation_failed'
  | 'timeout'
  | 'rate_limited'
  | 'network_error'
  | 'upstream_error'

export interface CdpEventFrame {
  method?: string
  sessionId?: string
  params?: Record<string, unknown>
}

export interface CheckinCdpClient {
  onEvent?: ((frame: CdpEventFrame) => void) | undefined
  call: (method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number) => Promise<Record<string, unknown>>
  close: () => void
}

export interface CheckinBrowserRuntime {
  cdp: CheckinCdpClient
  sessionId: string
  targetId: string
  isClosed: () => boolean
  close: () => Promise<void>
}

export interface BrowserCheckinOptions {
  credentials: DoubaoCredentials
  timeoutMs?: number
  signal?: AbortSignal
  /** Test seam: replace real Chromium launch with a mock CDP runtime. */
  launch?: (signal: AbortSignal) => Promise<CheckinBrowserRuntime>
  /** Optional fallback read-only verifier if page doesn't re-fetch detail automatically. */
  verifyDetailFallback?: () => Promise<'signed' | 'unsigned' | 'reward_failed' | 'unknown'>
  /** Called synchronously right before the single allowed claim POST is forwarded. */
  onClaimSubmitted?: () => void
}

class CheckinAbortError extends Error {
  constructor(readonly reasonCode: BrowserCheckinReason, readonly detail: string | null = null) {
    super(reasonCode)
    this.name = 'CheckinAbortError'
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function beijingDate(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function failed(reason: BrowserCheckinReason, detail: string | null = null): DoubaoSigninResult {
  return {
    ok: false,
    alreadySigned: false,
    rewardAmount: 0,
    continuousDays: null,
    date: null,
    reason,
    detail,
  }
}

function classifyBusinessFailure(payload: Record<string, unknown>, httpStatus: number): CheckinAbortError {
  const code = asFiniteNumber(payload.code ?? payload.error_code)
  const detail = code !== undefined && Number.isSafeInteger(code) && code >= 0 ? `code ${code}` : (httpStatus > 0 ? `HTTP ${httpStatus}` : null)
  if (httpStatus === 401 || httpStatus === 403 || code === 710012001) {
    return new CheckinAbortError('login_expired', detail)
  }
  if (code === 710022004) {
    return new CheckinAbortError('risk_control', detail)
  }
  if (code === 710010702) {
    return new CheckinAbortError('client_required', detail)
  }
  if (httpStatus === 429) {
    return new CheckinAbortError('rate_limited', detail)
  }
  return new CheckinAbortError('upstream_error', detail)
}

interface ParsedActivityTask {
  checkedInToday: boolean
  continuousDays: number | null
  date: string | null
  rewardAmount: number | null
  rewardFailed: boolean
}

function parseActivityTask(payload: Record<string, unknown>): ParsedActivityTask | null {
  const data = asRecord(payload.data)
  if (!data) throw new CheckinAbortError('unconfirmed')
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  const signin = tasks.map(asRecord).find((task) => task?.task_kind === 'daily_signin')
  const daily = asRecord(signin?.daily_checkin)
  if (!daily || typeof daily.checked_in_today !== 'boolean') return null
  const reward = asRecord(daily.reward)
  const rewardStatus = asFiniteNumber(daily.reward_status)
  return {
    checkedInToday: daily.checked_in_today,
    continuousDays: asFiniteNumber(daily.continuous_days) ?? null,
    date: typeof daily.last_checkin_date === 'string' && daily.last_checkin_date !== '' ? daily.last_checkin_date : null,
    rewardAmount: asFiniteNumber(reward?.reward_amount) ?? null,
    rewardFailed: rewardStatus === 4,
  }
}

function isCookieHttpOnly(name: string): boolean {
  return !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name)
}

function cookiesForCdp(credentials: DoubaoCredentials): Array<Record<string, unknown>> {
  const pairs: Array<[string, string]> = []
  if (credentials.pairs instanceof Map && credentials.pairs.size > 0) {
    for (const [name, value] of credentials.pairs.entries()) {
      if (name && value) pairs.push([name.trim(), value.trim()])
    }
  } else if (typeof credentials.header === 'string' && credentials.header.trim() !== '') {
    for (const segment of credentials.header.split(';')) {
      const idx = segment.indexOf('=')
      if (idx <= 0) continue
      const name = segment.slice(0, idx).trim()
      const value = segment.slice(idx + 1).trim()
      if (name && value) pairs.push([name, value])
    }
  }
  return pairs.map(([name, value]) => ({
    name,
    value,
    domain: '.doubao.com',
    path: '/',
    secure: true,
    httpOnly: isCookieHttpOnly(name),
    sameSite: 'Lax',
  }))
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

async function connectCdp(wsUrl: string, signal: AbortSignal): Promise<CheckinCdpClient & { isOpen: () => boolean }> {
  const socket: SocketLike | undefined = openSocket(wsUrl)
  if (!socket) throw new CheckinAbortError('upstream_error', 'no WebSocket')

  let nextId = 1
  let open = false
  let closed = false
  const pending = new Map<number, {
    resolve: (v: Record<string, unknown>) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  const rejectAll = (err: Error): void => {
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(err)
    }
    pending.clear()
  }

  const client: CheckinCdpClient & { isOpen: () => boolean } = {
    isOpen: () => open && !closed,
    call: (method, params = {}, sessionId, timeoutMs = 15_000) => {
      if (closed || !open) return Promise.reject(new CheckinAbortError('network_error', 'cdp closed'))
      const id = nextId++
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new CheckinAbortError('timeout', method))
        }, timeoutMs)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        const frame: Record<string, unknown> = { id, method, params }
        if (sessionId !== undefined) frame.sessionId = sessionId
        try {
          socket.send(JSON.stringify(frame))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    close: () => {
      if (closed) return
      closed = true
      open = false
      rejectAll(new CheckinAbortError('network_error', 'cdp closed'))
      try { socket.close() } catch { /* already closed */ }
    },
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.close()
      reject(new CheckinAbortError('timeout', 'cdp connect'))
    }, 10_000)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      client.close()
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    socket.addEventListener('open', () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      open = true
      resolve()
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      closed = true
      open = false
      rejectAll(new CheckinAbortError('network_error', 'cdp socket error'))
      reject(new CheckinAbortError('network_error', 'cdp socket error'))
    })
    socket.addEventListener('close', () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      closed = true
      open = false
      rejectAll(new CheckinAbortError('network_error', 'cdp socket closed'))
    })
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let msg: { id?: unknown; method?: unknown; sessionId?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown } }
      try {
        msg = JSON.parse(data) as typeof msg
      } catch {
        return
      }
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id)
        if (!entry) return
        pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error !== undefined) {
          entry.reject(new CheckinAbortError('upstream_error', String(msg.error.message ?? 'CDP error').slice(0, 80)))
        } else {
          entry.resolve(asRecord(msg.result) ?? {})
        }
        return
      }
      if (typeof msg.method === 'string') {
        client.onEvent?.({
          method: msg.method,
          ...(typeof msg.sessionId === 'string' ? { sessionId: msg.sessionId } : {}),
          ...(asRecord(msg.params) !== undefined ? { params: asRecord(msg.params)! } : {}),
        })
      }
    })
  })

  return client
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }
  await delay(150)
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

export async function launchCheckinBrowser(signal: AbortSignal): Promise<CheckinBrowserRuntime> {
  signal.throwIfAborted()
  const executable = findBrowser()
  if (!executable) {
    throw new CheckinAbortError('browser_missing')
  }
  const profile = mkdtempSync(join(tmpdir(), 'dsh-doubao-checkin-'))
  try { chmodSync(profile, 0o700) } catch { /* best effort */ }

  let child: ChildProcess | undefined
  let cdp: (CheckinCdpClient & { isOpen: () => boolean }) | undefined
  let spawnFailed = false
  let exited = false
  let closing: Promise<void> | undefined

  const close = (): Promise<void> => {
    if (closing) return closing
    closing = (async () => {
      if (cdp) {
        void cdp.call('Browser.close').catch(() => {})
        cdp.close()
      }
      if (child) {
        await terminateProcessTree(child)
      }
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          rmSync(profile, { recursive: true, force: true })
          return
        } catch {
          await delay(100)
        }
      }
    })()
    return closing
  }

  try {
    child = spawn(executable, [
      '--headless=new',
      '--window-size=1280,900',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      'about:blank',
    ], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: false,
    })
    child.once('exit', () => { exited = true })
    child.once('error', () => { spawnFailed = true })

    let wsUrl: string | undefined
    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    while (!spawnFailed && !(exited && process.platform !== 'win32') && Date.now() < deadline) {
      signal.throwIfAborted()
      try {
        const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/)
        if (/^\d+$/.test(port ?? '') && Number(port) > 0 && Number(port) < 65536 && /^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path ?? '')) {
          wsUrl = `ws://127.0.0.1:${port}${path}`
          break
        }
      } catch {
        /* DevToolsActivePort not written yet */
      }
      await delay(100, undefined, { signal })
    }
    if (!wsUrl) throw new CheckinAbortError('navigation_failed', 'browser startup')

    cdp = await connectCdp(wsUrl, signal)
    const targets = await abortable(cdp.call('Target.getTargets'), signal)
    const infos = Array.isArray(targets.targetInfos) ? targets.targetInfos.map(asRecord) : []
    const pageTarget = infos.find((row) => row?.type === 'page' && row.url === 'about:blank' && typeof row.targetId === 'string')
      ?? infos.find((row) => row?.type === 'page' && typeof row.targetId === 'string')
    const targetId = typeof pageTarget?.targetId === 'string' ? pageTarget.targetId : undefined
    if (!targetId) throw new CheckinAbortError('navigation_failed', 'no page target')

    const attached = await abortable(cdp.call('Target.attachToTarget', { targetId, flatten: true }), signal)
    const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : undefined
    if (!sessionId) throw new CheckinAbortError('navigation_failed', 'attach failed')

    const connected = cdp
    return {
      cdp: connected,
      sessionId,
      targetId,
      isClosed: () => spawnFailed || !connected.isOpen(),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

interface TrackedRequest {
  kind: 'activity' | 'claim'
  order: number
  httpStatus?: number | undefined
  responseOrder?: number | undefined
  payload?: Record<string, unknown>
  task?: ParsedActivityTask | null
  parsed?: boolean
}

function buttonExpression(withPoint: boolean): string {
  const base = [
    `if (location.origin !== ${JSON.stringify(ACTIVITY_ORIGIN)} || location.pathname !== ${JSON.stringify(ACTIVITY_PATH)}) return { wrongOrigin: true };`,
    `const b = [...document.querySelectorAll('button,[role="button"]')].filter((e) =>`,
    `  e.textContent?.replace(/\\s/g, '') === '立即签到'`,
    `  && !e.disabled && e.getAttribute('aria-disabled') !== 'true'`,
    `  && e.getClientRects().length`,
    `  && getComputedStyle(e).visibility !== 'hidden'`,
    `  && getComputedStyle(e).display !== 'none'`,
    `);`,
    `if (b.length !== 1) return { count: b.length };`,
  ]
  if (withPoint) {
    base.push(
      `b[0].scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });`,
      `const r = b[0].getBoundingClientRect();`,
      `const x = r.x + r.width / 2, y = r.y + r.height / 2;`,
      `if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !b[0].contains(document.elementFromPoint(x, y))) return { blocked: true };`,
      `return { count: 1, x, y };`,
    )
  } else {
    base.push('return { count: 1 };')
  }
  return `(() => { ${base.join(' ')} })()`
}

/**
 * Execute one daily check-in through the official Doubao activity page.
 * Never throws: returns a normalized `DoubaoSigninResult`.
 */
export async function browserCheckin(options: BrowserCheckinOptions): Promise<DoubaoSigninResult> {
  const cdpCookies = cookiesForCdp(options.credentials)
  if (cdpCookies.length === 0) {
    return failed('login_expired')
  }
  if (options.signal?.aborted) {
    return failed('timeout', 'aborted')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal

  let runtime: CheckinBrowserRuntime | undefined
  let finished = false
  let armed = false
  let forwarded = 0
  let claimNetworkId: string | undefined
  let failure: CheckinAbortError | undefined
  let sequence = 0
  const requests = new Map<string, TrackedRequest>()

  try {
    runtime = await (options.launch ?? launchCheckinBrowser)(signal)
    const { cdp, sessionId, targetId } = runtime
    const call = (method: string, params: Record<string, unknown> = {}, page = true, callTimeout?: number) => {
      signal.throwIfAborted()
      return abortable(cdp.call(method, params, page ? sessionId : undefined, callTimeout), signal)
    }
    const check = (): void => {
      signal.throwIfAborted()
      if (failure) throw failure
      if (runtime?.isClosed()) {
        throw new CheckinAbortError(forwarded > 0 ? 'unconfirmed' : 'network_error', 'browser closed')
      }
    }
    const launchTask = (task: Promise<void>): void => {
      void task.catch((err: unknown) => {
        if (finished) return
        if (err instanceof CheckinAbortError) {
          failure = err
        } else if (forwarded > 0) {
          failure = new CheckinAbortError('unconfirmed')
        } else {
          failure = new CheckinAbortError('upstream_error')
        }
      })
    }

    cdp.onEvent = (frame) => {
      if (finished || signal.aborted) return
      sequence += 1
      if ((frame.method === 'Target.targetDestroyed' && frame.params?.targetId === targetId)
          || (frame.method === 'Target.detachedFromTarget' && frame.params?.sessionId === sessionId)) {
        failure = new CheckinAbortError(forwarded > 0 ? 'unconfirmed' : 'network_error', 'target detached')
        return
      }
      if (frame.sessionId !== sessionId) return
      const params = frame.params ?? {}
      const req = asRecord(params.request)

      if (frame.method === 'Fetch.requestPaused' && typeof params.requestId === 'string') {
        let valid = false
        try {
          const url = new URL(String(req?.url ?? ''))
          const body = asRecord(JSON.parse(String(req?.postData ?? '')))
          valid = url.origin === ACTIVITY_ORIGIN
            && url.pathname === CAMPAIGN_CHECKIN_PATH
            && req?.method === 'POST'
            && body?.scene === CAMPAIGN_GROUP_CODE
        } catch {
          valid = false
        }
        if (valid && armed && forwarded === 0 && !signal.aborted) {
          armed = false
          const networkId = typeof params.networkId === 'string' ? params.networkId : undefined
          if (!networkId) {
            failure = new CheckinAbortError('unconfirmed')
            launchTask(call('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }).then(() => {}))
            return
          }
          try {
            options.onClaimSubmitted?.()
          } catch {
            failure = new CheckinAbortError('upstream_error', 'persist guard')
            launchTask(call('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }).then(() => {}))
            return
          }
          forwarded += 1
          claimNetworkId = networkId
          launchTask(call('Fetch.continueRequest', { requestId: params.requestId }).then(() => {}))
        } else {
          if (forwarded === 0 && !failure) {
            failure = new CheckinAbortError('unconfirmed')
          }
          launchTask(call('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }).then(() => {}))
        }
        return
      }

      if (frame.method === 'Network.requestWillBeSent' && typeof params.requestId === 'string' && req?.method === 'POST') {
        try {
          const url = new URL(String(req.url ?? ''))
          if (url.origin !== ACTIVITY_ORIGIN) return
          const body = asRecord(JSON.parse(String(req.postData ?? '')))
          if (url.pathname === CAMPAIGN_DETAIL_PATH && body?.campaign_group_code === CAMPAIGN_GROUP_CODE) {
            requests.set(params.requestId, { kind: 'activity', order: sequence })
          } else if (url.pathname === CAMPAIGN_CHECKIN_PATH && body?.scene === CAMPAIGN_GROUP_CODE) {
            requests.set(params.requestId, { kind: 'claim', order: sequence })
          }
        } catch {
          /* ignore unrelated page requests */
        }
        return
      }

      const entry = typeof params.requestId === 'string' ? requests.get(params.requestId) : undefined
      if (!entry) return
      if (frame.method === 'Network.responseReceived') {
        entry.httpStatus = asFiniteNumber(asRecord(params.response)?.status)
        entry.responseOrder = sequence
        return
      }
      if (frame.method === 'Network.loadingFailed') {
        if (entry.kind === 'claim' && params.requestId === claimNetworkId) {
          failure = new CheckinAbortError('unconfirmed')
        }
        return
      }
      if (frame.method !== 'Network.loadingFinished') return
      if (entry.kind === 'claim' && params.requestId !== claimNetworkId) return

      launchTask((async () => {
        const res = await call('Network.getResponseBody', { requestId: params.requestId })
        if (finished) return
        if (typeof res.body !== 'string' || res.body.length > 2_000_000) {
          throw new CheckinAbortError('unconfirmed')
        }
        let payload: Record<string, unknown> | undefined
        try {
          const decoded = res.base64Encoded === true
            ? Buffer.from(res.body, 'base64').toString('utf8')
            : res.body
          payload = asRecord(JSON.parse(decoded))
        } catch {
          throw new CheckinAbortError('unconfirmed')
        }
        if (!payload) throw new CheckinAbortError('unconfirmed')
        const status = entry.httpStatus ?? 0
        const code = asFiniteNumber(payload.code ?? payload.error_code)
        if (status !== 200 || (code !== 0 && code !== 200)) {
          throw classifyBusinessFailure(payload, status)
        }
        entry.payload = payload
        if (entry.kind === 'activity') {
          entry.task = parseActivityTask(payload)
        }
        entry.parsed = true
      })())
    }

    await call('Page.enable')
    await call('Runtime.enable')
    await call('Network.enable', {
      maxTotalBufferSize: 10_000_000,
      maxResourceBufferSize: 2_000_000,
      enableDurableMessages: true,
    })
    await call('Fetch.enable', {
      patterns: [{ urlPattern: `${ACTIVITY_ORIGIN}${CAMPAIGN_CHECKIN_PATH}*`, requestStage: 'Request' }],
    })

    const version = await call('Browser.getVersion', {}, false)
    const rawUa = typeof version.userAgent === 'string' ? version.userAgent.trim() : ''
    if (!rawUa || /[\r\n]/.test(rawUa)) {
      throw new CheckinAbortError('upstream_error', 'missing browser userAgent')
    }
    await call('Network.setCookies', { cookies: cdpCookies })

    const evaluate = async (expression: string, evalTimeout = 12_000): Promise<Record<string, unknown>> => {
      const result = await call('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      }, true, evalTimeout)
      if (result.exceptionDetails !== undefined) {
        throw new CheckinAbortError('upstream_error', 'page eval failed')
      }
      return asRecord(asRecord(result.result)?.value) ?? {}
    }

    const waitForPage = async (): Promise<boolean> => {
      const readyDeadline = Date.now() + PAGE_READY_TIMEOUT_MS
      for (;;) {
        check()
        let wrongPage = false
        try {
          const state = await evaluate(
            `({ready:document.readyState!=='loading',activityPage:location.origin===${JSON.stringify(ACTIVITY_ORIGIN)}&&location.pathname===${JSON.stringify(ACTIVITY_PATH)},wrongOrigin:location.href!=='about:blank'&&(location.origin!==${JSON.stringify(ACTIVITY_ORIGIN)}||location.pathname!==${JSON.stringify(ACTIVITY_PATH)})})`,
          )
          if (state.ready === true && state.activityPage === true) return true
          wrongPage = state.ready === true && state.wrongOrigin === true
        } catch (err) {
          if (!(err instanceof CheckinAbortError) || Date.now() >= readyDeadline) throw err
        }
        if (Date.now() >= readyDeadline) {
          if (wrongPage) return false
          throw new CheckinAbortError('navigation_failed', 'page timeout')
        }
        await delay(100, undefined, { signal })
      }
    }

    const nav1 = await call('Page.navigate', { url: ACTIVITY_PAGE_URL })
    if (nav1.errorText) throw new CheckinAbortError('navigation_failed', 'navigate error')
    if (!await waitForPage()) throw new CheckinAbortError('page_changed')

    // Read real Client Hints metadata on HTTPS before applying the desktop-compatible UA marker.
    const uaMeta = await evaluate(
      `(async()=>{const d=navigator.userAgentData;if(!d||typeof d.getHighEntropyValues!=='function')return null;const h=await d.getHighEntropyValues(['architecture','bitness','model','platformVersion','fullVersionList','wow64']);return{brands:d.brands,platform:d.platform,mobile:d.mobile,...h}})()`,
    )
    const cleanBrands = (v: unknown): Array<{ brand: string; version: string }> =>
      Array.isArray(v)
        ? v.map(asRecord)
            .filter((r): r is { brand: string; version: string } =>
              Boolean(r && typeof r.brand === 'string' && r.brand.length <= 100 && typeof r.version === 'string' && r.version.length <= 40))
            .map((r) => ({ brand: r.brand, version: r.version }))
        : []
    const brands = cleanBrands(uaMeta.brands)
    const fullVersionList = cleanBrands(uaMeta.fullVersionList)
    if (
      brands.length > 0 && fullVersionList.length > 0
      && typeof uaMeta.platform === 'string' && uaMeta.platform !== ''
      && typeof uaMeta.platformVersion === 'string'
      && typeof uaMeta.architecture === 'string'
      && typeof uaMeta.model === 'string'
      && typeof uaMeta.mobile === 'boolean'
      && typeof uaMeta.bitness === 'string'
      && typeof uaMeta.wow64 === 'boolean'
    ) {
      const userAgent = `${rawUa.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, '').replace(/\bHeadlessChrome\//g, 'Chrome/')} ${COMPATIBILITY_MARKER}`
      await call('Emulation.setUserAgentOverride', {
        userAgent,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        userAgentMetadata: {
          brands,
          fullVersionList,
          platform: uaMeta.platform,
          platformVersion: uaMeta.platformVersion,
          architecture: uaMeta.architecture,
          model: uaMeta.model,
          mobile: uaMeta.mobile,
          bitness: uaMeta.bitness,
          wow64: uaMeta.wow64,
        },
      })
    }

    // Discard pre-override activity reads and reload with the compatible identity.
    for (const [id, entry] of requests) {
      if (entry.kind === 'activity') requests.delete(id)
    }
    const nav2 = await call('Page.navigate', { url: ACTIVITY_PAGE_URL })
    if (nav2.errorText) throw new CheckinAbortError('navigation_failed', 'reload error')
    if (!await waitForPage()) throw new CheckinAbortError('page_changed')

    const waitForActivity = async (afterOrder: number): Promise<TrackedRequest> => {
      for (;;) {
        check()
        const hit = [...requests.values()]
          .filter((entry) => entry.kind === 'activity' && entry.parsed && entry.order > afterOrder)
          .at(-1)
        if (hit) return hit
        await delay(100, undefined, { signal })
      }
    }

    let initial = await waitForActivity(0)
    const checkInitial = (entry: TrackedRequest): DoubaoSigninResult | undefined => {
      if (!entry.task) return failed('campaign_changed')
      if (entry.task.rewardFailed) return failed('reward_failed')
      if (entry.task.checkedInToday) {
        return {
          ok: true,
          alreadySigned: true,
          rewardAmount: 0,
          continuousDays: entry.task.continuousDays,
          date: entry.task.date ?? beijingDate(),
          reason: null,
          detail: null,
        }
      }
      return undefined
    }
    const shortCircuit = checkInitial(initial)
    if (shortCircuit) return shortCircuit

    // Locate the unique visible enabled「立即签到」button (at most 1 navigation recovery).
    let recoveredOnce = false
    let clickPoint: { x: number; y: number }
    for (;;) {
      check()
      const probe = await evaluate(buttonExpression(false))
      if (probe.wrongOrigin === true) {
        if (recoveredOnce) throw new CheckinAbortError('page_changed')
        recoveredOnce = true
        const prevOrder = sequence
        const recNav = await call('Page.navigate', { url: ACTIVITY_PAGE_URL })
        if (recNav.errorText) throw new CheckinAbortError('navigation_failed', 'recover error')
        if (!await waitForPage()) throw new CheckinAbortError('page_changed')
        initial = await waitForActivity(prevOrder)
        const afterRecover = checkInitial(initial)
        if (afterRecover) return afterRecover
        continue
      }
      if (typeof probe.count === 'number' && probe.count > 1) {
        throw new CheckinAbortError('button_unconfirmed', `count ${probe.count}`)
      }
      if (probe.count !== 1) {
        await delay(100, undefined, { signal })
        continue
      }
      const point = await evaluate(buttonExpression(true))
      if (point.wrongOrigin === true) {
        if (recoveredOnce) throw new CheckinAbortError('page_changed')
        recoveredOnce = true
        continue
      }
      if (
        point.blocked === true
        || point.count !== 1
        || typeof point.x !== 'number' || !Number.isFinite(point.x) || point.x < 0
        || typeof point.y !== 'number' || !Number.isFinite(point.y) || point.y < 0
      ) {
        throw new CheckinAbortError('button_unconfirmed')
      }
      clickPoint = { x: point.x, y: point.y }
      break
    }

    // Arm single-shot Fetch gate and send a trusted CDP mouse click.
    check()
    armed = true
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clickPoint.x, y: clickPoint.y })
    check()
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickPoint.x, y: clickPoint.y, button: 'left', buttons: 1, clickCount: 1 })
    check()
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickPoint.x, y: clickPoint.y, button: 'left', buttons: 0, clickCount: 1 })

    let claimDoneAt: number | undefined
    for (;;) {
      check()
      const claim = claimNetworkId ? requests.get(claimNetworkId) : undefined
      if (claim?.parsed && claim.payload) {
        const data = asRecord(claim.payload.data)
        if (!data || typeof data.idempotent !== 'boolean') {
          throw new CheckinAbortError('unconfirmed')
        }
        const rewardStatus = asFiniteNumber(data.reward_status)
        if (rewardStatus === 4) {
          throw new CheckinAbortError('reward_failed')
        }
        if (rewardStatus !== undefined && rewardStatus !== 3) {
          throw new CheckinAbortError('unconfirmed')
        }
        claimDoneAt ??= Date.now()
        const already = data.idempotent === true
        const rewardAmount = already ? 0 : Number(asFiniteNumber(data.reward_amount) ?? 0)
        const continuousDays = asFiniteNumber(data.continuous_days) ?? initial.task?.continuousDays ?? null
        const date = typeof data.checkin_date === 'string' && data.checkin_date !== '' ? data.checkin_date : beijingDate()

        const confirmed = [...requests.values()]
          .filter((entry) => entry.kind === 'activity' && entry.parsed && entry.order > (claim.responseOrder ?? Number.MAX_SAFE_INTEGER))
          .at(-1)
        if (confirmed) {
          if (!confirmed.task?.checkedInToday) throw new CheckinAbortError('unconfirmed')
          if (confirmed.task.rewardFailed) throw new CheckinAbortError('reward_failed')
          return {
            ok: true,
            alreadySigned: already,
            rewardAmount,
            continuousDays: confirmed.task.continuousDays ?? continuousDays,
            date: confirmed.task.date ?? date,
            reason: null,
            detail: null,
          }
        }
        if (options.verifyDetailFallback && Date.now() - claimDoneAt >= DETAIL_VERIFY_FALLBACK_MS) {
          const fallback = await options.verifyDetailFallback().catch(() => 'unknown' as const)
          if (fallback === 'reward_failed') throw new CheckinAbortError('reward_failed')
          if (fallback === 'signed') {
            return { ok: true, alreadySigned: already, rewardAmount, continuousDays, date, reason: null, detail: null }
          }
          throw new CheckinAbortError('unconfirmed')
        }
      }
      await delay(100, undefined, { signal })
    }
  } catch (error) {
    if (error instanceof CheckinAbortError) {
      return failed(error.reasonCode, error.detail)
    }
    if (forwarded > 0) {
      return failed('unconfirmed')
    }
    if (controller.signal.aborted || options.signal?.aborted) {
      return failed('timeout')
    }
    return failed('upstream_error')
  } finally {
    finished = true
    armed = false
    clearTimeout(timer)
    if (runtime) {
      runtime.cdp.onEvent = undefined
      await runtime.close().catch(() => {})
    }
  }
}
