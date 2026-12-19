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
const { rankProactiveContent } = await import('../lib/proactive-content.mjs')
const { proactivePreview, proactiveTick } = await import('../lib/proactive.mjs')
const now = new Date(2026, 5, 17, 12).getTime()
const ago = days => new Date(now - days * 86400000).toISOString()
const cfg = { memory: { enabled: true, inject: true }, screen: { enabled: true, blocklist: ['Private'] } }
const project = { id: 'project_a', text: 'Aurora workshop', kind: 'project', status: 'active', last_seen: ago(0), importance: 2 }
const turn = (days, text = 'Aurora workshop.') => ({ text, createdAt: ago(days) })
const rank = (turns, more) => rankProactiveContent({ cfg, state: {}, facts: [project], now, turns, ...more })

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
