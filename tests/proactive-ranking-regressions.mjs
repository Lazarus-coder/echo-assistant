import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-ranking-'))
process.env.ECHO_DATA_DIR = root
process.env.ECHO_CONFIG = path.join(root, 'config.json')
process.env.OPENAI_BASE_URL = 'https://model.invalid/v1'
process.env.OPENAI_API_KEY = 'offline'
after(() => fs.rm(root, { recursive: true, force: true }))

const { saveConfig } = await import('../lib/config.mjs')
const { appendMessage, createConversation, mutateState, readState } = await import('../lib/store.mjs')
const { contentFeedback, contentTopicKey } = await import('../lib/agency.mjs')
const { rankProactiveContent, selectAhead } = await import('../lib/proactive-content.mjs')
const { proactivePreview, proactiveTick } = await import('../lib/proactive.mjs')
const now = new Date(2026, 5, 17, 12).getTime()
const ago = days => new Date(now - days * 86400000).toISOString()
const cfg = { memory: { enabled: true, inject: true }, screen: { enabled: true, blocklist: ['Private'] } }
const project = { id: 'project_a', text: 'Aurora workshop', kind: 'project', status: 'active', last_seen: ago(0), importance: 2 }
const turn = (days, text = 'Aurora workshop.') => ({ text, createdAt: ago(days) })
const rank = (turns, more) => rankProactiveContent({ cfg, state: {}, facts: [project], now, turns, ...more })

const action = { ...project, text: 'Draft the Aurora workshop invitation' }
const ahead = (more) => selectAhead({ cfg, state: {}, facts: [action], now, turns: [turn(0), turn(1)], ...more })
const frame = (id, minutes, excerpt) => ({ id, source: 'screen:Editor', observedAt: ago(minutes / 1440), excerpt })
const first = frame('first', 8, 'Reviewing Aurora workshop dates PRIVATE TRACE')
const last = frame('last', 1, 'Aurora workshop invitation copy PRIVATE ACTIVITY')
const activity = (...evidence) => ({ app: 'Editor', freshness: 'fresh', evidence })

test('ahead returns only a corroborated project and stable key, never private trace or chat text', () => {
  const { materialKey: key } = rank([turn(0), turn(1)], { facts: [action] }).selection
  const result = { key, anchorId: action.id, text: action.text }
  assert.deepEqual(ahead({ turns: [turn(1), turn(0, 'Aurora workshop PRIVATE CHAT')] }), { ...result, reason: 'recurring' })
  for (const context of [
    { turns: [turn(1)], screen: activity(last) },
    { turns: [], screen: activity(first, last) },
  ]) assert.deepEqual(ahead(context), { ...result, reason: 'activity', screenId: last.id })
  const chinese = { ...action, text: '需要给设计周团队发邮件确认报名' }
  const turns = [turn(1, '设计周团队报名进度'), turn(0, '再看一下设计周团队报名')]
  assert.equal(ahead({ facts: [chinese], turns }).text, chinese.text)
  assert.equal(ahead({ facts: [chinese], turns: [turn(0, '设计周团队报名邮件已经发了'), turns[0]] }), null)
})

test('ahead requires a fresh, open task and independent permitted signals', () => {
  for (const patch of [{ kind: 'reference' }, { status: 'faded' }, { status: 'deleted' }, { last_seen: ago(31) },
    { source: 'screen:digest' }, { source: 'screen:Mail' }, { sources: ['screen:Editor'] }, { tags: ['screen'] },
    { text: 'Aurora workshop' }, { text: 'Draft the Aurora workshop invitation — completed' }]) {
    assert.equal(ahead({ facts: [{ ...action, ...patch }] }), null)
  }
  for (const turns of [[turn(0), turn(0)], [turn(5), turn(4)], [turn(0), turn(15)],
    [turn(0), { ...turn(1), role: 'assistant' }], [turn(0), { ...turn(1), other: true }],
    [turn(0, 'Aurora'), turn(1, 'workshop')]]) assert.equal(ahead({ turns }), null)
  assert.equal(ahead({ facts: [{ ...action, text: 'Draft an email about the Aurora workshop' }],
    turns: [turn(0, 'Draft an email about parking'), turn(1, 'Draft an email about tickets')] }), null)
  for (const status of ['already sent', 'blocked', 'cancelled', 'no longer needed']) {
    assert.equal(ahead({ turns: [turn(1), turn(0, 'Aurora workshop ' + status), turn(2)], screen: activity(first, last) }), null)
  }
  for (const memory of [{ enabled: false }, { enabled: true, inject: false }]) assert.equal(ahead({ cfg: { ...cfg, memory } }), null)
  const research = { enabled: true, discoverChats: true, enabledAt: ago(2) }
  const side = (settings) => ahead({ cfg: { ...cfg, proactive: { research: settings } }, turns: [turn(0), { ...turn(1), other: true }] })
  assert.equal(side(research).reason, 'recurring')
  assert.equal(side({ ...research, enabledAt: ago(0) }), null)
})

test('in-progress work survives negated completion while a cancellation still takes priority', () => {
  const facts = [{ ...action, text: 'I’m drafting the Aurora workshop invitation' }]
  const latest = text => ahead({ facts, turns: [turn(1), turn(0, 'Aurora workshop invitation ' + text)] })
  for (const text of ['not sent yet', 'not yet completed', 'I haven’t finished']) assert.equal(latest(text).reason, 'recurring')
  for (const text of ['not sent yet, cancel it', 'hold off', 'I’m not going to send it', 'already sent']) assert.equal(latest(text), null)
  const chinese = [{ ...action, text: '我在给设计周团队写邮件' }]
  const reply = text => ahead({ facts: chinese, turns: [turn(1, '设计周团队'), turn(0, '设计周团队' + text)] })
  assert.equal(reply('的邮件还没发').reason, 'recurring')
  assert.equal(reply('的邮件先别发'), null)
})

test('ahead cannot infer a task from a single, stale, blocked or repeated screen sample', () => {
  for (const screen of [activity(last), activity({ ...first, id: last.id }, last), activity({ ...first, excerpt: last.excerpt }, last),
    activity({ ...first, observedAt: ago(1.5 / 1440) }, last), activity({ ...first, observedAt: ago(40 / 1440) }, last),
    activity({ ...first, source: 'screen:Private Mail' }, last), activity({ ...first, blocked: true }, last),
    activity(first, { ...last, blocked: true }), activity(first, { ...last, sensitive: true }),
    activity(first, { ...last, excerpt: 'Unrelated project' }), activity(first, { ...last, excerpt: 'Aurora workshop cancelled' }),
    { ...activity(first, last), freshness: 'stale' }, { ...activity(first, last), app: 'Private' }]) {
    assert.equal(ahead({ turns: [], screen }), null)
  }
  assert.equal(ahead({ turns: [], screen: activity(first, last), cfg: { ...cfg, screen: { enabled: false } } }), null)
})

test('review can revalidate only its retained screen evidence and still honors revocation', () => {
  const screen = { ...activity(first, last), freshness: 'stale' }
  const review = { turns: [], screen, reviewScreenId: last.id }
  assert.deepEqual(ahead(review), ahead({ turns: [], screen: activity(first, last) }))
  assert.equal(ahead({ ...review, screen: activity(first, last, frame('finished', 0, 'Aurora workshop sent')) }), null)
  for (const reviewScreenId of ['', undefined, first.id, 'other']) assert.equal(ahead({ ...review, reviewScreenId }), null)
  assert.equal(ahead({ ...review, screen: {} }), null)
  assert.equal(ahead({ ...review, screen: { ...screen, evidence: [first, { ...last, blocked: true }] } }), null)
  assert.equal(ahead({ ...review, cfg: { ...cfg, screen: { enabled: false } } }), null)
})

test('ahead honors topic feedback and tracked goals, then skips previously attempted keys', () => {
  const topicKey = contentTopicKey('proactive', action.text)
  const bad = { topicKey, anchorId: action.id, kind: 'follow_up', reward: 0, utilityAt: ago(1) }
  for (const state of [{ agency: { mutedTopics: { [topicKey]: {} } } }, { agency: { outcomes: { bad } } },
    { commitments: [{ title: action.text }] }]) assert.equal(ahead({ state }), null)
  const other = { ...action, text: 'Confirm the Aurora workshop venue', id: 'other', importance: 1 }
  const facts = [action, other]
  const winner = ahead({ facts })
  assert.equal(winner.anchorId, action.id)
  assert.equal(ahead({ facts, exclude: new Set([winner.key]) }).anchorId, other.id)
  assert.equal(ahead({ exclude: new Set([winner.key]) }), null)
})

test('recent, recurring user interests outweigh a one-day burst and fade over time', () => {
  const once = rank([turn(0)])
  assert.equal(once.selection.score, rank(Array(12).fill(turn(0))).selection.score)
  assert.ok(rank([turn(0), turn(1)]).selection.score > once.selection.score)
  assert.ok(rank([turn(9)]).selection.score < once.selection.score)
  assert.equal(rank([turn(15), turn(-1)]).selection.score, rank([]).selection.score)
  assert.equal(rank([turn(0, 'Aurora'), turn(0, 'workshop')]).chosen, null, 'unrelated snippets cannot authorize a match')
  const other = { ...project, id: 'other', text: 'Spring concert', importance: 4 }
  const turns = [turn(0, 'Spring concert'), turn(0), turn(1)]
  const result = rank(turns, { facts: [other, { ...project, importance: 3 }] })
  assert.equal(result.selection.anchorId, project.id)
  assert.equal(rank(turns, { facts: [{ ...project, importance: 3 }, other] }).selection.score, result.selection.score)
  assert.equal(rank([turn(0, '帮我确认设计周报名')], { facts: [{ ...project, text: '设计周报名' }] }).chosen.selection.anchorId, project.id)
})

test('distinctive details rank the right workshop ahead of a thousand generic matches', () => {
  const facts = Array.from({ length: 1000 }, (_, i) => ({
    ...project, id: 'building_' + i, text: 'Visit building ' + i + ' for the design workshop sometime this autumn',
    kind: i % 5 === 0 ? 'project' : 'reference', last_seen: ago(i % 28), importance: 3,
  }))
  const turns = [turn(0, 'Design workshop at building 500'), turn(1, 'Can we book the design workshop in building 500?')]
  const result = rank(turns, { facts })
  assert.equal(result.chosen.selection.anchorId, 'building_500')
  assert.equal(rank(turns, { facts: facts.reverse(), preview: true }).options[0].selection.anchorId, 'building_500')
  const ignored = { ...project, text: 'Design workshop in building 500' }
  for (const change of [{ status: 'deleted' }, { last_seen: ago(31) }, { kind: 'user' }]) {
    const extra = { ...ignored, ...change }
    assert.equal(rank(turns, { facts: [...facts, extra] }).selection.score, result.selection.score)
  }
})

test('only a permitted fresh screen can reinforce an existing topic, never unlock a private reference', () => {
  const screen = { app: 'Editor', freshness: 'fresh', evidence: [{ id: 'frame', excerpt: 'Aurora workshop PRIVATE SCREEN TEXT' }] }
  const result = rank([], { screen })
  assert.ok(result.selection.score > rank([]).selection.score)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE SCREEN TEXT/)
  for (const patch of [{ freshness: 'stale' }, { app: 'Private' }]) {
    assert.equal(rank([], { screen: { ...screen, ...patch } }).selection.score, rank([]).selection.score)
  }
  assert.equal(rank([], { screen, cfg: { ...cfg, screen: { enabled: false } } }).selection.score, rank([]).selection.score)
  const reference = { ...project, kind: 'reference', importance: 5, hits: 9999 }
  assert.equal(rank([], { facts: [reference], screen }).chosen, null)
  assert.equal(rank([turn(0)], { facts: [reference] }).chosen.selection.anchorId, reference.id)
  assert.equal(rank([turn(0)], { cfg: { memory: { enabled: true, inject: false } } }).chosen, null)
  assert.equal(rank([turn(0)], { facts: [{ ...project, status: 'deleted' }] }).chosen, null)
  assert.ok(rank([], { facts: [{ ...project, last_seen: ago(26) }] }).selection.score < rank([]).selection.score)
})

test('recent explicit utility outweighs older votes, with no double count or refresh from timing', () => {
  const topicKey = contentTopicKey('proactive', project.text)
  const vote = { topicKey, anchorId: project.id, kind: 'follow_up', reward: 1, utilityAt: ago(60), updatedAt: ago(0) }
  const bad = { ...vote, reward: 0, utilityAt: ago(1) }
  const state = { agency: { learningVersion: 2, outcomes: { vote, bad } } }
  const result = contentFeedback(state, { ...vote, now })
  assert.equal(result.topicVotes, 2)
  assert.ok(result.kindAdjustment < 0 && result.topicAdjustment < 0)
  assert.equal(rank([turn(0)], { state, facts: [{ ...project, id: 'new_id' }] }).reason, 'feedback_suppressed')
  bad.reward = 1
  assert.ok(rank([turn(0)], { state }).chosen)
})

test('extra chat context requires discovery consent, never reaches wording, and is rechecked in flight', async t => {
  const timestamp = offset => new Date(Date.now() - offset * 60000).toISOString()
  await saveConfig({ memory: { enabled: false }, screen: { enabled: false }, upstream: { defaultModel: 'mock' },
    proactive: { enabled: true, notify: false, quietHours: { start: '00:00', end: '00:00' },
      research: { enabled: true, discoverChats: false, enabledAt: timestamp(60) } } })
  await createConversation({ isMain: true })
  const { id } = await createConversation({ title: 'Side chat' })
  await appendMessage(id, { id: 'user_one', role: 'user', content: 'Aurora workshop PRIVATE TURN', createdAt: timestamp(10) })
  await appendMessage(id, { id: 'reply_one', role: 'assistant', content: 'Other project PRIVATE REPLY', createdAt: timestamp(9) })
  await mutateState(s => {
    s.lastUserConversationId = id
    s.lastUserMessageAt = timestamp(10)
    s.dream = { at: timestamp(30), nudges: [project.text, 'Other project'].map((topic, i) =>
      ({ topic, why: 'Registration opens soon', urgency: 2, id: 'topic_' + i })) }
  })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++
    assert.equal(url, 'https://model.invalid/v1/chat/completions')
    assert.doesNotMatch(options.body, /PRIVATE|Other project|user_one/)
    if (calls === 1) await saveConfig({ proactive: { research: { discoverChats: false } } })
    return Response.json({ choices: [{ message: { content: JSON.stringify({ quote: 'Aurora', message: 'Aurora workshop registration opens soon.' }) } }] })
  })
  const enable = enabledAt => saveConfig({ proactive: { research: { enabled: true, discoverChats: true, enabledAt } } })
  assert.equal((await proactiveTick()).skipped, 'below_threshold')
  await enable(timestamp(5))
  assert.equal((await proactiveTick()).skipped, 'below_threshold', 'messages before activation stay out')
  await enable(timestamp(60))
  const { items } = await proactivePreview()
  assert.equal(items[0].label, project.text)
  assert.equal(items[1].reason, 'below_threshold', 'assistant wording is not a user interest')
  assert.equal(calls, 0)
  assert.equal((await proactiveTick()).skipped, 'stale_evidence')
  assert.equal((await readState()).proactive.queue.length, 0)
  await enable(timestamp(60))
  const result = await proactiveTick()
  assert.equal(result.message.selection.anchorId, 'topic_0')
  assert.equal(calls, 2)
  assert.doesNotMatch(JSON.stringify((await readState()).proactive), /PRIVATE TURN|PRIVATE REPLY|user_one/)
})
