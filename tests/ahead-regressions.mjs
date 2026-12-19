import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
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
const { generatePreparation, noteDestination, prepareNote, cancelNotePreparation } = await import('../lib/note-preparation.mjs')
const { proactivePreview } = await import('../lib/proactive.mjs')
const cfg = await saveConfig({ memory: { enabled: true, inject: true }, screen: { enabled: false },
  upstream: { defaultModel: 'chat', utilityModel: 'small' },
  proactive: { enabled: true, quietHours: { start: '00:00', end: '00:00' } } })
const { destinationKey } = aheadSettings(cfg, {})
const draft = { kind: 'draft', text: 'Could you confirm the Aurora workshop fee?' }
const reply = result => Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] })
const project = 'Email the Aurora workshop team to confirm the $1.00 fee.'
const item = async () => readAheadItem(await readState())
const status = async () => aheadSettings(cfg, await readState()).status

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
  assert.equal(await status(), null)
  await setAhead(cfg, true, destinationKey)
  assert.equal(await status(), 'waiting')
  assert.equal(aheadSettings({ ...cfg, memory: { enabled: false } }, await readState()).status, 'paused')
  await prepareAhead(new Set(['main']))
  assert.equal(requests.length, 0)
  await Promise.all([prepareAhead(), prepareAhead()])
  const ready = await item()
  assert.equal(await status(), 'ready')
  assert.equal(ready.reason, 'recurring')
  assert.equal(ready.text, draft.text)
  assert.equal(requests[0].model, 'small')
  assert.deepEqual(JSON.parse(requests[0].messages[1].content), { project, style })
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_/)
  assert.equal((await proactivePreview()).items[0].reason, 'unchanged_context')
  await dismissAhead('stale-id')
  assert.equal((await item()).id, ready.id)
  await dismissAhead(ready.id)
  assert.equal(await status(), 'waiting')
  await setAhead(cfg, false)
  await setAhead(cfg, true, destinationKey)
  await prepareAhead()
  assert.equal(requests.length, 1)
  await mutateState(s => { s.ahead.attempts = [1, 2, 3].map(key => ({ key, at: Date.now() })) })
  await prepareAhead()
  assert.equal(requests.length, 1)
})

test('incomplete setup costs no attempts and a provider failure does not silence ordinary reminders', async t => {
  await mutateState(s => { s.ahead.attempts = [] })
  const during = []
  t.mock.method(globalThis, 'fetch', async () => {
    during.push(await status())
    return new Response('PRIVATE_PROVIDER_ERROR', { status: 503 })
  })
  const unavailable = await saveConfig({ upstream: { apiKeyEnv: 'ECHO_NO_TEST_KEY' } })
  try {
    assert.equal(aheadSettings(unavailable, await readState()).status, 'provider_unavailable')
    await prepareAhead()
    assert.equal((await readState()).ahead.attempts.length, 0)
    assert.deepEqual(during, [])
  } finally {
    await saveConfig({ upstream: { apiKeyEnv: 'OPENAI_API_KEY' } })
  }
  await prepareAhead()
  await prepareAhead()
  assert.deepEqual(during, ['preparing'])
  assert.equal(await status(), 'failed')
  const { ahead } = await readState()
  assert.doesNotMatch(JSON.stringify(ahead), /PRIVATE_|Aurora/)
  assert.equal(ahead.attempts.length, 1)
  assert.equal(aheadSettings(cfg, { ahead: { ...ahead, failedAt: Date.now() - 86400001 } }).status, 'waiting')
  assert.notEqual((await proactivePreview()).items[0].reason, 'unchanged_context')
})

test('device status never launches a probe, and an unavailable Apple model backs off without charging or falling back', async t => {
  t.mock.method(os, 'platform', () => 'darwin')
  t.mock.method(os, 'arch', () => 'arm64')
  t.mock.method(os, 'release', () => '25.0.0')
  let installed = false
  t.mock.method(fsSync, 'accessSync', () => { if (!installed) throw new Error('not installed') })
  const network = t.mock.method(globalThis, 'fetch', async () => reply(draft))
  const helper = t.mock.method(childProcess, 'execFile', (_file, _args, _options, done) => {
    queueMicrotask(() => done(Object.assign(new Error('PRIVATE_DEVICE_ERROR'), { code: 69 })))
    return { stdin: new PassThrough() }
  })
  const local = await saveConfig({ upstream: { baseUrl: '', baseUrlEnv: 'ECHO_TEST_NO_URL', defaultModel: '', utilityModel: '' } })
  const settings = async () => aheadSettings(local, await readState())
  try {
    await setAhead(local, true, (await settings()).destinationKey)
    await mutateState(s => { s.ahead.attempts = [] })
    assert.equal((await settings()).destination, 'device')
    assert.equal((await settings()).status, 'device_unavailable')
    await prepareAhead()
    installed = true
    assert.equal((await settings()).status, 'waiting')
    assert.equal(helper.mock.callCount(), 0)
    await prepareAhead()
    assert.equal((await settings()).status, 'device_unavailable')
    await prepareAhead()
    assert.equal(helper.mock.callCount(), 1)
    assert.equal(network.mock.callCount(), 0)
    assert.deepEqual((await readState()).ahead, { attempts: [], destinationKey: (await settings()).destinationKey })
  } finally {
    await saveConfig({ upstream: cfg.upstream })
    await setAhead(cfg, true, destinationKey)
  }
})

test('device requests keep Chinese project labels and ask for separate checklist steps', async t => {
  t.mock.method(os, 'platform', () => 'darwin')
  t.mock.method(os, 'arch', () => 'arm64')
  t.mock.method(os, 'release', () => '25.0.0')
  t.mock.method(fsSync, 'accessSync', () => {})
  const prompts = []
  t.mock.method(childProcess, 'execFile', (_file, _args, _options, done) => {
    const stdin = new PassThrough()
    stdin.on('data', data => prompts.push(JSON.parse(data).prompt))
    stdin.on('finish', () => done(null, '{"kind":"skip","text":""}'))
    return { stdin }
  })
  const local = await saveConfig({ upstream: { baseUrl: '', baseUrlEnv: 'ECHO_TEST_NO_URL', defaultModel: '', utilityModel: '' } })
  try {
    for (const project of ['发邮件询问周五是否提供素食午餐。', 'Test the projector before the workshop.']) {
      await generatePreparation({ project }, noteDestination(local), new AbortController().signal)
    }
    assert.match(prompts[0], /项目：发邮件.*\n.*简体中文/u)
    assert.doesNotMatch(prompts[0], /Project:|Style:/)
    assert.match(prompts[1], /numbered checklist.*one per line/)
  } finally {
    await saveConfig({ upstream: cfg.upstream })
  }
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
  answer = { kind: 'checklist', text: '1、检查投影仪。2、摆好椅子。' }
  assert.equal((await generate('准备设计周的活动场地。')).text, '1、检查投影仪。\n2、摆好椅子。')
  for (const text of ['Just prepare.', '1. Check doors.\n2. Check doors.', '1. Check doors.\n2.5 hours of cleaning.']) {
    answer = { kind: 'checklist', text }
    assert.equal(await generate('Prepare the Aurora workshop room.'), undefined)
  }
})

test('draft instructions follow the project or note without changing the interface language', async t => {
  const instructions = []
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    instructions.push(JSON.parse(body).messages[0].content)
    return reply(draft)
  })
  const original = cfg.language
  try {
    for (const [language, text] of [['zh-CN', project], ['en', '给 Aurora 工作坊的团队发邮件确认报名费。']]) {
      await saveConfig({ language })
      for (const input of [{ project: text }, { note: text, app: 'Mail' }]) {
        await generatePreparation(input, noteDestination(cfg), new AbortController().signal)
        assert.equal(/\p{Script=Han}/u.test(instructions.at(-1)), language === 'en')
      }
    }
  } finally {
    await saveConfig({ language: original })
  }
})

test('each queued note has its own time budget and cancelled queued notes never enter the provider', async t => {
  const notes = ['first', 'cancel', 'last'].map(id => ({ id, text: id, remindIn: { name: 'Mail' },
    createdAt: new Date().toISOString(), preparation: { status: 'preparing' } }))
  await mutateState(s => { s.notes = notes })
  const budgets = []
  const sent = []
  const first = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms === 45000) budgets.push(ms)
    return timeout(ms)
  })
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    sent.push(JSON.parse(JSON.parse(body).messages[1].content).note)
    if (sent.length === 1) { first.resolve(); await resume.promise }
    return reply(draft)
  })
  const jobs = notes.map(note => prepareNote(note, noteDestination(cfg)))
  cancelNotePreparation('cancel')
  await first.promise
  try {
    assert.equal(budgets.length, 1)
  } finally {
    resume.resolve()
    await Promise.all(jobs)
  }
  assert.deepEqual(sent, ['first', 'last'])
  assert.equal(budgets.length, 2)
  assert.equal((await readState()).notes.at(-1).preparation.status, 'ready')
})
