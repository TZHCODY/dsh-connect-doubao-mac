import { afterEach, describe, expect, it, vi } from 'vitest'

const loadCredsMock = vi.fn(() => ({
  ok: true,
  header: 'sessionid=s; sid_tt=t',
  pairs: new Map([['sessionid', 's'], ['sid_tt', 't']]),
}))
vi.mock('../src/doubao-auth.ts', () => ({
  loadDoubaoCredentials: () => loadCredsMock(),
}))
vi.mock('../src/doubao-account-http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-account-http.ts')>()
  return {
    ...actual,
    buildHeaders: () => ({ 'content-type': 'application/json' }),
    absorbSetCookies: () => {},
    browserFingerprint: () => null,
  }
})

import { CAMPAIGN_TIMEOUT_MS, doubaoCheckinView, doubaoSignin, invalidateCheckinCache } from '../src/doubao-checkin.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  invalidateCheckinCache()
})

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('doubaoCheckinView & doubaoSignin pre-check / resilience', () => {
  it('attaches a 15s timeout signal to campaign detail fetch requests', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return jsonResponse(200, {
        code: 0,
        data: {
          tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: false, continuous_days: 3 } }],
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(true)
    expect(v.state).toBe('unsigned')
    expect(v.continuousDays).toBe(3)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(CAMPAIGN_TIMEOUT_MS).toBe(15_000)
  })

  it('returns reason=network_error instead of throwing on network failure / timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('socket hang up') }))
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('network_error')
    expect(v.detail).toBeNull()
  })

  it('classifies business code 710012001 as login_expired and skips browser launch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { code: 710012001, message: '登录状态无效' })))
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('login_expired')

    const browserImpl = vi.fn()
    const r = await doubaoSignin({ browserImpl })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('login_expired')
    expect(browserImpl).not.toHaveBeenCalled()
  })

  it('short-circuits already signed day without launching browser', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, {
      code: 0,
      data: {
        tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: true, continuous_days: 9, last_checkin_date: '2026-12-31' } }],
      },
    })))
    const browserImpl = vi.fn()
    const r = await doubaoSignin({ browserImpl })
    expect(r).toEqual({
      ok: true,
      alreadySigned: true,
      rewardAmount: 0,
      continuousDays: 9,
      date: '2026-12-31',
      reason: null,
      detail: null,
    })
    expect(browserImpl).not.toHaveBeenCalled()
  })

  it('forwards msToken and web_tab_id query params when credentials carry cookie pairs', async () => {
    loadCredsMock.mockReturnValueOnce({
      ok: true,
      header: 'msToken=tok-abc',
      pairs: new Map([['msToken', 'tok-abc']]),
    })
    let seenUrl = ''
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      seenUrl = String(url)
      return jsonResponse(200, { code: 0, data: { tasks: [] } })
    }))
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(true)
    const parsed = new URL(seenUrl)
    expect(parsed.searchParams.get('msToken')).toBe('tok-abc')
    expect(parsed.searchParams.get('web_tab_id')).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('classifies 710010702 as client_required', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { code: 710010702, msg: '系统错误' })))
    const v = await doubaoCheckinView({ force: true })
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('client_required')
  })

  it('delegates unsigned day to browserImpl and propagates result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, {
      code: 0,
      data: {
        tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: false, continuous_days: 4 } }],
      },
    })))
    const browserImpl = vi.fn(async () => ({
      ok: true,
      alreadySigned: false,
      rewardAmount: 200,
      continuousDays: 5,
      date: '2026-12-31',
      reason: null,
      detail: null,
    }))
    const r = await doubaoSignin({ browserImpl })
    expect(browserImpl).toHaveBeenCalledTimes(1)
    expect(r.ok).toBe(true)
    expect(r.rewardAmount).toBe(200)
    expect(r.continuousDays).toBe(5)
  })
})
