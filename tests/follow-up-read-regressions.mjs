import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-follow-up-read-'))
process.env.ECHO_DATA_DIR = path.join(sandbox, 'data')
process.env.ECHO_CONFIG = path.join(sandbox, 'config.json')
process.env.ECHO_DRAFT_TEST_KEY = 'fixture-only'
process.env.ECHO_DRAFT_TEST_URL = 'http://127.0.0.1:1/v1'
const { saveConfig, P } = await import('../lib/config.mjs')
const { writeState, createConversation, getConversation, readState } = await import('../lib/store.mjs')
const { runTurn } = await import('../lib/chat.mjs')
const { returnBrief } = await import('../lib/brief.mjs')
const { appendObservation, applyOps, forgetById } = await import('../lib/memory.mjs')
const { createCommitment, answerPreparation, prepareDueCommitments, pendingPreparations, markPreparationDelivered } = await import('../lib/commitments.mjs')
const { proactivePreview, proactiveStatus, proactiveTick } = await import('../lib/proactive.mjs')
const { buildToolRegistry } = await import('../lib/tools.mjs')
const cfg = await saveConfig({
  upstream: { apiKeyEnv: 'ECHO_DRAFT_TEST_KEY', baseUrlEnv: 'ECHO_DRAFT_TEST_URL', defaultModel: 'fixture' },
  memory: { enabled: false }, search: { enabled: false }, proactive: { enabled: false, research: { enabled: true } },
})
const goal = {
  id: 'goal_trip', title: 'Plan a trip', revision: 2, status: 'active', nextAction: 'Choose a train',
  scope: { research: true }, watch: { type: 'manual', lastSuccessfulCheckAt: new Date().toISOString(), nextCheckAt: new Date(Date.now() + 3600000).toISOString() },
  preparation: { state: 'ready', artifactId: 'prep_current' },
}
const draft = {
  id: 'prep_current', commitmentId: goal.id, revision: 2, title: 'Train options', createdAt: new Date().toISOString(),
  content: 'The 09:00 train takes two hours. [document1]', evidence: [{ id: 'document1', source: 'document:timetable', label: 'Timetable', page: 3, excerpt: 'PRIVATE_FULL_SOURCE', fingerprint: 'fixture', observedAt: new Date().toISOString() }],
  assumptions: ['Weekday travel'], question: 'Which station?', verification: { passed: true }, delivery: { status: 'pending' },
}
const read = (args) => buildToolRegistry({ cfg, conversationId: 'main', searchMode: 'off' }).call('follow_up_list', args)
const originalFetch = globalThis.fetch
try {
  await test('all 30 open follow-ups are reachable before completed items within the tool response budget', async () => {
    const open = Array.from({ length: 30 }, (_, i) => ({
      ...goal, id: 'goal_' + i, title: 'A'.repeat(160), nextAction: 'B'.repeat(1200), status: i % 2 ? 'active' : 'paused',
    }))
    await writeState({ commitments: [...open, { ...goal, id: 'goal_done', status: 'done' }, { ...goal, id: 'goal_hidden', status: 'cancelled' }] })
    let after
    const seen = []
    do {
      const { text } = await read({ after })
      assert.ok(text.length <= 8000)
      seen.push(...[...text.matchAll(/\[(goal_\w+)\]/g)].map((m) => m[1]))
      after = /after=(\S+)$/.exec(text)?.[1]
    } while (after && seen.length < 40)
    assert.deepEqual(seen, [...open.map((g) => g.id).reverse(), 'goal_done'])
    assert.ok((await read({ id: 'goal_15' })).text.includes(open[15].nextAction))
    await assert.rejects(read({ after: 'goal_hidden' }), /分页/)
    await assert.rejects(read({ id: 'goal_15', after: 'goal_18' }), /分页/)
    await assert.rejects(read({ cursor: 'prep_old:12' }), /目标 id/)
  })

  await test('catch-up keeps unanswered questions after delivery and only exposes the current, verified draft', async () => {
    const delivered = { ...draft, delivery: { status: 'delivered' } }
    const active = Array.from({ length: 5 }, (_, i) => ({ ...goal, id: 'goal_' + i, preparation: { state: 'ready', artifactId: 'prep_' + i } }))
    const saved = active.map((entry, i) => ({ ...delivered, id: 'prep_' + i, commitmentId: entry.id }))
    await writeState({ commitments: active, preparations: saved })
    const before = await readState()
    const results = (await returnBrief()).items.find((item) => item.kind === 'drafts')
    assert.equal(results.drafts.length, 5)
    assert.equal(results.drafts[0].question, draft.question)
    assert.doesNotMatch(JSON.stringify(results), /PRIVATE_FULL_SOURCE|09:00/)
    assert.deepEqual(await readState(), before)
    for (const change of [{ answer: { text: 'Central' } }, { id: 'old_same_revision' }, { verification: { passed: false } },
      { delivery: { status: 'reviewed' } }, { question: null }, { outcome: { signal: 'incorrect' } }]) {
      await writeState({ commitments: [goal], preparations: [{ ...delivered, ...change }] })
      assert.ok((await returnBrief()).items.every((item) => item.kind !== 'drafts'))
    }
  })

  await test('a chat can read its selected draft and source references without consuming a notification', async () => {
    const older = { ...draft, revision: 1, id: 'prep_old', content: 'OLD_DRAFT' }
    const unrelated = { ...draft, commitmentId: 'goal_other', content: 'UNRELATED_DRAFT' }
    await writeState({ commitments: [goal], preparations: [older, draft, unrelated] })
    const summary = await read({})
    assert.doesNotMatch(summary.text, /09:00|PRIVATE_FULL_SOURCE/)
    assert.equal(summary.preparation, undefined)
    const conv = await createConversation()
    let toolText
    globalThis.fetch = async (_, options) => {
      const body = JSON.parse(options.body)
      toolText = body.messages.findLast((message) => message.role === 'tool')?.content
      const delta = toolText ? { content: 'Here is your saved draft.' } : { tool_calls: [{
        index: 0, id: 'call_draft', type: 'function', function: { name: 'follow_up_list', arguments: JSON.stringify({ id: goal.id }) },
      }] }
      return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    let last
    for await (const event of runTurn({ conversationId: conv.id, userText: 'Show me my train draft' })) last = event
    assert.equal(last.message.runStatus, 'completed')
    const reference = { commitmentId: goal.id, preparationId: draft.id, title: draft.title }
    assert.deepEqual(last.message.tools[0].preparation, reference)
    assert.deepEqual((await getConversation(conv.id)).messages.at(-1).tools[0].preparation, reference)
    for (const value of [draft.content, draft.question, draft.assumptions[0], goal.nextAction, 'Timetable', '第 3 页']) assert.ok(toolText.includes(value))
    assert.doesNotMatch(toolText, /PRIVATE_FULL_SOURCE|OLD_DRAFT|UNRELATED_DRAFT/)
    assert.equal((await readState()).preparations[1].delivery.status, 'pending')
  })

  await test('stale, unverified, incorrect and revoked drafts stay out of the model response', async () => {
    for (const [savedGoal, savedDraft] of [
      [{ ...goal, revision: 3 }, draft],
      [{ ...goal, watch: { ...goal.watch, lastError: 'offline' } }, draft],
      [{ ...goal, watch: { ...goal.watch, nextCheckAt: '2000-01-01T00:00:00Z' } }, draft],
      [goal, { ...draft, verification: { passed: false } }],
      [goal, { ...draft, evidence: [{ id: 'document1', source: 'commitment:goal_trip', excerpt: 'Goal only' }] }],
      [goal, { ...draft, outcome: { signal: 'incorrect' } }],
      [goal, { ...draft, delivery: { status: 'superseded' } }],
    ]) {
      await writeState({ commitments: [savedGoal], preparations: [savedDraft] })
      const result = await read({ id: goal.id })
      assert.doesNotMatch(result.text, /09:00|Timetable/)
      assert.equal(result.preparation, undefined)
    }
    await writeState({ commitments: [goal], preparations: [draft] })
    await saveConfig({ proactive: { research: { enabled: false } } })
    const revoked = await read({ id: goal.id })
    assert.doesNotMatch(revoked.text, /09:00|Timetable/)
    assert.equal(revoked.preparation, undefined)
    await assert.rejects(read({ id: 'goal_missing' }), /目标不存在/)
  })

  await test('long drafts can be read completely within chat limits and stale cursors cannot cross drafts', async () => {
    await saveConfig({ proactive: { research: { enabled: true } } })
    const long = { ...draft, content: 'START ' + 'A'.repeat(11980) + ' END [document1]', delivery: { status: 'reviewed' } }
    await writeState({ commitments: [goal], preparations: [long] })
    let cursor, firstCursor
    const pages = []
    do {
      const { text } = await read({ id: goal.id, cursor })
      assert.ok(text.length <= 8000)
      pages.push(text)
      cursor = /cursor=(\S+)$/.exec(text)?.[1]
      firstCursor ??= cursor
    } while (cursor && pages.length < 5)
    assert.equal(pages.length, 3)
    assert.equal(cursor, undefined)
    const assembled = pages.map((page) => page.slice(page.indexOf('\n\n') + 2).replace(/\n继续读取：cursor=\S+$/, '')).join('')
    assert.ok(assembled.includes(long.content))
    await writeState({ commitments: [{ ...goal, preparation: { state: 'ready', artifactId: 'prep_new' } }], preparations: [{ ...long, id: 'prep_new' }] })
    await assert.rejects(read({ id: goal.id, cursor: firstCursor }), /草稿已更新/)
  })

  await test('lookup, pending list and return brief honor current access to a saved workspace or web source', async () => {
    const root = path.join(sandbox, 'project')
    const current = { ...goal, scope: { research: true, workspaceRoot: root, folders: ['shared'] } }
    const saved = { ...draft, evidence: [{ ...draft.evidence[0], source: 'workspace:shared/timetable.md' }],
      delivery: { status: 'pending', expiresAt: new Date(Date.now() + 86400000).toISOString() } }
    await writeState({ commitments: [current], preparations: [saved] })
    await saveConfig({ harness: { enabled: true, workspaceRoot: root } })
    assert.match((await read({})).text, /有草稿待送达/)
    assert.match((await read({ id: goal.id })).text, /09:00/)
    assert.ok((await returnBrief()).items.some((item) => item.kind === 'drafts'))
    for (const harness of [{ enabled: false, workspaceRoot: root }, { enabled: true, workspaceRoot: path.join(sandbox, 'different') }]) {
      await saveConfig({ harness })
      assert.doesNotMatch((await read({})).text, /有草稿待送达/)
      assert.doesNotMatch((await read({ id: goal.id })).text, /09:00/)
      assert.ok((await returnBrief()).items.every((item) => item.kind !== 'drafts'))
    }
    await writeState({ commitments: [goal], preparations: [{ ...saved, evidence: [{ ...draft.evidence[0], source: 'https://example.org/times' }] }] })
    await saveConfig({ search: { enabled: false } })
    assert.doesNotMatch((await read({ id: goal.id })).text, /09:00/)
    assert.doesNotMatch((await read({})).text, /有草稿待送达/)
  })

  await test('legacy drafts honor per-goal permission and stop surfacing when a cited memory changes', async () => {
    await saveConfig({ proactive: { enabled: true, notify: false, quietHours: { start: '00:00', end: '00:00' } }, screen: { enabled: false } })
    globalThis.fetch = async () => assert.fail('no provider needed for prepared work')
    const fact = await appendObservation({ text: 'Private train preference', importance: 5 })
    const allowed = { ...goal, scope: { memory: true } }
    const legacy = { ...draft, trigger: 'requested', evidence: [{ id: 'memory1', source: 'memory:' + fact.id, excerpt: fact.text }],
      delivery: { status: 'pending', expiresAt: new Date(Date.now() + 86400000).toISOString() } }
    await writeState({ commitments: [{ ...goal, scope: { memory: false } }], preparations: [legacy] })
    assert.deepEqual(await pendingPreparations(), [])
    await writeState({ commitments: [allowed], preparations: [legacy] })
    assert.equal((await read({ id: goal.id })).preparation.preparationId, draft.id)
    assert.ok((await proactivePreview()).items.some((item) => item.source === 'preparation'))
    assert.equal((await proactiveTick({ busyConversations: new Set(['main']) })).queued, true)
    await applyOps([{ op: 'UPDATE', id: fact.id, text: 'A different train preference' }])
    assert.deepEqual(await pendingPreparations(), [])
    assert.equal(await markPreparationDelivered(draft.id, { conversationId: 'main', messageId: 'msg_hidden' }), null)
    assert.doesNotMatch((await read({})).text, /有草稿待送达/)
    assert.equal((await read({ id: goal.id })).preparation, undefined)
    assert.ok((await returnBrief()).items.every((item) => item.kind !== 'drafts'))
    assert.ok((await proactivePreview()).items.every((item) => item.source !== 'preparation'))
    assert.equal((await proactiveTick()).acted, false)
    assert.deepEqual((await readState()).proactive.queue, [])
    await forgetById(fact.id)
  })

  const trip = { title: 'Plan a train trip', successCriteria: 'Choose a train for the trip' }
  const reply = (stream = false) => {
    const content = JSON.stringify({ title: 'Private route', content: 'Private train draft [goal1]', evidenceIds: ['goal1'], question: 'Private question?' })
    if (!stream) return Response.json({ choices: [{ message: { content } }] })
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }

  await test('uncited model inputs protect delivered questions, timeline and catch-up after forgetting', async () => {
    await writeState({})
    const fact = await appendObservation({ text: 'Choose a private train for the trip', importance: 5 })
    const current = await createCommitment({ ...trip, scope: { memory: true } })
    globalThis.fetch = async (_, options) => {
      assert.ok(options.body.includes(fact.text))
      return reply()
    }
    assert.equal((await prepareDueCommitments()).prepared.length, 1)
    const [saved] = await pendingPreparations()
    assert.deepEqual(saved.evidence.map((item) => item.id), ['goal1'])
    assert.ok(!JSON.stringify(saved).includes(fact.text))
    assert.equal((await proactiveTick()).message?.preparationId, saved.id)
    assert.match(JSON.stringify(await returnBrief()), /Private train draft/)
    assert.match(JSON.stringify(await proactiveStatus()), /Private train draft/)
    await forgetById(fact.id)
    assert.doesNotMatch(JSON.stringify(await returnBrief()), /Private/)
    assert.doesNotMatch(JSON.stringify(await proactiveStatus()), /Private/)
    assert.equal((await read({ id: current.id })).preparation, undefined)
    assert.match((await getConversation('main')).messages.at(-1).content, /Private train draft/)
  })

  await test('an earlier question cannot reintroduce a forgotten memory into a new draft', async () => {
    await writeState({})
    const fact = await appendObservation({ text: 'Choose a private train for the trip', importance: 5 })
    const current = await createCommitment({ ...trip, scope: { memory: true } })
    globalThis.fetch = async () => reply()
    const [preparationId] = (await prepareDueCommitments()).prepared
    await answerPreparation(current.id, { preparationId, expectedRevision: current.revision, answer: 'Central station' })
    await forgetById(fact.id)
    let prompt
    globalThis.fetch = async (_, options) => { prompt = options.body; return reply() }
    assert.equal((await prepareDueCommitments()).prepared.length, 1)
    assert.doesNotMatch(prompt, /Private question|private train|Central station/)
  })

  await test('batch checks share one memory read, including the catch-up fact count', async (t) => {
    const fact = await appendObservation({ text: 'Notes on travel preferences' })
    const active = Array.from({ length: 12 }, (_, i) => ({ ...goal, scope: { memory: true }, id: 'goal_' + i, preparation: { state: 'ready', artifactId: 'prep_' + i } }))
    const saved = active.map((entry) => ({ ...draft, id: entry.preparation.artifactId, commitmentId: entry.id,
      evidence: [{ source: 'memory:' + fact.id, excerpt: fact.text }], delivery: { status: 'pending', expiresAt: new Date(Date.now() + 86400000).toISOString() } }))
    await writeState({ commitments: active, preparations: saved })
    const spy = t.mock.method(fs, 'readFile')
    const reads = () => spy.mock.calls.filter((call) => call.arguments[0] === P.memoryObs).length
    assert.equal((await pendingPreparations()).length, saved.length)
    assert.equal(reads(), 1)
    assert.equal((await returnBrief({ since: '2000-01-01' })).items.find((item) => item.kind === 'drafts').count, saved.length)
    assert.equal(reads(), 2)
    await forgetById(fact.id)
  })

  await test('forgetting during a source read or a model call prevents stale preparation', async () => {
    for (const stage of ['source', 'model', 'research']) {
      await writeState({})
      const fact = await appendObservation({ text: 'Choose a private train for the trip', importance: 5 })
      const urls = stage === 'source' ? ['https://8.8.8.8/fixture'] : []
      await createCommitment({ ...trip, scope: { memory: true, urls, research: stage === 'research' } })
      const calls = []
      globalThis.fetch = async (url, options) => {
        calls.push(String(url))
        await forgetById(fact.id)
        if (String(url) === urls[0]) return new Response('<p>Timetable</p>', { headers: { 'content-type': 'text/html' } })
        assert.ok(options.body.includes(fact.text))
        return reply(stage === 'research')
      }
      const result = await prepareDueCommitments()
      assert.equal(calls.length, 1, stage)
      if (stage === 'source') assert.deepEqual(calls, urls)
      assert.equal(result.discarded, 1, stage)
      assert.equal(result.prepared.length, 0, stage)
      assert.equal((await readState()).preparations.length, 0, stage)
    }
  })
} finally {
  globalThis.fetch = originalFetch
  await fs.rm(sandbox, { recursive: true, force: true })
}
