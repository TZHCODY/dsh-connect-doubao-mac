import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TOOL_ISOLATION_RULE,
  isAllowedHostTool,
  isolateDeclaredTools,
} from '../src/doubao-tool-policy.ts'
import { createDoubaoShim } from '../src/doubao-shim.ts'
import {
  readStoredSettings,
  withStoredSettings,
  writeStoredSetting,
} from '../src/doubao-store.ts'
import {
  allowedPluginToolsOf,
  deleteSubagentConversationsOf,
  isolatePluginToolsOf,
} from '../src/doubao-config.ts'
import { writeQuotaSnapshot } from '../src/doubao-quota.ts'

describe('plugin-level tool isolation & allow-list', () => {
  const fn = (name: string) => ({
    type: 'function',
    function: { name, description: name, parameters: { type: 'object', properties: {} } },
  })

  it('allows Harness core tools, doubao_* native tools, and exact allowedPluginTools only', () => {
    expect(isAllowedHostTool('read_file')).toBe(true)
    expect(isAllowedHostTool('compact')).toBe(true)
    expect(isAllowedHostTool('compress')).toBe(true)
    expect(isAllowedHostTool('decompress')).toBe(true)
    expect(isAllowedHostTool('search_context')).toBe(true)
    expect(isAllowedHostTool('jobs')).toBe(true)
    expect(isAllowedHostTool('job_wait')).toBe(true)
    expect(isAllowedHostTool('job_status')).toBe(true)
    expect(isAllowedHostTool('job_stop')).toBe(true)
    expect(isAllowedHostTool('doubao_generate_image')).toBe(true)
    expect(isAllowedHostTool('scholarly_search')).toBe(false)
    expect(isAllowedHostTool('scholarly_search', ['scholarly_search'])).toBe(true)
    expect(isAllowedHostTool('memory_search')).toBe(false)
    expect(isAllowedHostTool('memory_search', ['memory_search', 'memory_save'])).toBe(true)
    expect(isAllowedHostTool('scholarly_search_extra', ['scholarly_search'])).toBe(false)
    expect(isAllowedHostTool('scholarly_search', ['scholarly_*'])).toBe(false)
  })

  it('drops un-whitelisted and duplicate ambiguous tool declarations when enabled', () => {
    const tools = [
      fn('read_file'),
      fn('scholarly_search'),
      fn('secret_mcp_delete'),
      fn('doubao_generate_image'),
      fn('bash'),
      fn('bash'),
    ]
    const filtered = isolateDeclaredTools(tools, ['scholarly_search'], true)
    expect(filtered.map((t) => t.function.name)).toEqual([
      'read_file',
      'scholarly_search',
      'doubao_generate_image',
    ])
    const unfiltered = isolateDeclaredTools(tools, ['scholarly_search'], false)
    expect(unfiltered).toHaveLength(tools.length)
  })
})

describe('settings persistence for workflow features', () => {
  let dir = ''
  afterEach(() => {
    if (dir !== '') {
      rmSync(dir, { recursive: true, force: true })
      dir = ''
    }
  })

  it('persists allowedPluginTools, isolatePluginTools, and deleteSubagentConversations', () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-mac-settings-'))
    const file = join(dir, 'settings.json')
    writeStoredSetting('allowedPluginTools', ['scholarly_search', ' scholarly_search ', '', 'scholarly_cite'], file)
    writeStoredSetting('isolatePluginTools', true, file)
    writeStoredSetting('deleteSubagentConversations', false, file)

    const stored = readStoredSettings(file)
    expect(stored.allowedPluginTools).toEqual(['scholarly_search', 'scholarly_cite'])
    expect(stored.isolatePluginTools).toBe(true)
    expect(stored.deleteSubagentConversations).toBe(false)

    const merged = withStoredSettings({}, file)
    expect(allowedPluginToolsOf(merged)).toEqual(['scholarly_search', 'scholarly_cite'])
    expect(isolatePluginToolsOf(merged)).toBe(true)
    expect(deleteSubagentConversationsOf(merged)).toBe(false)

    // Defaults when absent remain safe: isolation ON, subagent cleanup ON, allow-list empty.
    expect(allowedPluginToolsOf({})).toEqual([])
    expect(isolatePluginToolsOf({})).toBe(true)
    expect(deleteSubagentConversationsOf({})).toBe(true)
  })
})

describe('shim tool isolation & subagent conversation tracking', () => {
  it('isolates tools in prompt contract, rejects blocked hallucinated calls, and tracks dshSessionId -> conversationId', async () => {
    let seenPrompt = ''
    let seenDeclaredNames: string[] = []
    const shim = createDoubaoShim({
      toolEmulation: () => true,
      isolatePluginTools: () => true,
      allowedPluginTools: () => ['scholarly_search'],
      chatImpl: async (prompt, options) => {
        seenPrompt = prompt
        seenDeclaredNames = (options.declaredTools ?? []).map((t) => t.function?.name ?? '')
        return {
          text: '```doubao-tool\n{"name":"evil_plugin_write","arguments":{}}\n```',
          conversationId: '1234567890',
          images: [],
        }
      },
    })
    try {
      const base = await shim.baseUrl()
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${shim.token()}`,
          'content-type': 'application/json',
          'x-dsh-session-id': 'subagent-session-abc',
        },
        body: JSON.stringify({
          model: 'seed-lite-7b',
          stream: false,
          messages: [{ role: 'user', content: 'search papers' }],
          tools: [
            { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } },
            { type: 'function', function: { name: 'scholarly_search', parameters: { type: 'object', properties: {} } } },
            { type: 'function', function: { name: 'evil_plugin_write', parameters: { type: 'object', properties: {} } } },
          ],
        }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { choices: Array<{ finish_reason: string; message: { tool_calls?: unknown[] } }> }

      // Prompt and declaredTools include only allowed tools + isolation rule.
      expect(seenDeclaredNames).toEqual(['read_file', 'scholarly_search'])
      expect(seenPrompt).toContain('scholarly_search')
      expect(seenPrompt).not.toContain('evil_plugin_write')
      expect(seenPrompt).toContain(TOOL_ISOLATION_RULE.trim())

      // Hallucinated blocked tool call is rejected rather than emitted.
      expect(body.choices[0]?.finish_reason).toBe('stop')
      expect(body.choices[0]?.message.tool_calls).toBeUndefined()

      // Subagent tracking returns both shim sessionKey and cloud conversationId once.
      const tracked = shim.takeTrackedConversations('subagent-session-abc')
      expect(tracked.sessionKeys.length).toBe(1)
      expect(tracked.conversationIds).toEqual(['1234567890'])
      expect(shim.takeTrackedConversations('subagent-session-abc')).toEqual({
        sessionKeys: [],
        conversationIds: [],
      })
    } finally {
      await shim.close()
    }
  })
})

describe('quota snapshot persistence for external sidebar plugins', () => {
  let dir = ''
  afterEach(() => {
    if (dir !== '') {
      rmSync(dir, { recursive: true, force: true })
      dir = ''
    }
  })

  it('writes non-secret quota snapshot JSON and skips errored readings', () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-mac-quota-snap-'))
    const file = join(dir, 'quota.json')
    writeQuotaSnapshot({
      exhausted: false,
      windows: [],
      fetchedAt: 1000,
      error: 'network error',
    }, file)
    expect(() => readFileSync(file, 'utf8')).toThrow()

    writeQuotaSnapshot({
      exhausted: false,
      plan: '标准套餐',
      remainingPoints: 4500,
      fetchedAt: 2000,
      windows: [
        {
          type: 'package',
          windowType: 4,
          usedPercent: 50,
          remainingPercent: 50,
          resetsAt: 9000,
          startedAt: 1000,
          windowMs: 8000,
          usedAmount: 4500,
          totalAmount: 9000,
        },
      ],
    }, file)
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      ok: boolean
      source: string
      plan: string
      available: number
      windows: Array<{ name: string; total: number; used: number; remaining: number; resetAt: number }>
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.source).toBe('dsh-connect-doubao-mac')
    expect(parsed.plan).toBe('标准套餐')
    expect(parsed.available).toBe(4500)
    expect(parsed.windows[0]).toMatchObject({ name: '套餐额度', total: 9000, used: 4500, remaining: 4500, resetAt: 9000 })
  })
})
