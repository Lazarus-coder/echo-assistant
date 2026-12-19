import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-relationship-background-'))
process.env.ECHO_DATA_DIR = sandbox
process.env.ECHO_CONFIG = path.join(sandbox, 'config.json')
process.env.ECHO_BACKGROUND_TEST_KEY = 'test-only-never-sent'
process.env.ECHO_BACKGROUND_TEST_URL = 'https://model.invalid/v1'
const originalFetch = globalThis.fetch
const requests = []
let answer = async () => { throw new Error('Unexpected model call') }
globalThis.fetch = async (url, options) => {
  assert.equal(url, 'https://model.invalid/v1/chat/completions', 'tests never contact a live provider')
  const body = JSON.parse(options.body)
  requests.push(body)
  return Response.json({ choices: [{ message: { content: JSON.stringify(await answer(body)) } }] })
}

try {
  const { saveConfig, loadConfig, P } = await import('../lib/config.mjs')
  const { readState, writeState, createConversation, appendMessage } = await import('../lib/store.mjs')
  const { getRelationships, saveRelationshipProfile, createRelationshipPerson } = await import('../lib/relationships.mjs')
  const { proactiveTick } = await import('../lib/proactive.mjs')
  const { ingestFrame, pendingBubbles } = await import('../lib/companion.mjs')
  const { extractMemory, readObservations, ensureCore, saveCore, loadCore, appendObservation, forgetById, applyOps } = await import('../lib/memory.mjs')
  const { buildGraph, loadGraph, queryGraph, entitiesInQuery, entitySummary, graphStats } = await import('../lib/graph.mjs')
  const { buildToolRegistry } = await import('../lib/tools.mjs')
  const { runDream } = await import('../lib/dream.mjs')
  const baseConfig = {
    upstream: { apiKeyEnv: 'ECHO_BACKGROUND_TEST_KEY', baseUrlEnv: 'ECHO_BACKGROUND_TEST_URL', defaultModel: 'mock', utilityModel: 'mock' },
    memory: { enabled: true, inject: true, extract: true, extractMinChars: 1 },
    screen: { enabled: false },
    proactive: { enabled: true, notify: false, quietHours: { start: '00:00', end: '00:00' } },
    companion: { enabled: true, minTextChars: 10, minGapSeconds: 0 },
    attention: { dailyBudget: 20, minGapSeconds: 0 },
  }
  await saveConfig(baseConfig)
  await saveRelationshipProfile({
    enabled: true, tone: 'warm', support: 'listen',
    preferredName: 'PROFILE_NAME_SENTINEL', boundaries: 'PROFILE_BOUNDARY_SENTINEL',
  })
  await createRelationshipPerson({ name: 'Sentinel Person', context: 'PERSON_PRIVATE_SENTINEL', relationship: 'colleague' })
  const loop = { id: 'loop_work', touched_at: new Date().toLocaleDateString('en-CA'), topic: 'Project proposal', why: 'User requested a project checklist', status: 'open', confidence: 0.8 }
  const frame = {
    text: 'Email editor: draft a concise project schedule reply with the agreed checklist.',
    app: 'Editor', title: 'Project draft', hidIdleSeconds: 1,
  }
  const reset = async (extra = {}) => {
    const { relationship } = await readState()
    await writeState({ relationship, ...extra })
    requests.length = 0
    answer = async (body) => body.messages[0].content.includes('本机选定的一件事')
      ? { message: null }
      : { speak: false, scenario: 'chat', why: 'No useful wording change' }
  }
  const textOf = (body) => JSON.stringify(body)
  const systemOf = (body) => body.messages.find((message) => message.role === 'system').content
  const userOf = (body) => body.messages.find((message) => message.role === 'user').content
  const assertNoPeople = (body) => assert.doesNotMatch(textOf(body), /PERSON_PRIVATE_SENTINEL|Sentinel Person/)

  await test('a relationship profile and people cannot create proactive material or new model calls', async () => {
    await reset()
    assert.equal((await proactiveTick()).skipped, 'no_material')
    assert.equal(requests.length, 0)
    assert.deepEqual(await pendingBubbles(), [])
  })

  await test('proactive style uses only the profile in its existing request, never as task evidence', async () => {
    await reset({ dream: { loops: [loop] } })
    const before = await getRelationships()
    assert.equal((await proactiveTick()).acted, false)
    assert.equal(requests.length, 1)
    const request = requests[0]
    assert.match(systemOf(request), /PROFILE_NAME_SENTINEL/)
    assert.match(systemOf(request), /PROFILE_BOUNDARY_SENTINEL/)
    assert.match(systemOf(request), /情绪或关系猜测不是主动联系的理由/)
    assert.match(systemOf(request), /沉默表示结果未知/)
    assert.match(systemOf(request), /不从屏幕\/OCR 推断/)
    assert.doesNotMatch(userOf(request), /PROFILE_NAME_SENTINEL|PROFILE_BOUNDARY_SENTINEL/)
    assertNoPeople(request)
    assert.deepEqual(await getRelationships(), before, 'background work does not infer or update people')
    assert.deepEqual((await readState()).proactive.queue, [])
  })

  await test('companion offers optional wording help and preserves uncertainty without profiling OCR', async () => {
    await reset()
    const before = await getRelationships()
    assert.equal((await ingestFrame(frame)).skipped, 'decided_quiet')
    assert.equal(requests.length, 1)
    const request = requests[0]
    assert.match(systemOf(request), /PROFILE_NAME_SENTINEL/)
    assert.match(systemOf(request), /简短、中性、可选的改写/)
    assert.match(systemOf(request), /沉默、未打开、收起气泡不代表关系变化或情绪/)
    assert.match(systemOf(request), /不据此建立人物或关系档案/)
    assert.doesNotMatch(systemOf(request), /帮他判断关系与语气/)
    assertNoPeople(request)
    assert.deepEqual(await pendingBubbles(), [])
    assert.deepEqual(await getRelationships(), before)
  })

  await test('disabled relationship personalization preserves generic boundaries and existing call counts', async () => {
    await saveRelationshipProfile({ enabled: false })
    await reset({ dream: { loops: [loop] } })
    await proactiveTick()
    await ingestFrame(frame)
    assert.equal(requests.length, 2)
    for (const request of requests) {
      assert.doesNotMatch(textOf(request), /PROFILE_NAME_SENTINEL|PROFILE_BOUNDARY_SENTINEL/)
      assertNoPeople(request)
      assert.match(systemOf(request), /不建立情绪档案/)
    }
    await saveRelationshipProfile({ enabled: true })
  })

  await ensureCore()
  await saveCore('# CORE_MEMORY_PRIVATE_SENTINEL\n\nThe user prefers a stable project schedule.', { backup: false })
  const savedFact = await appendObservation({
    text: 'FACT_MEMORY_PRIVATE_SENTINEL: project schedule checklist 跟进 计划 截止 项目.',
    importance: 5, source: 'message:main:private',
  })

  for (const key of ['enabled', 'inject']) {
    await test(`memory.${key}=false prevents core, fact and profile injection into both background requests`, async () => {
      await saveConfig(baseConfig)
      await saveConfig({ memory: { [key]: false } })
      await reset({ dream: { loops: [loop] } })
      await proactiveTick()
      await ingestFrame(frame)
      assert.equal(requests.length, 2, 'no classifier or extra model request is introduced')
      for (const request of requests) {
        assert.doesNotMatch(textOf(request), /PROFILE_NAME_SENTINEL|PROFILE_BOUNDARY_SENTINEL|CORE_MEMORY_PRIVATE_SENTINEL|FACT_MEMORY_PRIVATE_SENTINEL/)
        assertNoPeople(request)
        assert.match(systemOf(request), /不建立情绪档案/)
      }
      await reset()
      assert.equal((await proactiveTick()).skipped, 'no_material', 'disabled memories cannot supply proactive material')
      assert.equal(requests.length, 0)
      assert.ok((await readObservations()).some((observation) => observation.id === savedFact.id), 'disabling injection preserves the saved record')
    })
  }

  await test('existing enabled switches still prevent all background calls', async () => {
    await saveConfig(baseConfig)
    await saveConfig({ proactive: { enabled: false }, companion: { enabled: false } })
    await reset({ dream: { loops: [loop] } })
    assert.equal((await proactiveTick()).skipped, 'disabled')
    assert.equal((await ingestFrame(frame)).skipped, 'disabled')
    assert.equal(requests.length, 0)
    await saveConfig(baseConfig)
  })

  await test('memory extraction keeps explicit stable facts, source attribution and update provenance', async () => {
    await reset()
    const cfg = await loadConfig()
    const firstSource = 'message:main:user_one'
    const secondSource = 'message:main:user_two'
    answer = async () => ({ ops: [{ op: 'ADD', text: '用户偏好简短的工作沟通。', kind: 'user', importance: 4 }] })
    const result = await extractMemory({
      userText: '今天有点烦，但我一直偏好简短的工作沟通。', assistantText: '也许你的同事另有想法。', cfg, source: firstSource,
    })
    assert.equal(requests.length, 1)
    const first = requests[0]
    assert.match(systemOf(first), /临时情绪.*不写成长期性格/)
    assert.match(systemOf(first), /第三方.*用户明确提供/)
    assert.match(systemOf(first), /用户描述/)
    assert.match(userOf(first), /本轮来源：message:main:user_one/)
    assert.match(userOf(first), /用户: 今天有点烦/)
    assert.match(userOf(first), /助手: 也许/)
    const id = result.applied[0].id
    assert.equal((await readObservations()).find((observation) => observation.id === id).source, firstSource)
    answer = async () => ({ ops: [{ op: 'UPDATE', id, text: '用户偏好简短、直接的工作沟通。', kind: 'user', importance: 4 }] })
    await extractMemory({ userText: '关于工作沟通，我也偏好直接说明事项。', assistantText: '知道了。', cfg, source: secondSource })
    const updated = (await readObservations()).find((observation) => observation.id === id)
    assert.equal(updated.source, secondSource)
    assert.deepEqual(updated.sources, [firstSource, secondSource])
    assert.match(userOf(requests[1]), /来源 message:main:user_one/)
    assertNoPeople(first)
  })

  await test('graph relations require actual source observations and matching evidence, with no invented links', async () => {
    await reset()
    const observation = await appendObservation({ source: 'message:main:graph_user', text: 'Lee works on Echo.' })
    answer = async () => ({
      entities: [{ name: 'Lee', type: 'person' }, { name: 'Echo', type: 'project' }, { name: 'Invented', type: 'person' }],
      mentions: [{ entity: 'Lee', obs_id: observation.id }, { entity: 'Echo', obs_id: observation.id }, { entity: 'Invented', obs_id: 'missing' }],
      relations: [
        { from: 'Lee', to: 'Echo', type: 'works_on', obs_id: observation.id, evidence: observation.text },
        { from: 'Lee', to: 'Echo', type: 'trusts', obs_id: observation.id, evidence: observation.text },
        { from: 'Lee', to: 'Echo', type: 'related', obs_id: 'missing', evidence: observation.text },
        { from: 'Lee', to: 'Echo', type: 'uses', obs_id: observation.id, evidence: 'Lee is frustrated with Echo.' },
      ],
    })
    assert.deepEqual(await buildGraph({ observations: [observation], cfg: await loadConfig() }), { nodes: 2, edges: 1, added: 2 })
    assert.equal(requests.length, 1)
    const graph = await loadGraph()
    assert.equal(graph.nodes.some((node) => node.name === 'Invented'), false)
    assert.deepEqual(graph.edges[0].obsIds, [observation.id])
    assert.deepEqual((await queryGraph('Lee')).obsIds, [observation.id])
    assert.match(systemOf(requests[0]), /临时情绪.*第三方动机.*关系质量/)
    assert.match(userOf(requests[0]), /来源 message:main:graph_user/)
    assertNoPeople(requests[0])
  })

  await test('graph lookups keep surviving evidence and drop forgotten or edited sources without rebuilding', async () => {
    await reset()
    const older = await appendObservation({ text: 'Morgan works on Sunbird.' })
    const newer = await appendObservation({ text: 'Morgan maintains Sunbird for PRIVATE_CLIENT.' })
    const observations = [older, newer]
    const entities = [{ name: 'Morgan' }, { name: 'Sunbird', aliases: ['PRIVATE_CLIENT'] }]
    answer = async () => ({
      entities,
      mentions: entities.map(({ name }) => ({ entity: name, obs_id: newer.id })),
      relations: observations.map((o) => ({ from: 'Morgan', to: 'Sunbird', type: 'works_on', obs_id: o.id, evidence: o.text })),
    })
    await buildGraph({ observations })
    const tools = buildToolRegistry({ cfg: await loadConfig(), conversationId: 'main', searchMode: 'off' })
    const lookup = () => tools.call('entity_lookup', { name: 'Morgan' })
    assert.match((await lookup()).text, /PRIVATE_CLIENT/)
    await forgetById(newer.id)
    const remaining = await queryGraph('Morgan')
    assert.equal(remaining.edges[0].evidence, older.text)
    assert.deepEqual(remaining.obsIds, [older.id])
    assert.doesNotMatch((await lookup()).text, /PRIVATE_CLIENT/)
    assert.equal(await queryGraph('PRIVATE_CLIENT'), null)
    await applyOps([{ op: 'UPDATE', id: older.id, text: 'Morgan left the Sunbird project.' }])
    assert.deepEqual((await queryGraph('Morgan')).edges, [])
    assert.doesNotMatch((await lookup()).text, /works on/)
    await applyOps([{ op: 'UPDATE', id: older.id, text: 'Morgan is studying architecture.' }])
    assert.deepEqual((await queryGraph('Morgan')).edges, [])
    assert.doesNotMatch((await lookup()).text, /Sunbird/)
    assert.equal(await queryGraph('Sunbird'), null)
    assert.deepEqual(await entitiesInQuery('Sunbird'), [])
    assert.ok(!(await entitySummary()).some((node) => node.name === 'Sunbird'))
    assert.ok(!(await graphStats()).top.some((node) => node.name === 'Sunbird'))
    assert.equal(requests.length, 1)
  })

  await test('a surviving alias replaces a forgotten name and a generic excerpt cannot connect unrelated facts', async () => {
    await reset()
    const canonical = await appendObservation({ text: 'PRIVATE_NAME is also known as Wren.' })
    const person = await appendObservation({ text: 'Wren studies architecture.' })
    const project = await appendObservation({ text: 'Juniper is open.' })
    const link = await appendObservation({ text: 'Wren works on Juniper.' })
    answer = async () => ({
      entities: [{ name: 'PRIVATE_NAME', aliases: ['Wren'] }, { name: 'Juniper' }],
      mentions: [{ entity: 'PRIVATE_NAME', obs_id: canonical.id }, { entity: 'PRIVATE_NAME', obs_id: person.id }, { entity: 'Juniper', obs_id: project.id }],
      relations: [{ from: 'PRIVATE_NAME', to: 'Juniper', type: 'works_on', obs_id: link.id, evidence: 'works on' }],
    })
    await buildGraph({ observations: [canonical, person, project, link] })
    const original = await queryGraph('PRIVATE_NAME')
    await forgetById(canonical.id)
    const surviving = await queryGraph('Wren')
    assert.equal(surviving.node.id, original.node.id)
    assert.equal(surviving.node.name, 'Wren')
    assert.equal(surviving.edges[0].from, 'Wren')
    assert.equal(await queryGraph('PRIVATE_NAME'), null)
    await applyOps([{ op: 'UPDATE', id: link.id, text: 'Robbie works on bicycles.' }])
    const current = await queryGraph('Wren')
    assert.deepEqual(current.edges, [])
    assert.deepEqual(current.obsIds, [person.id])
    const tools = buildToolRegistry({ cfg: await loadConfig(), conversationId: 'main', searchMode: 'off' })
    const lookup = await tools.call('entity_lookup', { name: 'Wren' })
    assert.doesNotMatch(lookup.text, /PRIVATE_NAME|Juniper|bicycles/)
    const views = await Promise.all([loadGraph(), graphStats(), entitySummary(), entitiesInQuery('Wren')])
    assert.doesNotMatch(JSON.stringify(views), /PRIVATE_NAME/)
  })

  await test('graph keeps existing IDs and distinguishes English and Chinese names with the same byte prefix', async () => {
    await reset()
    const names = ['University of Tokyo', 'University of Oxford', '清华大学图书馆', '清华大学出版社']
    const observations = await Promise.all(names.map((name) => appendObservation({ text: `Visit ${name}` })))
    const id = 'e_' + Buffer.from(names[0].toLowerCase()).toString('hex').slice(0, 20)
    const legacy = { id, name: names[0], obsIds: [observations[0].id], mentions: 1 }
    await fs.writeFile(path.join(path.dirname(P.memoryObs), 'graph.json'), JSON.stringify({ nodes: [legacy], edges: [] }))
    answer = async () => ({
      entities: names.map((name) => ({ name })),
      mentions: names.map((entity, i) => ({ entity, obs_id: observations[i].id })),
    })
    await buildGraph({ observations })
    assert.equal((await queryGraph(names[0])).node.id, id)
    assert.equal(new Set((await loadGraph()).nodes.map((node) => node.id)).size, names.length)
    for (const [i, name] of names.entries()) {
      assert.deepEqual((await queryGraph(name)).obsIds, [observations[i].id])
      assert.deepEqual((await entitiesInQuery(name)).map((node) => node.name), [name])
    }
  })

  await test('dream preserves evidence provenance and uses the existing consolidation plus graph calls', async () => {
    await reset()
    await createConversation({ isMain: true, title: 'Project work' })
    await appendMessage('main', { id: 'stable_task', role: 'user', content: '请明天继续检查项目清单；今天有点累。' })
    await appendMessage('main', { id: 'assistant_guess', role: 'assistant', content: '也许同事没有认真对待你的计划。' })
    const before = await getRelationships()
    answer = async (body) => systemOf(body).includes('"做梦"')
      ? { core_memory_md: await loadCore(), facts: [], forgot: [], revived: [], open_loops: [], nudge_topics: [], insights: '' }
      : { entities: [], relations: [], mentions: [] }
    assert.equal((await runDream({ trigger: 'regression' })).ok, true)
    assert.equal(requests.length, 2, 'relationship guidance does not add another model call to consolidation')
    const dream = requests[0]
    assert.match(systemOf(dream), /临时情绪.*不升级为长期性格/)
    assert.match(systemOf(dream), /不能仅因情绪、关系猜测或未回复而创建跟进/)
    assert.match(systemOf(dream), /不做情绪、性格或人际关系画像/)
    assert.match(userOf(dream), /用户 \[main:stable_task\]/)
    assert.match(userOf(dream), /助手 \[main:assistant_guess\]/)
    assert.match(userOf(dream), /来源 message:main:user_one、message:main:user_two/)
    assertNoPeople(dream)
    assert.deepEqual(await getRelationships(), before)
    assert.deepEqual((await readState()).dream.loops, [])
    assert.ok((await fs.readdir(P.dreams)).length, 'existing audit output is still produced')
  })
} finally {
  globalThis.fetch = originalFetch
  await fs.rm(sandbox, { recursive: true, force: true })
}
