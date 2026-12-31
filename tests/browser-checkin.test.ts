import { describe, expect, it, vi } from 'vitest'
import {
  ACTIVITY_ORIGIN,
  CAMPAIGN_CHECKIN_PATH,
  CAMPAIGN_DETAIL_PATH,
  CAMPAIGN_GROUP_CODE,
  browserCheckin,
  type CheckinBrowserRuntime,
  type CheckinCdpClient,
} from '../src/doubao-browser-checkin.ts'
import { registerAutoCheckin } from '../src/doubao-auto-checkin.ts'

const creds = {
  ok: true,
  header: 'sessionid=s1; sid_tt=t1; passport_csrf_token=c1',
  pairs: new Map([
    ['sessionid', 's1'],
    ['sid_tt', 't1'],
    ['passport_csrf_token', 'c1'],
  ]),
}

interface MockOpts {
  initialDetail?: Record<string, unknown>
  claimResponse?: { status: number; body: Record<string, unknown> }
  confirmDetail?: Record<string, unknown>
  buttonCount?: number
  sendDuplicateClaim?: boolean
  hangAfterClaim?: boolean
}

function makeMockRuntime(opts: MockOpts) {
  const sessionId = 'sess-1'
  const targetId = 'tgt-1'
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const responseBodies = new Map<string, string>()
  let navCount = 0
  let closed = false
  let claimSeq = 0
  let continuedClaims = 0
  let blockedClaims = 0
  let mouseClicks = 0

  const emitActivity = (id: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload)
    responseBodies.set(id, body)
    cdp.onEvent?.({
      method: 'Network.requestWillBeSent',
      sessionId,
      params: {
        requestId: id,
        request: {
          url: `${ACTIVITY_ORIGIN}${CAMPAIGN_DETAIL_PATH}`,
          method: 'POST',
          postData: JSON.stringify({ campaign_group_code: CAMPAIGN_GROUP_CODE }),
        },
      },
    })
    cdp.onEvent?.({
      method: 'Network.responseReceived',
      sessionId,
      params: { requestId: id, response: { status: 200 } },
    })
    cdp.onEvent?.({
      method: 'Network.loadingFinished',
      sessionId,
      params: { requestId: id },
    })
  }

  const cdp: CheckinCdpClient = {
    onEvent: undefined,
    call: async (method, params = {}) => {
      calls.push({ method, params })
      if (method === 'Browser.getVersion') {
        return { userAgent: 'Mozilla/5.0 HeadlessChrome/147.0.0.0 Safari/537.36' }
      }
      if (method === 'Page.navigate') {
        navCount += 1
        if (navCount === 2) {
          queueMicrotask(() => {
            emitActivity('act-1', opts.initialDetail ?? {
              code: 0,
              data: {
                tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: false, continuous_days: 5 } }],
              },
            })
          })
        }
        return { frameId: 'f1' }
      }
      if (method === 'Network.getResponseBody') {
        return { body: responseBodies.get(String(params.requestId)) ?? '{}', base64Encoded: false }
      }
      if (method === 'Fetch.continueRequest') {
        continuedClaims += 1
        const netId = `claim-${claimSeq}`
        const status = opts.claimResponse?.status ?? 200
        const bodyObj = opts.claimResponse?.body ?? {
          code: 0,
          data: { idempotent: false, reward_amount: 200, reward_status: 3, continuous_days: 6, checkin_date: '2026-12-31' },
        }
        if (!opts.hangAfterClaim) {
          queueMicrotask(() => {
            responseBodies.set(netId, JSON.stringify(bodyObj))
            cdp.onEvent?.({
              method: 'Network.requestWillBeSent',
              sessionId,
              params: {
                requestId: netId,
                request: {
                  url: `${ACTIVITY_ORIGIN}${CAMPAIGN_CHECKIN_PATH}`,
                  method: 'POST',
                  postData: JSON.stringify({ scene: CAMPAIGN_GROUP_CODE }),
                },
              },
            })
            cdp.onEvent?.({
              method: 'Network.responseReceived',
              sessionId,
              params: { requestId: netId, response: { status } },
            })
            cdp.onEvent?.({
              method: 'Network.loadingFinished',
              sessionId,
              params: { requestId: netId },
            })
            if (opts.confirmDetail !== undefined || status === 200 && bodyObj.code === 0) {
              emitActivity('act-2', opts.confirmDetail ?? {
                code: 0,
                data: {
                  tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: true, continuous_days: 6, last_checkin_date: '2026-12-31' } }],
                },
              })
            }
          })
        }
        return {}
      }
      if (method === 'Fetch.failRequest') {
        blockedClaims += 1
        return {}
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        mouseClicks += 1
        const emitPause = () => {
          claimSeq += 1
          const netId = `claim-${claimSeq}`
          cdp.onEvent?.({
            method: 'Fetch.requestPaused',
            sessionId,
            params: {
              requestId: `pause-${claimSeq}`,
              networkId: netId,
              request: {
                url: `${ACTIVITY_ORIGIN}${CAMPAIGN_CHECKIN_PATH}?aid=497858`,
                method: 'POST',
                postData: JSON.stringify({ scene: CAMPAIGN_GROUP_CODE }),
              },
            },
          })
        }
        queueMicrotask(() => {
          emitPause()
          if (opts.sendDuplicateClaim) emitPause()
        })
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '')
        if (expr.includes('document.readyState')) {
          return { result: { value: { ready: true, activityPage: true, wrongOrigin: false } } }
        }
        if (expr.includes('navigator.userAgentData')) {
          return {
            result: {
              value: {
                brands: [{ brand: 'Chromium', version: '147' }],
                fullVersionList: [{ brand: 'Chromium', version: '147.0.0.0' }],
                platform: 'macOS',
                platformVersion: '15.0',
                architecture: 'arm',
                model: '',
                mobile: false,
                bitness: '64',
                wow64: false,
              },
            },
          }
        }
        if (expr.includes('scrollIntoView')) {
          return { result: { value: { count: opts.buttonCount ?? 1, x: 120, y: 240 } } }
        }
        if (expr.includes('立即签到')) {
          return { result: { value: { count: opts.buttonCount ?? 1 } } }
        }
      }
      return {}
    },
    close: () => { closed = true },
  }

  const runtime: CheckinBrowserRuntime = {
    cdp,
    sessionId,
    targetId,
    isClosed: () => closed,
    close: async () => { closed = true },
  }

  return {
    runtime,
    calls,
    stats: () => ({ continuedClaims, blockedClaims, mouseClicks, closed }),
  }
}

describe('browserCheckin official activity page flow', () => {
  it('completes check-in via trusted click, injects compatible UA, blocks duplicates, and verifies follow-up detail', async () => {
    const mock = makeMockRuntime({ sendDuplicateClaim: true })
    const res = await browserCheckin({
      credentials: creds,
      launch: async () => mock.runtime,
      timeoutMs: 5_000,
    })
    expect(res).toEqual({
      ok: true,
      alreadySigned: false,
      rewardAmount: 200,
      continuousDays: 6,
      date: '2026-12-31',
      reason: null,
      detail: null,
    })
    expect(mock.stats().mouseClicks).toBe(1)
    expect(mock.stats().continuedClaims).toBe(1)
    expect(mock.stats().blockedClaims).toBe(1)
    expect(mock.stats().closed).toBe(true)

    const uaCall = mock.calls.find((c) => c.method === 'Emulation.setUserAgentOverride')
    expect(String(uaCall?.params.userAgent)).toContain('SamanthaDoubao/2.38.18')
    expect(String(uaCall?.params.userAgent)).not.toContain('HeadlessChrome/')

    const cookieCall = mock.calls.find((c) => c.method === 'Network.setCookies')
    const cookies = cookieCall?.params.cookies as Array<{ name: string; httpOnly: boolean }>
    expect(cookies.find((c) => c.name === 'sessionid')?.httpOnly).toBe(true)
    expect(cookies.find((c) => c.name === 'passport_csrf_token')?.httpOnly).toBe(false)
  })

  it('skips clicking when activity detail already shows checked_in_today=true', async () => {
    const mock = makeMockRuntime({
      initialDetail: {
        code: 0,
        data: {
          tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: true, continuous_days: 12, last_checkin_date: '2026-12-31' } }],
        },
      },
    })
    const res = await browserCheckin({ credentials: creds, launch: async () => mock.runtime, timeoutMs: 5_000 })
    expect(res.ok).toBe(true)
    expect(res.alreadySigned).toBe(true)
    expect(mock.stats().mouseClicks).toBe(0)
    expect(mock.stats().continuedClaims).toBe(0)
  })

  it('returns campaign_changed or reward_failed without clicking', async () => {
    const noTask = makeMockRuntime({ initialDetail: { code: 0, data: { tasks: [] } } })
    const r1 = await browserCheckin({ credentials: creds, launch: async () => noTask.runtime, timeoutMs: 5_000 })
    expect(r1.ok).toBe(false)
    expect(r1.reason).toBe('campaign_changed')
    expect(noTask.stats().mouseClicks).toBe(0)

    const badReward = makeMockRuntime({
      initialDetail: {
        code: 0,
        data: {
          tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: false, reward_status: 4 } }],
        },
      },
    })
    const r2 = await browserCheckin({ credentials: creds, launch: async () => badReward.runtime, timeoutMs: 5_000 })
    expect(r2.ok).toBe(false)
    expect(r2.reason).toBe('reward_failed')
    expect(badReward.stats().mouseClicks).toBe(0)
  })

  it('returns unconfirmed (never retryable timeout) if claim was forwarded and page hangs', async () => {
    const mock = makeMockRuntime({ hangAfterClaim: true })
    const res = await browserCheckin({ credentials: creds, launch: async () => mock.runtime, timeoutMs: 400 })
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('unconfirmed')
    expect(mock.stats().continuedClaims).toBe(1)
    expect(mock.stats().closed).toBe(true)
  })

  it('classifies upstream 710010702 from the official page claim response as client_required', async () => {
    const mock = makeMockRuntime({ claimResponse: { status: 200, body: { code: 710010702 } } })
    const res = await browserCheckin({ credentials: creds, launch: async () => mock.runtime, timeoutMs: 5_000 })
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('client_required')
    expect(res.detail).toBe('code 710010702')
  })

  it('refuses ambiguous multiple sign-in buttons without clicking', async () => {
    const mock = makeMockRuntime({ buttonCount: 2 })
    const res = await browserCheckin({ credentials: creds, launch: async () => mock.runtime, timeoutMs: 5_000 })
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('button_unconfirmed')
    expect(mock.stats().mouseClicks).toBe(0)
  })
})

describe('auto-checkin duplicate-prevention guard', () => {
  it('stops the day immediately on unconfirmed, reward_failed, browser_missing, or manual markFailed', async () => {
    let now = Date.parse('2026-12-31T02:00:00Z')
    for (const reason of ['unconfirmed', 'reward_failed', 'browser_missing']) {
      const signin = vi.fn().mockResolvedValue({
        ok: false, alreadySigned: false, rewardAmount: 0, continuousDays: null, date: null, reason, detail: null,
      })
      const handle = registerAutoCheckin({ enabled: () => true, signin, now: () => now })
      await handle.tick()
      expect(handle.state().done).toBe(true)
      expect(handle.state().outcome).toBe('failed')
      expect(handle.state().reason).toBe(reason)
      now += 2 * 3600_000
      await handle.tick()
      expect(signin).toHaveBeenCalledTimes(1)
      handle.dispose()
    }

    const manualMock = vi.fn()
    const handle = registerAutoCheckin({ enabled: () => true, signin: manualMock, now: () => now })
    handle.markFailed('unconfirmed')
    await handle.tick()
    expect(manualMock).not.toHaveBeenCalled()
    expect(handle.state().done).toBe(true)
    expect(handle.state().reason).toBe('unconfirmed')
    handle.dispose()
  })
})
