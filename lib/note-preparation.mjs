import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { loadConfig, ROOT, upstreamCreds } from './config.mjs'
import { domainText } from './domain-language.mjs'
import { mutateState, NO_STATE_CHANGE, readState } from './store.mjs'
import { complete, thinkingOptions } from './upstream.mjs'

// A save authorizes one attempt. Never replay a private note after a restart.
const jobs = new Map()
let tail = Promise.resolve()

export function cancelNotePreparation(id) {
  jobs.get(id)?.abort()
}

export function cancelNotePreparations() {
  for (const job of jobs.values()) job.abort()
}

export function failInterruptedNotes(state) {
  let changed = false
  for (const note of state.notes ?? []) {
    if (note.preparation?.status !== 'preparing') continue
    note.preparation = { status: 'failed' }
    changed = true
  }
  return changed ? state : NO_STATE_CHANGE
}

function styleFor(cfg, profile) {
  if (!cfg.memory?.enabled || cfg.memory.inject === false || !profile || profile.enabled === false) return
  const style = {}
  if (['subtle', 'warm', 'direct'].includes(profile.tone)) style.tone = profile.tone
  if (['balanced', 'listen', 'practical'].includes(profile.support)) style.support = profile.support
  if (style.tone || style.support) return style
}

export function noteDestination(cfg) {
  const model = String(cfg.upstream.utilityModel || cfg.upstream.defaultModel || '').trim()
  return { ...upstreamCreds(cfg), model }
}

function onDevice(instruction, prompt, signal) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return
  const bundled = ROOT + '/Echo.app/Contents/Helpers/EchoNoteModel'
  const helper = existsSync(bundled) ? bundled : ROOT + '/build/EchoNoteModel'
  return new Promise((resolve, reject) => {
    const processOptions = { signal, maxBuffer: 16384, env: { HOME: process.env.HOME } }
    const child = execFile(helper, [], processOptions, (error, stdout) => error ? reject(error) : resolve(stdout))
    // Keep the note out of process listings. The helper may exit early on an unsupported Mac.
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify({ instruction, prompt }))
  })
}

async function generate(note, destination, signal) {
  const [cfg, state] = await Promise.all([loadConfig(), readState()])
  const { baseUrl, apiKey, configured, model } = noteDestination(cfg)
  if (model !== destination.model || baseUrl !== destination.baseUrl || apiKey !== destination.apiKey) return
  if ((baseUrl || model) && (!configured || !model)) return
  const style = styleFor(cfg, state.relationship?.profile)
  const instruction = domainText('notes.prepare')
  const app = note.remindIn.name
  const prompt = baseUrl ? JSON.stringify({ note: note.text, app, style })
    : `App: ${app}\n${style ? 'Style: ' + JSON.stringify(style) + '\n' : ''}Note: ${note.text}`
  signal.throwIfAborted()
  const content = !baseUrl ? await onDevice(instruction, prompt, signal) : (await complete({
    baseUrl, apiKey, signal, redirect: 'error',
    body: {
      model, max_tokens: 420, temperature: 0.2, response_format: { type: 'json_object' },
      ...thinkingOptions(baseUrl),
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: prompt },
      ],
    },
  })).content
  signal.throwIfAborted()
  // The generic JSON repair path logs invalid model output. Never log private drafts.
  if (typeof content !== 'string' || content.length > 8192) return
  const result = JSON.parse(content)
  if (!['draft', 'checklist', 'question'].includes(result?.kind) || typeof result.text !== 'string') return
  const text = result.text.trim()
  if (!text || text.length > 1200 || /[\p{Cs}\p{Bidi_Control}\x00-\x08\x0B-\x1F\x7F]/u.test(text)) return
  return { status: 'ready', kind: result.kind, text }
}

export function prepareNote(note, destination) {
  const { id } = note
  const job = new AbortController()
  const signal = AbortSignal.any([job.signal, AbortSignal.timeout(45000)])
  jobs.set(id, job)
  // Only one utility request at a time, including when several notes are saved in a burst.
  tail = tail.then(async () => {
    if (job.signal.aborted) return
    const result = await generate(note, destination, signal).catch(() => null)
    await mutateState((state) => {
      const current = state.notes?.find(item => item.id === id)
      if (job.signal.aborted || jobs.get(id) !== job || !current?.remindIn ||
          current.createdAt !== note.createdAt || current.preparation?.status !== 'preparing') return NO_STATE_CHANGE
      current.preparation = result && !signal.aborted ? result : { status: 'failed' }
    })
  }).catch(() => {
    // State may have gone away during a reset. Never retry a model request on a storage error.
  }).finally(() => { if (jobs.get(id) === job) jobs.delete(id) })
}
