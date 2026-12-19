import { createHash, randomUUID } from 'node:crypto'
import { decideAttention } from './attention.mjs'
import { loadConfig } from './config.mjs'
import { memoryKey, readObservations } from './memory.mjs'
import { generatePreparation, noteDestination } from './note-preparation.mjs'
import { selectAhead } from './proactive-content.mjs'
import { recentTurns } from './proactive.mjs'
import { workingContext } from './screen.mjs'
import { mutateState, NO_STATE_CHANGE, readState } from './store.mjs'

const DAY = 86400000
let job

export function aheadSettings(cfg, state) {
  // Changing providers must never silently turn local inference into a remote request.
  const { baseUrl, model } = noteDestination(cfg)
  const destinationKey = createHash('sha256').update(JSON.stringify([baseUrl, model])).digest('hex')
  return { destination: baseUrl || model ? 'provider' : 'device', destinationKey, enabled: state.ahead?.destinationKey === destinationKey }
}

function allowed(cfg, state) {
  return cfg.proactive?.enabled && cfg.memory?.enabled && cfg.memory.inject !== false && aheadSettings(cfg, state).enabled
}

export function aheadReady(cfg, state) {
  const item = state.ahead?.item
  return Boolean(item && item.until > Date.now() && allowed(cfg, state) && (!item.screenId || cfg.screen?.enabled))
}

export function cancelAhead() {
  job?.abort()
}

export async function setAhead(cfg, enabled, destinationKey) {
  if (enabled && destinationKey !== aheadSettings(cfg, {}).destinationKey) return false
  await mutateState(s => {
    if (enabled && s.ahead?.destinationKey === destinationKey) return NO_STATE_CHANGE
    cancelAhead()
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
    const now = Date.now()
    const attempts = state.ahead.attempts.filter(a => now - a.at < (a.prepared ? 7 : 1) * DAY)
    if (attempts.filter(a => now - a.at < DAY).length >= 3) return
    const screen = await workingContext()
    if (!decideAttention(cfg, state, { screen, busyConversations }).allow) return
    const exclude = new Set(attempts.map(a => a.key))
    const match = await select(cfg, state, screen, { exclude })
    if (!match || signal.aborted) return
    const { key, anchorId, reason, screenId } = match
    const item = { id: randomUUID(), key, anchorId, reason, screenId, memoryKey: memoryKey(anchorId, match.text), until: now + DAY }
    // Charge before inference. A restart, abstention or broken provider cannot cause a retry loop.
    const reserved = await mutateState(s => {
      if (signal.aborted || !allowed(cfg, s) || s.ahead.item || !decideAttention(cfg, s, { screen, busyConversations }).allow) return NO_STATE_CHANGE
      s.ahead.attempts = [...attempts, { key, at: now }]
    })
    if (signal.aborted || reserved.ahead?.attempts.at(-1)?.at !== now || !await recheck(item)) return
    const result = await generatePreparation({ project: match.text }, noteDestination(cfg), signal).catch(() => null)
    if (!result || signal.aborted) return
    if (!await recheck(item)) return
    await mutateState(s => {
      if (signal.aborted || !allowed(cfg, s) || s.ahead.attempts.at(-1)?.key !== key) return NO_STATE_CHANGE
      s.ahead.attempts.at(-1).prepared = true
      s.ahead.item = { ...item, kind: result.kind, text: result.text }
    })
  } finally {
    job = undefined
  }
}
