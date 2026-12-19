import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-server-'))
const install = path.join(sandbox, 'Library', 'Application Support', 'Echo')
const dataDir = path.join(install, 'data')
let app
let logs = ''
const requestsFile = path.join(sandbox, 'model-requests.jsonl')
const discoveryFile = path.join(sandbox, 'discovery-requests.jsonl')
const noteCancellations = path.join(sandbox, 'note-cancellations.jsonl')
const preparedText = 'PRIVATE_DRAFT_' + randomUUID()
const providerError = 'PRIVATE_PROVIDER_ERROR_' + randomUUID()

async function jsonLines(file) {
  return (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function waitUntil(check) {
  for (let i = 0; i < 250; i++) {
    const found = await check()
    if (found) return found
    await delay(20)
  }
  throw new Error(`Fixture did not reach the expected state: ${logs}`)
}

function rawRequest(port, target, host) {
  return new Promise((resolve, reject) => {
    let response = ''
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
    })
    socket.setEncoding('utf8')
    socket.setTimeout(1000, () => socket.destroy())
    socket.on('data', (chunk) => { response += chunk })
    socket.on('error', reject)
    socket.on('close', () => resolve(response))
  })
}

try {
  await fs.mkdir(dataDir, { recursive: true })
  for (const entry of ['server.mjs', 'lib', 'public', 'package.json']) {
    await fs.cp(path.join(root, entry), path.join(install, entry), { recursive: true })
  }
  await fs.symlink(path.join(root, 'node_modules'), path.join(install, 'node_modules'), 'dir')
  await fs.writeFile(path.join(dataDir, 'echo.env'), '# User entry\nexport ECHO_OTHER_SERVICE="other-fixture"\nOPENAI_BASE_URL=https://model.invalid/v1\nECHO_SERVER_TEST_KEY=local-test-only\n', { mode: 0o600 })
  const config = path.join(install, 'config.json')
  await fs.writeFile(config, JSON.stringify({
    bind: 'all', requirePassword: false,
    dream: { enabled: false }, proactive: { enabled: false, research: { enabled: false } },
    memory: { enabled: true, inject: false, extract: true, extractMinChars: 1 },
    screen: { enabled: false }, companion: { enabled: false },
    search: { enabled: false, maxToolRounds: 1 }, mcpServers: {},
    upstream: { apiKeyEnv: 'ECHO_SERVER_TEST_KEY', baseUrl: 'https://model.invalid/v1', defaultModel: 'fixture', utilityModel: 'fixture' },
  }))
  await test('legacy records or access settings require an explicit profile choice before startup', async () => {
    const oldRoot = pathToFileURL(install).pathname
    const oldData = path.join(oldRoot, 'data')
    const oldConfig = path.join(oldRoot, 'config.json')
    await fs.mkdir(oldData, { recursive: true })
    await fs.writeFile(path.join(oldData, 'auth.json'), '{}')
    await fs.writeFile(oldConfig, JSON.stringify({ requirePassword: true }))
    const check = (env) => spawnSync(process.execPath, ['--input-type=module', '-e', "import { checkLegacyProfile } from './lib/config.mjs'; checkLegacyProfile()"], {
      cwd: install, env, encoding: 'utf8', timeout: 5000,
    })
    for (const env of [{}, { ECHO_DATA_DIR: oldData }, { ECHO_CONFIG: oldConfig }]) {
      const result = check(env)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /docs\/getting-started\.md/)
    }
    assert.equal(check({ ECHO_CONFIG: oldConfig, ECHO_DATA_DIR: oldData }).status, 0)
    await fs.rename(oldRoot, path.join(sandbox, 'archived profile'))
    assert.equal(check({}).status, 0)
  })
  await test('startup preserves damaged profile files and never prints private JSON', async () => {
    for (const [file, contents] of [
      ['config.json', '{"broken":"PRIVATE_FIXTURE'],
      ['data/auth.json', '{"password":{"salt":"PRIVATE_FIXTURE","hash":"bad"}}'],
      ['data/state.json', '[{"PRIVATE_FIXTURE":1}]'],
      ['data/conversations/main.json', '{"PRIVATE_FIXTURE":'],
    ]) {
      const fresh = await fs.mkdtemp(path.join(sandbox, 'damaged-'))
      const target = path.join(fresh, file)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, contents)
      const run = spawnSync(process.execPath, ['server.mjs'], {
        cwd: install, env: { PATH: process.env.PATH, ECHO_BIND: 'local', ECHO_PORT: '0',
          ECHO_DATA_DIR: path.join(fresh, 'data'), ECHO_CONFIG: path.join(fresh, 'config.json') },
        timeout: 5000, encoding: 'utf8',
      })
      assert.equal(run.status, 1, file)
      assert.match(run.stdout + run.stderr, /Repair it or restore a backup/)
      assert.doesNotMatch(run.stdout + run.stderr, /PRIVATE_FIXTURE/)
      assert.equal(await fs.readFile(target, 'utf8'), contents)
    }
  })
  await test('a new profile uses the host locale or the explicit launch language to seed its first conversation', async () => {
    for (const [hostLocale, override, language, title] of [
      ['en_US.UTF-8', 'zh-CN', 'zh-CN', '主对话'],
      ['en_US.UTF-8', '', 'en', 'Main conversation'],
      ['fr_FR.UTF-8', '', 'en', 'Main conversation'],
    ]) {
      const fresh = await fs.mkdtemp(path.join(sandbox, 'fresh-'))
      const data = path.join(fresh, 'data')
      const configFile = path.join(fresh, 'config.json')
      const child = spawn(process.execPath, ['server.mjs'], {
        cwd: install, stdio: 'ignore',
        env: { PATH: process.env.PATH, LANG: hostLocale, ECHO_LANGUAGE: override, ECHO_PORT: '0', ECHO_BIND: 'local', ECHO_DATA_DIR: data, ECHO_CONFIG: configFile },
      })
      const exited = new Promise(resolve => child.once('exit', resolve))
      try {
        const main = await waitUntil(async () => {
          assert.equal(child.exitCode, null)
          return fs.readFile(path.join(data, 'conversations', 'main.json'), 'utf8').then(JSON.parse).catch(() => null)
        })
        assert.equal(main.title, title)
        assert.equal(JSON.parse(await fs.readFile(configFile, 'utf8')).language, language)
      } finally {
        child.kill()
        await exited
      }
    }
  })
  const reservation = http.createServer()
  const interrupted = {
    id: randomUUID(), text: 'Interrupted draft', createdAt: new Date().toISOString(),
    remindIn: { bundleId: 'test.Mail', name: 'Mail' }, preparation: { status: 'preparing' },
  }
  await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify({ notes: [interrupted] }))
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  const base = `http://127.0.0.1:${port}`
  app = spawn(process.execPath, ['--input-type=module', '-e', `
    import { promises as fs } from 'node:fs'
    globalThis.fetch = async (url, { body: raw, headers, signal, redirect }) => {
      const local = ['http://127.0.0.1:11434/v1/models', 'http://127.0.0.1:11434/v1/chat/completions'].includes(url)
      if (local) {
        if (new Headers(headers).has('authorization') || redirect !== 'error') throw new Error('Unsafe local model request')
      } else {
        const expectedKey = new URL(url).hostname === 'model.invalid' ? 'local-test-only' : 'new-fixture-key'
        if (headers.authorization !== 'Bearer ' + expectedKey) throw new Error('Wrong fixture credential for endpoint')
      }
      if (url.endsWith('/models')) {
        await fs.appendFile(${JSON.stringify(discoveryFile)}, JSON.stringify(url) + '\\n')
        return Response.json({ data: [{ id: 'manual-chat' }] })
      }
      if (!local && !['https://model.invalid/v1/chat/completions', 'https://new-model.invalid/v1/chat/completions'].includes(url)) throw new Error('Unexpected request: ' + url)
      const body = JSON.parse(raw)
      await fs.appendFile(${JSON.stringify(requestsFile)}, JSON.stringify({ ...body, endpoint: url }) + '\\n')
      if (!body.stream) {
        const note = String(body.messages.findLast((message) => message.role === 'user')?.content).match(/NOTE_TEST_(READY|FAIL|INVALID|STOP|DELETE|WIPE)_[a-f0-9-]+/)
        if (note) {
          if (redirect !== 'error') throw new Error('Note preparation must not follow redirects')
          if (note[1] === 'FAIL') return new Response(${JSON.stringify(providerError)}, { status: 503 })
          if (note[1] === 'INVALID') return Response.json({ choices: [{ message: { content: 'not-json' } }] })
          if (note[1] !== 'READY') {
            // Simulate a provider finishing successfully even after the local request was cancelled.
            if (!signal.aborted) await new Promise((resolve) => {
              const timer = setTimeout(resolve, 3000)
              signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
            })
            await fs.appendFile(${JSON.stringify(noteCancellations)}, JSON.stringify({ text: note[0], aborted: signal.aborted }) + '\\n')
          }
          const content = JSON.stringify({ kind: 'draft', text: ${JSON.stringify(preparedText)} })
          return Response.json({ choices: [{ message: { content } }] })
        }
        let selected
        try { selected = JSON.parse(body.messages.at(-1).content) } catch {}
        if (selected?.project?.includes('Aurora workshop')) {
          if (redirect !== 'error') throw new Error('No redirects for background drafts')
          const content = JSON.stringify({ kind: 'draft', text: 'Could you confirm catering for the Aurora workshop?' })
          return Response.json({ choices: [{ message: { content } }] })
        }
        const wording = selected?.topic?.startsWith('Policy fixture ')
          ? { message: 'Review the next step for ' + selected.topic + '.', quote: selected.topic } : []
        return Response.json({ choices: [{ message: { content: JSON.stringify(wording) } }] })
      }
      const scenario = body.messages.findLast((message) => message.role === 'user').content
      // Cancellation may have arrived while the fake provider wrote its request log.
      signal.throwIfAborted()
      if (scenario === 'STATUS:cancelled') return new Response(new ReadableStream({
        start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }) },
      }))
      const chunk = scenario === 'STATUS:failed'
        ? { error: { message: 'Fixture model failure' } }
        : { choices: [{ delta: scenario === 'STATUS:limit_reached'
          ? { tool_calls: [{ index: 0, id: 'fixture_time', type: 'function', function: { name: 'local_time', arguments: '{}' } }] }
          : { content: 'Fixture completed.' }, finish_reason: scenario === 'STATUS:limit_reached' ? 'tool_calls' : 'stop' }] }
      return new Response('data: ' + JSON.stringify(chunk) + '\\n\\ndata: [DONE]\\n\\n')
    }
    await import('./server.mjs')
  `], {
    cwd: install,
    env: {
      PATH: process.env.PATH ?? '',
      ECHO_BIND: 'local', ECHO_PORT: String(port), ECHO_LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  app.stdout.on('data', (chunk) => { logs += chunk })
  app.stderr.on('data', (chunk) => { logs += chunk })
  async function healthy() {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).ok, true)
    assert.equal(app.exitCode, null, logs)
  }
  let ready = false
  for (let i = 0; i < 100; i++) {
    if (app.exitCode !== null) throw new Error(`Fixture exited: ${logs}`)
    try { await healthy(); ready = true; break } catch {}
    await delay(30)
  }
  assert.ok(ready, `Fixture did not start: ${logs}`)

  await test('an interrupted preparation preserves the reminder without replaying its model call at startup', async () => {
    const { notes } = await (await fetch(base + '/api/notes')).json()
    assert.deepEqual(notes, [{ ...interrupted, preparation: { status: 'failed' } }])
    assert.deepEqual(await jsonLines(requestsFile), [])
    assert.equal((await fetch(base + '/api/notes/' + interrupted.id, { method: 'DELETE', headers: { 'x-echo-request': 'echo' } })).status, 200)
  })

  await test('installed app serves chat and uses the credentials and data in Application Support', async () => {
    assert.equal((await fetch(`${base}/`)).status, 200)
    assert.equal((await fetch(`${base}/app.js`)).status, 200)
    const { config } = await (await fetch(`${base}/api/bootstrap`)).json()
    assert.equal(config.defaultModel, 'fixture')
    assert.ok(config.models.some((model) => model.id === 'fixture'), 'existing manual-model profiles are selectable')
    assert.equal(config.upstreamConfigured, true)
    assert.ok((await fs.stat(path.join(dataDir, 'conversations', 'main.json'))).isFile())
  })

  await test('settings, permissions, CLI health and menu summary report the loopback override and live port', async () => {
    const runtime = { bind: 'local', address: '127.0.0.1', port, lanAddresses: [], lanUrl: null }
    const get = async (route) => (await fetch(base + '/api/' + route)).json()
    const { config } = await get('settings')
    assert.equal(config.bind, 'all', 'the saved LAN preference survives a loopback-only launch')
    assert.deepEqual(config.listener, runtime)
    assert.deepEqual((await get('summary')).listener, runtime)
    assert.deepEqual((await get('health')).listener, { address: '127.0.0.1', port })
    const permissions = await get('permissions')
    assert.match(permissions.bind, /127\.0\.0\.1/)
    assert.equal(permissions.port, port)
    assert.deepEqual(permissions.lanAddresses, [])
    assert.equal(permissions.lanUrl, null)
  })

  for (const host of ['[', 'localhost:invalid', 'bad%host']) {
    await test(`malformed Host ${host} returns 400 and leaves the server healthy`, async () => {
      const response = await rawRequest(port, '/api/health', host)
      await healthy()
      assert.match(response, /^HTTP\/1\.1 400 /, `Request must finish with 400; logs: ${logs}`)
    })
  }
  for (const target of ['http://[/', '//[']) {
    await test(`malformed request target ${target} returns 400 and leaves the server healthy`, async () => {
      const response = await rawRequest(port, target, `localhost:${port}`)
      await healthy()
      assert.match(response, /^HTTP\/1\.1 400 /, `Request must finish with 400; logs: ${logs}`)
    })
  }
  await test('valid host forms and normal API/static routes still work', async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `192.0.2.1:${port}`]) {
      assert.match(await rawRequest(port, '/api/health?probe=1', host), /^HTTP\/1\.1 200 /)
    }
    assert.match(await rawRequest(port, `${base}/api/health`, `localhost:${port}`), /^HTTP\/1\.1 200 /)
    assert.equal((await fetch(`${base}/missing`)).status, 404)
    assert.doesNotMatch(logs, /unhandledRejection|uncaughtException/)
  })

  const post = (route, body) => fetch(`${base}/api/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-echo-request': 'echo' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  const patch = (route, body) => fetch(`${base}/api/${route}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-echo-request': 'echo' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  await test('only the host manages the profile and credentials, while language remains accessible', async () => {
    const headers = { 'x-echo-request': 'echo', 'content-type': 'application/json', origin: 'https://other.invalid' }
    const remote = (route, method, body) => fetch(base + '/api/' + route, { method, body: JSON.stringify(body), headers })
    for (const route of ['onboarding/test', 'onboarding/complete', 'password', 'screen/capture', 'permissions/screen-test', 'memory/wipe']) {
      assert.equal((await remote(route, 'POST', {})).status, 403, route)
    }
    for (const route of ['screen', 'auth', 'companion', 'settings']) assert.equal((await remote(route, 'PATCH', {})).status, 403, route)
    const language = (await (await fetch(base + '/api/settings')).json()).config.language
    assert.equal((await remote('settings', 'PATCH', { config: { language } })).status, 200)
    assert.equal((await remote('settings', 'PATCH', { config: { language }, env: {} })).status, 403)
    assert.equal((await patch('settings', { config: { requirePassword: true } })).status, 400)
    assert.equal((await patch('auth', { required: 'false' })).status, 400)
    assert.equal((await fetch(base + '/api/password', { method: 'POST', body: '{}' })).status, 403)
  })

  await test('local opt-in turns two permitted traces into one private draft without a note or chat', async () => {
    const get = async route => (await fetch(base + '/api/' + route)).json()
    const url = base + '/api/ahead'
    const headers = { 'content-type': 'application/json', 'x-echo-request': 'echo' }
    const remote = { ...headers, origin: 'https://other.invalid' }
    const settings = await get('ahead?settings=1')
    assert.equal(settings.enabled, false)
    assert.equal(settings.destination, 'provider')
    assert.equal(settings.item, undefined)
    const enable = (key, h = headers) => fetch(url, { method: 'PUT', headers: h, body: JSON.stringify({ enabled: true, destinationKey: key }) })
    assert.equal((await enable(settings.destinationKey, remote)).status, 403)
    assert.equal((await enable('stale')).status, 409)
    assert.equal((await enable(settings.destinationKey, {})).status, 403)
    assert.equal((await post('ahead', {})).status, 404)
    const initial = (await get('settings')).config
    const statePath = path.join(dataDir, 'state.json')
    const before = await fs.readFile(statePath)
    const work = path.join(dataDir, 'memory', 'working.jsonl')
    const project = 'Email the Aurora workshop team to confirm catering.'
    const observation = (await (await post('memory/observation', { text: project, kind: 'project' })).json()).observation
    const rows = [8, 1].map((minutes, i) => ({ id: 'trace' + i, app: 'Editor', ts: new Date(Date.now() - minutes * 60000).toISOString(),
      activity: ['Reviewing Aurora workshop dates PRIVATE_TRACE', 'Editing Aurora workshop invitation PRIVATE_ACTIVITY'][i] }))
    await fs.writeFile(work, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    await patch('settings', { config: { memory: { inject: true }, screen: { enabled: true },
      proactive: { enabled: true, quietHours: { start: '00:00', end: '00:00' } } } })
    try {
      assert.equal((await get('ahead')).item, null)
      assert.equal((await enable(settings.destinationKey)).status, 200)
      const item = await waitUntil(async () => (await get('ahead')).item)
      assert.deepEqual(item, { id: item.id, kind: 'draft', text: 'Could you confirm catering for the Aurora workshop?', project, reason: 'activity' })
      assert.equal((await get('summary')).aheadReady, true)
      assert.equal((await get('bootstrap')).aheadReady, true)
      assert.equal((await get('ahead?settings=1')).item, undefined)
      assert.deepEqual(await get('notes'), { notes: [] })
      for (const path of ['summary', 'bootstrap', 'brief', 'backup']) {
        const response = await fetch(base + '/api/' + path, { headers: remote })
        assert.doesNotMatch(await response.text(), /aheadReady|Could you confirm catering/)
      }
      assert.equal((await fetch(url, { headers: remote })).status, 403)
      const target = url + '/' + item.id
      assert.equal((await fetch(target, { method: 'DELETE', headers: remote })).status, 403)
      await fs.appendFile(work, JSON.stringify({ ...rows[1], id: 'later', app: 'Browser', activity: 'Reading' }) + '\n')
      assert.equal((await get('ahead')).item.id, item.id)
      assert.equal((await fetch(target, { method: 'DELETE', headers })).status, 200)
      assert.equal((await get('ahead')).item, null)
      assert.equal((await get('summary')).aheadReady, false)
      const calls = (await jsonLines(requestsFile)).filter(row => row.messages?.at(-1)?.content.includes('Aurora workshop'))
      assert.equal(calls.length, 1)
      assert.deepEqual(JSON.parse(calls[0].messages[1].content), { project })
      assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_TRACE|PRIVATE_ACTIVITY/)
      assert.doesNotMatch(await fs.readFile(statePath, 'utf8'), /Could you confirm catering/)
    } finally {
      await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ enabled: false }) })
      await patch('settings', { config: { memory: { inject: false }, screen: { enabled: false },
        proactive: { enabled: false, quietHours: initial.proactive.quietHours } } })
      await fetch(base + '/api/memory/observation/' + observation.id, { method: 'DELETE', headers })
      await fs.rm(work, { force: true })
      await fs.writeFile(statePath, before)
    }
  })

  await test('switching languages persists the profile and localizes assets, generated titles and provider instructions', async () => {
    const read = async route => {
      const response = await fetch(base + '/api/' + route)
      assert.equal(response.status, 200)
      return response.json()
    }
    const save = async value => {
      const response = await patch('settings', { config: value })
      assert.equal(response.status, 200)
      return (await response.json()).config
    }
    const providerCounts = async () => (await Promise.all([jsonLines(requestsFile), jsonLines(discoveryFile)])).map(rows => rows.length)
    const conversationFile = id => path.join(dataDir, 'conversations', id + '.json')
    const originalConfig = await fs.readFile(config, 'utf8')
    const originalMain = await fs.readFile(conversationFile('main'), 'utf8')
    const customPrompt = 'Style rule by the user: 保留原文.'
    const customGroup = 'Personal models · 项目 A'
    const userText = '会议 notes: preserve {{html:send}}'
    const explicit = await (await post('conversations', { title: '新对话' })).json()
    const legacy = await (await post('conversations', {})).json()
    const legacyMain = JSON.parse(originalMain)
    delete legacyMain.defaultTitle
    delete legacy.defaultTitle
    legacyMain.title = '主对话'
    legacy.title = '新对话'
    legacy.messages = [{ id: 'original', role: 'user', content: userText }]
    try {
      await fs.writeFile(conversationFile('main'), JSON.stringify(legacyMain))
      await fs.writeFile(conversationFile(legacy.id), JSON.stringify(legacy))
      await save({ systemPrompt: customPrompt, memory: { extract: false }, upstream: { models: [{ id: 'custom', label: 'Custom', group: customGroup }] } })

      for (const [language, mainTitle, newTitle, systemLanguage, toolLanguage] of [
        ['en', 'Main conversation', 'New conversation', /Reply in English/i, /local date/i],
        ['zh-CN', '主对话', '新对话', /默认用中文/, /本机当前日期/],
      ]) {
        const before = await providerCounts()
        const settings = await save({ language })
        assert.equal(settings.language, language)
        assert.equal(settings.systemPrompt, customPrompt)
        assert.equal(settings.models.find(row => row.id === 'custom').group, customGroup)
        const manual = settings.models.find(row => row.id === 'fixture')
        assert.equal(manual.groupKind, 'manual')
        assert.match(manual.group, language === 'en' ? /manual/i : /手动/)
        const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import { loadConfig } from './lib/config.mjs'
          const cfg = await loadConfig()
          console.log(JSON.stringify([cfg.language, cfg.systemPrompt]))
        `], { cwd: install, env: { ECHO_CONFIG: config, ECHO_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 5000 })
        assert.equal(fresh.status, 0, fresh.stderr)
        assert.deepEqual(JSON.parse(fresh.stdout), [language, customPrompt])

        const other = language === 'en' ? 'zh-CN' : 'en'
        const homepage = await fetch(base)
        assert.equal(homepage.headers.get('content-language'), language)
        const html = await homepage.text()
        assert.ok(html.includes('<html lang="' + language + '">'))
        assert.match(html, new RegExp('/app\\.js[?][^"]*lang=' + language))
        const preview = await fetch(base + '/?lang=' + other)
        assert.equal(preview.headers.get('content-language'), other)
        assert.ok((await preview.text()).includes('<html lang="' + other + '">'))
        const asset = await fetch(base + '/app.js')
        const etag = asset.headers.get('etag')
        assert.ok(etag)
        assert.ok((await asset.text()).includes("const UI_LANGUAGE = '" + language + "'"))
        assert.equal((await fetch(base + '/app.js', { headers: { 'if-none-match': etag } })).status, 304)
        const alternate = await fetch(base + '/app.js?lang=' + other, { headers: { 'if-none-match': etag } })
        assert.equal(alternate.status, 200)
        assert.notEqual(alternate.headers.get('etag'), etag)
        assert.equal(alternate.headers.get('content-language'), other)
        assert.ok((await alternate.text()).includes("const UI_LANGUAGE = '" + other + "'"))

        const bootstrap = await read('bootstrap')
        assert.equal(bootstrap.config.language, language, 'asset previews never change the profile')
        assert.equal(bootstrap.main.title, mainTitle)
        assert.equal(bootstrap.conversations.find(row => row.id === legacy.id).title, newTitle)
        assert.equal((await read('conversations/' + explicit.id)).title, '新对话', 'an explicitly named chat may use the stock title')
        const displayed = await read('conversations/' + legacy.id)
        assert.equal(displayed.title, newTitle)
        assert.equal(displayed.messages[0].content, userText)
        assert.deepEqual(JSON.parse(await fs.readFile(conversationFile(legacy.id), 'utf8')), legacy)
        assert.deepEqual(await providerCounts(), before, 'switching, reading history and rendering locales are offline')

        const marker = userText + ' / ' + language
        const reply = await post('chat', { conversationId: explicit.id, userText: marker })
        assert.equal(reply.status, 200)
        assert.match(await reply.text(), /"type":"done"/)
        const request = (await jsonLines(requestsFile)).findLast(row => row.stream && row.messages.at(-1)?.content === marker)
        assert.ok(request, 'the explicit chat request reached the BYOK provider fixture')
        const system = request.messages.find(message => message.role === 'system').content
        assert.ok(system.includes(customPrompt))
        assert.match(system, systemLanguage)
        assert.match(request.tools.find(tool => tool.function.name === 'local_time').function.description, toolLanguage)
      }
    } finally {
      await fs.writeFile(config, originalConfig)
      await fs.writeFile(conversationFile('main'), originalMain)
      for (const id of [legacy.id, explicit.id]) await fs.rm(conversationFile(id), { force: true })
      await read('settings')
    }
  })

  await test('invalid language rejects the whole change before writing credentials or settings', async () => {
    const envFile = path.join(dataDir, 'echo.env')
    const before = await Promise.all([fs.readFile(config, 'utf8'), fs.readFile(envFile, 'utf8')])
    const response = await patch('settings', { config: { language: 'fr', systemPrompt: 'do not save' }, env: { ECHO_SERVER_TEST_KEY: 'fixture-replacement' } })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'invalid_language')
    assert.deepEqual(await Promise.all([fs.readFile(config, 'utf8'), fs.readFile(envFile, 'utf8')]), before)
  })

  await test('settings reject non-object JSON without updating the profile', async () => {
    const before = await fs.readFile(config, 'utf8')
    for (const value of [null, [], false, 'model']) {
      assert.equal((await patch('settings', value)).status, 400)
    }
    assert.equal(await fs.readFile(config, 'utf8'), before)
  })
  await test('a failed native capture resolves the pending request without creating an event or invoking a provider', async () => {
    const before = await jsonLines(requestsFile)
    const status = async () => (await (await fetch(`${base}/api/screen`)).json()).screen
    assert.equal((await (await post('screen/capture', { reason: 'fixture' })).json()).requested, false)
    await patch('screen', { enabled: true })
    try {
      assert.equal((await (await post('screen/capture', { reason: 'fixture' })).json()).requested, true)
      assert.equal((await status()).captureRequested, true)
      const stateFile = path.join(dataDir, 'state.json')
      const state = JSON.parse(await fs.readFile(stateFile))
      state.screen.requestedAt = new Date(Date.now() - 180000).toISOString()
      await fs.writeFile(stateFile, JSON.stringify(state))
      assert.equal((await status()).captureExpired, true)
      assert.equal((await status()).captureRequested, false)
      for (const issue of ['screen_permission_required', 'capture_failed']) {
        await post('screen/capture', { reason: 'fixture' })
        const failed = await (await post('screen', { fromCapture: true, captureFailed: true, captureIssue: issue })).json()
        assert.equal(failed.skipped, issue)
        const screen = await status()
        assert.equal(screen.captureRequested, false)
        assert.equal(screen.permissionMissing, issue === 'screen_permission_required')
        assert.equal(screen.lastOk, false)
        assert.equal(screen.workingCount, 0)
      }
      assert.deepEqual(await jsonLines(requestsFile), before)
    } finally {
      await patch('screen', { enabled: false })
    }
  })

  await test('reply memory inspection resolves only unchanged active facts without model calls or memory writes', async () => {
    const conv = await (await post('conversations', {})).json()
    const recorded = ['kept', 'changed', 'deleted', 'faded', 'missing'].map((label) => ({ id: 'fact_' + label, kind: 'fact', text: label + ' at retrieval' }))
    const file = path.join(dataDir, 'memory', 'observations.jsonl')
    const before = await fs.readFile(file, 'utf8').catch(() => '')
    const rows = [recorded[0], { ...recorded[1], text: 'changed since retrieval' }, recorded[2], recorded[3], { id: 'unrelated', text: 'other active fact' }]
      .map((row, i) => JSON.stringify({ ...row, hits: 3, status: ['active', 'active', 'deleted', 'faded', 'active'][i] }))
    const entries = before + '\n' + rows.join('\n') + '\n'
    const messageFile = path.join(dataDir, 'conversations', conv.id + '.json')
    const get = (id, convId = conv.id) => fetch(`${base}/api/conversations/${convId}/messages/${id}/recalled-facts`)
    const requestsBefore = (await jsonLines(requestsFile)).length
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, entries)
      await fs.writeFile(messageFile, JSON.stringify({ ...conv, messages: [
        { role: 'assistant', id: 'reply_aborted', runStatus: 'cancelled', recalled: recorded },
        { role: 'assistant', id: 'reply_legacy' }, { role: 'user', id: 'user_original' },
      ] }))
      const response = await get('reply_aborted')
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await response.json(), { facts: [{ id: recorded[0].id, text: recorded[0].text }], unavailableCount: 4 })
      assert.deepEqual(await (await get('reply_legacy')).json(), { facts: [], unavailableCount: 0 })
      assert.equal((await get('user_original')).status, 404)
      assert.equal((await get('reply_aborted', 'main')).status, 404)
      const route = 'conversations/' + conv.id
      for (const res of [await fetch(`${base}/api/${route}`), await patch(route, { title: 'Renamed chat' })]) {
        assert.equal(res.status, 200)
        const chat = await res.json()
        assert.deepEqual(chat.messages[0].recalled, recorded.map(({ id }) => ({ id })))
        assert.equal(Object.hasOwn(chat.messages[1], 'recalled'), false)
        assert.doesNotMatch(JSON.stringify(chat), /at retrieval|since retrieval/)
      }
      const saved = JSON.parse(await fs.readFile(messageFile, 'utf8'))
      assert.equal(saved.title, 'Renamed chat')
      assert.deepEqual(saved.messages[0].recalled, recorded)
      assert.equal(await fs.readFile(file, 'utf8'), entries)
      await fs.writeFile(file, '')
      assert.deepEqual(await (await get('reply_aborted')).json(), { facts: [], unavailableCount: 5 })
      assert.equal((await jsonLines(requestsFile)).length, requestsBefore)
    } finally {
      await fs.writeFile(file, before)
    }
  })
  for (const status of ['completed', 'failed', 'cancelled', 'limit_reached']) {
    await test(`HTTP chat ${status} preserves the outcome in history and success metrics`, async () => {
      const conversation = await (await post('conversations', {})).json()
      const marker = `STATUS:${status}`
      const response = await post('chat', { conversationId: conversation.id, userText: marker })
      assert.equal(response.status, 200)
      if (status === 'cancelled') {
        await waitUntil(async () => (await jsonLines(requestsFile)).some((body) => body.messages.some((message) => message.content === marker)))
        assert.equal((await (await post('chat/stop', { conversationId: conversation.id })).json()).stopped, true)
      }
      const events = [...(await response.text()).matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]))
      const terminal = events.findLast((event) => event.type === 'done' || event.type === 'error')
      const assistant = terminal.type === 'error' ? terminal.assistant : terminal.message
      assert.equal(assistant.runStatus, status)
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'conversations', `${conversation.id}.json`), 'utf8'))
      assert.deepEqual(saved.messages.at(-1), assistant)
      const metric = await waitUntil(async () => (await jsonLines(path.join(dataDir, 'metrics.jsonl'))).find((event) => event.kind === 'turn' && event.conversationId === conversation.id))
      assert.equal(metric.ok, status === 'completed')
      if (status === 'failed' || status === 'cancelled') {
        assert.equal(assistant.content, '')
        const requests = (await jsonLines(requestsFile)).filter((body) => body.messages.some((message) => String(message.content).includes(marker)))
        assert.equal(requests.length, 1, 'empty failed/cancelled replies must not trigger title generation or memory extraction')
        assert.equal(requests[0].stream, true)
      }
    })
  }
  await test('chat streams expose only recall IDs in metadata, completed replies and failed replies', async () => {
    const file = path.join(dataDir, 'memory', 'observations.jsonl')
    const before = await fs.readFile(file, 'utf8').catch(() => '')
    const fact = { id: 'fact_orchid', text: 'Synthetic orchid status report', kind: 'fact', importance: 5, status: 'active', last_seen: new Date().toISOString() }
    try {
      assert.equal((await patch('settings', { config: { memory: { inject: true, extract: false } } })).status, 200)
      await fs.writeFile(file, JSON.stringify(fact) + '\n')
      for (const prompt of ['Orchid fixture', 'STATUS:failed', 'Unrelated volcanoes']) {
        const expected = prompt === 'Unrelated volcanoes' ? [] : [{ id: fact.id }]
        const conv = await (await post('conversations', { title: 'Fixture' })).json()
        const response = await post('chat', { conversationId: conv.id, userText: prompt })
        assert.equal(response.status, 200)
        const stream = await response.text()
        assert.ok(!stream.includes(fact.text))
        const events = [...stream.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]))
        const meta = events.find((ev) => ev.type === 'meta')
        assert.equal(Object.hasOwn(meta, 'system'), false)
        assert.deepEqual(meta.memory, expected)
        const terminal = events.findLast((ev) => ['error', 'done'].includes(ev.type))
        assert.equal(terminal.type, prompt === 'STATUS:failed' ? 'error' : 'done')
        assert.deepEqual((terminal.assistant ?? terminal.message).recalled, expected)
        const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'conversations', conv.id + '.json'), 'utf8'))
        assert.equal(saved.messages.at(-1).recalled[0]?.text, expected.length ? fact.text : undefined)
      }
    } finally {
      await fs.writeFile(file, before)
      assert.equal((await patch('settings', { config: { memory: { inject: false, extract: true } } })).status, 200)
    }
  })
  await test('malformed foreign cookie values never 500 the API (issue #1)', async () => {
    const response = await fetch(`${base}/api/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-echo-request': 'echo', cookie: 'echo_s=abc; x=%; y=%zz' },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 200)
    await healthy()
  })

  await test('malformed percent-encoding in URL paths never 500s (issue #1 family)', async () => {
    const response = await fetch(`${base}/api/graph/%zz`, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 404)
    await healthy()
  })

  await test('the return brief is read-only and never calls the model', async () => {
    const before = (await jsonLines(requestsFile)).length
    const response = await fetch(`${base}/api/brief?since=2000-01-01T00:00:00Z`, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    const brief = await response.json()
    assert.ok(Array.isArray(brief.items))
    assert.ok(brief.since)
    assert.equal((await jsonLines(requestsFile)).length, before, 'the brief must not trigger model requests')
    await healthy()
  })

  await test('onboarding saves an empty source selection as offline', async () => {
    const response = await post('onboarding/complete', { defaultModel: 'manual-chat', models: [], search: { order: [] } })
    assert.equal(response.status, 200)
    const saved = await response.json()
    assert.ok(saved.config.models.some((model) => model.id === 'manual-chat'))
    assert.equal(saved.onboarding.usable, true)
    assert.deepEqual(saved.config.search.order, ['none'])
    assert.deepEqual(JSON.parse(await fs.readFile(config, 'utf8')).search.order, ['none'])
    const result = await (await post('search/test', { query: 'offline test' })).json()
    assert.deepEqual(result.attempts.map((attempt) => attempt.engine), ['none'])
  })

  await test('wizard password validation precedes saving other settings', async () => {
    const foreign = await fetch(`${base}/api/onboarding/complete`, {
      method: 'POST', headers: { 'x-echo-request': 'echo', 'content-type': 'application/json', origin: 'https://example.invalid' },
      body: JSON.stringify({ password: 'foreign origin', defaultModel: 'invalid-change' }),
    })
    assert.equal(foreign.status, 403)
    const response = await post('onboarding/complete', { password: 'short', defaultModel: 'invalid-change' })
    assert.equal(response.status, 400)
    const bootstrap = await (await fetch(`${base}/api/bootstrap`)).json()
    assert.equal(bootstrap.config.defaultModel, 'manual-chat')
    assert.deepEqual(bootstrap.config.auth, { required: false, passwordSet: false })
  })

  await test('changing model endpoint pairs the new address with an explicitly supplied key', async () => {
    const oldBase = 'https://model.invalid/v1'
    const newBase = 'https://new-model.invalid/v1'
    const discover = async (body) => (await post('onboarding/test', body)).json()
    assert.equal((await discover({ baseUrl: oldBase })).ok, true)
    assert.equal((await discover({ baseUrl: newBase })).ok, false)
    assert.equal((await post('onboarding/complete', { baseUrl: newBase, defaultModel: 'manual-chat' })).status, 400)
    const malformed = await post('onboarding/complete', { baseUrl: newBase, apiKey: 'new-fixture-key', defaultModel: 'manual-chat', models: [null] })
    assert.equal(malformed.status, 400)
    assert.equal((await (await fetch(base + '/api/providers')).json()).onboarding.baseUrl, oldBase)
    assert.deepEqual(await jsonLines(discoveryFile), [oldBase + '/models'])
    const connection = { baseUrl: newBase, apiKey: 'new-fixture-key', defaultModel: 'manual-chat', models: [] }
    const conversation = await (await post('conversations', { model: 'retired-model' })).json()
    assert.equal((await discover(connection)).ok, true)
    const saved = await (await post('onboarding/complete', connection)).json()
    assert.equal(saved.onboarding.baseUrl, newBase)
    assert.deepEqual(saved.config.models.map((model) => model.id), ['manual-chat'])
    await (await post('chat', { conversationId: conversation.id, userText: 'provider switched' })).text()
    assert.ok((await jsonLines(requestsFile)).some((req) => req.stream && req.endpoint === newBase + '/chat/completions' && req.model === 'manual-chat'))
    const env = await fs.readFile(path.join(dataDir, 'echo.env'), 'utf8')
    assert.ok(env.includes('OPENAI_BASE_URL=' + newBase + '\n') && env.includes('ECHO_SERVER_TEST_KEY=new-fixture-key\n'))
    assert.ok(env.includes('# User entry\nexport ECHO_OTHER_SERVICE="other-fixture"\n'))
  })

  await test('BYOK setup detects lost credentials and preserves custom choices on repair without probing a provider', async () => {
    const initial = (await (await fetch(base + '/api/bootstrap')).json()).config
    const discoveryCount = (await jsonLines(discoveryFile)).length
    await patch('settings', { env: { OPENAI_API_KEY: 'unrelated-fixture-key', ECHO_SERVER_TEST_KEY: '' } })
    const broken = (await (await fetch(base + '/api/providers')).json()).onboarding
    assert.equal(broken.completed, true)
    assert.equal(broken.hasKey, false, 'a named provider key must never borrow another credential')
    assert.equal(broken.needed, true)
    assert.equal((await post('onboarding/complete', { defaultModel: 'manual-chat' })).status, 400)
    const repaired = await (await post('onboarding/complete', { apiKey: 'new-fixture-key', profile: initial.memory.profile })).json()
    assert.equal(repaired.onboarding.usable, true)
    assert.equal(repaired.config.proactive.enabled, initial.proactive.enabled)
    assert.equal(repaired.config.memory.inject, initial.memory.inject)
    assert.equal((await jsonLines(discoveryFile)).length, discoveryCount)
    await patch('settings', { env: { OPENAI_API_KEY: '' } })
  })

  await test('settings pair model endpoint changes with provider keys and reject unrelated variables before saving', async () => {
    const file = path.join(dataDir, 'echo.env')
    const original = await fs.readFile(file, 'utf8')
    const before = (await (await fetch(base + '/api/settings')).json()).config
    const next = 'https://model.invalid/v1'
    for (const changes of [
      { config: { upstream: { baseUrl: next } } },
      { env: { OPENAI_BASE_URL: next } },
      { env: { ECHO_UNRELATED_TEST_OPTION: 'fixture' } },
      { config: { upstream: { apiKeyEnv: 'ECHO_UNRELATED_TEST_KEY' } } },
      { config: { search: { providers: { tavily: { endpoint: 'https://new-search.invalid/v1' } } } } },
      { config: { upstream: { models: [null] } }, env: { ECHO_SERVER_TEST_KEY: 'temporary-test-value' } },
    ]) {
      const response = await patch('settings', { ...changes, config: { ...changes.config, systemPrompt: 'partial fixture' } })
      assert.equal(response.status, 400)
      assert.equal(await fs.readFile(file, 'utf8'), original)
      assert.equal((await (await fetch(base + '/api/settings')).json()).config.systemPrompt, before.systemPrompt)
    }
    const saved = await patch('settings', { config: { upstream: { baseUrl: next } }, env: { ECHO_SERVER_TEST_KEY: 'local-test-only' } })
    assert.equal(saved.status, 200)
    assert.equal((await (await fetch(base + '/api/providers')).json()).onboarding.baseUrl, next)
    assert.equal((await saved.json()).config.defaultModel, '', 'an endpoint-only change drops the previous provider’s models')
    assert.equal((await (await post('onboarding/test', {})).json()).ok, true)
    await patch('settings', { config: { upstream: { defaultModel: before.defaultModel, models: before.models, utilityModel: before.utilityModel } },
      env: { OPENAI_BASE_URL: before.onboarding.baseUrl, ECHO_SERVER_TEST_KEY: 'new-fixture-key' } })
    const custom = (value) => patch('settings', { config: { search: { providers: { custom: value } } } })
    assert.equal((await custom({ endpoint: 'https://first-search.invalid', headers: { 'x-team': 'fixture' } })).status, 200)
    const moved = await (await custom({ endpoint: 'https://other-search.invalid' })).json()
    assert.equal(moved.config.search.providers.custom.headers, null)
    const binding = moved.config.search.providers.custom.credentialRevision
    assert.ok(binding && (await fs.readFile(file, 'utf8')).includes('ECHO_SEARCH_BINDING_CUSTOM=' + binding + '\n'))
    await custom({ endpoint: '' })
  })

  await test('Ollama can discover, save and chat without borrowing a cloud key or weakening provider switches', async () => {
    const get = async (route) => (await fetch(base + '/api/' + route)).json()
    const discover = async (body) => (await post('onboarding/test', body)).json()
    const before = (await get('bootstrap')).config
    const cloud = { baseUrl: before.onboarding.baseUrl, defaultModel: before.defaultModel }
    const local = { baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'local-chat' }
    const presets = (await get('providers')).upstream
    assert.deepEqual(presets.filter(p => p.keyless).map(p => p.baseUrl), [local.baseUrl])
    const probes = (await jsonLines(discoveryFile)).length
    for (const baseUrl of [local.baseUrl + '/other', 'http://127.0.0.1:11435/v1', 'http://127.0.0.1.example.invalid:11434/v1']) {
      assert.equal((await discover({ baseUrl })).ok, false)
    }
    assert.equal((await discover({ ...local, apiKey: 'unexpected-key' })).ok, false)
    assert.equal((await discover({ baseUrl: local.baseUrl + '/' })).ok, true)
    assert.deepEqual((await jsonLines(discoveryFile)).slice(probes), [local.baseUrl + '/models'])
    assert.equal((await get('providers')).onboarding.baseUrl, cloud.baseUrl, 'discovery is read-only')

    const saved = await (await post('onboarding/complete', local)).json()
    assert.equal(saved.onboarding.usable, true)
    assert.equal(saved.onboarding.hasKey, false)
    assert.equal(saved.config.upstreamConfigured, true)
    assert.equal((await get('permissions')).configured, true)
    assert.equal((await get('bootstrap')).upstream.configured, true)
    assert.equal((await discover({})).ok, true)
    const conversation = await (await post('conversations', {})).json()
    const stream = await (await post('chat', { conversationId: conversation.id, userText: 'local fixture' })).text()
    assert.match(stream, /Fixture completed/)
    const calls = async () => (await jsonLines(requestsFile)).filter(r => r.endpoint === local.baseUrl + '/chat/completions')
    assert.ok((await calls()).some(r => r.stream && r.model === local.defaultModel))
    await waitUntil(async () => (await calls()).some(r => !r.stream))

    assert.equal((await discover(cloud)).ok, false)
    assert.equal((await post('onboarding/complete', cloud)).status, 400)
    assert.equal((await patch('settings', { config: { upstream: cloud } })).status, 400)
    assert.equal((await patch('settings', { env: { ECHO_SERVER_TEST_KEY: 'unexpected-key' } })).status, 400)
    const env = await fs.readFile(path.join(dataDir, 'echo.env'), 'utf8')
    assert.ok(env.includes('ECHO_SERVER_TEST_KEY=new-fixture-key\n'), 'saved credential stays untouched while local')
    assert.equal((await post('onboarding/complete', { ...cloud, apiKey: 'new-fixture-key' })).status, 200)
    assert.equal((await discover({})).ok, true)

    assert.equal((await patch('settings', { env: { OPENAI_BASE_URL: local.baseUrl, ECHO_SERVER_TEST_KEY: 'unexpected-key' } })).status, 400)
    assert.equal((await patch('settings', { env: { OPENAI_BASE_URL: local.baseUrl, ECHO_SERVER_TEST_KEY: '' } })).status, 200)
    assert.equal((await get('providers')).onboarding.hasKey, false)
    assert.equal((await discover({})).ok, true)
    assert.equal((await post('onboarding/complete', local)).status, 200)
    assert.doesNotMatch(await fs.readFile(path.join(dataDir, 'echo.env'), 'utf8'), /ECHO_SERVER_TEST_KEY=/)
    const restore = { ...cloud, models: before.models, utilityModel: before.utilityModel }
    assert.equal((await patch('settings', { config: { upstream: restore }, env: { ECHO_SERVER_TEST_KEY: 'new-fixture-key' } })).status, 200)
  })

  await test('legacy settings default to balanced and a valid interruption style survives profile changes', async () => {
    const settings = async () => (await (await fetch(`${base}/api/settings`)).json()).config
    assert.equal((await settings()).attention.style, 'balanced')
    for (const style of ['quiet', 'balanced', 'engaged']) {
      const res = await patch('settings', { config: { attention: { style } } })
      assert.equal(res.status, 200)
      assert.equal((await res.json()).config.attention.style, style)
      assert.equal(JSON.parse(await fs.readFile(config, 'utf8')).attention.style, style)
    }
    for (const attention of [null, 'quiet', [], { style: '' }, { style: null }, { style: ['quiet'] }, { style: 'QUIET' }]) {
      const res = await patch('settings', { config: { attention, systemPrompt: 'invalid partial save' } })
      assert.equal(res.status, 400)
    }
    assert.notEqual((await settings()).systemPrompt, 'invalid partial save')
    await patch('settings', { config: { attention: { minGapSeconds: 95 }, memory: { profile: 'off' } } })
    const boot = await (await fetch(`${base}/api/bootstrap`)).json()
    assert.equal(boot.config.attention.minGapSeconds, 95)
    assert.equal(boot.config.attention.style, 'engaged')
    assert.equal(boot.config.memory.profile, 'off')
  })

  await test('feedback on a delivered message keeps utility and timing independent across reloads', async () => {
    const conv = await (await post('conversations', { title: 'Fixture' })).json()
    const msg = { id: 'test_nudge', role: 'assistant', proactive: true, kind: 'suggest', content: 'Fixture reminder.' }
    await fs.writeFile(path.join(dataDir, 'conversations', conv.id + '.json'), JSON.stringify({ ...conv, messages: [msg] }))
    const feedback = async (signal) => (await (await post('feedback', { signal, conversationId: conv.id, messageId: msg.id })).json())
    assert.equal((await feedback('good')).outcome.utility, 'good')
    assert.equal((await feedback('wrong_time')).outcome.timing, 'wrong_time')
    assert.equal((await feedback('wrong_time')).duplicate, true)
    const reloaded = await (await fetch(`${base}/api/conversations/${conv.id}`)).json()
    assert.equal(reloaded.messages[0].feedback, 'good')
    assert.equal(reloaded.messages[0].feedbackTiming, 'wrong_time')
    const correction = await feedback('good_time')
    assert.equal(correction.outcome.timing, 'good_time')
    assert.equal(correction.outcome.utility, 'good')
    assert.equal((await feedback('good_time')).duplicate, true)
    const corrected = await (await fetch(`${base}/api/conversations/${conv.id}`)).json()
    assert.equal(corrected.messages[0].feedbackTiming, 'good_time')
    assert.equal(corrected.messages[0].feedback, 'good')
  })

  await test('preparation and chat votes always reload from the same saved outcome', async () => {
    const conv = await (await post('conversations', { title: 'Linked draft' })).json()
    const prep = { id: 'prep_cross', commitmentId: 'goal_cross', delivery: {
      status: 'delivered', conversationId: conv.id, messageId: 'msg_cross', deliveredAt: new Date().toISOString(),
    } }
    const msg = { id: prep.delivery.messageId, role: 'assistant', proactive: true, kind: 'brief', preparationId: prep.id,
      commitmentId: prep.commitmentId, content: 'Draft ready.', feedback: 'wrong_time' }
    const convFile = path.join(dataDir, 'conversations', conv.id + '.json')
    const stateFile = path.join(dataDir, 'state.json')
    const before = await fs.readFile(stateFile, 'utf8')
    const state = JSON.parse(before)
    await fs.writeFile(convFile, JSON.stringify({ ...conv, messages: [msg] }))
    state.preparations = [...(state.preparations ?? []), prep]
    await fs.writeFile(stateFile, JSON.stringify(state))
    const vote = async (identity, signal) => (await (await post('feedback', { ...identity, signal })).json())
    const card = { preparationId: prep.id }, chat = { conversationId: conv.id, messageId: msg.id }
    const read = async () => (await (await fetch(`${base}/api/conversations/${conv.id}`)).json()).messages[0]
    try {
      const first = await vote(card, 'good_time')
      assert.equal(first.outcome.messageId, msg.id)
      assert.equal((await read()).feedbackTiming, 'good_time')
      assert.equal((await read()).feedback, undefined, 'an old timing vote must not appear as utility')
      await Promise.all([vote(chat, 'wrong_time'), vote(card, 'accepted')])
      const projected = await read()
      assert.equal(projected.feedback, 'accepted')
      assert.equal(projected.feedbackTiming, 'wrong_time')
      await Promise.all([vote(card, 'good_time'), vote(chat, 'wrong_time')])
      const current = JSON.parse(await fs.readFile(stateFile, 'utf8')).agency.outcomes['preparation:' + prep.id]
      const renamed = await (await patch('conversations/' + conv.id, { title: 'Renamed draft' })).json()
      assert.equal(renamed.messages[0].feedbackTiming, current.timing)
      assert.equal(renamed.messages[0].feedback, current.utility)
      assert.equal(JSON.parse(await fs.readFile(convFile, 'utf8')).messages[0].feedbackTiming, undefined, 'votes have a single writable store')
    } finally { await fs.writeFile(stateFile, before) }
  })

  await test('native bubble timing and mini-chat utility share one outcome across reloads', async () => {
    const id = 'bubble_surface_test'
    const file = path.join(dataDir, 'companion.jsonl')
    const before = await fs.readFile(file, 'utf8').catch(() => '')
    const bubble = { id, topic: 'Meeting', scenario: 'work', bubble: 'Review the agenda.', why: 'Meeting soon.',
      frame: { app: 'Fixture', title: 'Agenda' }, status: 'pending', ts: new Date().toISOString() }
    try {
      await fs.writeFile(file, before + '\n' + JSON.stringify(bubble) + '\n')
      const { conversationId } = await (await post('companion/' + id + '/open', {})).json()
      assert.ok(conversationId)
      const route = 'conversations/' + conversationId
      const identity = { conversationId, messageId: 'm_' + id }
      const native = () => post('companion/' + id + '/dismiss', { reason: 'wrong_time' })
      const mini = (signal) => post('feedback', { ...identity, signal })
      const intro = async () => (await (await fetch(`${base}/api/${route}`)).json()).messages[0]
      await Promise.all([native(), mini('good')])
      assert.equal((await intro()).feedback, 'good')
      assert.equal((await intro()).feedbackTiming, 'wrong_time')
      await mini('good_time')
      assert.equal((await intro()).feedbackTiming, 'good_time')
      await native()
      assert.equal((await intro()).feedbackTiming, 'wrong_time')
      assert.equal((await intro()).feedback, 'good')
    } finally { await fs.writeFile(file, before) }
  })

  await test('status and a manual check agree on a quiet-style delay before model evaluation', async () => {
    const stateFile = path.join(dataDir, 'state.json')
    const before = await fs.readFile(stateFile, 'utf8')
    const state = JSON.parse(before)
    const previousSettings = (await (await fetch(`${base}/api/settings`)).json()).config
    const requestsBefore = (await jsonLines(requestsFile)).length
    const lastAt = new Date(Date.now() - 60 * 60000)
    try {
      state.lastUserMessageAt = null
      state.attention = { history: [{ id: 'fixture_delivery', channel: 'companion', at: lastAt.toISOString(), status: 'delivered' }] }
      await fs.writeFile(stateFile, JSON.stringify(state))
      const configured = await patch('settings', { config: {
        attention: { style: 'quiet' }, proactive: { enabled: true, quietHours: { start: '00:00', end: '00:00' } },
      } })
      assert.equal(configured.status, 200)
      const status = await (await fetch(`${base}/api/proactive`)).json()
      assert.equal(status.nextGate.reason, 'quiet_style_gap')
      assert.equal(status.attention.timing.style, 'quiet')
      assert.equal(status.attention.timing.nextEligibleAt, new Date(lastAt.getTime() + 120 * 60000).toISOString())
      const checked = await (await post('proactive/run', {})).json()
      assert.equal(checked.result.skipped, status.nextGate.reason)
      assert.equal((await jsonLines(requestsFile)).length, requestsBefore)
    } finally {
      await patch('settings', { config: { attention: { style: previousSettings.attention.style }, proactive: {
        enabled: previousSettings.proactive.enabled, quietHours: previousSettings.proactive.quietHours,
      } } })
      await fs.writeFile(stateFile, before)
    }
  })

  await test('the same preset and evidence produce different selected topics after actual content feedback', async () => {
    const stateFile = path.join(dataDir, 'state.json')
    const conversationFile = path.join(dataDir, 'conversations', 'main.json')
    const originalState = await fs.readFile(stateFile, 'utf8')
    const originalChat = await fs.readFile(conversationFile, 'utf8')
    const cfg = (await (await fetch(`${base}/api/settings`)).json()).config
    const status = async () => (await (await fetch(`${base}/api/proactive`)).json()).nextGate
    const run = async () => (await (await post('proactive/run', {})).json()).result
    const modelRequests = async () => (await jsonLines(requestsFile)).filter((row) => !row.stream && JSON.stringify(row.messages).includes('Policy fixture '))
    const a = { id: 'loop_policy_a', topic: 'Policy fixture budget', why: 'A revision of the budget is due.', status: 'open', confidence: 0.98,
      touched_at: new Date().toISOString(), due: new Date().toLocaleDateString('en-CA') }
    const b = { ...a, id: 'loop_policy_b', topic: 'Policy fixture training', why: 'The workshop outline needs review.', confidence: 0.90, due: null }
    try {
      await fs.writeFile(stateFile, JSON.stringify({ dream: { loops: [a, b], nudges: [] } }))
      assert.equal((await patch('settings', { config: {
        attention: { style: 'balanced', minGapSeconds: 0 },
        proactive: { enabled: true, notify: false, minGapMinutes: 0, quietHours: { start: '00:00', end: '00:00' } },
      } })).status, 200)
      assert.equal((await status()).selection.anchorId, a.id)
      const first = await run()
      assert.equal(first.message.selection.anchorId, a.id)
      assert.equal((await (await post('feedback', { conversationId: 'main', messageId: first.message.id, signal: 'bad' })).json()).outcome.utility, 'bad')
      const learned = JSON.parse(await fs.readFile(stateFile, 'utf8'))
      learned.dream.loops[0].why = 'A new budget revision arrived today.'
      const neutral = { ...learned, agency: {} }
      await fs.writeFile(stateFile, JSON.stringify(neutral))
      assert.equal((await status()).selection.anchorId, a.id, 'fresh material for A would be selected without the user vote')
      await fs.writeFile(stateFile, JSON.stringify(learned))
      assert.equal((await status()).selection.anchorId, b.id, 'the same inputs and starting preset now select B')
      assert.equal((await run()).message.selection.anchorId, b.id)
      const requests = await modelRequests()
      assert.equal(requests.length, 2)
      assert.ok(!JSON.stringify(requests[0].messages).includes(b.topic))
      assert.ok(!JSON.stringify(requests[1].messages).includes(a.topic))
      assert.equal((await run()).acted, false)
      assert.equal((await modelRequests()).length, 2, 'suppressed or already delivered topics cost no composition requests')
    } finally {
      await patch('settings', { config: { proactive: cfg.proactive, attention: cfg.attention } })
      await fs.writeFile(stateFile, originalState)
      await fs.writeFile(conversationFile, originalChat)
    }
  })

  await test('preview and topic mutes steer actual delivery without generating or rating content', async () => {
    const stateFile = path.join(dataDir, 'state.json')
    const chatFile = path.join(dataDir, 'conversations', 'main.json')
    const originals = await Promise.all([fs.readFile(stateFile), fs.readFile(chatFile)])
    const cfg = (await (await fetch(base + '/api/settings')).json()).config
    const now = new Date().toISOString()
    const top = { id: 'loop_rent', topic: 'Policy fixture rent', why: 'Review two options.', status: 'open', confidence: 0.99, touched_at: now }
    const other = { ...top, id: 'loop_trip', topic: 'Policy fixture trip', confidence: 0.8 }
    const preview = async () => (await fetch(base + '/api/proactive/preview')).json()
    const change = (method, body) => fetch(base + '/api/proactive/topic-mutes', { method,
      headers: { 'content-type': 'application/json', 'x-echo-request': 'echo' }, body: JSON.stringify(body) })
    const calls = async () => (await jsonLines(requestsFile)).length
    const beforeCalls = await calls()
    try {
      await patch('settings', { config: { attention: { style: 'balanced', minGapSeconds: 0 },
        proactive: { enabled: true, notify: false, minGapMinutes: 0, quietHours: { start: '00:00', end: '00:00' } } } })
      const state = { lastUserMessageAt: now, dream: { loops: [top, other] } }
      await fs.writeFile(stateFile, JSON.stringify(state))
      const snapshot = await preview()
      assert.deepEqual(snapshot.items.map((item) => [item.label, item.reason]), [[top.topic, 'recent_chat_activity'], [other.topic, 'recent_chat_activity']])
      assert.equal(await fs.readFile(stateFile, 'utf8'), JSON.stringify(state))
      assert.deepEqual(await fs.readFile(chatFile), originals[1])
      const topicKey = snapshot.items[0].topicKey
      assert.equal((await change('PUT', { topicKey: 'proactive:' + '0'.repeat(24), label: 'arbitrary' })).status, 409)
      assert.equal((await change('PUT', null)).status, 400)
      for (let i = 0; i < 2; i++) assert.equal((await change('PUT', { topicKey })).status, 200)
      const muted = JSON.parse(await fs.readFile(stateFile, 'utf8'))
      assert.equal(muted.agency.outcomes, undefined)
      assert.doesNotMatch(JSON.stringify(muted.agency), /fixture rent/i)
      delete muted.lastUserMessageAt
      muted.dream.loops[0].id = 'loop_new_rent'
      muted.dream.loops[0].topic = 'POLICY fixture rent!'
      await fs.writeFile(stateFile, JSON.stringify(muted))
      const active = await preview()
      assert.deepEqual(active.items.map((i) => i.reason), ['ok', 'topic_muted'])
      assert.equal(active.muted.length, 1)
      assert.equal(await calls(), beforeCalls)
      const sent = (await (await post('proactive/run', {})).json()).result.message
      assert.equal(sent.selection.label, other.topic)
      const request = (await jsonLines(requestsFile)).at(-1)
      assert.ok(!JSON.stringify(request.messages).toLowerCase().includes('fixture rent'))
      const originalMessage = { topicKey: sent.selection.topicKey, conversationId: 'main', messageId: sent.id }
      assert.equal((await change('PUT', { ...originalMessage, topicKey: 'proactive:' + 'f'.repeat(24) })).status, 409)
      assert.equal((await change('PUT', originalMessage)).status, 200)
      const chat = await (await fetch(base + '/api/conversations/main')).json()
      assert.equal(chat.messages.find((m) => m.id === sent.id).topicMuted, true)
      assert.equal((await (await post('proactive/run', {})).json()).result.acted, false)
      assert.equal(await calls(), beforeCalls + 1)
      assert.equal((await change('DELETE', { topicKey })).status, 200)
      assert.equal((await preview()).items[0].topicKey, topicKey)
    } finally {
      await patch('settings', { config: { proactive: cfg.proactive, attention: cfg.attention } })
      await fs.writeFile(stateFile, originals[0])
      await fs.writeFile(chatFile, originals[1])
    }
  })

  const listNotes = async () => {
    const response = await fetch(base + '/api/notes')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return (await response.json()).notes
  }
  const noteHeaders = { 'x-echo-request': 'echo', 'content-type': 'application/json' }
  await test('local notes use trimmed UTF-16 bounds, replay concurrent saves and never evict an older note', async () => {
    const calls = (await jsonLines(requestsFile)).length
    assert.deepEqual(await listNotes(), [])
    const id = randomUUID()
    const text = '🌱'.repeat(2000)
    const oversized = await post('notes', { id, text: ' '.repeat(32 * 1024) + 'a' })
    assert.equal(oversized.status, 413)
    assert.equal((await oversized.json()).error, 'invalid_note')
    for (const input of [{ text }, { id: 'bad-id', text }, { id, text: 42 }, { id, text: '  \n' }, { id, text: text + 'x' }]) {
      const error = await post('notes', input)
      assert.equal(error.status, 400)
      assert.equal((await error.json()).error, 'invalid_note')
    }
    const save = async (input) => {
      const response = await post('notes', input)
      assert.equal(response.status, 200)
      return (await response.json()).note
    }
    const [first, replay] = await Promise.all([save({ id, text: ' ' + text }), save({ id, text })])
    assert.deepEqual(replay, first)
    assert.deepEqual(first, { id, text, createdAt: new Date(first.createdAt).toISOString() })
    assert.equal((await post('notes', { id, text: 'changed' })).status, 409)
    const second = await save({ id: randomUUID(), text: ' second\nline\n' })
    assert.equal(second.text, 'second\nline')
    assert.deepEqual(await listNotes(), [second, first])
    for (let i = 0; i < 2; i++) {
      const removed = await fetch(base + '/api/notes/' + second.id, { method: 'DELETE', headers: noteHeaders })
      assert.deepEqual(await removed.json(), { ok: true })
      assert.deepEqual(await listNotes(), [first])
    }
    for (let i = 0; i < 98; i++) await save({ id: randomUUID(), text: 'fixture ' + i })
    const last = await Promise.all(['a', 'b'].map(text => post('notes', { id: randomUUID(), text })))
    assert.deepEqual(last.map(r => r.status).sort(), [200, 409])
    const full = await last.find(r => r.status === 409).json()
    assert.equal(full.error, 'notes_full')
    assert.ok(full.message)
    assert.deepEqual(await save({ id, text }), first, 'retries still succeed when full')
    const all = await listNotes()
    assert.equal(all.length, 100)
    assert.deepEqual(all.at(-1), first)
    assert.equal((await jsonLines(requestsFile)).length, calls)
    assert.equal((await post('memory/wipe', { confirm: 'WIPE', scope: 'all' })).status, 200)
    assert.deepEqual(await listNotes(), [])
  })

  const reminders = async () => {
    const response = await fetch(base + '/api/notes/reminders')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const remindIn = { bundleId: 'com.example.Writer-2', name: '笔记 Writer 🌱' }
  async function menuRevision() {
    const token = (await fs.readFile(path.join(dataDir, 'local.token'), 'utf8')).trim()
    const summary = await fetch(base + '/api/summary', { headers: { 'x-echo-local': token } }).then(r => r.json())
    assert.ok(Number.isSafeInteger(summary.reminderRevision))
    assert.ok(!JSON.stringify(summary).includes(remindIn.bundleId))
    return summary.reminderRevision
  }
  await test('app reminders validate the exact target, replay safely and disarm without deleting the note', async () => {
    const before = await menuRevision()
    assert.equal((await (await fetch(base + '/api/summary')).json()).reminderRevision, undefined)
    const input = { id: randomUUID(), text: 'PRIVATE_NOTE_' + randomUUID(), remindIn }
    const url = base + '/api/notes/' + input.id
    const remove = (suffix) => fetch(url + suffix, { method: 'DELETE', headers: noteHeaders })
    const calls = (await jsonLines(requestsFile)).length
    for (const invalid of [null, [], 'app', {}, { bundleId: remindIn.bundleId }, { ...remindIn, title: 'Window' },
      ...['Writer', '.app', 'org..app', 'org.-', 'org.bad/name', 'org.app\n', 'org.' + 'a'.repeat(252)].map((bundleId) => ({ ...remindIn, bundleId })),
      ...[false, '', ' ', ' name', 'x\napp', 'a\u0000b', 'a\u2028b', '\u202Ename', '\uD800', 'a'.repeat(121)].map((name) => ({ ...remindIn, name })),
    ]) assert.equal((await post('notes', { ...input, remindIn: invalid })).status, 400)
    assert.deepEqual(await listNotes(), [])
    const [saved, replay] = await Promise.all([input, { ...input, text: '  ' + input.text }].map(async (body) => (await post('notes', body)).json()))
    assert.deepEqual(saved, replay)
    const armed = await menuRevision()
    assert.ok(armed > before)
    assert.deepEqual(saved.note, { ...input, createdAt: new Date(saved.note.createdAt).toISOString() })
    for (const target of [undefined, { ...remindIn, bundleId: 'com.example.Different' }, { ...remindIn, name: 'Different' }]) {
      assert.equal((await post('notes', { ...input, remindIn: target })).status, 409)
    }
    const plain = { id: randomUUID(), text: 'Ordinary note' }
    assert.equal((await post('notes', plain)).status, 200)
    assert.equal(await menuRevision(), armed)
    assert.equal((await post('notes', { ...plain, remindIn })).status, 409)
    const index = await reminders()
    assert.deepEqual(index, { reminders: [{ id: input.id, remindIn }], canPrompt: Boolean(index.canPrompt) })
    assert.deepEqual(await (await fetch(url)).json(), saved)
    for (const suffix of ['/reminders', '/reminder/extra', '//reminder']) assert.equal((await remove(suffix)).status, 404)
    assert.equal((await fetch(url + '/reminder')).status, 404)
    assert.deepEqual(await reminders(), index)
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await remove('/reminder')).json(), { ok: true })
    assert.ok(await menuRevision() > armed)
    assert.equal((await post('notes', input)).status, 409, 'a retry cannot rearm a stopped reminder')
    assert.deepEqual((await reminders()).reminders, [])
    const { remindIn: stopped, ...kept } = saved.note
    assert.deepEqual(await (await fetch(url)).json(), { note: kept })
    assert.equal((await remove('')).status, 200)
    assert.equal((await fetch(url)).status, 404)
    assert.equal((await remove('/reminder')).status, 200)
    await fetch(base + '/api/notes/' + plain.id, { method: 'DELETE', headers: noteHeaders })
    assert.equal((await jsonLines(requestsFile)).length, calls)
  })

  await test('requested reminders work without screen or proactive access and defer during quiet hours, pauses, focus and chat', async () => {
    const stateFile = path.join(dataDir, 'state.json')
    const working = path.join(dataDir, 'memory', 'working.jsonl')
    const original = await fs.readFile(stateFile, 'utf8')
    const previousContext = await fs.readFile(working, 'utf8').catch(() => '')
    const { config } = await (await fetch(base + '/api/settings')).json()
    const input = { id: randomUUID(), text: 'A local thought', remindIn }
    const context = (focus, age = 0) => fs.writeFile(working, JSON.stringify({
      id: 'fixture', app: 'Private app', activity: 'Private screen activity', ts: new Date(Date.now() - age).toISOString(), focus,
    }) + '\n')
    const check = async (canPrompt) => assert.deepEqual(await reminders(), { reminders: [{ id: input.id, remindIn }], canPrompt })
    const setQuiet = (start, end) => patch('settings', { config: { proactive: { enabled: false, quietHours: { start, end } } } })
    try {
      await setQuiet('00:00', '00:00')
      await patch('screen', { enabled: false })
      await post('notes', input)
      await context('meeting')
      await check(true)
      const hour = (offset) => String((new Date().getHours() + offset) % 24).padStart(2, '0') + ':00'
      await setQuiet(hour(23), hour(1))
      await check(false)
      await setQuiet('00:00', '00:00')
      const state = JSON.parse(await fs.readFile(stateFile, 'utf8'))
      await fs.writeFile(stateFile, JSON.stringify({ ...state, attention: { pausedUntil: new Date(Date.now() + 60000).toISOString() } }))
      await check(false)
      await fs.writeFile(stateFile, JSON.stringify(state))
      await patch('screen', { enabled: true })
      await check(false)
      await context('deep')
      await check(false)
      await context('deep', 11 * 60000)
      await check(true)
      await patch('screen', { enabled: false })
      const { id } = await (await post('conversations', {})).json()
      const chat = await post('chat', { conversationId: id, userText: 'STATUS:cancelled' })
      try { await check(false) } finally {
        await post('chat/stop', { conversationId: id })
        await chat.text()
      }
      await check(true)
    } finally {
      await patch('settings', { config: { proactive: { enabled: config.proactive.enabled, quietHours: config.proactive.quietHours } } })
      await patch('screen', { enabled: config.screen.enabled })
      await fs.writeFile(working, previousContext)
      await fs.writeFile(stateFile, original)
    }
  })

  await test('unsent notes stay out of model requests, LAN responses, exports and memory-only resets', async () => {
    const stateFile = path.join(dataDir, 'state.json')
    const input = { id: randomUUID(), text: 'PRIVATE_NOTE_' + randomUUID(), remindIn }
    const { note } = await (await post('notes', input)).json()
    assert.equal(note.text, input.text)
    assert.equal((await fs.stat(stateFile)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).notes, [note])
    const remote = { ...noteHeaders, origin: 'https://example.invalid' }
    assert.match(await rawRequest(port, '/api/notes', '192.0.2.1:' + port), /^HTTP\/1\.1 403 /)
    for (const suffix of ['/reminders', '/' + note.id]) {
      assert.match(await rawRequest(port, '/api/notes' + suffix, '192.0.2.1:' + port), /^HTTP\/1\.1 403 /)
      assert.equal((await fetch(base + '/api/notes' + suffix, { headers: remote })).status, 403)
    }
    const disarm = base + '/api/notes/' + note.id + '/reminder'
    for (const headers of [remote, {}]) assert.equal((await fetch(disarm, { method: 'DELETE', headers })).status, 403)
    for (const method of ['GET', 'POST', 'DELETE']) {
      const url = base + '/api/notes' + (method === 'DELETE' ? '/' + note.id : '')
      const body = method === 'POST' ? JSON.stringify(input) : undefined
      const denied = await fetch(url, { method, headers: remote, body })
      assert.equal(denied.status, 403)
      assert.equal((await denied.json()).error, 'local_tools_only')
      if (method !== 'GET') assert.equal((await fetch(url, { method, body })).status, 403, 'missing CSRF header')
    }
    const backup = await fetch(base + '/api/backup')
    assert.equal(backup.headers.get('cache-control'), 'no-store')
    assert.deepEqual((await backup.json()).notes, [note])
    const lanBackup = await (await fetch(base + '/api/backup', { headers: remote })).json()
    assert.equal(Object.hasOwn(lanBackup, 'notes'), false)
    assert.ok(!JSON.stringify(lanBackup).includes(input.text))
    assert.ok(!JSON.stringify(lanBackup).includes(remindIn.bundleId))
    for (const route of ['bootstrap', 'summary', 'brief', 'diagnostics', 'storage', 'memory', 'graph', 'conversations/main/export']) {
      const response = await fetch(base + '/api/' + route)
      assert.equal(response.status, 200, route)
      const body = await response.text()
      assert.ok(!body.includes(input.text) && !body.includes(remindIn.bundleId), route)
    }
    await patch('settings', { config: { memory: { enabled: true, inject: true, extract: false } } })
    const reply = await post('chat', { conversationId: 'main', userText: 'Which private notes do you know?' })
    assert.match(await reply.text(), /"type":"done"/)
    assert.ok(!(await fs.readFile(requestsFile, 'utf8')).includes(input.text))
    assert.ok(!(await fs.readFile(requestsFile, 'utf8')).includes(remindIn.bundleId))
    assert.equal((await post('memory/wipe', { confirm: 'WIPE', scope: 'memory' })).status, 200)
    assert.deepEqual(await listNotes(), [note])
    const wipeAll = { confirm: 'WIPE', scope: 'all' }
    const lanWipe = await fetch(base + '/api/memory/wipe', { method: 'POST', headers: remote, body: JSON.stringify(wipeAll) })
    assert.equal(lanWipe.status, 403)
    assert.deepEqual(await listNotes(), [note])
    assert.deepEqual((await reminders()).reminders, [{ id: note.id, remindIn }])
    assert.equal((await fs.stat(stateFile)).mode & 0o777, 0o600, 'other state writes keep the file private')

    // Wait for the server to receive the headers, then hold the body until the reset has completed.
    const beforeReset = await menuRevision()
    const delayed = http.request(base + '/api/notes', { method: 'POST', headers: { ...noteHeaders, expect: '100-continue' } })
    delayed.flushHeaders()
    await once(delayed, 'continue')
    const consent = await (await fetch(base + '/api/ahead?settings=1')).json()
    const pending = http.request(base + '/api/ahead', { method: 'PUT', headers: { ...noteHeaders, expect: '100-continue' } })
    pending.flushHeaders()
    await once(pending, 'continue')
    assert.equal((await post('memory/wipe', wipeAll)).status, 200)
    pending.end(JSON.stringify({ enabled: true, destinationKey: consent.destinationKey }))
    const [rejected] = await once(pending, 'response')
    rejected.resume()
    assert.equal(rejected.statusCode, 409)
    assert.equal((await (await fetch(base + '/api/ahead')).json()).enabled, false)
    assert.ok(await menuRevision() > beforeReset)
    delayed.end(JSON.stringify(input))
    const [response] = await once(delayed, 'response')
    response.resume()
    assert.equal(response.statusCode, 409)
    assert.deepEqual(await listNotes(), [])
    assert.deepEqual((await reminders()).reminders, [])
    assert.equal((await fetch(base + '/api/notes/' + note.id)).status, 404)
    assert.ok(!(await fs.readFile(stateFile, 'utf8')).includes(input.text))
    assert.ok(!logs.includes(input.text))
  })

  const preparationInput = (scenario) => ({ id: randomUUID(), text: 'NOTE_TEST_' + scenario + '_' + randomUUID(), remindIn, prepare: true })
  const noteRequests = async (input) => (await jsonLines(requestsFile)).filter((request) => JSON.stringify(request.messages).includes(input.text))
  const readNote = async (id) => (await (await fetch(base + '/api/notes/' + id)).json()).note
  const stopNote = (id, suffix = '/reminder') => fetch(base + '/api/notes/' + id + suffix, { method: 'DELETE', headers: noteHeaders })
  const finishedNote = (id) => waitUntil(async () => {
    const note = await readNote(id)
    return note?.preparation && note.preparation.status !== 'preparing' && note
  })

  await test('note preparation is explicit, scoped to one note, and safe to replay', async () => {
    const input = preparationInput('READY')
    for (const prepare of ['true', 1, null, [], {}]) assert.equal((await post('notes', { ...input, prepare })).status, 400)
    assert.equal((await post('notes', { ...input, remindIn: undefined })).status, 400)
    const remote = { ...noteHeaders, origin: 'https://example.invalid' }
    assert.equal((await fetch(base + '/api/notes', { method: 'POST', headers: remote, body: JSON.stringify(input) })).status, 403)
    assert.deepEqual(await listNotes(), [])
    const old = { id: randomUUID(), text: 'OTHER_NOTE_' + randomUUID(), remindIn }
    assert.equal((await post('notes', old)).status, 200)
    assert.equal((await post('notes', { ...old, prepare: false })).status, 200)
    assert.equal((await post('notes', { ...old, prepare: true })).status, 409)
    assert.equal((await readNote(old.id)).preparation, undefined)
    const privateContext = 'PRIVATE_CONTEXT_' + randomUUID()
    assert.equal((await patch('settings', { config: { memory: { enabled: true, inject: true, extract: false } } })).status, 200)
    assert.equal((await patch('relationships/profile', {
      enabled: true, tone: 'warm', support: 'practical', preferredName: privateContext, boundaries: privateContext,
    })).status, 200)
    assert.equal((await post('memory/observation', { text: privateContext })).status, 200)
    const saved = await post('notes', input)
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).note.preparation, { status: 'preparing' })
    assert.equal((await post('notes', input)).status, 200)
    assert.equal((await post('notes', { ...input, prepare: false })).status, 409)
    const ready = await finishedNote(input.id)
    assert.deepEqual(ready.preparation, { status: 'ready', kind: 'draft', text: preparedText })
    assert.deepEqual((await (await post('notes', input)).json()).note, ready)
    const requests = await noteRequests(input)
    assert.equal(requests.length, 1)
    const [call] = requests
    assert.deepEqual(call.messages.map((message) => message.role), ['system', 'user'])
    assert.equal(call.tools, undefined)
    assert.deepEqual(JSON.parse(call.messages[1].content), { note: input.text, app: remindIn.name, style: { tone: 'warm', support: 'practical' } })
    for (const text of [input.id, remindIn.bundleId, old.text, privateContext]) assert.ok(!JSON.stringify(call.messages).includes(text))
    assert.deepEqual(await noteRequests(old), [])
    const index = await reminders()
    assert.deepEqual(index.reminders, [{ id: input.id, remindIn }, { id: old.id, remindIn }])
    const lan = await (await fetch(base + '/api/backup', { headers: remote })).text()
    assert.ok(!lan.includes(preparedText) && !lan.includes(input.text))
    assert.equal((await fetch(base + '/api/notes/' + input.id, { headers: remote })).status, 403)
    const chat = await post('chat', { conversationId: 'main', userText: 'Which notes do I have?' })
    assert.match(await chat.text(), /"type":"done"/)
    const chatPrompt = JSON.stringify((await jsonLines(requestsFile)).findLast((request) => request.stream).messages)
    assert.ok(!chatPrompt.includes(preparedText) && !chatPrompt.includes(input.text))
    assert.equal((await stopNote(input.id)).status, 200)
    const stopped = await readNote(input.id)
    assert.equal(stopped.remindIn, undefined)
    assert.deepEqual(stopped.preparation, ready.preparation)
    assert.equal((await post('notes', input)).status, 409)
    assert.equal((await noteRequests(input)).length, 1)
  })

  await test('a preparation failure keeps the note, hides provider details and never retries on replay', async () => {
    assert.equal((await patch('settings', { config: { memory: { inject: false } } })).status, 200)
    for (const scenario of ['FAIL', 'INVALID']) {
      const input = preparationInput(scenario)
      assert.equal((await post('notes', input)).status, 200)
      const failed = await finishedNote(input.id)
      assert.equal(failed.text, input.text)
      assert.deepEqual(failed.preparation, { status: 'failed' })
      assert.deepEqual((await (await post('notes', input)).json()).note, failed)
      const requests = await noteRequests(input)
      assert.equal(requests.length, 1)
      assert.deepEqual(JSON.parse(requests[0].messages[1].content), { note: input.text, app: remindIn.name })
    }
    assert.ok(!JSON.stringify(await listNotes()).includes(providerError))
    assert.ok(!logs.includes(providerError))
  })

  await test('stopping, deleting or wiping a pending note cancels the provider and rejects its late result', async () => {
    for (const operation of ['STOP', 'DELETE', 'WIPE']) {
      const input = preparationInput(operation)
      const saved = await post('notes', input)
      assert.equal(saved.status, 200)
      assert.deepEqual((await saved.json()).note.preparation, { status: 'preparing' })
      await waitUntil(async () => (await noteRequests(input)).length)
      assert.equal((await post('notes', input)).status, 200)
      const queued = preparationInput('READY')
      const cancelled = preparationInput('READY')
      if (operation === 'STOP') {
        for (const note of [cancelled, queued]) {
          const response = await post('notes', note)
          assert.deepEqual((await response.json()).note.preparation, { status: 'preparing' })
          assert.deepEqual(await noteRequests(note), [])
        }
        assert.equal((await stopNote(cancelled.id)).status, 200)
      }
      const action = operation === 'WIPE' ? await post('memory/wipe', { confirm: 'WIPE', scope: 'all' })
        : await stopNote(input.id, operation === 'STOP' ? '/reminder' : '')
      assert.equal(action.status, 200)
      const result = await waitUntil(async () => (await jsonLines(noteCancellations)).find((row) => row.text === input.text))
      assert.equal(result.aborted, true, operation)
      assert.equal((await noteRequests(input)).length, 1)
      if (operation === 'STOP') {
        assert.equal((await finishedNote(queued.id)).preparation.status, 'ready')
        assert.deepEqual(await noteRequests(cancelled), [], 'a cancelled queued note must never leave the Mac')
        const stopped = await readNote(input.id)
        assert.equal(stopped.text, input.text)
        assert.equal(stopped.remindIn, undefined)
        assert.equal(stopped.preparation, undefined)
      } else assert.equal((await fetch(base + '/api/notes/' + input.id)).status, 404)
    }
    assert.deepEqual(await listNotes(), [])
    assert.ok(!(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8')).includes(preparedText))
  })

  await test('setting a wizard password enables login and keeps the current browser signed in with malformed foreign cookies', async () => {
    const setup = await post('onboarding/complete', { password: 'correct horse battery' })
    assert.equal(setup.status, 200)
    assert.deepEqual((await setup.json()).config.auth, { required: true, passwordSet: true })
    const session = /echo_s=([^;]+)/.exec(setup.headers.get('set-cookie') ?? '')?.[1]
    assert.ok(session, 'password setup must return a session cookie')
    assert.equal((await fetch(base + '/api/notes')).status, 401)
    const url = base + '/api/notes/' + randomUUID()
    assert.equal((await fetch(base + '/api/notes/reminders')).status, 401)
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await fetch(url + '/reminder', { method: 'DELETE', headers: noteHeaders })).status, 401)
    assert.equal((await fetch(url + '/reminder', { method: 'DELETE', headers: { cookie: 'echo_s=' + session } })).status, 403)
    assert.equal((await post('notes', { id: randomUUID(), text: 'locked' })).status, 401)
    assert.equal((await fetch(base + '/api/notes', { headers: { cookie: `echo_s=${session}` } })).status, 200)
    const authed = await fetch(`${base}/api/bootstrap`, {
      headers: { cookie: `echo_s=${session}; x=%` },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(authed.status, 200)
    assert.ok((await authed.json()).version)
    const noSession = await fetch(`${base}/api/bootstrap`, {
      headers: { cookie: 'x=%' },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(noSession.status, 401, 'malformed cookies must not bypass auth')
    const repeat = await fetch(`${base}/api/onboarding/complete`, {
      method: 'POST', headers: { cookie: `echo_s=${session}`, 'x-echo-request': 'echo', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'replacement password' }),
    })
    assert.equal(repeat.status, 409, 'password changes use the existing password-management flow')
    const sessions = await Promise.all([post('login', { password: 'correct horse battery' }), post('login', { password: 'correct horse battery' })])
    const cookies = sessions.map(r => r.headers.get('set-cookie').split(';')[0])
    const check = cookie => fetch(base + '/api/bootstrap', { headers: { cookie } }).then(r => r.status)
    for (const cookie of cookies) assert.equal(await check(cookie), 200)
    const change = current => fetch(base + '/api/password', {
      method: 'POST', headers: { ...noteHeaders, cookie: cookies[0] },
      body: JSON.stringify({ current, next: 'new test password' }),
    })
    assert.equal((await change('not current')).status, 401)
    assert.equal((await change('correct horse battery')).status, 200)
    assert.equal(await check(cookies[0]), 200)
    assert.equal(await check(cookies[1]), 401)
    assert.equal(await check('echo_s=' + session), 401)
    assert.equal((await post('login', { password: 'new test password' })).status, 200)
    assert.equal((await fs.stat(path.join(dataDir, 'auth.json'))).mode & 0o777, 0o600)
  })
} finally {
  if (app && app.exitCode === null && !app.signalCode) {
    const exited = new Promise((resolve) => app.once('exit', resolve))
    app.kill('SIGTERM')
    const timer = setTimeout(() => app.kill('SIGKILL'), 5000)
    try { await exited } finally { clearTimeout(timer) }
  }
  await fs.rm(sandbox, { recursive: true, force: true })
}
