import { createHash, randomUUID } from 'node:crypto'
import { decideAttention } from './attention.mjs'
import { loadConfig } from './config.mjs'
import { memoryKey, readObservations } from './memory.mjs'
import { generatePreparation, noteDestination, preparationUnavailable } from './note-preparation.mjs'
import { selectAhead } from './proactive-content.mjs'
import { recentTurns } from './proactive.mjs'
import { workingContext } from './screen.mjs'
import { mutateState, NO_STATE_CHANGE, readState } from './store.mjs'

const DAY = 86400000
let job
let preparing = false
let deviceUnavailableUntil = 0

function binding(cfg, state) {
  // Changing providers must never silently turn local inference into a remote request.
  const { baseUrl, model } = noteDestination(cfg)
  const destinationKey = createHash('sha256').update(JSON.stringify([baseUrl, model])).digest('hex')
  return { destination: baseUrl || model ? 'provider' : 'device', destinationKey, enabled: state.ahead?.destinationKey === destinationKey }
}

function allowed(cfg, state) {
  return cfg.proactive?.enabled && cfg.memory?.enabled && cfg.memory.inject !== false && binding(cfg, state).enabled
}

function unavailable(destination) {
  if (!destination.baseUrl && !destination.model && Date.now() < deviceUnavailableUntil) return 'device_unavailable'
  return preparationUnavailable(destination)
}

export function aheadSettings(cfg, state) {
  const settings = binding(cfg, state)
  let status = null
  if (settings.enabled) {
    if (!allowed(cfg, state)) status = 'paused'
    else if (aheadReady(cfg, state)) status = 'ready'
    else if (preparing && !job.signal.aborted) status = 'preparing'
    else status = unavailable(noteDestination(cfg)) ?? (Date.now() - state.ahead.failedAt < DAY ? 'failed' : 'waiting')
  }
  return { ...settings, status }
}

export function aheadReady(cfg, state) {
  const item = state.ahead?.item
  return Boolean(item && item.until > Date.now() && allowed(cfg, state) && (!item.screenId || cfg.screen?.enabled))
}

export function cancelAhead() {
  job?.abort()
}

export async function setAhead(cfg, enabled, destinationKey) {
  if (enabled && destinationKey !== binding(cfg, {}).destinationKey) return false
  await mutateState(s => {
    if (enabled && s.ahead?.destinationKey === destinationKey) return NO_STATE_CHANGE
    cancelAhead()
    deviceUnavailableUntil = 0
    // Keep the small, text-free attempt history across toggles.
    s.ahead = { attempts: s.ahead?.attempts ?? [], ...(enabled ? { destinationKey } : {}) }
  })
  return true
}

export async function dismissAhead(id) {
  await mutateState(s => {
    if (!id || s.ahead?.item?.id !== id) return NO_STATE_CHANGE
    delete s.ahead.item
  })
}

async function select(cfg, state, screen, { current, exclude } = {}) {
  const facts = (await readObservations()).filter(f => f.kind === 'project' && (!current || f.id === current.anchorId))
  if (!facts.length) return null
  const turns = await recentTurns(cfg, state)
  return selectAhead({ cfg, state, facts, turns, screen, exclude, reviewScreenId: current?.screenId })
}

// Re-read permissions and supporting evidence on publication and explicit reveal.
// No chat, screenshot, OCR, app title or duplicate copy of the project is stored with the draft.
async function recheck(item) {
  const [cfg, state] = await Promise.all([loadConfig(), readState()])
  if (!allowed(cfg, state) || item.until <= Date.now()) return
  const screen = await workingContext()
  const match = await select(cfg, state, screen, { current: item })
  if (match && memoryKey(match.anchorId, match.text) === item.memoryKey &&
      (match.reason === 'recurring' || match.screenId === item.screenId)) return match.text
}

export async function readAheadItem(state) {
  const item = state.ahead?.item
  if (!item) return null
  const project = await recheck(item)
  if (!project) {
    await dismissAhead(item.id)
    return null
  }
  const latest = await readState()
  if (latest.ahead?.item?.id !== item.id || !aheadReady(await loadConfig(), latest)) return null
  const { id, kind, text, reason } = item
  return { id, kind, text, project, reason }
}

export async function prepareAhead(busyConversations) {
  if (job) return
  job = new AbortController()
  const signal = AbortSignal.any([job.signal, AbortSignal.timeout(45000)])
  try {
    const [cfg, state] = await Promise.all([loadConfig(), readState()])
    if (state.ahead?.item && await readAheadItem(state)) return
    if (!allowed(cfg, state) || state.notes?.some(note => note.preparation?.status === 'preparing')) return
    const destination = noteDestination(cfg)
    if (unavailable(destination)) return
    const now = Date.now()
    const attempts = (state.ahead.attempts ?? []).filter(a => now - a.at < (a.prepared ? 7 : 1) * DAY)
    if (attempts.filter(a => now - a.at < DAY).length >= 3) return
    const screen = await workingContext()
    if (!decideAttention(cfg, state, { screen, busyConversations }).allow) return
    const exclude = new Set(attempts.map(a => a.key))
    const match = await select(cfg, state, screen, { exclude })
    if (!match || signal.aborted) return
    const { key, anchorId, reason, screenId } = match
    const item = { id: randomUUID(), key, anchorId, reason, screenId, memoryKey: memoryKey(anchorId, match.text), until: now + DAY }
    const ownsAttempt = s => {
      const last = s.ahead?.attempts?.at(-1)
      return last?.key === key && last.at === now && !last.prepared
    }
    // Charge before inference. A restart, abstention or broken provider cannot cause a retry loop.
    const reserved = await mutateState(s => {
      if (signal.aborted || !allowed(cfg, s) || s.ahead.item || !decideAttention(cfg, s, { screen, busyConversations }).allow) return NO_STATE_CHANGE
      s.ahead.attempts = [...attempts, { key, at: now }]
      delete s.ahead.failedAt
    })
    if (signal.aborted || !ownsAttempt(reserved)) return
    if (!await recheck(item) || signal.aborted) return
    preparing = true
    let result
    try {
      result = await generatePreparation({ project: match.text }, destination, signal)
    } catch (error) {
      if (job.signal.aborted) return
      // EX_UNAVAILABLE means the helper never began inference. Back off while
      // Apple Intelligence downloads its model, without spending a daily attempt.
      const unsupported = !destination.baseUrl && [69, 'ENOENT', 'EACCES'].includes(error.code)
      await mutateState(s => {
        if (job.signal.aborted || !allowed(cfg, s) || !ownsAttempt(s)) return NO_STATE_CHANGE
        if (unsupported) {
          deviceUnavailableUntil = Date.now() + 30 * 60000
          s.ahead.attempts.pop()
        } else s.ahead.failedAt = Date.now()
      })
      return
    }
    if (!result || signal.aborted) return
    if (!await recheck(item)) return
    await mutateState(s => {
      if (signal.aborted || !allowed(cfg, s) || !ownsAttempt(s) || item.until <= Date.now()) return NO_STATE_CHANGE
      s.ahead.attempts.at(-1).prepared = true
      s.ahead.item = { ...item, kind: result.kind, text: result.text }
    })
  } finally {
    preparing = false
    job = undefined
  }
}
