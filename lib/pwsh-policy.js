// Three-state policy for the base runtime's pwsh tool.
//
//   off    - leave pwsh, its schema and its prompt text untouched (the default).
//   prefer - add one scoped prompt section asking the model to prefer another
//            visible shell when one can do the job (only while pwsh is visible
//            too; a hint naming an absent tool would mislead the model).
//   hide   - when another shell is visible, restrict pwsh out of that agent's
//            registrations (which also removes it from the model schema and
//            PTC bindings), clear its standalone prompt section with empty text
//            (so a Session that already admitted it withdraws it), and keep a
//            global guard that refuses a call from a scope not reconciled yet.
//
// Visibility is always checked per scope: another tool mounted for one agent
// never changes what a different agent sees, and an absent alternate shell
// leaves pwsh unchanged in all three modes.

import { SHELL_FAMILY_TOOL_NAMES } from './tool-bash/types/shell-family.js'
import { TERMINAL_ROW } from './shell-dialects.js'

/** The normal setting: no prompt, schema or guard change for pwsh. */
export const PWSH_POLICY_DEFAULT = 'off'
export const PWSH_POLICY_VALUES = Object.freeze(['off', 'prefer', 'hide'])
export const PWSH_POLICY_SECTION_NAME = 'tool:win-mb-pwsh-policy'
export const PWSH_POLICY_PREFER_TEXT = 'Other shell tools are available in this session. Prefer them over pwsh when they can do the job; use pwsh only when no other shell fits.'
export const PWSH_POLICY_HIDDEN_REASON = 'The pwsh tool is hidden because another shell tool is available in this session. Use that shell instead.'

/** Tool names that mean a shell other than pwsh is available to this scope. */
export const OTHER_SHELL_TOOL_NAMES = Object.freeze([...new Set([
  ...SHELL_FAMILY_TOOL_NAMES,
  TERMINAL_ROW.toolName,
  'bash',
  'terminal_open', 'terminal_send', 'terminal_read',
  'terminal_signal', 'terminal_close', 'terminal_list',
])])

const ALTERNATE_SHELLS = new Set(OTHER_SHELL_TOOL_NAMES)
const PWSH_TOOL_NAME = 'pwsh'
const PWSH_TOOL_SECTION_NAME = 'tool:pwsh'

function normalizeMode(value) {
  return PWSH_POLICY_VALUES.includes(value) ? value : PWSH_POLICY_DEFAULT
}

/**
 * Whether a tool is visible to one scope. dsh 0.4 added getRegistration(): it
 * reports the registration after inherited restrictions without going through
 * the selected root (a PTC root's getAll only lists run_code). dsh 0.3 has no
 * such method, so its native root's getAll is the visibility answer there.
 */
export function hasVisibleTool(tools, scope, name) {
  if (tools === null || tools === undefined) return false
  try {
    if (typeof tools.getRegistration === 'function') return tools.getRegistration(name, scope) !== undefined
    // dsh 0.3 has no public getRegistration(): the same per-scope lookup is the
    // service's own `registered` method (the one 0.4 was renamed from), which
    // still skips the selected root, so a PTC root whose getAll lists only
    // run_code does not hide every registration from the policy.
    if (typeof tools.registered === 'function') return tools.registered(name, scope) !== undefined
    if (typeof tools.getAll !== 'function') return false
    const visible = tools.getAll(scope)
    return Array.isArray(visible) && visible.some((tool) => tool?.name === name)
  } catch {
    return false
  }
}

/** Whether any non-pwsh shell tool is visible to this scope right now. */
export function otherShellAvailable(tools, scope) {
  for (const name of ALTERNATE_SHELLS) {
    if (hasVisibleTool(tools, scope, name)) return true
  }
  return false
}

function sectionOrder(systemPrompt) {
  try {
    if (typeof systemPrompt.getSectionOrder === 'function') {
      const order = systemPrompt.getSectionOrder('TOOL_PWSH')
      if (Number.isFinite(order)) return order + 0.5
    }
  } catch {
    // A registry without this optional placement API keeps the fallback.
  }
  return 1010.5
}

/**
 * Install the policy on one core-row context. Returns a controller used by the
 * row's effect cleanup; tests can call reconcile() after mutating visibility.
 * The readMode callback is read on every prompt assembly, tool guard and
 * reconcile, deliberately never snapshotted, because the setting is volatile.
 */
export function installPwshPolicy(ctx, readMode, options = {}) {
  const tools = ctx?.get?.('tools') ?? ctx?.tools
  const systemPrompt = ctx?.systemPrompt
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const knownAgents = new Set()
  const restrictions = new Map()
  const cleanup = []
  let closed = false
  let scheduled = false

  const listen = (event, handler) => {
    if (typeof ctx.on !== 'function') return
    const off = ctx.on(event, handler)
    if (typeof off === 'function') cleanup.push(off)
  }
  const addCleanup = (off) => { if (typeof off === 'function') cleanup.push(off) }

  const mode = () => normalizeMode(typeof readMode === 'function' ? readMode() : readMode)
  const alternative = (scope) => otherShellAvailable(tools, scope)

  function releaseAgent(agent) {
    const off = restrictions.get(agent)
    if (off === undefined) return
    restrictions.delete(agent)
    try { if (typeof off === 'function') off() } catch (error) {
      warn('pwsh-policy-restrict', 'could not release a pwsh restriction: ' + String(error?.message ?? error))
    }
  }

  function reconcileAgent(agent) {
    if (closed || agent === null || agent === undefined) return
    let wanted = false
    try { wanted = mode() === 'hide' && alternative(agent) } catch { wanted = false }
    if (!wanted) { releaseAgent(agent); return }
    if (restrictions.has(agent)) return
    // Restricting a name the scope never inherited throws. In that composition
    // there is no pwsh to hide, so it is a clean no-op.
    if (!hasVisibleTool(tools, agent, PWSH_TOOL_NAME)) return
    let scopedTools
    try { scopedTools = agent.ctx?.get?.('tools') } catch { scopedTools = undefined }
    if (typeof scopedTools?.restrict !== 'function') return
    let off
    try {
      off = scopedTools.restrict({ deny: [PWSH_TOOL_NAME] })
    } catch (error) {
      warn('pwsh-policy-restrict', 'could not restrict pwsh for an agent (' + String(error?.message ?? error) + ')')
      return
    }
    if (closed) { try { off?.() } catch { /* the row is already going away */ } return }
    restrictions.set(agent, off)
  }

  function reconcile() {
    if (closed) return
    let registered = []
    try {
      const registry = ctx.get?.('agents')
      if (typeof registry?.list === 'function') registered = registry.list()
    } catch { /* an agent registry is optional on minimal fixtures */ }
    for (const agent of registered) knownAgents.add(agent)
    for (const agent of [...knownAgents]) reconcileAgent(agent)
  }

  function schedule() {
    if (closed || scheduled) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; if (!closed) reconcile() })
  }

  if (typeof systemPrompt?.section === 'function') {
    addCleanup(systemPrompt.section({
      name: PWSH_POLICY_SECTION_NAME,
      order: sectionOrder(systemPrompt),
      text: (context) => {
        if (closed || mode() !== 'prefer') return ''
        const scope = context?.scope
        return alternative(scope) && hasVisibleTool(tools, scope, PWSH_TOOL_NAME) ? PWSH_POLICY_PREFER_TEXT : ''
      },
    }))
  }

  // A restriction removes the tool entry and its guidance, but the official
  // tool-pwsh registers its exit-status section independently. Clear that
  // section's text for a hidden scope only: omitting an already admitted
  // section leaves its instructions in place, while empty text withdraws them
  // in the Session. Other scopes and other sections are returned untouched.
  listen('system-prompt/assemble', async (assembly, context, next) => {
    const transformed = await next()
    if (closed) return transformed
    let hidden = false
    try { hidden = mode() === 'hide' && alternative(context?.scope) } catch { hidden = false }
    if (!hidden || !Array.isArray(transformed?.sections)) return transformed
    let changed = false
    const sections = transformed.sections.map((section) => {
      if (section?.name !== PWSH_TOOL_SECTION_NAME) return section
      changed = true
      return { ...section, text: '' }
    })
    if (!changed) return transformed
    return { ...transformed, sections }
  })

  // The guard closes the tiny window between a settings write and reconciliation
  // (and covers callers that never got restricted). A restricted tool already
  // fails as unknown before reaching the guard, which is fine: both refuse.
  if (typeof tools?.guard === 'function') {
    addCleanup(tools.guard((execution) => {
      if (execution?.name !== PWSH_TOOL_NAME) return undefined
      let hidden = false
      try { hidden = mode() === 'hide' && alternative(execution.agent) } catch { hidden = false }
      return hidden ? PWSH_POLICY_HIDDEN_REASON : undefined
    }))
  }

  listen('agent/created', ({ agent } = {}) => {
    if (agent === null || agent === undefined) return
    knownAgents.add(agent)
    reconcileAgent(agent)
  })
  listen('agent/disposed', ({ agent } = {}) => {
    knownAgents.delete(agent)
    releaseAgent(agent)
  })
  listen('settings/document-updated', schedule)
  listen('tools/change', schedule)

  reconcile()

  return {
    reconcile,
    dispose() {
      if (closed) return
      closed = true
      for (const off of cleanup.splice(0)) { try { off() } catch { /* already disposed */ } }
      for (const agent of [...restrictions.keys()]) releaseAgent(agent)
      knownAgents.clear()
    },
  }
}
