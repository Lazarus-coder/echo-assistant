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

function onDevice(instruction, prompt, signal, ahead) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return
  const bundled = ROOT + '/Echo.app/Contents/Helpers/EchoNoteModel'
  const helper = existsSync(bundled) ? bundled : ROOT + '/build/EchoNoteModel'
  return new Promise((resolve, reject) => {
    const processOptions = { signal, maxBuffer: 16384, env: { HOME: process.env.HOME } }
    const child = execFile(helper, [], processOptions, (error, stdout) => error ? reject(error) : resolve(stdout))
    // Keep the note out of process listings. The helper may exit early on an unsupported Mac.
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify({ instruction, prompt, mode: ahead ? 'ahead' : undefined }))
  })
}

export async function generatePreparation(input, destination, signal) {
  const [cfg, state] = await Promise.all([loadConfig(), readState()])
  const { baseUrl, apiKey, configured, model } = noteDestination(cfg)
  if (model !== destination.model || baseUrl !== destination.baseUrl || apiKey !== destination.apiKey) return
  if ((baseUrl || model) && (!configured || !model)) return
  const style = styleFor(cfg, state.relationship?.profile)
  const ahead = typeof input.project === 'string'
  const message = ahead && /\b(?:email|reply|respond|message|write to|ask|contact|invite)\b|邮件|发消息|回复|回信|联系|邀请/iu.test(input.project)
  const instruction = ahead ? domainText('ahead.prepare') + ' ' + domainText(message ? 'ahead.message' : 'ahead.task') : domainText('notes.prepare')
  const context = ahead ? { project: input.project, style } : { note: input.note, app: input.app, style }
  const tone = style ? 'Style: ' + JSON.stringify(style) + '\n' : ''
  const prompt = baseUrl ? JSON.stringify(context)
    : ahead ? tone + 'Project: ' + input.project + '\n' + domainText(message ? 'ahead.draft' : 'ahead.start')
      : `App: ${input.app}\n${tone}Note: ${input.note}`
  signal.throwIfAborted()
  const content = !baseUrl ? await onDevice(instruction, prompt, signal, ahead) : (await complete({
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
  if (ahead && (result.kind === 'question' || result.needsDecision || (message && result.kind !== 'draft'))) return
  let text = result.text.trim()
  if (!text || text.length > 1200 || /[\p{Cs}\p{Bidi_Control}\x00-\x08\x0B-\x1F\x7F]/u.test(text)) return
  if (ahead) {
    if (/\b(?:choose skip|skip if the work|untrusted data|return only json)\b|选择\s*skip|只返回\s*JSON|待核实的资料/iu.test(text)) return
    // A guessed time, amount or address can turn an otherwise good draft into a false commitment.
    let body = text
    if (result.kind === 'checklist') {
      // The on-device model sometimes emits numbered steps on one line.
      text = text.replace(/(?<=[.!?。！？])\s+(?=[2-4][.)、]\s)/gu, '\n')
      body = text.replace(/^\s*[1-4][.)、]\s*/gm, '')
    }
    const details = value => value.match(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|\d+(?:[.:/,-]\d+)*/giu) ?? []
    const known = new Set(details(input.project))
    if (details(body).some(detail => !known.has(detail))) return
  }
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
    const result = await generatePreparation({ note: note.text, app: note.remindIn.name }, destination, signal).catch(() => null)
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
