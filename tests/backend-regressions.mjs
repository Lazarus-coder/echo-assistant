import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-backend-'))
process.env.ECHO_DATA_DIR = sandbox
process.env.ECHO_CONFIG = path.join(sandbox, 'config.json')
process.env.ECHO_BACKEND_TEST_KEY = 'local-test-only'
process.env.ECHO_BACKEND_TEST_URL = 'http://127.0.0.1:1/v1'
await fs.writeFile(process.env.ECHO_CONFIG, JSON.stringify({
  upstream: { apiKeyEnv: 'ECHO_BACKEND_TEST_KEY', baseUrlEnv: 'ECHO_BACKEND_TEST_URL', defaultModel: 'test', utilityModel: 'test' },
  search: { enabled: false },
  memory: { enabled: false },
  screen: { enabled: false },
  media: { imageOutput: false },
}))

const { streamChat, thinkingOptions } = await import('../lib/upstream.mjs')
const { loadConfig, saveConfig, upstreamCreds } = await import('../lib/config.mjs')
const { bindAddress, describeListener } = await import('../lib/listener.mjs')
await test('new profiles stay local and only an effective LAN listener advertises an address', async () => {
  assert.equal((await loadConfig()).bind, 'local')
  assert.equal(bindAddress('local', false, false), '127.0.0.1')
  assert.equal(bindAddress('all', true, false), '127.0.0.1')
  assert.equal(bindAddress('all', true, true), '0.0.0.0')
  assert.equal(bindAddress('all', false, false), '127.0.0.1')
  assert.equal(bindAddress('all', false, true), '127.0.0.1')
  const port = 19444
  const rows = (address) => [{ address, internal: false, family: 'IPv4' }]
  const fixture = () => ({ en1: rows('192.0.2.3'), bridge0: rows('169.254.10.1'), en0: rows('192.0.2.2') })
  assert.deepEqual(describeListener({ address: '0.0.0.0', port }, fixture), {
    bind: 'all', address: '0.0.0.0', port, lanAddresses: ['192.0.2.2 (en0)', '192.0.2.3 (en1)'], lanUrl: 'http://192.0.2.2:19444',
  })
  assert.equal(describeListener({ address: '0.0.0.0', port }, () => ({})).lanUrl, null)
  assert.equal(describeListener({ address: '127.0.0.1', port }, () => assert.fail('loopback needs no interface discovery')).lanUrl, null)
})
const { jsonTask, nativeSearch, upstreamChatWithImage } = await import('../lib/native.mjs')
const store = await import('../lib/store.mjs')
const { updateDigest } = await import('../lib/context.mjs')
const { runTurn } = await import('../lib/chat.mjs')
const { getRun } = await import('../lib/harness.mjs')
const { webFetch } = await import('../lib/search.mjs')
const { appendObservation, retrieve, readObservations } = await import('../lib/memory.mjs')
const { ingestScreenEvent, setScreenConfig, screenStatus, pruneScreenData, workingContext } = await import('../lib/screen.mjs')
const { returnBrief } = await import('../lib/brief.mjs')
const cfg = await loadConfig()
const originalFetch = globalThis.fetch
const encoder = new TextEncoder()
const delta = (text) => JSON.stringify({ choices: [{ delta: { content: text } }] })

async function collect(gen) {
  const events = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value)
  }
}

function streamingResponse(chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }))
}

async function seededConversation() {
  const conv = await store.createConversation()
  conv.messages = [
    { id: 'message_one', role: 'user', content: 'Original question' },
    { id: 'message_two', role: 'assistant', content: 'Original answer' },
  ]
  return store.saveConversation(conv)
}

try {
  await test('background tasks use the configured provider, base path and model', async () => {
    const requests = []
    const oldFetch = globalThis.fetch
    try {
      await saveConfig({ upstream: { utilityModel: '' } })
      globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body)
        assert.equal(options.headers.authorization, 'Bearer local-test-only')
        assert.equal(Object.hasOwn(body, 'enable_thinking'), false)
        requests.push([url, body.model])
        if (url.endsWith('/responses')) return Response.json({ output: [{ type: 'output_text', text: 'Fixture result' }] })
        return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] })
      }
      assert.equal((await jsonTask({ system: 'test', user: 'test' })).json.ok, true)
      assert.equal((await nativeSearch('test')).answer, 'Fixture result')
      assert.equal((await upstreamChatWithImage({ model: 'chosen-image', prompt: 'test', imageDataUrl: 'data:image/png;base64,YQ==' })).ok, true)
      assert.deepEqual(requests, [
        ['http://127.0.0.1:1/v1/chat/completions', 'test'],
        ['http://127.0.0.1:1/v1/responses', 'test'],
        ['http://127.0.0.1:1/v1/chat/completions', 'chosen-image'],
      ])
      await saveConfig({ upstream: { defaultModel: '' } })
      await assert.rejects(jsonTask({ system: 'test', user: 'test' }), /模型 ID/)
      assert.equal(requests.length, 3)
    } finally {
      await saveConfig({ upstream: { utilityModel: 'test', defaultModel: 'test' } })
      globalThis.fetch = oldFetch
    }
  })
  await test('the exact Ollama preset keeps inherited keys out of utility, vision and summary requests', async () => {
    const originalUrl = process.env.ECHO_BACKEND_TEST_URL
    const originalKey = process.env.ECHO_BACKEND_TEST_KEY
    const local = 'http://127.0.0.1:11434/v1'
    try {
      process.env.ECHO_BACKEND_TEST_URL = local + '/'
      assert.equal(upstreamCreds(cfg).apiKey, '')
      globalThis.fetch = async (url, options) => {
        assert.ok([local + '/chat/completions', local + '/responses'].includes(url))
        assert.equal(new Headers(options.headers).has('authorization'), false)
        assert.equal(options.redirect, 'error')
        if (url.endsWith('/responses')) return Response.json({ output: [{ type: 'output_text', text: 'Local fixture' }] })
        return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] })
      }
      assert.equal((await jsonTask({ system: 'test', user: 'test' })).json.ok, true)
      assert.equal((await nativeSearch('test')).answer, 'Local fixture')
      assert.equal((await upstreamChatWithImage({ model: 'vision', prompt: 'test', imageDataUrl: 'data:image/png;base64,YQ==' })).ok, true)
      delete process.env.ECHO_BACKEND_TEST_KEY
      assert.equal(upstreamCreds(cfg).configured, true)
      const conv = await seededConversation()
      assert.equal((await updateDigest({ conv, cfg, force: true })).updated, true)
      process.env.ECHO_BACKEND_TEST_URL = originalUrl
      assert.equal(upstreamCreds(cfg).configured, false, 'custom loopback endpoints still require their own key')
    } finally {
      process.env.ECHO_BACKEND_TEST_URL = originalUrl
      process.env.ECHO_BACKEND_TEST_KEY = originalKey
      globalThis.fetch = originalFetch
    }
  })

  await test('concurrent settings saves cannot undo a workspace permission revocation', async () => {
    await saveConfig({ harness: { enabled: true, allowShell: true } })
    await Promise.all([
      saveConfig({ harness: { enabled: false, allowShell: false } }),
      saveConfig({ generation: { temperature: 0.3 } }),
      saveConfig({ media: { maxEdge: 1024 } }),
    ])
    const saved = await loadConfig()
    assert.equal(saved.harness.enabled, false)
    assert.equal(saved.harness.allowShell, false)
    assert.equal(saved.generation.temperature, 0.3)
    assert.equal(saved.media.maxEdge, 1024)
  })

  await test('concurrent state updates preserve all writes and recover after a failed mutation', async () => {
    await store.writeState({ count: 0, commitments: [{ id: 'goal_one' }] })
    await Promise.all(Array.from({ length: 25 }, () => store.mutateState((state) => { state.count++ })))
    await assert.rejects(store.mutateState(() => { throw new Error('rejected update') }), /rejected update/)
    await store.mutateState((state) => { state.ready = true })
    const state = await store.readState()
    assert.equal(state.count, 25)
    assert.equal(state.commitments[0].id, 'goal_one')
    assert.equal(state.ready, true)
  })

  await test('background conversation appends preserve each message without duplicate delivery', async () => {
    const conv = await store.createConversation()
    const messages = Array.from({ length: 15 }, (_, i) => ({ id: `message_${i}`, role: 'assistant', content: String(i) }))
    await Promise.all(messages.map((message) => store.appendMessage(conv.id, message)))
    await store.appendMessage(conv.id, messages[0])
    assert.equal((await store.getConversation(conv.id)).messages.length, 15)
  })

  await test('outcome metrics count corrected votes once and separate timing from usefulness', async () => {
    const { metricsSummary } = await import('../lib/metrics.mjs')
    const events = [
      { kind: 'proactive', acted: true, kindOf: 'brief' },
      ...['accepted', 'incorrect', 'accepted', 'completed', 'wrong_time'].map((signal) => ({ kind: 'agency_outcome', interventionId: 'preparation:one', signal })),
      ...[1, 2].map(() => ({ kind: 'commitment_completed', commitmentId: 'goal_one' })),
    ]
    await fs.writeFile(path.join(sandbox, 'metrics.jsonl'), events.map((e) => JSON.stringify({ ts: new Date().toISOString(), ...e })).join('\n'))
    const summary = await metricsSummary()
    assert.deepEqual(summary.proactive.byKind, { brief: 1 })
    assert.equal(summary.agency.ratedInterventions, 1)
    assert.equal(summary.agency.outcomes.completed, 1)
    assert.equal(summary.agency.outcomes.accepted, 0)
    assert.equal(summary.agency.outcomes.incorrect, 0)
    assert.equal(summary.agency.outcomes.wrong_time, 1)
    assert.equal(summary.agency.completedCommitments, 1)
  })

  await test('memory diagnostics read only the configured data directory', async () => {
    const { memoryStats } = await import('../lib/memory.mjs')
    await store.mutateState((state) => { state.dream = { at: '2026-01-02T03:04:05.000Z' } })
    assert.equal((await memoryStats()).lastDream, '2026-01-02T03:04:05.000Z')
  })

  await test('scoped source reads never follow a redirect outside the chosen URL', async () => {
    const visited = []
    globalThis.fetch = async (url) => {
      visited.push(url)
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/private' } })
    }
    await assert.rejects(webFetch('https://93.184.216.34/source', { allowRedirects: false }), /重定向/)
    assert.deepEqual(visited, ['https://93.184.216.34/source'])
  })

  await test('source reads stop at the configured response-size budget', async () => {
    globalThis.fetch = async () => new Response('x'.repeat(100), { headers: { 'content-type': 'text/plain' } })
    await assert.rejects(webFetch('https://93.184.216.34/source', { maxBytes: 32 }), /大小预算/)
  })

  await test('chat can open cited URLs and keeps distinct search and fetch links after a reload', async () => {
    const cited = 'https://93.184.216.34/guide?year=2027&lang=en'
    const extra = 'https://example.org/related'
    const direct = 'https://93.184.216.34/table'
    const requests = []
    const conv = await store.createConversation()
    try {
      await saveConfig({ search: { enabled: true, order: ['gateway'], readPages: false } })
      globalThis.fetch = async (url, options) => {
        if (url.endsWith('/responses')) return Response.json({ output: [
          { type: 'web_search_call', action: { sources: [{ url: extra }, { url: cited }, { url: 'http://127.0.0.1/private' }] } },
          { type: 'message', content: [{ type: 'output_text', text: 'A guide.', annotations: [
            { type: 'url_citation', url: cited, title: 'Guide' },
            { type: 'url_citation', url: 'https://user:secret@example.org/' },
            { type: 'url_citation', url: 'javascript:alert(1)' },
            { type: 'file_citation', url: 'https://example.org/ignored' },
          ] }] },
        ] })
        if (url === cited || url === direct) return new Response('<title>Reference table</title><p>Verified</p>', { headers: { 'content-type': 'text/html' } })
        assert.equal(url, process.env.ECHO_BACKEND_TEST_URL + '/chat/completions')
        requests.push(JSON.parse(options.body).messages)
        const calls = requests.length === 1 ? [['web_search', { query: 'guide' }]]
          : requests.length === 2 ? [['web_fetch', { url: cited }], ['web_fetch', { url: direct }]] : []
        const delta = calls.length ? { tool_calls: calls.map(([name, args], index) => ({
          index, id: name + index, function: { name, arguments: JSON.stringify(args) },
        })) } : { content: 'Found the guide.' }
        const frame = { choices: [{ delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }
        return streamingResponse(['data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n'])
      }
      const { events } = await collect(runTurn({ conversationId: conv.id, userText: 'Find the guide' }))
      const result = requests[1].at(-1).content
      assert.ok(result.includes(cited) && result.includes(extra))
      assert.doesNotMatch(result, /secret|javascript:|ignored|private/)
      assert.equal(events.at(-1).message.runStatus, 'completed')
      const saved = (await store.getConversation(conv.id)).messages.at(-1)
      assert.deepEqual(saved.sources, events.at(-1).sources)
      assert.deepEqual(saved.sources.map((s) => s.url), [cited, extra, direct])
      assert.equal(saved.sources[0].title, 'Guide')
    } finally {
      await saveConfig({ search: cfg.search })
      globalThis.fetch = originalFetch
    }
  })

  await test('Astra streams tool rounds without persisting encrypted response items', async () => {
    const previousUrl = process.env.ECHO_BACKEND_TEST_URL
    const conv = await store.createConversation()
    const requests = []
    const model = 'gpt-6.3-astra'
    const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
    const call = { type: 'function_call', call_id: 'call_1', status: 'completed', name: 'local_time', arguments: '{}' }
    const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
    try {
      process.env.ECHO_BACKEND_TEST_URL = 'https://api.openai.com/v1'
      globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://api.openai.com/v1/responses')
        const body = JSON.parse(options.body)
        assert.equal(body.store, false)
        assert.equal(body.model, model)
        assert.ok(!('temperature' in body || 'max_tokens' in body || 'stream_options' in body || 'enable_thinking' in body))
        if (!body.stream) {
          assert.deepEqual(body.text.format, { type: 'json_object' })
          assert.equal(body.input[1].content[1].type, 'input_image')
          assert.equal(body.reasoning.effort, 'low')
          return Response.json({ status: 'completed', output: [message('{"ok":true}')] })
        }
        requests.push(body)
        assert.ok(body.tools.some(t => t.type === 'function' && t.name === 'local_time' && !t.strict))
        assert.equal(body.reasoning.effort, 'high')
        const first = requests.length === 1
        const progress = { ...message('Checking'), phase: 'commentary' }
        const output = first ? [progress, { type: 'reasoning', encrypted_content: 'opaque-fixture', summary: [] }, call] : [message('Clock result')]
        const response = { status: 'completed', output, usage: { input_tokens: 6, output_tokens: 4, output_tokens_details: { reasoning_tokens: 2 } } }
        return streamingResponse([
          first ? frame({ type: 'response.output_item.added', output_index: 0, item: progress }) : '',
          frame({ type: 'response.output_text.delta', output_index: 0, delta: first ? 'Checking' : 'Clock result' }),
          frame({ type: 'response.completed', response }),
        ])
      }
      const { events } = await collect(runTurn({ conversationId: conv.id, userText: 'Check time.', model, enableThinking: true }))
      assert.equal(events.at(-1)?.message?.runStatus, 'completed')
      assert.deepEqual(events.at(-1).usage, { prompt_tokens: 12, completion_tokens: 8, reasoning_tokens: 4 })
      assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Clock result')
      assert.equal(requests.length, 2)
      assert.equal(requests[1].input.at(-3).encrypted_content, 'opaque-fixture')
      assert.equal(requests[1].input.at(-1).type, 'function_call_output')
      assert.equal(requests[1].input.at(-1).call_id, 'call_1')
      assert.ok(!JSON.stringify(await store.getConversation(conv.id)).includes('opaque-fixture'))
      assert.ok((await upstreamChatWithImage({ model, system: 'JSON only', prompt: 'test', imageDataUrl: 'data:image/png;base64,YQ==' })).ok)
      const progress = { ...message('Searching'), phase: 'commentary' }
      progress.content[0].annotations = [{ type: 'url_citation', url: 'https://example.com/progress' }]
      globalThis.fetch = async () => Response.json({ status: 'completed', output: [progress, message('Final answer')] })
      const search = await nativeSearch('fixture', { model })
      assert.equal(search.answer, 'Final answer')
      assert.deepEqual(search.sources, [])
      globalThis.fetch = async () => Response.json({ status: 'completed', output: [{ ...message('Partial'), status: 'incomplete' }] })
      await assert.rejects(nativeSearch('fixture', { model }), /中断/)
      const request = () => collect(streamChat({ baseUrl: process.env.ECHO_BACKEND_TEST_URL, apiKey: 'fixture',
        body: { model, messages: [], tools: [{ type: 'function', function: { name: 'local_time' } }] } }))
      globalThis.fetch = async () => streamingResponse([frame({ type: 'response.output_item.done', item: call }), 'data: [DONE]\n\n'])
      await assert.rejects(request(), /中断/)
      globalThis.fetch = async () => streamingResponse([frame({ type: 'response.incomplete',
        response: { incomplete_details: { reason: 'max_output_tokens' }, output: [call] } })])
      const { result } = await request()
      assert.equal(result.finishReason, 'length')
      assert.deepEqual(result.toolCalls, [])
      globalThis.fetch = async () => streamingResponse([frame({ type: 'response.completed',
        response: { status: 'completed', output: [call, { ...call, call_id: 'call_2', arguments: '[]' }] } })])
      await assert.rejects(request(), /工具/)
    } finally {
      process.env.ECHO_BACKEND_TEST_URL = previousUrl
      globalThis.fetch = originalFetch
    }
  })

  await test('DeepSeek tool turns replay per-step reasoning only on their original BYOK connection', async () => {
    const previousUrl = process.env.ECHO_BACKEND_TEST_URL, previousKey = process.env.ECHO_BACKEND_TEST_KEY
    const base = 'https://api.deepseek.com/v1'
    const conv = await store.createConversation()
    const requests = []
    const send = async (prompt, enabled = true) => {
      const { events } = await collect(runTurn({ conversationId: conv.id, userText: prompt, model: 'deepseek-flash', enableThinking: enabled }))
      assert.equal(events.at(-1)?.message?.runStatus, 'completed')
    }
    try {
      process.env.ECHO_BACKEND_TEST_URL = base
      globalThis.fetch = async (url, options) => {
        assert.equal(url, process.env.ECHO_BACKEND_TEST_URL + '/chat/completions')
        requests.push(JSON.parse(options.body))
        const firstStep = requests.length === 1
        const delta = firstStep
          ? { reasoning_content: 'first step 🕑', tool_calls: [{ index: 0, id: 'time_id', function: { name: 'local_time', arguments: '{}' } }] }
          : { reasoning_content: 'final step ' + requests.length, content: 'Clock result ' + requests.length }
        const frame = { choices: [{ delta, finish_reason: firstStep ? 'tool_calls' : 'stop' }] }
        return streamingResponse(['data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n'])
      }
      await send('Check time.')
      await send('Continue.')
      await send('Continue again.')
      const reasoning = (index) => requests[index].messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content)
      assert.equal(requests.length, 4)
      assert.deepEqual(requests[0].thinking, { type: 'enabled' })
      assert.ok(!('enable_thinking' in requests[0]))
      assert.deepEqual(reasoning(1), ['first step 🕑'])
      assert.deepEqual(reasoning(2), ['first step 🕑', 'final step 2'])
      assert.deepEqual(reasoning(3), ['first step 🕑', 'final step 2', 'final step 3'])
      const saved = (await store.getConversation(conv.id)).messages.find((m) => m.toolMessages?.length)
      assert.equal(saved.reasoning, 'first step 🕑final step 2')
      assert.ok(!JSON.stringify(saved.toolMessages).includes('first step'))
      await send('Thinking off.', false)
      assert.deepEqual(requests[4].thinking, { type: 'disabled' })
      assert.ok(!JSON.stringify(requests[4]).includes('reasoning_content'))
      process.env.ECHO_BACKEND_TEST_KEY = 'rotated-local-test-only'
      await send('Continue with new key.')
      assert.ok(reasoning(5).every((value) => value === ''))
      process.env.ECHO_BACKEND_TEST_URL = 'https://api.deepseek.com.example.invalid/v1'
      await send('Continue on another server.')
      assert.ok(!JSON.stringify(requests[6]).includes('reasoning_content'))
      assert.ok(!('thinking' in requests[6]))
      assert.deepEqual(thinkingOptions(base, false, 'responses'), { reasoning: { effort: 'none' } })
    } finally {
      process.env.ECHO_BACKEND_TEST_URL = previousUrl
      process.env.ECHO_BACKEND_TEST_KEY = previousKey
      globalThis.fetch = originalFetch
    }
  })

  await test('only a settled batch with complete object arguments can dispatch tools', async () => {
    const call = (id, args) => ({ index: id, id: 'call_' + id, function: { name: 'local_time', arguments: args } })
    const fixture = (calls, finish, done = true) => {
      globalThis.fetch = async () => streamingResponse(['data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: calls }, finish_reason: finish }] }) + '\n\n' + (done ? 'data: [DONE]\n\n' : '')])
    }
    const request = () => collect(streamChat({ body: { model: 'test' }, baseUrl: 'http://unused', apiKey: 'test' }))
    fixture([call(0, '{}')], null, false)
    await assert.rejects(request(), /中断/)
    for (const malformed of ['{', 'null', '[]', '']) {
      fixture([call(0, '{}'), call(1, malformed)], 'tool_calls')
      await assert.rejects(request(), /工具/)
    }
    for (const reason of ['length', 'content_filter']) {
      fixture([call(0, '{')], reason)
      const { result } = await request()
      assert.equal(result.finishReason, reason)
      assert.deepEqual(result.toolCalls, [])
    }
  })

  await test('streaming accepts CRLF frames split across transport chunks', async () => {
    globalThis.fetch = async () => streamingResponse([
      `data: ${delta('你好')}\r`,
      `\n\r\n`,
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ])
    const { events, result } = await collect(streamChat({ body: { model: 'test' }, baseUrl: 'http://unused', apiKey: 'test' }))
    assert.equal(events.map((e) => e.text ?? '').join(''), '你好')
    assert.equal(result.content, '你好')
    assert.equal(result.finishReason, 'stop')
  })

  await test('streaming joins multiline SSE data', async () => {
    globalThis.fetch = async () => streamingResponse([
      'data: {"choices":[\ndata: {"delta":{"content":"multiline"}}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const { result } = await collect(streamChat({ body: { model: 'test' }, baseUrl: 'http://unused', apiKey: 'test' }))
    assert.equal(result.content, 'multiline')
  })

  await test('upstream error events are reported instead of returning an empty success', async () => {
    globalThis.fetch = async () => streamingResponse(['data: {"error":{"message":"Quota exhausted"}}\n\n'])
    await assert.rejects(collect(streamChat({ body: { model: 'test' }, baseUrl: 'http://unused', apiKey: 'test' })), /Quota exhausted/)
  })

  await test('DONE finishes the reply even when the provider leaves the connection open', { timeout: 1000 }, async () => {
    let cancelled = false
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${delta('Complete')}\n\ndata: [DONE]\n\n`))
      },
      cancel() { cancelled = true },
    }))
    const { result } = await collect(streamChat({ body: { model: 'test' }, baseUrl: 'http://unused', apiKey: 'test' }))
    assert.equal(result.content, 'Complete')
    assert.equal(cancelled, true)
  })

  await test('an empty upstream response fails visibly after its retries', async () => {
    let requests = 0
    globalThis.fetch = async () => {
      requests++
      return streamingResponse([])
    }
    await assert.rejects(collect(streamChat({ body: { model: 'test' }, baseUrl: 'http://unused', apiKey: 'test' })), /空响应/)
    assert.equal(requests, 3)
  })

  await test('stopping an in-progress reply retains the text already shown', async () => {
    const ctrl = new AbortController()
    globalThis.fetch = async (_, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${delta('Keep this partial answer')}\n\n`))
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      },
    }))
    const conv = await store.createConversation()
    let done
    for await (const event of runTurn({ conversationId: conv.id, userText: 'Question', signal: ctrl.signal })) {
      if (event.type === 'delta') ctrl.abort()
      if (event.type === 'done') done = event
    }
    assert.equal(done?.aborted, true)
    assert.equal(done?.message.content, 'Keep this partial answer')
    const saved = (await store.getConversation(conv.id)).messages.at(-1)
    assert.deepEqual(saved, JSON.parse(JSON.stringify(done.message)))
    assert.equal(saved.runStatus, 'cancelled')
    const run = await getRun(saved.runId)
    assert.equal(run.status, saved.runStatus)
    assert.equal(run.error, saved.runError)
  })

  await test('successful replies persist each streamed fragment exactly once', async () => {
    globalThis.fetch = async () => streamingResponse([
      `data: ${delta('Hello')}\n\n`,
      `data: ${delta(' world')}\n\n`,
      'data: [DONE]\n\n',
    ])
    const conv = await store.createConversation()
    const { events } = await collect(runTurn({ conversationId: conv.id, userText: 'Question' }))
    const done = events.find((e) => e.type === 'done')
    assert.equal(done?.message.content, 'Hello world')
    const saved = await store.getConversation(conv.id)
    assert.deepEqual(saved.messages.at(-1), JSON.parse(JSON.stringify(done.message)))
    assert.equal(done.message.runStatus, 'completed')
    assert.equal(done.message.runError, undefined)
    assert.equal((await getRun(done.message.runId)).status, 'completed')
    assert.equal(events.find((e) => e.type === 'meta')?.userMessageId, saved.messages[0].id)
  })

  for (const partial of ['', 'Keep the partial result.']) {
    await test(`upstream failure persists its outcome ${partial ? 'after partial text' : 'before any text'}`, async () => {
      globalThis.fetch = async () => streamingResponse([
        ...(partial ? [`data: ${delta(partial)}\n\n`] : []),
        'data: {"error":{"message":"Model request rejected"}}\n\n',
      ])
      const conv = await seededConversation()
      const completed = []
      const snapshots = []
      const { events } = await collect(runTurn({
        conversationId: conv.id, userText: 'Continue',
        onToolEvent: (event) => {
          if (event.type === 'run_complete') {
            completed.push(event)
            snapshots.push(store.getConversation(conv.id))
          }
        },
      }))
      const failure = events.find((event) => event.type === 'error')
      const saved = (await store.getConversation(conv.id)).messages.at(-1)
      assert.equal(events.some((event) => event.type === 'done'), false)
      assert.equal(failure.message, 'Model request rejected')
      assert.equal(saved.role, 'assistant')
      assert.equal(saved.runStatus, 'failed')
      assert.equal(saved.runError, failure.message)
      assert.equal(saved.content, partial)
      assert.equal(saved.finalContent, partial)
      assert.equal(saved.toolsFinished, true)
      assert.deepEqual(saved, JSON.parse(JSON.stringify(failure.assistant)))
      const run = await getRun(saved.runId)
      assert.equal(run.status, saved.runStatus)
      assert.equal(run.error, saved.runError)
      assert.equal(completed.at(-1).status, saved.runStatus)
      assert.equal((await snapshots.at(-1)).messages.at(-1).runStatus, 'failed')
      assert.deepEqual((await store.getConversation(conv.id)).messages.slice(0, 2), conv.messages, 'legacy messages remain unchanged')
    })
  }

  await test('cancelling before the first model request persists a cancelled outcome', async () => {
    const controller = new AbortController()
    let requests = 0
    globalThis.fetch = async () => { requests++; throw new Error('Unexpected model request') }
    const conv = await store.createConversation()
    let done
    for await (const event of runTurn({ conversationId: conv.id, userText: 'Stop before generation', signal: controller.signal })) {
      if (event.type === 'meta') controller.abort()
      if (event.type === 'done') done = event
    }
    assert.equal(requests, 0)
    assert.equal(done.aborted, true)
    const saved = (await store.getConversation(conv.id)).messages.at(-1)
    assert.deepEqual(saved, JSON.parse(JSON.stringify(done.message)))
    assert.equal(saved.runStatus, 'cancelled')
    assert.equal((await getRun(saved.runId)).status, saved.runStatus)
  })

  await test('a late reply cannot restore a conversation cleared while it was generating', async () => {
    globalThis.fetch = async () => streamingResponse([
      `data: ${delta('A late answer')}\n\n`,
      'data: [DONE]\n\n',
    ])
    const conv = await store.createConversation()
    for await (const event of runTurn({ conversationId: conv.id, userText: 'Clear me' })) {
      if (event.type === 'delta') await store.mutateConversation(conv.id, (current) => { current.messages = [] })
    }
    assert.deepEqual((await store.getConversation(conv.id)).messages, [])
  })

  await test('a completed digest preserves messages and title updated while it was generated', async () => {
    const conv = await seededConversation()
    globalThis.fetch = async () => {
      await store.appendMessage(conv.id, { id: 'message_new', role: 'user', content: 'Follow-up' })
      await store.patchConversation(conv.id, { title: 'Updated title' })
      return Response.json({ choices: [{ message: { content: 'A useful summary' } }] })
    }
    const result = await updateDigest({ conv, cfg, force: true })
    const saved = await store.getConversation(conv.id)
    assert.equal(result.updated, true)
    assert.equal(saved.messages.at(-1).id, 'message_new')
    assert.equal(saved.title, 'Updated title')
    assert.equal(saved.digest.uptoIndex, 2)
  })

  await test('a digest generated for edited history is discarded', async () => {
    const conv = await seededConversation()
    globalThis.fetch = async () => {
      await store.truncateFrom(conv.id, 'message_one')
      await store.appendMessage(conv.id, { id: 'message_revised', role: 'user', content: 'Revised question' })
      return Response.json({ choices: [{ message: { content: 'Outdated summary' } }] })
    }
    const result = await updateDigest({ conv, cfg, force: true })
    const saved = await store.getConversation(conv.id)
    assert.equal(result.updated, false)
    assert.equal(saved.messages[0].id, 'message_revised')
    assert.ok(!saved.digest)
  })

  await test('editing summarized history invalidates its stale digest', async () => {
    const conv = await seededConversation()
    conv.digest = { text: 'Old summary', covers: conv.messages.map((m) => m.id), uptoIndex: 2 }
    await store.saveConversation(conv)
    const saved = await store.truncateFrom(conv.id, 'message_two')
    assert.ok(!saved.digest)
    assert.equal(saved.messages.length, 1)
  })

  await test('a pending digest does not restore a deleted conversation', async () => {
    const conv = await seededConversation()
    globalThis.fetch = async () => {
      await store.deleteConversation(conv.id)
      return Response.json({ choices: [{ message: { content: 'Deleted history' } }] })
    }
    assert.equal((await updateDigest({ conv, cfg, force: true })).updated, false)
    assert.equal(await store.getConversation(conv.id), null)
  })

  await test('malformed observation tags and lines cannot poison retrieval', async () => {
    const obsFile = path.join(sandbox, 'memory', 'observations.jsonl')
    await fs.mkdir(path.dirname(obsFile), { recursive: true })
    await fs.writeFile(obsFile, [
      JSON.stringify({ id: 'o_poison_tags', text: '标签被写成数字的旧数据', tags: 5, status: 'active', importance: 2, last_seen: new Date().toISOString() }),
      JSON.stringify({ id: 'o_poison_text', text: 5, tags: [], status: 'active', importance: 2 }),
      JSON.stringify({ id: 'o_good', text: '正常的一条记忆', tags: ['ok'], status: 'active', importance: 2, last_seen: new Date().toISOString() }),
    ].join('\n') + '\n')
    const list = await readObservations()
    assert.deepEqual(list.map((o) => o.id), ['o_poison_tags', 'o_good'])
    assert.deepEqual(list[0].tags, [])
    assert.ok(Array.isArray(await retrieve('正常记忆')))
    const added = await appendObservation({ text: '写入时也要归一化标签', tags: 'not-an-array' })
    assert.deepEqual(added.tags, [])
    assert.ok((await retrieve('标签')).length >= 1)
  })

  await test('an observation read error cannot turn an append into a memory wipe', async (t) => {
    const file = path.join(sandbox, 'memory', 'observations.jsonl')
    const before = await fs.readFile(file)
    const read = fs.readFile
    t.mock.method(fs, 'readFile', (name, ...rest) => {
      if (name === file) throw Object.assign(new Error('Disk read failed'), { code: 'EIO' })
      return read(name, ...rest)
    })
    await assert.rejects(appendObservation({ text: 'Must not replace old observations' }), { code: 'EIO' })
    assert.deepEqual(await read(file), before)
  })

  await test('recall requires evidence even for recent, important memories', async () => {
    const workshop = await appendObservation({ text: 'My team runs the robotics workshops.', tags: ['C++', '机器人'] })
    const secret = await appendObservation({ text: 'My private appointment is at noon.', importance: 5 })
    for (const query of ['What are my workshop plans?', 'C++', '机器人', 'ｗｏｒｋｓｈｏｐ']) {
      const hits = await retrieve(query)
      assert.ok(hits.some(hit => hit.id === workshop.id))
      assert.ok(!hits.some(hit => hit.id === secret.id))
    }
    for (const query of ['', 'What is my', '...?', 'unrelated volcanoes', '我的天气']) {
      assert.deepEqual(await retrieve(query, { minScore: 0 }), [])
    }
    assert.equal((await retrieve('appointment'))[0].id, secret.id)
  })

  await test('malformed screen blocklist config cannot break screen ingestion', async () => {
    await saveConfig({ screen: { enabled: true, blocklist: 5, excludeTitlePatterns: 'nope' } })
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: '{"activity":"回归测试","signals":[]}' } }] })
    const result = await ingestScreenEvent({ text: '正在写的回归测试屏幕文本', app: 'Test', title: 'Window' })
    assert.ok(result.event)
    const normalized = await setScreenConfig({ blocklist: 5, excludeTitlePatterns: 'nope' })
    assert.deepEqual(normalized.blocklist, [])
    assert.deepEqual(normalized.excludeTitlePatterns, [])
    await saveConfig({ screen: { enabled: false } })
  })

  await test('sensitive classifications mask provider text at ingestion, on legacy reads and on disk', async () => {
    const secret = 'SYNTHETIC-PRIVATE-CUE'
    const output = { sensitive: true, activity: secret, app: secret, topic: secret, progress: secret, note: secret,
      extra: secret, signals: [{ text: secret, importance: 5 }] }
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] })
    await setScreenConfig({ enabled: true, keepImages: true })
    const file = path.join(sandbox, 'memory', 'working.jsonl')
    try {
      const result = await ingestScreenEvent({ text: secret, app: secret, title: secret })
      assert.equal(result.event.activity, '处理敏感信息')
      assert.deepEqual(result.written, [])
      assert.equal(JSON.stringify(result).includes(secret), false)
      assert.equal((await fs.readFile(file, 'utf8')).includes(secret), false)
      await fs.appendFile(file, JSON.stringify({ ...output, id: 'legacy', ts: new Date().toISOString(), image: secret }) + '\n')
      const status = await screenStatus()
      assert.equal(status.keepImages, false)
      assert.equal(status.events[0].id, 'legacy')
      assert.equal(JSON.stringify(status).includes(secret), false)
      assert.equal(JSON.stringify(await workingContext()).includes(secret), false)
      await pruneScreenData()
      assert.equal((await fs.readFile(file, 'utf8')).includes(secret), false)
    } finally {
      await setScreenConfig({ enabled: false, keepImages: false })
    }
  })

  await test('return brief aggregates what happened while the user was away', async () => {
    const localToday = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)
    const since = new Date(Date.now() - 24 * 3600000).toISOString()
    const now = new Date().toISOString()
    await store.createConversation({ isMain: true })
    await store.appendMessage('main', { id: 'm_brief_proactive', role: 'assistant', proactive: true, content: '你不在时准备好的主动消息', createdAt: now })
    await store.writeState({
      commitments: [
        { id: 'goal_brief_due', title: '签证预约', status: 'active', deadline: localToday, revision: 1, preparation: { state: 'ready', artifactId: 'prep_brief' }, scope: {}, watch: {} },
        { id: 'goal_brief_failed', title: '准备失败的目标', status: 'active', revision: 1, deadline: null, preparation: { state: 'failed', retryAt: now }, scope: {}, watch: {} },
        { id: 'goal_brief_tracked', title: '已接管的线索', status: 'active', revision: 1, preparation: { state: 'idle' }, candidateLoopId: 'loop_brief', scope: {}, watch: {} },
      ],
      preparations: [
        { id: 'prep_brief', commitmentId: 'goal_brief_due', revision: 1, title: '草稿标题', verification: { passed: true }, delivery: { status: 'pending', expiresAt: new Date(Date.now() + 3600000).toISOString() }, createdAt: now },
        { id: 'expired', commitmentId: 'goal_brief_due', revision: 1, delivery: { status: 'pending', expiresAt: since } },
      ],
      dream: { loops: [{ id: 'loop_brief', topic: '已接管的线索', status: 'open' }, { id: 'loop_open', topic: '待接管的线索', status: 'open' }] },
    })
    globalThis.fetch = originalFetch
    const brief = await returnBrief({ since })
    const kinds = brief.items.map((item) => item.kind)
    for (const kind of ['proactive', 'due', 'drafts', 'failed', 'loops']) assert.ok(kinds.includes(kind), `missing ${kind} in ${kinds}`)
    assert.equal(brief.items.find((item) => item.kind === 'due').goals[0].stage, 'today')
    assert.deepEqual(brief.items.find((item) => item.kind === 'drafts').drafts.map((draft) => draft.id), ['prep_brief'])
    assert.equal(brief.items.find((item) => item.kind === 'loops').count, 1, 'tracked loops must not be listed as open')
    assert.equal(brief.items.find((item) => item.kind === 'proactive').count, 1)
    assert.equal(brief.since, since)
    assert.equal((await returnBrief({ since })).items.length, brief.items.length, 'the brief is read-only and repeatable')
    const clean = await returnBrief({ since: new Date(Date.now() + 3600000).toISOString() })
    assert.ok(!clean.items.some((item) => item.kind === 'proactive'), 'messages newer than the visit are not counted')
  })
} finally {
  globalThis.fetch = originalFetch
  await fs.rm(sandbox, { recursive: true, force: true })
}
