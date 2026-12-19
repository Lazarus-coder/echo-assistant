import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-ahead-test-'))
process.env.ECHO_DATA_DIR = root
process.env.ECHO_CONFIG = path.join(root, 'config.json')
process.env.OPENAI_BASE_URL = 'https://model.invalid/v1'
process.env.OPENAI_API_KEY = 'offline'
after(() => fs.rm(root, { recursive: true, force: true }))

const { P, saveConfig } = await import('../lib/config.mjs')
const { appendMessage, createConversation, mutateState, readState } = await import('../lib/store.mjs')
const { appendObservation } = await import('../lib/memory.mjs')
const { aheadSettings, readAheadItem, setAhead, prepareAhead, dismissAhead } = await import('../lib/ahead.mjs')
const { generatePreparation, noteDestination } = await import('../lib/note-preparation.mjs')
const { proactivePreview } = await import('../lib/proactive.mjs')
const cfg = await saveConfig({ memory: { enabled: true, inject: true }, screen: { enabled: false },
  upstream: { defaultModel: 'chat', utilityModel: 'small' },
  proactive: { enabled: true, quietHours: { start: '00:00', end: '00:00' } } })
const { destinationKey } = aheadSettings(cfg, {})
const draft = { kind: 'draft', text: 'Could you confirm the Aurora workshop fee?' }
const reply = result => Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] })
const project = 'Email the Aurora workshop team to confirm the $1.00 fee.'
const item = async () => readAheadItem(await readState())

test('recurrence, style, spending limits and opt-out work without a screen or note', async t => {
  const { id } = await createConversation({ isMain: true })
  for (const days of [1, 0]) await appendMessage(id, { id: 'u' + days, role: 'user', content: 'Aurora workshop PRIVATE_CHAT',
    createdAt: new Date(Date.now() - days * 86400000 - 120000).toISOString() })
  await appendObservation({ kind: 'project', text: project, source: 'chat' })
  const style = { tone: 'warm', support: 'practical' }
  await mutateState(s => { s.relationship = { profile: { ...style, boundaries: 'PRIVATE_STYLE' } } })
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body))
    return reply(draft)
  })
  await prepareAhead()
  assert.equal(requests.length, 0)
  await setAhead(cfg, true, destinationKey)
  await prepareAhead(new Set(['main']))
  assert.equal(requests.length, 0)
  await Promise.all([prepareAhead(), prepareAhead()])
  const ready = await item()
  assert.equal(ready.reason, 'recurring')
  assert.equal(ready.text, draft.text)
  assert.equal(requests[0].model, 'small')
  assert.deepEqual(JSON.parse(requests[0].messages[1].content), { project, style })
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_/)
  assert.equal((await proactivePreview()).items[0].reason, 'unchanged_context')
  await dismissAhead('stale-id')
  assert.equal((await item()).id, ready.id)
  await dismissAhead(ready.id)
  await setAhead(cfg, false)
  await setAhead(cfg, true, destinationKey)
  await prepareAhead()
  assert.equal(requests.length, 1)
  await mutateState(s => { s.ahead.attempts = [1, 2, 3].map(key => ({ key, at: Date.now() })) })
  await prepareAhead()
  assert.equal(requests.length, 1)
})

test('consent, exact memory and corroboration must survive generation and later reveal', async t => {
  const facts = await fs.readFile(P.memoryObs, 'utf8')
  const changed = () => fs.writeFile(P.memoryObs, facts.replace('$1.00', '$100'))
  let during
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    await during(signal)
    return reply(draft)
  })
  async function attempt() {
    await saveConfig({ memory: { inject: true }, upstream: { utilityModel: 'small' } })
    await fs.writeFile(P.memoryObs, facts)
    await setAhead(cfg, true, destinationKey)
    await mutateState(s => { s.ahead.attempts = [] })
    await prepareAhead()
  }
  for (during of [
    async signal => { await setAhead(cfg, false); assert.equal(signal.aborted, true) },
    changed,
    () => saveConfig({ memory: { inject: false } }),
    () => saveConfig({ upstream: { utilityModel: 'different' } }),
    () => mutateState(s => { s.ahead.attempts = [] }),
  ]) {
    await attempt()
    assert.equal((await readState()).ahead.item, undefined)
  }
  during = () => {}
  await attempt()
  assert.equal((await item()).text, draft.text)
  await changed()
  assert.equal(await item(), null)
  assert.equal((await readState()).ahead.item, undefined)
  await attempt()
  assert.equal((await item()).text, draft.text)
  await appendMessage('main', { id: 'done', role: 'user', content: 'Aurora workshop email sent', createdAt: new Date().toISOString() })
  assert.equal(await item(), null)
})

test('skip, questions, invented details and unsupported formats stay quiet', async t => {
  let answer
  t.mock.method(globalThis, 'fetch', async () => reply(answer))
  const generate = text => generatePreparation({ project: text }, noteDestination(cfg), new AbortController().signal)
  for (answer of [{ kind: 'skip', text: 'No action' }, { kind: 'question', text: 'Which day?' },
    { ...draft, text: 'Skip if the work is finished, unclear, unsafe or requires a decision.' },
    { ...draft, needsDecision: true }, { ...draft, text: 'The fee is $100' }, { ...draft, text: 'Write to fake@example.com' },
    { kind: 'checklist', text: 'Write an email' }]) assert.equal(await generate(project), undefined)
  answer = { kind: 'checklist', text: '1. Test the projector. 2. Arrange the chairs.' }
  assert.equal((await generate('Prepare the Aurora workshop room.')).text, '1. Test the projector.\n2. Arrange the chairs.')
})
