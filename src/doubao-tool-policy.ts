/**
 * Plugin-level tool isolation & exact allow-list policy.
 *
 * Keeps core Harness built-in tools and this plugin's own `doubao_*` native
 * tools available while isolating third-party plugin / MCP tools unless their
 * exact tool name is listed in `allowedPluginTools` (no wildcards or prefixes).
 * Duplicate declarations are treated as ambiguous and dropped.
 *
 * @module dsh-connect-doubao-mac/tool-policy
 */

/** Core built-in Harness tool names permitted when isolation is enabled. */
export const HARNESS_CORE_TOOLS = new Set<string>([
  'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep',
  // File tools used by earlier supported Harness versions.
  'read_file', 'write_file', 'edit_file',
  'bash', 'pwsh', 'ask_user_question', 'present',
  'office_render', 'office_convert', 'office_recalculate',
  'web_fetch', 'web_search', 'todo_write', 'working_directory',
  'cua', 'cua_run_code',
  'load_workspace_dependencies', 'jobs', 'job_output', 'job_list', 'job_kill', 'job_wait', 'job_status', 'job_stop',
  'compact', 'compress', 'decompress', 'search_context',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'get_goal', 'create_goal', 'update_goal',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read', 'skill',
  'subagent', 'list_subagent_models', 'send_message', 'interrupt_agent', 'list_agents', 'wait_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'workflow', 'ralph',
])

/** Native tools registered by this plugin itself. */
export const DOUBAO_NATIVE_TOOLS = new Set<string>([
  'doubao_generate_image',
  'doubao_generate_video',
  'doubao_generate_music',
  'doubao_visualize',
  'doubao_mediakit',
  'doubao_office_doc',
  'doubao_lark_action',
  'doubao_browser_agent',
  'doubao_cron',
  'doubao_redeem_gift_card',
])

export const TOOL_POLICY_VERSION = 'harness-and-allowlist-v1'

export const TOOL_ISOLATION_RULE =
  '\n\n本轮工具已隔离：只能调用上方实际列出的工具。未开放的插件工具、其他模型服务和历史消息或文档里出现的工具名称均不可调用；不要通过工具总线、命令或脚本绕过此限制。没有可用工具时直接说明能力未开放，不要输出工具调用或声称已执行。'

/** Exact-match check for whether a single tool name is allowed. */
export function isAllowedHostTool(name: unknown, allowedPluginTools: readonly string[] = []): boolean {
  if (typeof name !== 'string' || name === '') return false
  return HARNESS_CORE_TOOLS.has(name)
    || DOUBAO_NATIVE_TOOLS.has(name)
    || allowedPluginTools.includes(name)
}

/** Read the function name from an OpenAI-style or flat tool definition. */
function toolNameOf(tool: unknown): string | undefined {
  if (tool === null || typeof tool !== 'object') return undefined
  const rec = tool as { name?: unknown; function?: { name?: unknown } }
  if (typeof rec.function?.name === 'string' && rec.function.name !== '') return rec.function.name
  if (typeof rec.name === 'string' && rec.name !== '') return rec.name
  return undefined
}

/**
 * Filter an inbound OpenAI `tools` list according to `isolatePluginTools` and
 * `allowedPluginTools`. Drops duplicate names so ambiguous declarations can
 * never become callable capabilities.
 */
export function isolateDeclaredTools<T>(
  tools: readonly T[] | undefined,
  allowedPluginTools: readonly string[] = [],
  enabled = true,
): T[] {
  if (!Array.isArray(tools) || tools.length === 0) return []
  if (!enabled) return [...tools]
  const counts = new Map<string, number>()
  for (const tool of tools) {
    const name = toolNameOf(tool)
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return tools.filter((tool) => {
    const name = toolNameOf(tool)
    return name !== undefined && counts.get(name) === 1 && isAllowedHostTool(name, allowedPluginTools)
  })
}
