#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { localizeWebAsset } from '../public/ui-locale.mjs'

// Run the actual browser functions without booting a server or calling a model.
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8')
const programs = Object.fromEntries(['en', 'zh-CN'].map(language => [
  language, localizeWebAsset('app.js', source, language).split('/* --------------------------------- start ----------------------------------- */')[0],
]))
const tests = []
const test = (name, run) => tests.push({ name, run })

function element(value = '') {
  const listeners = new Map()
  return {
    value,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    checked: true,
    style: {},
    dataset: {},
    children: [],
    selectedOptions: [{ textContent: 'Test model' }],
    scrollHeight: 100,
    scrollTop: 0,
    clientHeight: 100,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(callback)
    },
    async dispatch(name, event = {}) {
      for (const callback of listeners.get(name) ?? []) await callback(event)
    },
    setAttribute(name, next) { this[name] = next },
    querySelector() { return null },
    querySelectorAll() { return [] },
    matches() { return false },
    append(...children) { this.children.push(...children) },
    remove() { this.removed = true },
    focus() { this.focused = true },
    select() { this.selected = true },
    after() {},
    insertAdjacentHTML(_position, html) { this.innerHTML += html },
  }
}

function harness(language = 'zh-CN') {
  const nodes = new Map()
  const collections = new Map()
  const storage = new Map()
  const frames = new Map()
  const intervals = new Map()
  let nextFrame = 0
  let nextInterval = 0
  let desktop = true
  let coarsePointer = false
  const get = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, element('2'))
    return nodes.get(selector)
  }
  const document = {
    ...element(),
    querySelector: get,
    querySelectorAll: (selector) => collections.get(selector) ?? [],
    createElement: () => element(),
    body: element(),
    documentElement: element(),
    hidden: false,
  }
  const context = vm.createContext({
    document,
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    matchMedia: (query) => ({ matches: query.includes('pointer: coarse') ? coarsePointer : desktop, addEventListener() {} }),
    addEventListener() {},
    innerHeight: 800,
    setTimeout() {},
    clearTimeout() {},
    setInterval(callback) {
      const id = ++nextInterval
      intervals.set(id, callback)
      return id
    },
    clearInterval: (id) => intervals.delete(id),
    requestAnimationFrame: (callback) => {
      const id = ++nextFrame
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    AbortController,
    TextDecoder,
    TextEncoder,
    URL,
    console,
  })
  vm.runInContext(programs[language], context)
  get('#gate').hidden = true
  return {
    context,
    get,
    collections,
    storage,
    document,
    setDesktop(value) { desktop = value },
    setCoarsePointer(value) { coarsePointer = value },
    run: (code, options) => vm.runInContext(code, context, options),
    async tickIntervals() {
      for (const callback of intervals.values()) await callback()
    },
    flushFrames() {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback()
    },
  }
}

test('web locales cover the same authored messages and leave chat content intact', async () => {
  const load = async file => JSON.parse(await readFile(new URL('../public/locales/' + file + '.json', import.meta.url), 'utf8'))
  const [english, chinese] = await Promise.all([load('en'), load('zh-CN')])
  assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort())
  const template = await readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  const manifest = await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8')
  const userText = 'New chat 新对话 {{html:send}}'
  for (const [language, title] of [['en', 'Personal agent'], ['zh-CN', '个人助理']]) {
    const page = localizeWebAsset('index.html', template, language)
    const app = JSON.parse(localizeWebAsset('manifest.webmanifest', manifest, language))
    assert.equal(app.name, 'Echo · ' + title)
    assert.ok(page.includes('name="description" content="' + app.description + '"'))
    assert.ok(page.includes('<html lang="' + language + '">'))
    assert.ok(page.includes('<title>Echo · ' + title + '</title>'))
    assert.doesNotMatch(page, /\{\{(?:html|msg):/)
    const h = harness(language)
    assert.ok(h.run('languageSelector()').includes('lang="' + language + '" selected'))
    assert.ok(h.run('md(' + JSON.stringify(userText) + ')').includes(userText))
  }
})

test('language selection saves to the signed-in profile or waits for sign-in', async () => {
  for (const signedIn of [true, false]) {
    const h = harness('en')
    const writes = []
    const temporary = new Map()
    const navigations = []
    h.context.fetch = async (url, request) => { writes.push([url, JSON.parse(request.body)]); return Response.json({}) }
    h.context.sessionStorage = { setItem: (key, value) => temporary.set(key, value) }
    h.context.location = { href: 'http://localhost/?conv=example', replace: url => navigations.push(new URL(url)) }
    h.context.control = { value: 'zh-CN', closest: () => null }
    h.run('unsavedInputs = () => false; S.boot = ' + (signedIn ? '{}' : 'null'))
    await h.run('changeLanguage(control)')
    assert.equal(navigations.length, 1)
    assert.equal(navigations[0].searchParams.get('lang'), 'zh-CN')
    assert.equal(navigations[0].searchParams.get('conv'), 'example')
    assert.deepEqual(writes, signedIn ? [['/api/settings', { config: { language: 'zh-CN' } }]] : [])
    assert.equal(temporary.get('echo.pendingLanguage'), signedIn ? undefined : 'zh-CN')
  }
})

test('password errors use the gate language before a profile is accessible', async () => {
  for (const [locale, expected] of [['en', 'Incorrect password.'], ['zh-CN', '口令不正确。']]) {
    const h = harness(locale)
    h.context.fetch = () => Response.json({ error: 'bad_password', message: 'server-language' }, { status: 401 })
    await assert.rejects(h.run('api("login", {method:"POST", body:{password:"wrong"}})'), { message: expected })
  }
})

function gateFixture(language = 'en') {
  const h = harness(language)
  h.context.URLSearchParams = URLSearchParams
  h.context.location = { search: '?lang=' + language }
  h.get('#toasts').replaceChildren = () => {}
  h.get('#wizard').replaceChildren = () => { h.get('#wizard').innerHTML = '' }
  return h
}

test('a service failure offers a bootstrap retry without asking for or submitting a password', async () => {
  for (const language of ['en', 'zh-CN']) {
    const h = gateFixture(language), paths = []
    h.context.fetch = async path => {
      paths.push(path)
      if (paths.length === 1) throw new Error('unreachable')
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
    await h.run('startApp()')
    assert.ok(h.get('#gateInput').hidden && h.get('#gateInput').disabled)
    assert.match(h.get('#gateSubmit').textContent, language === 'en' ? /Try again/ : /重试/)
    await h.get('#gateForm').dispatch('submit', { preventDefault() {} })
    assert.deepEqual(paths, ['/api/bootstrap', '/api/bootstrap'])
    assert.ok(!h.get('#gateInput').hidden && !h.get('#gateInput').disabled)
    assert.equal(h.get('#gateInput').autocomplete, 'current-password')
  }
})

test('session expiry closes setup, clears credentials and stops polling without clearing a subsequent login attempt', async () => {
  const h = gateFixture()
  h.get('#wizard').innerHTML = 'Synthetic setup fields'
  h.run(`S.boot = {localTools:true}; W.open = true; W.apiKey = W.password = 'fixture'; W.keys = {example:'fixture'}
    startPolling(); showGate('again')`)
  assert.ok(h.get('#app').hidden && h.get('#wizard').hidden)
  assert.equal(h.get('#wizard').innerHTML, '')
  assert.ok(h.run('!W.open && !W.password && !W.apiKey && !Object.keys(W.keys).length && S.poll === null'))
  h.get('#gateInput').value = 'in progress'
  h.run("showGate('again')")
  assert.equal(h.get('#gateInput').value, 'in progress')
})

test('an older poll and permission check cannot bring back signed-out settings or the setup dialog', async () => {
  const h = gateFixture()
  let bootstrap, permissions
  h.context.load = path => new Promise(resolve => {
    if (path === 'bootstrap') bootstrap = resolve
    if (path === 'permissions') permissions = resolve
  })
  const next = element()
  next.isConnected = true
  next.dataset.w = 'next'
  h.get('#wizard').querySelectorAll = selector => selector === '[data-w]' ? [next] : []
  const select = h.document.querySelector
  h.document.querySelector = selector => selector === '.edit-box' ? null : select(selector)
  h.run(`S.boot = {localTools:true}; W.open = true; W.step = 3; api = load;
    renderWizard = () => { throw Error("Setup reopened") }; bindWizard(); startPolling()`)
  const poll = h.tickIntervals()
  const pending = next.dispatch('click')
  h.run("showGate('again')")
  permissions({ tools: {} })
  bootstrap({ localTools:true, config:{}, conversations:[] })
  await Promise.all([pending, poll])
  assert.ok(h.run('!W.open && !S.boot'))
})

test('access password changes include the current password only when required and retry inline', async () => {
  for (const required of [true, false]) {
    const h = harness('en'), dialog = h.get('#passwordDialog'), form = h.get('#passwordForm')
    const button = element(), calls = []
    button.dataset.action = 'set-passwd'
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => { dialog.open = false }
    h.context.event = { target: { closest: () => button } }
    h.context.fetch = async (path, options) => {
      calls.push([path, JSON.parse(options.body)])
      return calls.length === 1 && required
        ? Response.json({ error: 'bad_current' }, { status: 401 }) : Response.json({ ok: true })
    }
    await h.run(`S.boot = {localTools:true,config:{auth:{required:${required},passwordSet:true}}}
      renderSettingsPanel = async () => {}; handleAction(event)`)
    h.get('#currentPassword').value = 'current'
    h.get('#newPassword').value = 'replacement'
    const submit = () => form.dispatch('submit', { preventDefault() {} })
    if (required) {
      await Promise.all([submit(), submit()])
      assert.ok(dialog.open && h.run('Boolean(S.boot)'))
      assert.match(h.get('#passwordError').textContent, /current password is incorrect/)
      assert.equal(calls.length, 1)
    }
    await submit()
    assert.ok(!dialog.open)
    assert.deepEqual(calls.at(-1), ['/api/password', { next: 'replacement', ...(required ? { current: 'current' } : {}) }])
  }
})

test('provider-defined group labels remain plain text and may match object keys', () => {
  const h = harness('en')
  const html = h.run('modelOptionsHtml([{id:"m", group:"__proto__", label:"My model"}, {id:"b", group:"<custom>", label:"<B>"}], "m")')
  assert.match(html, /label="__proto__"/)
  assert.match(html, /label="&lt;custom&gt;"/)
  assert.match(html, /&lt;B&gt;/)
})

test('unfinished table text renders without freezing', () => {
  const h = harness()
  const html = h.run('md("| unfinished table header")', { timeout: 250 })
  assert.match(html, /unfinished table header/)
})

test('tables retain separate header and data cells', () => {
  const h = harness()
  const text = '| Name | Value |\n| --- | --- |\n| alpha | beta |'
  const html = h.run(`md(${JSON.stringify(text)})`, { timeout: 250 })
  assert.equal((html.match(/<th>/g) ?? []).length, 2)
  assert.equal((html.match(/<td>/g) ?? []).length, 2)
  assert.match(html, /<td>alpha<\/td>/)
  assert.match(html, /<td>beta<\/td>/)
})

test('unmatched code placeholder is treated as text', () => {
  const h = harness()
  const html = h.run('md("\\u0000CODE99\\u0000")', { timeout: 250 })
  assert.match(html, /CODE99/)
})

test('settings save submits config and provider keys', async () => {
  const h = harness()
  const calls = []
  h.context.recordSettings = async (path, options) => { calls.push({ path, options }); return {} }
  h.run('S.boot = {localTools:true}; api = recordSettings; boot = async () => {}; toast = () => {}')
  h.get('#setModel').value = 'test-model'
  h.get('#setImageModel').value = 'test-image'
  h.get('#setTemp').value = '0.4'
  h.get('#setSystem').value = 'A helpful assistant'
  h.get('#setBlocklist').value = 'Password Manager,Private Browser'
  h.get('#setExcludes').value = 'private，secret'
  h.get('#setQuietStart').value = '23:00'
  h.get('#setQuietEnd').value = '07:00'
  h.get('#setAttentionStyle').value = 'engaged'
  h.get('#setAttentionBudget').value = '14'
  h.get('#setAttentionGap').value = '120'
  h.collections.set('#panelSettings [data-order]', [{ checked: true, dataset: { order: 'custom' } }])
  h.collections.set('#panelSettings [data-pcfg]', [{ value: 'https://example.test/search', dataset: { pcfg: 'custom' } }])
  h.collections.set('#panelSettings [data-pkey]', [{ value: 'test-key', dataset: { pkey: 'TEST_API_KEY' } }])
  await h.run('saveSettings()')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, 'settings')
  assert.equal(calls[0].options.method, 'PATCH')
  const body = JSON.parse(JSON.stringify(calls[0].options.body))
  assert.equal(body.config.upstream.defaultModel, 'test-model')
  assert.equal(body.config.generation.temperature, 0.4)
  assert.equal(body.config.systemPrompt, 'A helpful assistant')
  assert.deepEqual(body.config.search.order, ['custom'])
  assert.equal(body.config.search.providers.custom.endpoint, 'https://example.test/search')
  assert.deepEqual(body.config.screen.blocklist, ['Password Manager', 'Private Browser'])
  assert.deepEqual(body.config.attention, { style: 'engaged', dailyBudget: 14, minGapSeconds: 120 })
  for (const key of ['media', 'memory', 'storage', 'companion', 'dream', 'proactive']) {
    assert.ok(body.config[key], `Missing settings section: ${key}`)
  }
  assert.deepEqual(body.env, { TEST_API_KEY: 'test-key' })
})

test('reopening settings removes the stale form before fetching and ignores an earlier render', async () => {
  const h = harness()
  const pending = []
  const config = { models: [], generation: {}, search: {}, dream: {}, memory: {}, proactive: { quietHours: {} } }
  h.context.settingsApi = async (route) => {
    if (route === 'settings') return new Promise((resolve, reject) => pending.push({ resolve, reject }))
    return route === 'providers' ? { profiles: {} } : null
  }
  h.run('S.boot = { localTools:true, config: {} }; api = settingsApi')
  const el = h.get('#panelSettings')
  el.innerHTML = '<select id="setAttentionStyle"></select><button data-action="save-settings">保存设置</button>'
  const first = h.run('renderSettingsPanel()')
  assert.match(el.innerHTML, /正在读取设置/)
  assert.doesNotMatch(el.innerHTML, /setAttentionStyle|save-settings/)
  const second = h.run('renderSettingsPanel()')
  pending[1].resolve({ config: { ...config, attention: { style: 'engaged' } }, mcp: [] })
  await second
  assert.match(el.innerHTML, /for="setAttentionStyle"/)
  assert.match(el.innerHTML, /<option value="engaged" selected>/)
  const fresh = el.innerHTML
  pending[0].resolve({ config, mcp: [] })
  await first
  assert.equal(el.innerHTML, fresh)
  const third = h.run('renderSettingsPanel()')
  pending[2].reject(new Error('offline'))
  await third
  assert.match(el.innerHTML, /role="alert"[^>]*>未能读取设置：offline/)
  assert.match(el.innerHTML, /重新读取设置/)
})

test('Prepare ahead reads metadata only on the host and explains each model destination', async () => {
  for (const language of ['en', 'zh-CN']) {
    const h = harness(language)
    const reads = []
    const config = { models: [], generation: {}, search: {}, dream: {}, memory: {}, proactive: { quietHours: {} } }
    let destination = 'provider'
    h.context.load = async route => {
      reads.push(route)
      if (route === 'settings') return { config, mcp: [] }
      if (route === 'providers') return { profiles: {} }
      if (route === 'ahead?settings=1') return { enabled: false, destination, destinationKey: 'key-1' }
    }
    const panel = h.get('#panelSettings')
    await h.run('S.boot = {localTools:false}; api = load; renderSettingsPanel()')
    assert.doesNotMatch(panel.innerHTML, /setAhead|setAuthRequired|rerun-wizard|save-settings|data-action="wipe"/)
    assert.match(panel.innerHTML, /data-language[\s\S]*cycle-theme[\s\S]*data-action="logout"/)
    await h.run('openWizard(); saveSettings()')
    assert.deepEqual(reads, [])
    await h.run('S.boot.localTools = true; renderSettingsPanel()')
    assert.match(panel.innerHTML, /id="setModel" disabled/)
    assert.match(panel.innerHTML, /id="setImageModel" disabled/)
    assert.match(panel.innerHTML, language === 'en' ? /automatically sends a project memory/ : /自动将一条项目记忆/)
    assert.match(panel.innerHTML, language === 'en' ? /stay on this Mac/ : /仅留在这台 Mac 上/)
    assert.match(panel.innerHTML, /id="setAuthRequired"[^>]+disabled/)
    assert.doesNotMatch(panel.innerHTML, /id="setAhead"[^>]*checked/)
    destination = 'device'
    await h.run('renderSettingsPanel()')
    assert.match(panel.innerHTML, language === 'en' ? /on this Mac using a project memory/ : /自动在这台 Mac 上/)
    assert.deepEqual(reads.filter(route => route.startsWith('ahead')), ['ahead?settings=1', 'ahead?settings=1'])
  }
})

test('a disabled search service and missing chat model are reflected in Chat options without changing preferences', () => {
  const h = harness()
  h.storage.set('echo.search', 'on')
  h.run('S.boot = {localTools:false,config:{upstreamConfigured:false,search:{enabled:false}}}; updateComposer()')
  assert.ok(h.get('#modelSelect').disabled && h.get('#searchSelect').disabled)
  assert.ok(h.get('#connectionNotice button').hidden)
  assert.equal(h.get('#searchSelect').value, 'off')
  assert.equal(h.storage.get('echo.search'), 'on')
  h.run('S.boot.config = {upstreamConfigured:true,defaultModel:"chat",search:{enabled:true,order:["none"]}}; updateComposer()')
  assert.ok(!h.get('#modelSelect').disabled && h.get('#searchSelect').disabled)
  h.run('S.boot.config.search.order = ["scrape"]; updateComposer()')
  assert.equal(h.get('#searchSelect').disabled, false)
})

test('Prepare ahead explains paused, unavailable and failed attempts without putting project text in Settings', () => {
  for (const language of ['en', 'zh-CN']) {
    const h = harness(language)
    h.run('S.boot = {localTools:true}')
    const statuses = ['device_unavailable', 'provider_unavailable', 'paused', 'waiting', 'preparing', 'failed', 'ready']
    const labels = statuses.map(status => h.run(`aheadStatusLabel("${status}")`))
    assert.equal(new Set(labels).size, statuses.length)
    assert.ok(labels.every(Boolean))
    const html = h.run(`aheadSettingsHtml({enabled:true,destination:'device',destinationKey:'example',status:'device_unavailable',item:{project:'private topic'}})`)
    assert.ok(html.includes(labels[0]))
    assert.doesNotMatch(html, /private topic/)
  }
})

test('Prepare ahead saves only explicit changes and binds enablement to the displayed destination', async () => {
  const h = harness('en')
  const input = h.get('#setAhead'), calls = []
  Object.assign(input, { id: 'setAhead', checked: true, defaultChecked: false })
  input.dataset.destinationKey = 'model-1'
  let conflict = false
  h.context.write = async (route, options) => {
    if (route === 'settings') assert.ok(!JSON.stringify(options.body).includes('ahead'))
    else calls.push([route, options.method, JSON.parse(JSON.stringify(options.body))])
    if (conflict) throw Object.assign(new Error('changed'), { status: 409 })
    return {}
  }
  h.run('S.boot = {localTools:true,config:{}}; api = write; boot = async () => {}; toast = () => {}')
  await h.run('saveSettings()')
  h.collections.set('#panelSettings [data-setting-edited]', [input])
  await h.run('S.boot.localTools = false; saveSettings()')
  assert.deepEqual(calls, [])
  await h.run('S.boot.localTools = true; boot = () => { throw Error("Save must not reopen setup") }; saveSettings()')
  await h.run('saveSettings()')
  input.checked = false
  await h.run('saveSettings()')
  assert.deepEqual(calls, [
    ['ahead', 'PUT', { enabled: true, destinationKey: 'model-1' }],
    ['ahead', 'PUT', { enabled: false }],
  ])
  conflict = input.checked = true
  await h.run('saveSettings()')
  assert.match(h.get('#setSaved').textContent, /Reopen Settings/)
  assert.ok(!input.checked && input.disabled)
})

test('timing status explains local rules separately from model content and honors higher-priority gates', () => {
  const h = harness()
  const timing = { style: 'quiet', reason: 'repeated_wrong_time', wrongTimeDays: 2, nextEligibleAt: '2026-11-20T12:00:00Z' }
  h.context.state = { nextGate: { allow: false, reason: timing.reason }, attention: { timing }, lastDecision: { act: true, reason: '<draft>' } }
  const render = () => { h.run('renderProactiveOverview(state, {}, {})'); return h.get('#proactiveOverview').innerHTML }
  const html = render()
  assert.match(html, /本机判断[\s\S]*安静[\s\S]*时机不合适[\s\S]*近两周的 2 天[\s\S]*按此规则最早可提醒/)
  assert.match(html, /旧版模型评估[\s\S]*&lt;draft&gt;/)
  assert.doesNotMatch(html, /repeated_wrong_time|<draft>/)
  h.context.state.nextGate.reason = 'quiet_hours'
  assert.match(render(), /现在是你设置的静默时段/)
  assert.doesNotMatch(render(), /按此规则最早可提醒/)
  h.context.state.nextGate = { allow: false, reason: 'quiet_style_gap' }
  assert.match(render(), /当前的建议间隔/)
  h.context.state.nextGate.reason = 'waiting_for_usual_window'
  assert.match(render(), /常聊的时段快到了/)
})

test('a read-only preview explains holds and offers reversible optional topics', () => {
  const h = harness()
  h.context.sample = { enabled: true, items: [
    { topicKey: 'proactive:one', label: 'Draft <rent>', reasons: ['Due soon'], score: 0.86, requested: false, reason: 'quiet_hours' },
    { topicKey: 'proactive:two', label: 'Requested', reasons: [], score: 0.96, requested: true, reason: 'ok' },
  ], muted: [{ topicKey: 'companion:three', label: 'Code <example>', addedAt: '2026-11-01' }] }
  const html = h.run('previewHtml(sample)')
  assert.match(html, /Draft &lt;rent&gt;[\s\S]*静默时段[\s\S]*Due soon/)
  assert.match(html, /data-topic-key="proactive:one" data-muted="false"/)
  assert.doesNotMatch(html, /data-topic-key="proactive:two"|<example>/)
  assert.match(html, /data-topic-key="companion:three" data-muted="true"/)
})

test('a local selection shows preset and effective parameters, its evidence and the separate wording outcome', () => {
  const h = harness()
  h.context.state = {
    attention: { timing: { style: 'balanced', policy: {
      base: { ambientGapMinutes: 0, habitWaitMinutes: 180, minScore: 0.62 },
      effective: { ambientGapMinutes: 9, habitWaitMinutes: 205, minScore: 0.66 },
    } } },
    lastDecision: { policy: 'local', act: true, wording: 'abstained',
      selection: { label: 'Review <slides>', score: 0.84, reasons: ['已给过有用反馈'] } },
  }
  h.run('renderProactiveOverview(state, {}, {})')
  const html = h.get('#proactiveOverview').innerHTML
  assert.match(html, /预设[\s\S]*当前[\s\S]*0\.62[\s\S]*0\.66/)
  assert.match(html, /Review &lt;slides&gt;[\s\S]*0\.84[\s\S]*已给过有用反馈[\s\S]*模型未提供措辞/)
  assert.doesNotMatch(html, /旧版模型评估|<slides>/)
  assert.match(h.run('selectionDetails(state.lastDecision.selection)'), /为什么选这条提醒[\s\S]*&lt;slides&gt;/)
})

test('wrong time is available on delivered assistant interventions and leaves utility feedback selected', async () => {
  const h = harness()
  const makeHtml = (message) => h.run(`messageFeedbackHtml(${JSON.stringify(message)})`)
  assert.equal(makeHtml({ id: 'regular' }), '')
  for (const message of [{ proactive: true }, { companion: { bubbleId: 'bubble' } }]) {
    const html = makeHtml({ ...message, id: 'nudge', feedback: 'good', feedbackTiming: 'wrong_time' })
    assert.match(html, /data-signal="good"[^>]*aria-pressed="true"/)
    assert.match(html, /data-signal="wrong_time"[^>]*aria-label="[^"]+暂停打扰 30 分钟"[^>]*aria-pressed="true">时机不合适/)
  }
  const calls = [], notices = []
  h.context.sendFeedback = async (route, { body }) => {
    calls.push({ route, ...body })
    return { outcome: { utility: 'good', timing: 'wrong_time' }, pausedUntil: new Date(Date.now() + 1800000).toISOString(), duplicate: calls.length > 1 }
  }
  h.context.showNotice = (text) => notices.push(text)
  h.context.button = { dataset: { action: 'fb', signal: 'wrong_time', kind: 'suggest', id: 'nudge' } }
  h.run("api = sendFeedback; toast = showNotice; S.current = 'main'; S.conv = {id:'main', messages:[{id:'nudge'}]}")
  await h.run('handleAction({target:{closest:() => button}})')
  assert.deepEqual(calls[0], { route: 'feedback', conversationId: 'main', messageId: 'nudge', kind: 'suggest', signal: 'wrong_time' })
  assert.match(notices[0], /已记录时机反馈，暂停至/)
  assert.equal(h.run('S.conv.messages[0].feedback'), 'good')
  assert.equal(h.run('S.conv.messages[0].feedbackTiming'), 'wrong_time')
  await h.run('handleAction({target:{closest:() => button}})')
  assert.match(notices[1], /已记录过/)
})

test('a reply keeps sources and interruptions visible while routine diagnostics start closed', () => {
  const h = harness('en')
  const tail = element(), detail = element()
  h.context.wrapper = { querySelector: (selector) => selector === '.tail' ? tail : detail }
  h.context.reply = {
    model: 'example-model', usage: { prompt_tokens: 102, completion_tokens: 18 },
    reasoning: '<private>', runId: 'r1', runStatus: 'completed', finishReason: 'length',
    tools: [{ name: 'local_time', ok: true }], sources: [{ url: 'https://example.org/', title: 'Guide' }],
  }
  h.run('renderTail(wrapper, reply)')
  assert.match(tail.innerHTML, /class="notice"/)
  assert.match(tail.innerHTML, /class="src"/)
  assert.doesNotMatch(tail.innerHTML, /example-model|102|local_time|private|view-run/)
  assert.match(detail.innerHTML, /^<details class="fold"><summary>Reply details<\/summary>/)
  assert.match(detail.innerHTML, /102 input.*example-model.*&lt;private&gt;.*local_time.*view-run/s)
  assert.doesNotMatch(detail.innerHTML, /<details[^>]* open|<private>/)
  assert.match(h.run('runFeedbackHtml(messageRun(reply))'), /Recorded 1 step · Completed 1 step</)
  const card = element()
  h.context.node = { querySelector: (selector) => selector === '.run-feedback' ? card : null }
  h.run('updateRunFeedback(node, messageRun(reply))')
  assert.equal(card.removed, true)
})

test('Escape dismisses the options menu without stopping a stream', async () => {
  const h = harness('en')
  const menu = element()
  menu.dataset.open = 'true'
  menu.trigger = element()
  menu.contains = () => false
  h.collections.set('.popover[data-open]', [menu])
  h.get('#drawer').hidden = true
  h.run('S.stream = {}; stopReply = () => { throw Error("unexpected cancellation") }')
  await h.document.dispatch('keydown', { key: 'Escape', target: menu })
  assert.equal(menu.dataset.open, undefined)
  assert.equal(menu.trigger['aria-expanded'], 'false')
})

test('chat footers restore saved and legacy web sources once without unsafe links', () => {
  const h = harness()
  const tail = element()
  h.context.wrapper = { querySelector: () => tail }
  const link = { url: 'https://example.org/guide?a=1&b=2', title: '<Guide>' }
  const tools = [{ name: 'web_search', sources: [link, link, { url: 'javascript:alert(1)' }, { url: 'https://user:secret@example.org/' }] }]
  h.context.reply = { tools }
  h.run('renderTail(wrapper, reply)')
  assert.equal((tail.innerHTML.match(/class="src"/g) ?? []).length, 1)
  assert.match(tail.innerHTML, /href="https:\/\/example.org\/guide\?a=1&amp;b=2".*&lt;Guide&gt;/)
  assert.doesNotMatch(tail.innerHTML, /javascript:|secret/)
  h.context.reply = { tools, sources: [{ url: 'https://example.org/current' }] }
  h.run('renderTail(wrapper, reply)')
  assert.match(tail.innerHTML, /example.org\/current/)
  assert.doesNotMatch(tail.innerHTML, /guide/)
})

test('chat footers link each distinct saved draft once, using only a successful draft lookup', () => {
  const h = harness()
  const tail = element()
  h.context.wrapper = { querySelector: () => tail }
  const step = { name: 'follow_up_list', ok: true, preparation: { commitmentId: 'goal_one', preparationId: 'prep_one', title: '<Checklist>' } }
  const unrelated = { ...step, preparation: { commitmentId: 'goal_other', preparationId: 'prep_other', title: 'Wrong' } }
  h.context.reply = { tools: [
    step, step, { ...step, preparation: { commitmentId: 'goal_two', preparationId: 'prep_two', title: 'Agenda' } },
    { ...unrelated, name: 'web_search' }, { ...unrelated, ok: false }, { name: 'follow_up_list', ok: true, args: { id: 'goal_other' }, result: 'prep_other' },
  ] }
  h.run('renderTail(wrapper, reply)')
  assert.equal((tail.innerHTML.match(/data-action="view-preparation"/g) ?? []).length, 2)
  assert.match(tail.innerHTML, /data-preparation-id="prep_one" data-commitment-id="goal_one".*?&lt;Checklist&gt;/)
  assert.match(tail.innerHTML, /data-preparation-id="prep_two" data-commitment-id="goal_two".*?Agenda/)
  assert.doesNotMatch(tail.innerHTML, /prep_other|goal_other/)
})

test('reply memory details load on opening, discard earlier responses on reopening, and expose recoverable errors', async () => {
  const h = harness()
  const detail = element(), panel = element(), tail = element()
  panel.replaceChildren = (...children) => { panel.children = children }
  detail.querySelector = () => panel
  tail.querySelector = () => detail
  h.context.wrapper = { querySelector: () => tail }
  h.run('S.current = "test_conversation"; renderTail(wrapper, { id: "legacy" })')
  assert.doesNotMatch(tail.innerHTML, /recalled-facts/)
  const requests = []
  h.context.inspect = (route) => new Promise((resolve, reject) => requests.push({ route, resolve, reject }))
  h.run('api = inspect; renderTail(wrapper, { id: "reply", aborted: true, recalled: [{ text: "OLD SECRET" }] })')
  assert.match(tail.innerHTML, /<details.*<summary>为这条回复检索的记忆/)
  assert.doesNotMatch(tail.innerHTML, /OLD SECRET/)
  assert.equal(requests.length, 0)
  detail.open = true
  const first = detail.dispatch('toggle')
  assert.equal(requests[0].route, 'conversations/test_conversation/messages/reply/recalled-facts')
  assert.match(panel.children[0].textContent, /核对/)
  detail.open = false
  await detail.dispatch('toggle')
  assert.equal(panel.children.length, 0)
  detail.open = true
  const second = detail.dispatch('toggle')
  requests[1].resolve({ facts: [{ text: '<updated>' }], unavailableCount: 1 })
  await second
  requests[0].resolve({ facts: [{ text: 'Earlier response' }], unavailableCount: 0 })
  await first
  assert.match(panel.children[0].innerHTML, /&lt;updated&gt;/)
  assert.match(panel.children[0].innerHTML, /1 条记忆已变更/)
  assert.doesNotMatch(panel.children[0].innerHTML, /Earlier response/)
  detail.open = false
  await detail.dispatch('toggle')
  detail.open = true
  const third = detail.dispatch('toggle')
  requests[2].reject(new Error('offline'))
  await third
  assert.match(panel.children[0].textContent, /offline.*重试/)
})

test('reopening setup preserves the manual model, utility model and offline search choice', async () => {
  const h = harness()
  h.run(`S.boot = { localTools:true, config: { defaultModel: 'manual-chat', utilityModel: 'small', models: [{ id: 'manual-chat' }] } };
    api = async () => ({ onboarding: { searchOrder: ['none'], profile: 'light' } });
    renderWizard = syncScrim = () => {}`)
  await h.run('openWizard()')
  assert.equal(h.run('W.utilityModel'), 'small')
  assert.equal(h.run('W.order.length'), 0)
  assert.match(h.run('stepModels()'), /<input[^>]+id="wModel"[^>]+value="manual-chat"/)
  assert.match(h.run('stepModels()'), /<details class="option-group">[\s\S]*for="wUtility"[\s\S]*value="small"[\s\S]*for="wImage"/)
})

test('setup keeps the selected search services visible without closing options on a change', async () => {
  const h = harness('en')
  const box = element()
  box.dataset.order = 'custom'
  box.nextElementSibling = element()
  h.get('#wizard').querySelectorAll = (selector) => selector === '[data-order]' ? [box] : []
  h.run(`Object.assign(W, { order: ['custom'], catalog: { search: [{id:'custom', label:'My search', ready:true}] } })
    renderWizard = () => { throw new Error('Keep the focused checkbox mounted') }
    bindWizard()`)
  assert.match(h.run('stepSearch()'), /My search<\/p>\s*<details class="option-group">[\s\S]*aria-label="My search"/)
  box.checked = false
  await box.dispatch('change')
  assert.equal(h.get('#wSearchOrder').textContent, 'Web search off')
  box.checked = true
  await box.dispatch('change')
  assert.equal(h.get('#wSearchOrder').textContent, 'My search')
  assert.equal(box.nextElementSibling.textContent, 1)
})

test('setup shows access and password status ahead of Mac details and preserves the form during a permission test', async () => {
  const h = harness('en')
  const button = element()
  button.dataset.w = 'perm-test'
  h.get('#wizard').querySelectorAll = (selector) => selector === '[data-w]' ? [button] : []
  h.run(`W.perms = { tools: {}, port: 8787, bind: '0.0.0.0', lanUrl: 'http://192.0.2.1:8787', canSetInitialPassword: true }
    api = async () => ({granted:true})
    renderWizard = () => { throw new Error('Keep the password and focus in place') }
    bindWizard()`)
  const [visible, details] = h.run('stepPermissions()').split('<details class="option-group">')
  assert.match(visible, /same network[\s\S]*Password protection is off[\s\S]*Screen Recording[\s\S]*id="wPass"/)
  assert.doesNotMatch(visible, /8787|install.sh/)
  assert.match(details, /install.sh[\s\S]*8787/)
  await button.dispatch('click')
  assert.match(h.get('#wPermOut').textContent, /permission granted/)
  assert.equal(button.disabled, false)
})

test('changing wizard endpoints clears credentials and discards pending discovery for the previous endpoint', async () => {
  const h = harness()
  const wizard = h.get('#wizard')
  const testButton = element()
  testButton.dataset.w = 'test'
  wizard.querySelectorAll = (selector) => selector === '[data-w]' ? [testButton] : []
  wizard.querySelector = h.get
  h.get('#wBase').value = 'https://first.invalid/v1'
  h.get('#wKey').value = 'fixture-key'
  let finish
  h.context.discover = () => new Promise((resolve) => { finish = resolve })
  h.run(`Object.assign(W, { open: true, step: 0, baseUrl: 'https://first.invalid/v1', models: ['old'], defaultModel: 'old' });
    api = discover; bindWizard()`)
  const pending = testButton.dispatch('click')
  await h.get('#wPreset').dispatch('change', { target: { value: 'https://second.invalid/v1' } })
  assert.equal(h.get('#wKey').value, '')
  assert.equal(h.run('W.apiKey'), '')
  finish({ ok: true, models: ['old result'], count: 1 })
  await pending
  assert.equal(h.run('W.test'), null)
  assert.equal(h.run('W.models.length'), 0)
  assert.equal(h.run('W.defaultModel'), '')
})

test('only the local Ollama preset can continue without a key and switching clears secrets', async () => {
  const h = harness('en')
  const wizard = h.get('#wizard')
  const next = element()
  next.dataset.w = 'next'
  wizard.querySelectorAll = selector => selector === '[data-w]' ? [next] : []
  wizard.querySelector = h.get
  const local = 'http://127.0.0.1:11434/v1'
  h.context.local = local
  h.get('#wKey').value = 'cloud-fixture'
  h.run(`Object.assign(W, { open:true, step:0, baseUrl:'https://cloud.invalid/v1', apiKey:'cloud-fixture',
    catalog: { upstream:[{baseUrl:local, label:'Local', keyless:true}], onboarding:{hasKey:true, baseUrl:'https://cloud.invalid/v1'} } })
    renderWizard = () => {}; toast = () => {}; bindWizard()`)
  const select = value => h.get('#wPreset').dispatch('change', { target: { value } })
  await select(local + '/')
  assert.equal(h.get('#wKey').disabled, true)
  assert.equal(h.get('#wKey').value, '')
  assert.equal(h.run('W.apiKey'), '')
  assert.match(h.run('stepEndpoint()'), /No API key needed/)
  await select(local + '/other')
  assert.equal(h.get('#wKeyField').hidden, false)
  assert.equal(h.get('#wKey').disabled, false)
  await next.dispatch('click')
  assert.equal(h.run('W.step'), 0)
  await select(local)
  h.get('#wKey').value = 'autofilled'
  await next.dispatch('click')
  assert.equal(h.run('W.apiKey'), '')
  assert.equal(h.run('W.step'), 1)
})

test('BYOK discovery keeps the choice open when the account has several models', async () => {
  const h = harness()
  const wizard = h.get('#wizard')
  const button = element()
  button.dataset.w = 'test'
  wizard.querySelectorAll = (selector) => selector === '[data-w]' ? [button] : []
  wizard.querySelector = h.get
  h.get('#wBase').value = 'https://custom.invalid/team/v1'
  h.get('#wKey').value = ''
  h.run(`Object.assign(W, { open: true, step: 0, baseUrl: 'https://custom.invalid/team/v1', defaultModel: '',
    catalog: { upstream: [{baseUrl:'https://preset.invalid/v1',label:'Preset'}, {baseUrl:'',label:'Custom'}],
    onboarding: { hasKey: true, baseUrl: 'https://custom.invalid/team/v1' } } });
    api = async () => ({ok:true,count:2,models:['embedding','chat']}); renderWizard = () => {}; bindWizard()`)
  assert.match(h.run('stepEndpoint()'), /<option value="" selected>Custom/)
  assert.match(h.run('stepEndpoint()'), /沿用此端点已配置的密钥/)
  await button.dispatch('click')
  assert.equal(h.run('W.discovered'), true)
  assert.equal(h.run('W.defaultModel'), '')
  assert.match(h.run('stepModels()'), /value="chat"/)
})

test('polish controls do not implicitly submit the composer', () => {
  const h = harness()
  h.run(`POLISH.last = { polished: "Improved draft", changed: true };
    POLISH.modes = { expand: { label: "Expand" } };
    renderPolishBox()`)
  const buttons = h.get('#polishBox').innerHTML.match(/<button\b[^>]*>/g) ?? []
  assert.ok(buttons.length >= 5)
  for (const button of buttons) assert.match(button, /\btype=["']button["']/)
})

test('saving unchanged memory profile preserves individual settings', async () => {
  const h = harness()
  const calls = []
  h.context.recordSettings = async (_path, options) => { calls.push(JSON.parse(JSON.stringify(options.body))); return {} }
  h.run(`api = recordSettings; boot = async () => {}; toast = () => {};
    S.boot = { localTools:true, config: { memory: { profile: "standard" } } }`)
  h.get('#setProfile').value = 'standard'
  h.get('#setExtract').checked = false
  await h.run('saveSettings()')
  assert.equal(Object.hasOwn(calls[0].config.memory, 'profile'), false)
  assert.equal(calls[0].config.memory.extract, false)
  h.get('#setProfile').value = 'deep'
  await h.run('saveSettings()')
  assert.equal(calls[1].config.memory.profile, 'deep')
})

test('polish response is ignored after changing conversation or draft', async () => {
  for (const change of ['conversation', 'draft']) {
    const h = harness()
    let finish
    h.context.pendingPolish = () => new Promise((resolve) => { finish = resolve })
    h.run(`api = pendingPolish; toast = () => {}; S.current = "first";
      S.boot = { config: { upstreamConfigured: true } }`)
    h.get('#input').value = 'Original draft'
    h.get('#polishBox').hidden = true
    const request = h.run('runPolish()')
    assert.equal(h.get('#polishBtn').disabled, true)
    if (change === 'conversation') h.run('S.current = "second"')
    else h.get('#input').value = 'New draft'
    finish({ ok: true, polished: 'Old polished draft' })
    await request
    assert.equal(h.run('POLISH.last'), null, change)
    assert.equal(h.get('#polishBox').hidden, true, change)
    assert.equal(h.get('#polishBtn').disabled, false, change)
    assert.equal(h.run('POLISH.running'), false, change)
  }
})

test('mobile sidebar scrim opens, dismisses, and closes after selection', async () => {
  const h = harness()
  h.setDesktop(false)
  h.get('#drawer').hidden = true
  h.get('#scrim').hidden = true
  h.get('#app').dataset.sidebar = 'closed'
  h.run('toggleSidebar()')
  assert.equal(h.get('#app').dataset.sidebar, 'open')
  assert.equal(h.get('#scrim').hidden, false)
  await h.get('#scrim').dispatch('click')
  assert.equal(h.get('#app').dataset.sidebar, 'closed')
  assert.equal(h.get('#scrim').hidden, true)
  assert.equal(h.get('.topbar [data-action="toggle-sidebar"]').focused, true, 'Dismissing the sidebar returns focus to its menu button')
  assert.notEqual(h.get('#input').focused, true, 'Closing navigation must not open a phone keyboard')

  h.run(`api = async () => ({ id: "selected", title: "Selected" });
    renderConvs = () => {};
    renderThread = () => {};
    renderPolishBox = () => {};
    autogrow = () => {};
    S.boot = { config: { defaultModel: "test-model" } };
    toggleSidebar()`)
  await h.run('selectConv("selected")')
  assert.equal(h.get('#app').dataset.sidebar, 'closed')
  assert.equal(h.get('#scrim').hidden, true)
  assert.equal(h.get('#convTitle').focused, true, 'Selection moves focus out of the closed mobile sidebar')

  h.run('renderSettingsPanel = async () => {}; toggleSidebar()')
  await h.run('openPanel("settings")')
  assert.equal(h.get('#app').dataset.sidebar, 'closed', 'Sidebar must not cover the settings drawer')
  assert.equal(h.get('#drawer').hidden, false)
  assert.equal(h.get('#scrim').hidden, false)
})

test('auth checkbox changes persist and failed updates restore the toggle', async () => {
  for (const success of [true, false]) {
    const h = harness()
    const calls = []
    let finish
    let fail
    h.context.updateAuth = (path, options) => {
      calls.push({ path, options })
      return new Promise((resolve, reject) => { finish = resolve; fail = reject })
    }
    h.run(`S.boot = {localTools:true}; api = updateAuth; boot = async () => {};
      renderSettingsPanel = async () => {}; toast = () => {}`)
    const input = h.get('#setAuthRequired')
    input.id = 'setAuthRequired'
    input.checked = true
    const request = h.document.dispatch('change', { target: input })
    assert.equal(calls.length, 1, 'The checkbox must have an active change handler')
    assert.equal(calls[0].path, 'auth')
    assert.equal(calls[0].options.method, 'PATCH')
    assert.equal(calls[0].options.body.required, true)
    assert.equal(input.disabled, true, 'Prevent repeated updates while saving')
    if (success) finish({ required: true })
    else fail(new Error('Could not save'))
    await request
    assert.equal(input.checked, success)
    assert.equal(input.disabled, false)
  }
})

test('auth toggle stays saved when only the subsequent refresh fails', async () => {
  const h = harness()
  h.run(`S.boot = {localTools:true}; api = async () => ({ required: true });
    boot = async () => { throw new Error("Refresh failed") };
    toast = () => {}`)
  const input = h.get('#setAuthRequired')
  input.id = 'setAuthRequired'
  input.checked = true
  await h.document.dispatch('change', { target: input })
  assert.equal(input.checked, true)
  assert.equal(input.disabled, false)
})

test('slower conversation load cannot replace the latest selection', async () => {
  const h = harness()
  const pending = new Map()
  h.context.fetchConversation = (path) => new Promise((resolve) => pending.set(path, resolve))
  h.run(`api = fetchConversation;
    renderConvs = () => {};
    renderThread = () => {};
    renderPolishBox = () => {};
    autogrow = () => {};
    S.boot = { config: { defaultModel: "test-model" } };
    S.current = "initial";
    S.conv = { id: "initial" }`)
  const first = h.run('selectConv("first")')
  const second = h.run('selectConv("second")')
  pending.get('conversations/second')({ id: 'second', title: 'Second' })
  await second
  pending.get('conversations/first')({ id: 'first', title: 'First' })
  await first
  assert.equal(h.run('S.current'), 'second')
  assert.equal(h.run('S.conv.id'), 'second')
  assert.equal(h.get('#convTitle').textContent, 'Second')
})

function streamHarness(events) {
  const h = harness()
  const messages = []
  h.context.makeMessage = () => {
    const node = element()
    const content = element()
    const parts = new Map([['.content', content], ['.meta', element()], ['.tail', element()]])
    node.querySelector = (selector) => {
      if (selector === '.err') return content.innerHTML.includes('class="err"') ? element() : null
      return parts.get(selector) ?? null
    }
    messages.push({ node, content })
    return node
  }
  const bytes = new TextEncoder().encode(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''))
  h.context.fetch = async () => ({
    ok: true,
    body: { getReader() {
      let delivered = false
      return { async read() {
        if (delivered) return { done: true }
        delivered = true
        return { done: false, value: bytes }
      } }
    } },
  })
  h.run(`messageNode = makeMessage;
    refreshList = async () => {};
    scrollBottom = () => {};
    toast = () => {};
    S.current = "test-conversation";
    S.boot = { config: { generation: {}, upstreamConfigured: true, defaultImageModel: "test-image" } };
    S.convs = [];
    S.att = []`)
  return { ...h, messages }
}

test('stream failures stay visible after finalization and delayed paint', async () => {
  const h = streamHarness([['delta', { text: 'Partial reply' }], ['error', { message: 'Model connection failed' }]])
  await h.run('startStream({ userText: "Hello" })')
  const content = h.messages.at(-1).content
  assert.match(content.innerHTML, /Model connection failed/)
  assert.equal(h.run('S.stream'), null)
  h.flushFrames()
  assert.match(content.innerHTML, /Model connection failed/)
  assert.doesNotMatch(content.innerHTML, /class="cursor"/)
})

test('delayed streaming paint cannot replace the completed response', async () => {
  const h = streamHarness([
    ['delta', { text: 'Partial reply' }],
    ['done', { message: { content: 'Completed reply' } }],
  ])
  await h.run('startStream({ userText: "Hello" })')
  h.flushFrames()
  const content = h.messages.at(-1).content
  assert.match(content.innerHTML, /Completed reply/)
  assert.doesNotMatch(content.innerHTML, /Partial reply|class="cursor"/)
})

test('stream metadata reconciles the user and assistant message IDs', async () => {
  const h = streamHarness([
    ['meta', { messageId: 'saved-assistant', userMessageId: 'saved-user' }],
    ['done', { message: { content: 'Completed reply' } }],
  ])
  await h.run('startStream({ userText: "Hello" })')
  assert.equal(h.messages[0].node.dataset.id, 'saved-user')
  assert.equal(h.messages[1].node.dataset.id, 'saved-assistant')
})

test('task feedback follows real tool events and preserves the final failed outcome', async () => {
  const tools = [{ id: 'step1', name: 'workspace_read', ok: false, status: 'failed', result: 'File missing' }]
  const h = streamHarness([
    ['meta', { messageId: 'assistant1', runId: 'run1' }],
    ['tool_call', { id: 'step1', name: 'workspace_read', label: '读取文件' }],
    ['tool_result', { id: 'step1', ok: false, status: 'failed', error: 'File missing' }],
    ['run_complete', { status: 'failed' }],
    ['done', { message: { runId: 'run1', runStatus: 'failed', tools, content: 'Could not read the file.' } }],
  ])
  const feedback = []
  h.context.capture = (_node, run) => feedback.push(JSON.parse(JSON.stringify(run)))
  h.run('updateRunFeedback = capture')
  await h.run('startStream({ userText: "Check the file" })')
  assert.ok(feedback.some((run) => run.status === 'running' && run.steps[0]?.label === '读取文件'))
  assert.equal(feedback.at(-1).status, 'failed')
  assert.equal(feedback.at(-1).steps[0].result, 'File missing')
})

test('a disconnected task keeps completed steps without inventing success or user cancellation', async () => {
  const h = streamHarness([
    ['meta', { runId: 'run1' }],
    ['tool_call', { id: 'step1', name: 'workspace_list' }],
    ['tool_result', { id: 'step1', ok: true, ms: 12, result: 'README.md' }],
  ])
  const feedback = []
  h.context.capture = (_node, run) => feedback.push(JSON.parse(JSON.stringify(run)))
  h.run('updateRunFeedback = capture')
  await h.run('startStream({ userText: "Check the project" })')
  assert.equal(feedback.at(-1).status, 'interrupted')
  assert.equal(feedback.at(-1).steps[0].status, 'completed')
  assert.match(feedback.at(-1).error, /连接中断/)
})

test('an error event uses the saved terminal snapshot for task counts and partial results', async () => {
  const message = { runId: 'run1', runStatus: 'failed', runError: 'Model failed after reading', content: 'Saved partial result', tools: [{ id: 'step1', name: 'workspace_read', ok: true, ms: 8 }] }
  const h = streamHarness([
    ['meta', { runId: 'run1' }],
    ['tool_call', { id: 'step1', name: 'workspace_read' }],
    ['error', { message: 'Model failed after reading', assistant: message }],
  ])
  const feedback = []
  h.context.capture = (_node, run) => feedback.push(JSON.parse(JSON.stringify(run)))
  h.run('updateRunFeedback = capture')
  await h.run('startStream({ userText: "Read the file" })')
  assert.equal(feedback.at(-1).steps[0].ok, true)
  assert.equal(feedback.at(-1).error, message.runError)
  assert.match(h.messages.at(-1).content.innerHTML, /Saved partial result/)
})

test('stop requests are single-flight and a late response cannot abort a newer browser stream', async () => {
  const h = harness(), old = new AbortController(), next = new AbortController()
  let finish, calls = 0
  h.context.old = old
  h.context.next = next
  h.context.stop = (path, options) => {
    calls++
    assert.equal(path, 'chat/stop')
    assert.equal(options.body.conversationId, 'old-conversation')
    return new Promise((resolve) => { finish = resolve })
  }
  h.run('api = stop; updateComposer = () => {}; S.stream = {conversationId:"old-conversation",ctrl:old}')
  const first = h.run('stopReply()')
  await h.run('stopReply()')
  assert.equal(calls, 1)
  h.run('S.stream = {conversationId:"new-conversation",ctrl:next}')
  finish({ stopped: true })
  await first
  assert.equal(old.signal.aborted, true)
  assert.equal(next.signal.aborted, false)
})

test('failed stop requests leave the task connected and allow an explicit retry', async () => {
  const h = harness(), ctrl = new AbortController()
  h.context.ctrl = ctrl
  h.run('updateComposer = () => {}; toast = () => {}; S.stream = {conversationId:"c",ctrl,status:"正在读取"}; api = async () => { throw new Error("Network offline") }')
  await h.run('stopReply()')
  assert.equal(ctrl.signal.aborted, false)
  assert.equal(h.run('S.stream.stopping'), false)
  assert.equal(h.run('S.stream.status'), '正在读取')
  h.run('api = async () => ({stopped:true})')
  await h.run('stopReply()')
  assert.equal(ctrl.signal.aborted, true)
  assert.equal(h.run('S.stream.stopRequested'), true)
})

test('a browser abort never turns a completed or unconfirmed task into a cancelled outcome', async () => {
  for (const completed of [false, true]) {
    const h = streamHarness([
      ['meta', { runId: 'run1' }],
      ['tool_call', { id: 'step1', name: 'workspace_list' }],
      ...(completed ? [['done', { message: { runStatus: 'completed', content: 'Done', tools: [{ id: 'step1', ok: true }] } }]] : []),
    ])
    const feedback = [], tails = []
    h.context.capture = (_node, run) => {
      feedback.push(JSON.parse(JSON.stringify(run)))
      h.run('S.stream?.ctrl.abort()')
    }
    h.context.captureTail = (_node, message) => tails.push(message)
    h.run('updateRunFeedback = capture; renderTail = captureTail')
    await h.run('startStream({ userText: "Check files" })')
    assert.equal(feedback.at(-1).status, completed ? 'completed' : 'interrupted')
    assert.equal(tails.at(-1).aborted, false)
  }
})

test('one edit request carries the workspace mode and keeps history until acceptance', async () => {
  for (const success of [true, false]) {
    const h = streamHarness([
      ['meta', { messageId: 'replacement', userMessageId: 'new-user' }],
      ['done', { message: { content: 'Replacement reply' } }],
    ])
    h.run('S.boot.localTools = true; S.boot.config.harness = {enabled:true}; S.conv = {id:S.current,workspaceMode:"read_only"}')
    const existing = ['earlier', 'edited-user', 'old-answer', 'later-user'].map((id) => {
      const node = element()
      node.dataset.id = id
      return node
    })
    h.collections.set('#threadInner .msg', existing)
    h.get('#input').value = 'separate composer draft'
    let finish
    const accepted = h.context.fetch
    h.context.fetch = (path, options) => {
      assert.equal(path, '/api/chat')
      const data = JSON.parse(options.body)
      assert.equal(data.editMessageId, 'edited-user')
      assert.equal(data.userText, 'Edited')
      assert.equal(data.workspaceMode, 'read_only')
      return new Promise((resolve) => { finish = resolve })
    }
    const request = h.run('startStream({ userText: "Edited", editId: "edited-user" })')
    assert.ok(existing.every((node) => !node.removed))
    finish(success ? await accepted() : {ok:false, status:409, json:async () => ({error:'workspace_mode_changed', workspaceMode:'work'})})
    await request
    assert.ok(!existing[0].removed)
    assert.ok(existing.slice(1).every((node) => Boolean(node.removed) === success))
    assert.equal(h.get('#input').value, 'separate composer draft')
    if (!success) {
      assert.equal(h.run('S.conv.workspaceMode'), 'work')
      assert.ok(h.messages.every(({node}) => node.removed))
    }
  }
})

test('a stale mode restores the unsent text and image while preserving new typing', async () => {
  const h = streamHarness([])
  h.run('S.boot.localTools=true; S.boot.config.harness={enabled:true}; S.conv={id:S.current,workspaceMode:"read_only"}; S.att=[{name:"image",bytes:22,dataUrl:"data:image/png;base64,test"}]')
  h.get('#input').value = ''
  let finish
  h.context.fetch = () => new Promise((resolve) => { finish = resolve })
  const request = h.run('startStream({ userText:"Plan tests" })')
  h.get('#input').value = 'new typing'
  finish({ok:false,status:409,json:async () => ({error:'workspace_mode_changed',workspaceMode:'work'})})
  await request
  assert.equal(h.run('S.conv.workspaceMode'), 'work')
  assert.equal(h.get('#input').value, 'Plan tests\n\nnew typing')
  assert.equal(h.run('S.att[0].name'), 'image')
  assert.equal(h.storage.get('echo.draft.test-conversation'), h.get('#input').value)
  assert.ok(h.messages.every(({node}) => node.removed))
})

test('generated images are displayed only in their original conversation', async () => {
  for (const switchConversation of [false, true]) {
    const h = streamHarness([])
    let finish
    h.context.generateImage = () => new Promise((resolve) => { finish = resolve })
    h.context.drawEvent = { target: { closest: () => ({ dataset: { action: 'draw' } }) } }
    h.run('api = generateImage')
    h.get('#input').value = 'Draw mountains'
    const request = h.run('handleAction(drawEvent)')
    if (switchConversation) h.run('S.current = "another-conversation"')
    finish({ message: { role: 'assistant', content: 'Generated image', images: [{ url: '/api/uploads/example.png' }] } })
    await request
    assert.equal(h.messages.length, switchConversation ? 0 : 1)
  }
})

test('composer enables sending only when a configured conversation has content and is ready', () => {
  const h = harness()
  h.run(`S.current = "current";
    S.boot = { config: { upstreamConfigured: true, media: {} } };
    S.att = []`)
  h.get('#input').value = '   '
  h.run('updateComposer()')
  assert.equal(h.get('#sendBtn').disabled, true, 'Whitespace alone is not a message')
  h.get('#input').value = 'Ready to send'
  h.run('updateComposer()')
  assert.equal(h.get('#sendBtn').disabled, false)

  for (const [change, restore, reason] of [
    ['S.current = null', 'S.current = "current"', 'No selected conversation'],
    ['S.boot.config.upstreamConfigured = false', 'S.boot.config.upstreamConfigured = true', 'Model endpoint needs setup'],
    ['S.boot.config.onboarding = { usable: false }', 'S.boot.config.onboarding = { usable: true }', 'A credential alone does not supply a default chat model'],
    ['S.stream = {}', 'S.stream = null', 'Reply is streaming'],
    ['S.selecting = Symbol()', 'S.selecting = null', 'Conversation is loading'],
    ['S.preparing = true', 'S.preparing = false', 'Another message is being prepared'],
    ['S.uploading = 1', 'S.uploading = 0', 'An attached image is being processed'],
    ['S.drawing = "current"', 'S.drawing = null', 'Image generation is in progress in this conversation'],
  ]) {
    h.run(`${change}; updateComposer()`)
    assert.equal(h.get('#sendBtn').disabled, true, reason)
    h.run(`${restore}; updateComposer()`)
    assert.equal(h.get('#sendBtn').disabled, false, `${reason}: controls recover when ready`)
  }

  h.get('#input').value = ''
  h.run('S.att = [{ name: "photo.png", dataUrl: "data:image/png;base64,test", bytes: 3 }]; updateComposer()')
  assert.equal(h.get('#sendBtn').disabled, false, 'An image can be sent without accompanying text')
  h.run('S.drawing = "another-conversation"; updateComposer()')
  assert.equal(h.get('#sendBtn').disabled, false, 'Image generation elsewhere must not block this conversation')
})

test('composer image actions reflect configured image capabilities', () => {
  const h = harness()
  h.run(`S.current = "current";
    S.boot = { config: { upstreamConfigured: true, defaultImageModel: "test-image", media: { imageInput: true, imageOutput: true } } };
    S.att = []`)
  h.get('#input').value = 'An illustrated landscape'
  h.run('updateComposer()')
  assert.equal(h.get('[data-action="attach"]').hidden, false)
  assert.equal(h.get('[data-action="draw"]').hidden, false)
  assert.equal(h.get('[data-action="draw"]').disabled, false)
  h.run('S.boot.config.media.imageInput = false; updateComposer()')
  assert.equal(h.get('[data-action="attach"]').hidden, true)
  assert.equal(h.get('[data-action="draw"]').hidden, false)
  h.run('S.boot.config.media.imageInput = true; S.boot.config.media.imageOutput = false; updateComposer()')
  assert.equal(h.get('[data-action="attach"]').hidden, false)
  assert.equal(h.get('[data-action="draw"]').hidden, true)
  h.run('S.boot.config.media.imageOutput = true; S.boot.config.defaultImageModel = ""; updateComposer()')
  assert.equal(h.get('[data-action="draw"]').hidden, true, 'Drawing needs an image model')
})

test('suggestions become editable drafts without submitting or discarding existing text', async () => {
  for (const original of ['', 'Existing draft']) {
    const h = harness()
    let submissions = 0
    h.get('#composer').requestSubmit = () => { submissions++ }
    h.context.suggestionEvent = {
      target: { closest: () => ({ dataset: { action: 'sug', prompt: 'Suggested question' }, textContent: 'Short label' }) },
    }
    h.run(`S.current = "current";
      S.boot = { config: { upstreamConfigured: true, media: {} } };
      startStream = () => { throw new Error("Suggestions must not send messages") }`)
    h.get('#input').value = original
    await h.run('handleAction(suggestionEvent)')
    const expected = original ? `${original}\nSuggested question` : 'Suggested question'
    assert.equal(h.get('#input').value, expected)
    assert.equal(h.storage.get('echo.draft.current'), expected, 'The suggestion is preserved as a draft')
    assert.equal(h.get('#input').focused, true, 'The user can edit immediately')
    assert.equal(submissions, 0)
  }
})

test('Mac notes save without a provider, retry the same note, and never submit a chat', async () => {
  const h = harness('en')
  const input = h.get('#noteText')
  h.get('#localNotes').open = false
  const submit = () => h.get('#noteForm').dispatch('submit', { preventDefault() {} })
  const calls = []
  h.context.crypto = crypto
  h.context.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body })
    if (calls.length === 1) throw new Error('Response lost')
    return Response.json({ note: body })
  }
  h.run('S.boot = {localTools:false,config:{}}; updateComposer()')
  input.value = '  Private draft  '
  await submit()
  assert.equal(calls.length, 0)
  assert.equal(h.get('[data-action="notes"]').hidden, true)
  h.run('S.boot.localTools = true; updateComposer()')
  assert.equal(h.get('[data-action="notes"]').hidden, false)
  await submit()
  assert.equal(input.value, '  Private draft  ')
  assert.equal(h.get('#saveNote').disabled, false)
  await Promise.all([submit(), submit()])
  assert.equal(input.value, '')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, '/api/notes')
  assert.equal(calls[0].body.text, 'Private draft')
  assert.deepEqual(calls[1], calls[0])
  assert.equal(h.storage.size, 0)
  input.value = 'x'.repeat(4001)
  await input.dispatch('input', { target: input })
  await submit()
  assert.equal(calls.length, 2)
})

test('local notes render as text and only append to an editable draft on request', async () => {
  const h = harness('en')
  const dialog = h.get('#localNotes')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  const list = h.get('#noteList')
  list.replaceChildren = node => { list.body = node }
  const text = '<img onerror=alert(1)>\nNext line'
  const reads = []
  h.context.fetch = async (path, init) => {
    reads.push([path, init.method])
    return Response.json({ notes: [
      { id: crypto.randomUUID(), text, remindIn: { bundleId: 'private.bundle', name: 'Safari <img> $&' },
        preparation: { status: 'ready', kind: 'draft', text: 'Prepared <img>\n**plain text**' } },
      { id: crypto.randomUUID(), text: 'No reminder' },
    ] })
  }
  h.run('S.current = "main"; S.boot = {localTools:true, config:{screen:{enabled:true}}}')
  h.context.confirm = () => false
  await h.run('showNotes()')
  assert.deepEqual(reads, [])
  h.context.confirm = () => true
  await h.run('showNotes()')
  assert.match(list.body.innerHTML, /&lt;img/)
  assert.match(list.body.innerHTML, /Next time in <bdi>Safari &lt;img&gt; \$&amp;<\/bdi>/)
  assert.match(list.body.innerHTML, /<details class="fold note-prepared"><summary[^>]*>Draft from Echo<\/summary>/)
  assert.ok(list.body.innerHTML.includes('Prepared &lt;img&gt;\n**plain text**'))
  assert.equal((list.body.innerHTML.match(/data-action="stop-note-reminder"/g) ?? []).length, 1)
  assert.doesNotMatch(list.body.innerHTML, /<img|private\.bundle/)
  h.get('#input').value = 'Existing draft'
  const button = { dataset: { action: 'use-note' }, closest: () => ({ querySelector: selector => {
    assert.equal(selector, '.note-body', 'the app name and prepared result are outside the draft text')
    return { textContent: text }
  } }) }
  h.context.event = { target: { closest: () => button } }
  await h.run('handleAction(event)')
  assert.equal(dialog.open, false)
  assert.equal(h.storage.get('echo.draft.main'), 'Existing draft\n' + text)
  assert.equal(h.get('#input').focused, true)
  assert.deepEqual(reads, [['/api/notes', 'GET']])
})

function reminderFixture(language = 'en') {
  const h = harness(language)
  const dialog = h.get('#localNotes')
  dialog.open = true
  h.run('S.boot = {localTools:true, config:{}}')
  const reminder = element(), useNote = element(), button = element()
  button.dataset = { action: 'stop-note-reminder', id: crypto.randomUUID() }
  button.isConnected = true
  const article = {
    querySelector: s => s === '[data-action="use-note"]' ? useNote : null,
  }
  button.closest = selector => selector === '.note-reminder' ? reminder : article
  h.document.activeElement = button
  h.context.event = { target: { closest: () => button } }
  return { h, dialog, button, article, reminder, useNote, click: () => h.run('handleAction(event)') }
}

test('prepared notes show localized labels and copy only the plain result, never a chat draft', async () => {
  for (const language of ['en', 'zh-CN']) {
    const { h, button, click } = reminderFixture(language)
    const text = 'Only this text\n<script>literal</script>'
    const render = (status, kind) => {
      h.context.note = { id: 'a', preparation: { status, kind, text } }
      return h.run('notePreparationHtml(note)')
    }
    assert.match(render('ready', 'checklist'), language === 'en' ? /Checklist from Echo/ : /Echo 准备的清单/)
    assert.match(render('ready', 'question'), language === 'en' ? /Question from Echo/ : /Echo 准备的问题/)
    assert.match(render('ready', 'draft'), /data-action="copy-note-preparation"/)
    assert.match(render('preparing'), /data-action="refresh-note-preparation"/)
    assert.match(render('failed'), language === 'en' ? /couldn’t prepare/ : /未能/)
    for (const status of ['preparing', 'failed', 'unknown']) assert.doesNotMatch(render(status), /Only this text|copy-note-preparation/)
    const status = element()
    button.dataset.action = 'copy-note-preparation'
    button.closest = () => ({ querySelector: s => s === '.note-prepared-text' ? { textContent: text } : status })
    let copied
    h.context.navigator = { clipboard: { writeText: async value => { copied = value } } }
    await click()
    assert.equal(copied, text)
    assert.match(status.textContent, language === 'en' ? /Copied/ : /已复制/)
    h.context.navigator.clipboard.writeText = async () => { throw new Error('denied') }
    await click()
    assert.match(status.textContent, language === 'en' ? /Select the text/ : /选中文字/)
    assert.equal(h.storage.size, 0)
  }
})

function pendingNoteFixture() {
  const fixture = reminderFixture()
  const { h, button, article, reminder, useNote } = fixture
  const row = element(), refresh = element(), status = element()
  refresh.isConnected = true
  refresh.dataset = { action: 'refresh-note-preparation', id: button.dataset.id }
  refresh.closest = selector => selector === 'article' ? article : row
  row.querySelector = () => status
  article.querySelector = selector => selector === '[data-action="refresh-note-preparation"]' ? refresh
    : selector === '.note-reminder' ? reminder : useNote
  h.get('#noteText').value = 'Keep my unsaved note'
  h.context.refreshEvent = { target: { closest: () => refresh } }
  return { ...fixture, row, status, refresh, read: () => h.run('handleAction(refreshEvent)') }
}

test('refreshing a pending note retries a single read and ignores late results after closing', async () => {
  const { h, dialog, refresh, read, row, status } = pendingNoteFixture()
  const calls = []
  h.context.fetch = async (path, request) => {
    calls.push([path, request.method])
    if (calls.length === 1) return Response.json({}, { status: 503 })
    return Response.json({ note: { id: refresh.dataset.id, preparation: { status: 'ready', text: 'New result' } } })
  }
  await Promise.all([read(), read()])
  assert.match(status.textContent, /Couldn’t load/)
  assert.equal(refresh.disabled, false)
  await read()
  const expected = ['/api/notes/' + refresh.dataset.id, 'GET']
  assert.deepEqual(calls, [expected, expected])
  assert.match(row.outerHTML, /New result/)
  assert.equal(h.get('#noteText').value, 'Keep my unsaved note')
  row.outerHTML = 'Other note'
  const late = read()
  dialog.open = false
  await late
  assert.equal(row.outerHTML, 'Other note')
})

test('stopping pending work wins over a stale refresh and keeps any result completed before cancellation', async () => {
  for (const ready of [true, false]) {
    const { h, button, click, read, reminder, row } = pendingNoteFixture()
    const path = '/api/notes/' + button.dataset.id
    let finish
    const calls = []
    h.context.fetch = (url, request) => {
      calls.push([url, request.method])
      if (calls.length === 1) return new Promise(resolve => { finish = resolve })
      if (request.method === 'DELETE') return Response.json({ ok: true })
      return Response.json({ note: { id: button.dataset.id, preparation: ready ? { status: 'ready', text: 'Just ready' } : undefined } })
    }
    const stale = read()
    await click()
    finish(Response.json({ note: { id: button.dataset.id, preparation: { status: 'preparing' } } }))
    await stale
    assert.deepEqual(calls, [[path, 'GET'], [path + '/reminder', 'DELETE'], [path, 'GET']])
    assert.ok(reminder.removed)
    if (ready) assert.match(row.outerHTML, /Just ready/)
    else assert.equal(row.outerHTML, '')
    assert.equal(h.get('#noteText').value, 'Keep my unsaved note')
  }
})

test('stopping a local app reminder is retryable, preserves the note and returns keyboard focus to its draft action', async () => {
  for (const language of ['en', 'zh-CN']) {
    const { h, button, reminder, useNote, click } = reminderFixture(language)
    const ui = h.run('noteReminderHtml({id:"test",remindIn:{name:"Safari"}})')
    assert.match(ui, language === 'en' ? /Stop reminder/ : /取消提醒/)
    assert.match(ui, /aria-describedby="note-reminder-test"/)
    h.get('#noteText').value = 'Keep this unsaved note'
    const calls = []
    h.context.fetch = async (path, request) => {
      calls.push([path, request.method, request.body])
      if (calls.length === 1) return Response.json({ error: 'failed' }, { status: 503 })
      return Response.json({ ok: true })
    }
    await click()
    assert.equal(button.disabled, false)
    assert.ok(button.focused && !reminder.removed)
    assert.match(h.get('#noteStatus').textContent, language === 'en' ? /Couldn’t stop/ : /无法取消/)
    await Promise.all([click(), click()])
    const expected = ['/api/notes/' + button.dataset.id + '/reminder', 'DELETE', undefined]
    assert.deepEqual(calls, [expected, expected])
    assert.ok(reminder.removed && useNote.focused)
    assert.match(h.get('#noteStatus').textContent, language === 'en' ? /still saved/ : /仍保留/)
    assert.equal(h.get('#noteText').value, 'Keep this unsaved note')
    assert.equal(h.storage.size, 0)
  }
})

test('a late reminder response cannot change a closed or replaced notes dialog', async () => {
  for (const reopen of [true, false]) {
    const { h, button, dialog, reminder, useNote, click } = reminderFixture()
    let finish
    h.context.fetch = () => new Promise(resolve => { finish = resolve })
    h.run('S.boot.localTools = false')
    await click()
    assert.equal(finish, undefined)
    h.run('S.boot.localTools = true')
    const pending = click()
    dialog.open = reopen
    button.isConnected = !reopen
    h.get('#noteStatus').textContent = 'New status'
    finish(Response.json({ ok: reopen }))
    await pending
    assert.equal(h.get('#noteStatus').textContent, 'New status')
    assert.ok(!useNote.focused && !reminder.removed)
  }
})

test('saving drafts preserves text and a separate attachment snapshot per conversation', () => {
  const h = harness()
  h.run(`S.current = "first";
    S.att = [{ name: "first.png", dataUrl: "data:image/png;base64,first", bytes: 5 }]`)
  h.get('#input').value = 'Unsent first draft'
  h.run('saveDraft()')
  assert.equal(h.storage.get('echo.draft.first'), 'Unsent first draft')
  assert.equal(h.run('S.attachmentDrafts.get("first")[0].name'), 'first.png')
  h.run('S.att.pop()')
  assert.equal(h.run('S.attachmentDrafts.get("first").length'), 1, 'Editing attachments must not mutate an already saved snapshot')
  h.run('S.current = null')
  h.get('#input').value = 'No conversation yet'
  h.run('saveDraft()')
  assert.equal(h.storage.has('echo.draft.null'), false)
})

test('switching conversations preserves and restores their own text and image drafts', async () => {
  const h = harness()
  h.run(`api = async (path) => ({ id: path.split("/").at(-1), messages: [] });
    renderConvs = () => {};
    renderThread = () => {};
    renderPolishBox = () => {};
    S.boot = { config: { upstreamConfigured: true, defaultModel: "test-model", media: {} } };
    S.current = "first";
    S.conv = { id: "first" };
    S.att = [{ name: "first.png", dataUrl: "data:image/png;base64,first", bytes: 5 }];
    S.attachmentDrafts.set("second", [{ name: "second.png", dataUrl: "data:image/png;base64,second", bytes: 6 }])`)
  h.get('#input').value = 'First conversation draft'
  h.storage.set('echo.draft.second', 'Second conversation draft')
  await h.run('selectConv("second")')
  assert.equal(h.get('#input').value, 'Second conversation draft')
  assert.equal(h.run('S.att[0].name'), 'second.png')
  assert.equal(h.storage.get('echo.draft.first'), 'First conversation draft')
  assert.equal(h.run('S.attachmentDrafts.get("first")[0].name'), 'first.png')

  h.get('#input').value = 'Updated second draft'
  h.run('S.att.splice(0)')
  await h.run('selectConv("first")')
  assert.equal(h.get('#input').value, 'First conversation draft')
  assert.equal(h.run('S.att[0].name'), 'first.png')
  assert.equal(h.storage.get('echo.draft.second'), 'Updated second draft')
  await h.run('selectConv("second")')
  assert.equal(h.get('#input').value, 'Updated second draft')
  assert.equal(h.run('S.att.length'), 0, 'Removed attachments must not reappear')
})

test('failed conversation loading leaves the active draft and attachments intact', async () => {
  const h = harness()
  h.run(`api = async () => { throw new Error("Could not load conversation") };
    S.boot = { config: { upstreamConfigured: true, media: {} } };
    S.current = "first";
    S.conv = { id: "first" };
    S.att = [{ name: "first.png", dataUrl: "data:image/png;base64,first", bytes: 5 }]`)
  h.get('#input').value = 'Do not lose this draft'
  await assert.rejects(h.run('selectConv("unavailable")'), /Could not load conversation/)
  assert.equal(h.run('S.current'), 'first')
  assert.equal(h.get('#input').value, 'Do not lose this draft')
  assert.equal(h.run('S.att[0].name'), 'first.png')
  assert.equal(h.run('S.selecting'), null)
})

test('new output follows the bottom only when the reader has chosen to follow', () => {
  const h = harness()
  const thread = h.get('#thread')
  thread.scrollHeight = 1200
  thread.clientHeight = 400
  thread.scrollTop = 600
  h.run('S.followOutput = false; scrollBottom()')
  assert.equal(thread.scrollTop, 600, 'Streaming must not move a reader away from earlier messages')
  h.run('S.followOutput = true; scrollBottom()')
  assert.equal(thread.scrollTop, 1200, 'Following continues as output grows')
  thread.scrollTop = 100
  h.run('S.followOutput = false; scrollBottom(true)')
  assert.equal(thread.scrollTop, 1200, 'Jumping to the latest output explicitly scrolls')
  assert.equal(h.run('S.followOutput'), true, 'Jumping to latest resumes following')
})

test('scroll position controls following and the jump-to-latest affordance', () => {
  const h = harness()
  const thread = h.get('#thread')
  thread.scrollHeight = 1000
  thread.clientHeight = 200
  for (const [scrollTop, follows] of [[721, true], [720, false], [0, false], [800, true]]) {
    thread.scrollTop = scrollTop
    h.run('updateScrollState()')
    assert.equal(h.run('S.followOutput'), follows, `Scroll distance ${800 - scrollTop}`)
    assert.equal(h.get('#jumpLatest').hidden, follows, `Jump control at scroll distance ${800 - scrollTop}`)
  }
  thread.scrollHeight = 200
  thread.scrollTop = 0
  h.run('updateScrollState()')
  assert.equal(h.run('S.followOutput'), true)
  assert.equal(h.get('#jumpLatest').hidden, true, 'A short conversation needs no jump control')
})

test('desktop Enter sends while touch Enter and composition preserve typing', async () => {
  const h = harness()
  let submissions = 0
  h.get('#composer').requestSubmit = () => { submissions++ }
  for (const [coarsePointer, keys, sends] of [
    [false, {}, true],
    [false, { shiftKey: true }, false],
    [false, { isComposing: true }, false],
    [true, {}, false],
    [true, { ctrlKey: true }, true],
    [true, { metaKey: true }, true],
    [true, { isComposing: true, ctrlKey: true }, false],
  ]) {
    h.setCoarsePointer(coarsePointer)
    let prevented = false
    const before = submissions
    await h.get('#input').dispatch('keydown', { key: 'Enter', preventDefault() { prevented = true }, ...keys })
    assert.equal(submissions - before, sends ? 1 : 0, JSON.stringify({ coarsePointer, keys }))
    assert.equal(prevented, sends, 'Newline and IME keystrokes must retain their default behavior')
  }
})

test('copy uses the clipboard API and falls back without leaving hidden text behind', async () => {
  for (const mode of ['modern', 'unavailable', 'denied', 'fallback-failed']) {
    const h = harness()
    const copied = []
    const previous = element()
    h.document.activeElement = previous
    h.context.navigator = mode === 'unavailable' ? {} : {
      clipboard: { async writeText(text) {
        if (mode !== 'modern') throw new Error('Permission denied')
        copied.push(text)
      } },
    }
    h.document.execCommand = (command) => {
      assert.equal(command, 'copy')
      const area = h.document.body.children.at(-1)
      assert.equal(area.selected, true)
      copied.push(area.value)
      return mode !== 'fallback-failed'
    }
    const request = h.run('copyText("Code worth keeping")')
    if (mode === 'fallback-failed') await assert.rejects(request, /复制失败/)
    else await request
    assert.deepEqual(copied, ['Code worth keeping'])
    if (mode === 'modern') {
      assert.equal(h.document.body.children.length, 0, 'Modern clipboard needs no extra DOM')
    } else {
      assert.equal(h.document.body.children.at(-1).removed, true, 'Temporary copy field is always removed')
      assert.equal(previous.focused, true, 'Copying returns focus to the previous control')
    }
  }
})

test('drawer keyboard focus wraps and Escape returns to the composer', async () => {
  const h = harness()
  const drawer = h.get('#drawer')
  const controls = [element(), element()]
  for (const control of controls) {
    control.tabIndex = 0
    control.getClientRects = () => [{}]
  }
  drawer.querySelectorAll = () => controls
  drawer.contains = (node) => controls.includes(node)
  drawer.hidden = false
  for (const [active, shiftKey, expected] of [
    [controls[1], false, controls[0]],
    [controls[0], true, controls[1]],
    [element(), false, controls[0]],
  ]) {
    for (const control of controls) control.focused = false
    h.document.activeElement = active
    let prevented = false
    await h.document.dispatch('keydown', { key: 'Tab', shiftKey, target: active, preventDefault() { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(expected.focused, true, 'Tab keeps keyboard focus inside the drawer')
  }
  await h.document.dispatch('keydown', { key: 'Escape', target: controls[0], preventDefault() {} })
  assert.equal(drawer.hidden, true)
  assert.equal(h.get('#input').focused, true)
  assert.equal(h.get('#scrim').hidden, true)
})

test('mobile sidebar conversation rows activate with Enter and Space', async () => {
  const h = harness()
  const selected = []
  h.setDesktop(false)
  h.get('#drawer').hidden = true
  h.get('#app').dataset.sidebar = 'open'
  h.context.recordSelection = async (id) => { selected.push(id) }
  h.run('selectConv = recordSelection')
  const row = element()
  row.dataset = { action: 'select-conv', id: 'chosen-conversation' }
  row.matches = (selector) => selector === '.conv[data-action="select-conv"]'
  for (const key of ['Enter', ' ']) {
    let prevented = false
    await h.document.dispatch('keydown', { key, target: row, preventDefault() { prevented = true } })
    assert.equal(prevented, true, `${JSON.stringify(key)} activates the row instead of scrolling`)
  }
  assert.deepEqual(selected, ['chosen-conversation', 'chosen-conversation'])

  const nestedButton = element()
  nestedButton.dataset = { action: 'export-conv', id: 'chosen-conversation' }
  await h.document.dispatch('keydown', { key: 'Enter', target: nestedButton, preventDefault() {} })
  assert.equal(selected.length, 2, 'A nested action retains its own keyboard behavior')
})

test('overlay inert state targets the main region without disabling a conversation row', () => {
  const h = harness()
  h.run(`S.current = "main";
    S.convs = [{ id: "main", title: "Main", isMain: true, updatedAt: "2026-10-20T00:00:00Z" }];
    renderConvs()`)
  const rowClasses = h.get('#convList').innerHTML.match(/<li class="([^"]*)"/)?.[1].split(/\s+/) ?? []
  assert.equal(rowClasses.includes('main'), false, 'Conversation styling must not collide with the main region class')

  const row = element()
  row.inert = false
  const main = h.get('main.main')
  main.inert = false
  h.document.querySelector = (selector) => selector === '.main' ? row : h.get(selector)
  h.setDesktop(false)
  h.get('#drawer').hidden = true
  h.get('#app').dataset.sidebar = 'open'
  h.run('syncScrim()')
  assert.equal(main.inert, true, 'Opening the mobile sidebar disables the background conversation')
  assert.equal(row.inert, false, 'The main conversation row remains selectable')
  assert.equal(h.get('#sidebar').inert, false)

  h.get('#app').dataset.sidebar = 'closed'
  h.run('syncScrim()')
  assert.equal(main.inert, false, 'Closing the sidebar restores the conversation')
  assert.equal(h.get('#sidebar').inert, true)

  h.get('#drawer').hidden = false
  h.get('#app').dataset.sidebar = 'open'
  h.run('syncScrim()')
  assert.equal(main.inert, true)
  assert.equal(h.get('#sidebar').inert, true, 'A drawer disables both background regions')
  assert.equal(row.inert, false, 'Inert belongs on a region, never on a matching row')
})

test('an image that finishes processing after switching stays with its original conversation', async () => {
  const h = harness()
  let finishImage
  h.context.pendingImage = () => new Promise((resolve) => { finishImage = resolve })
  h.run(`shrinkImage = pendingImage;
    api = async (path) => ({ id: path.split("/").at(-1), messages: [] });
    renderConvs = () => {};
    renderThread = () => {};
    renderPolishBox = () => {};
    S.boot = { config: { upstreamConfigured: true, defaultModel: "test-model", media: { imageInput: true } } };
    S.current = "original";
    S.conv = { id: "original" };
    S.att = [];
    S.attachmentDrafts.set("second", [{ name: "second.png", dataUrl: "data:image/png;base64,second", bytes: 6 }])`)
  h.get('#input').value = 'Original draft'
  h.storage.set('echo.draft.second', 'Second draft')
  const processing = h.run('addFiles([{ type: "image/png", name: "original.png" }])')
  assert.equal(h.run('S.uploading'), 1)
  await h.run('selectConv("second")')
  assert.equal(h.run('S.current'), 'second')
  assert.equal(h.run('S.att[0].name'), 'second.png')

  finishImage({ name: 'original.png', dataUrl: 'data:image/png;base64,original', bytes: 8 })
  await processing
  assert.equal(h.run('S.uploading'), 0)
  assert.equal(h.get('#input').value, 'Second draft')
  assert.equal(h.run('S.att.length'), 1)
  assert.equal(h.run('S.att[0].name'), 'second.png', 'A background upload must not attach to the newly selected conversation')
  assert.equal(h.run('S.attachmentDrafts.get("original")[0].name'), 'original.png')
  await h.run('selectConv("original")')
  assert.equal(h.get('#input').value, 'Original draft')
  assert.equal(h.run('S.att[0].name'), 'original.png', 'The completed image is available when returning to its draft')
})

test('screen status distinguishes a pending request, source mode, missing permission and an expired request', () => {
  const h = harness()
  const render = (screen) => h.run(`screenBlock(${JSON.stringify({ screen, storage: { screenshots: {}, uploads: {} } })})`)
  assert.match(render({ mode: 'image', captureRequested: true }), /截图发送给模型[\s\S]*等待状态栏应用采集[\s\S]*data-action="look-now" disabled/)
  assert.match(render({ lastOk: false, permissionMissing: true }), /开启屏幕录制权限/)
  assert.match(render({ captureExpired: true }), /这次请求已过期/)
})

test('background polling preserves inline edits before and during each network request', async () => {
  for (const editStage of ['before', 'bootstrap', 'conversation', 'none']) {
    const h = harness()
    const calls = []
    let editing = editStage === 'before'
    const editor = element('Unsent inline edit')
    h.document.querySelector = (selector) => selector === '.edit-box' ? editing ? editor : null : h.get(selector)
    let finishBootstrap
    let finishConversation
    let requestedConversation
    const conversationRequested = new Promise((resolve) => { requestedConversation = resolve })
    h.context.pollApi = (path) => {
      calls.push(path)
      if (path === 'bootstrap') return new Promise((resolve) => { finishBootstrap = resolve })
      assert.equal(path, 'conversations/current')
      requestedConversation()
      return new Promise((resolve) => { finishConversation = resolve })
    }
    let renders = 0
    h.context.recordThreadRender = () => { renders++ }
    h.run(`api = pollApi;
      renderConvs = () => {};
      renderThread = recordThreadRender;
      S.current = "current";
      S.convs = [{ id: "current", messageCount: 1 }];
      S.conv = { id: "current", messages: [{ content: "Original message" }] };
      startPolling()`)
    const poll = h.tickIntervals()
    if (editStage !== 'before') {
      assert.deepEqual(calls, ['bootstrap'])
      if (editStage === 'bootstrap') editing = true
      finishBootstrap({ config: { upstreamConfigured: true }, conversations: [{ id: 'current', messageCount: 2 }] })
      if (editStage !== 'bootstrap') {
        await conversationRequested
        if (editStage === 'conversation') editing = true
        finishConversation({ id: 'current', messages: [{ content: 'Replacement from server' }] })
      }
    }
    await poll
    if (editStage === 'none') {
      assert.equal(renders, 1, 'Normal polling still refreshes conversations')
      assert.equal(h.run('S.conv.messages[0].content'), 'Replacement from server')
    } else {
      assert.equal(renders, 0, `An edit opened ${editStage} must not be replaced`)
      assert.equal(h.run('S.conv.messages[0].content'), 'Original message')
      assert.equal(h.run('S.convs[0].messageCount'), 1, 'An interrupted refresh must not consume the pending arrival')
      assert.equal(editor.value, 'Unsent inline edit')
      assert.equal(calls.length, editStage === 'before' ? 0 : editStage === 'bootstrap' ? 1 : 2)
      editing = false
      const resumedCalls = []
      h.context.resumedPollApi = async (path) => {
        resumedCalls.push(path)
        return path === 'bootstrap'
          ? { config: { upstreamConfigured: true }, conversations: [{ id: 'current', messageCount: 2 }] }
          : { id: 'current', messages: [{ content: 'Replacement after edit' }] }
      }
      h.run('api = resumedPollApi')
      await h.tickIntervals()
      assert.deepEqual(resumedCalls, ['bootstrap', 'conversations/current'], 'Polling fetches the pending message after editing ends')
      assert.equal(renders, 1)
      assert.equal(h.run('S.conv.messages[0].content'), 'Replacement after edit')
    }
  }
})

function commitmentFormHarness(values, editor = { mode: 'edit' }) {
  const h = harness()
  const form = element()
  const status = element()
  const buttons = [element(), element()]
  form.values = values
  form.reportValidity = () => true
  form.querySelector = () => status
  form.querySelectorAll = () => buttons
  h.context.FormData = class {
    constructor(node) { this.values = node.values }
    get(key) { return this.values[key] ?? null }
  }
  const calls = []
  h.context.recordGoalApi = async (path, options) => { calls.push({ path, ...JSON.parse(JSON.stringify(options)) }); return {} }
  h.context.testForm = form
  h.context.testEditor = editor
  h.run('api = recordGoalApi; toast = () => {}; renderProactivePanel = async () => {}; COMMITMENTS.editor = testEditor')
  return { ...h, form, status, buttons, calls, save: () => h.run('saveCommitmentForm(testForm)') }
}

test('adopting a user message keeps exact source IDs and leaves memory scope unchecked', async () => {
  const h = harness()
  h.document.querySelector = (selector) => selector === '#commitmentForm' ? null : h.get(selector)
  h.get('#commitmentEditor').scrollIntoView = () => {}
  h.context.adoptButton = { dataset: { action: 'adopt-message' }, closest: () => ({ dataset: { id: 'user-message-17' } }) }
  h.run(`openPanel = async () => {};
    S.current = "conversation-4";
    S.conv = {messages: [{id: "user-message-17", role: "user", content: "<report> finish the draft"}]}`)
  await h.run('handleAction({target: {closest: () => adoptButton}})')
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(COMMITMENTS.editor.source)')), { conversationId: 'conversation-4', messageId: 'user-message-17' })
  const html = h.get('#commitmentEditor').innerHTML
  assert.match(html, /&lt;report&gt;/)
  const memory = html.match(/<input[^>]+name="memory"[^>]*>/)?.[0]
  assert.ok(memory)
  assert.doesNotMatch(memory, /\bchecked\b/)
})

test('goal form rejects invalid scope and automatic trigger prerequisites before sending', async () => {
  const base = { title: 'Report', successCriteria: 'Draft reviewed', nextAction: 'Prepare outline', watch: 'manual' }
  for (const [extra, expected] of [
    [{ watch: 'deadline' }, /截止日期/],
    [{ watch: 'source_change' }, /指定网页/],
    [{ urls: 'https://one.test\nhttps://two.test\nhttps://three.test\nhttps://four.test' }, /最多.*3/],
    [{ urls: 'javascript:alert(1)' }, /网页地址/],
    [{ urls: 'https://user:password@example.test' }, /登录信息/],
    [{ title: '   ' }, /填写目标/],
  ]) {
    const h = commitmentFormHarness({ ...base, ...extra })
    await h.save()
    assert.equal(h.calls.length, 0, 'Invalid goals must not reach the server')
    assert.match(h.status.textContent, expected)
    assert.equal(h.form.values.title, extra.title ?? 'Report', 'Validation retains the draft')
    assert.ok(h.buttons.every((button) => !button.disabled), 'Validation allows corrections')
  }
})

test('confirmed goal submission sends only opted-in scope and preserves attribution', async () => {
  const h = commitmentFormHarness(
    { title: ' Report ', successCriteria: ' Reviewed ', nextAction: ' Outline ', urls: 'https://example.test/a\nhttps://example.test/a', watch: 'source_change' },
    { mode: 'edit', source: { conversationId: 'conv-1', messageId: 'message-2' }, candidateLoopId: 'loop-3' },
  )
  await h.save()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].path, 'commitments')
  assert.equal(h.calls[0].method, 'POST')
  assert.deepEqual(h.calls[0].body.scope, { memory: false, urls: ['https://example.test/a'] })
  assert.deepEqual(h.calls[0].body.source, { conversationId: 'conv-1', messageId: 'message-2' })
  assert.equal(h.calls[0].body.candidateLoopId, 'loop-3')
  assert.equal(h.calls[0].body.title, 'Report')
  assert.equal(h.calls[0].body.watch.type, 'source_change')
})

test('completing a goal requires evidence and records result feedback only after completion', async () => {
  const invalid = commitmentFormHarness({ completionEvidence: '   ' }, { mode: 'complete', id: 'goal-1', preparationId: 'result-1' })
  await invalid.save()
  assert.equal(invalid.calls.length, 0)
  assert.match(invalid.status.textContent, /完成依据/)
  const valid = commitmentFormHarness({ completionEvidence: ' Final draft reviewed and delivered ' }, { mode: 'complete', id: 'goal-1', preparationId: 'result-1' })
  await valid.save()
  assert.equal(valid.calls.length, 2)
  assert.equal(valid.calls[0].path, 'commitments/goal-1')
  assert.deepEqual(valid.calls[0].body, { status: 'done', completionEvidence: 'Final draft reviewed and delivered' })
  assert.equal(valid.calls[1].path, 'feedback')
  assert.deepEqual(valid.calls[1].body, { commitmentId: 'goal-1', preparationId: 'result-1', signal: 'completed' })
})

test('goal refresh preserves the editor and focused card, then updates after focus moves', async () => {
  const h = harness()
  const panel = h.get('#panelProactive')
  const list = h.get('#commitmentList')
  const editor = h.get('#commitmentEditor')
  editor.innerHTML = '<form>Unsaved goal with cursor here</form>'
  panel.querySelector = () => list
  const card = element()
  card.dataset = { goalId: 'goal-1', signature: 'previous' }
  card.innerHTML = 'Earlier preparation state'
  const focused = element()
  h.document.activeElement = focused
  card.contains = (node) => node === focused
  list.querySelectorAll = () => [card]
  h.get('#commitmentCandidates').contains = () => false
  h.get('#researchSettingsForm').contains = () => false
  h.get('#proactiveOverview').contains = () => false
  h.context.goalRefreshApi = async (path) => path === 'commitments'
    ? { commitments: [{ id: 'goal-1', title: 'Draft', status: 'active', preparation: { state: 'ready' } }], preparations: [] }
    : path === 'dream' ? { loops: [] } : {}
  h.run('api = goalRefreshApi; renderProactiveOverview = () => {}')
  await h.run('renderProactivePanel({poll: true})')
  assert.equal(h.get('#commitmentLoadStatus').textContent, '')
  assert.equal(h.get('#commitmentSuggestions').hidden, true)
  assert.equal(editor.innerHTML, '<form>Unsaved goal with cursor here</form>')
  assert.equal(card.innerHTML, 'Earlier preparation state', 'Polling must not replace the focused control')
  assert.equal(h.document.activeElement, focused)
  h.document.activeElement = null
  h.run('syncCommitmentCards()')
  assert.match(card.innerHTML, /已有准备结果/)
  assert.equal(editor.innerHTML, '<form>Unsaved goal with cursor here</form>')
})

test('prepared results distinguish citation checks from truth and timing from usefulness', () => {
  const h = harness()
  const html = h.run(`preparationHtml({
    id: "result-1", commitmentId: "goal-1", title: "Draft", content: "<script>unsafe</script>",
    evidence: [{id: "web1", label: "Source", source: "javascript:alert(1)", observedAt: "2026-10-20T01:00:00Z", excerpt: "<unsafe>"}],
    verification: {passed: true, checks: ["References checked"]},
    outcome: {signal: "unknown", timing: "wrong_time"}, assumptions: ["Needs confirmation"], question: "Which date?"
  })`)
  assert.match(html, /这不等于事实已经证实/)
  assert.match(html, /效果未知/)
  assert.doesNotMatch(html, /已反馈：unknown/)
  assert.match(html, /data-signal="wrong_time"[^>]*aria-pressed="true"/)
  assert.match(html, /data-signal="good_time"[^>]*aria-pressed="false"/)
  assert.match(h.run('preparationHtml({ id: "delivered", delivery: { deliveredAt: "2026-11-24T12:00:00Z" }, outcome: { signal: "completed", timing: "good_time" } })'), /data-signal="good_time"[^>]*aria-pressed="true"/)
  assert.match(html, /Needs confirmation/)
  assert.match(html, /Which date\?/)
  assert.doesNotMatch(html, /<script>|href="javascript:/)
  assert.match(html, /&lt;unsafe&gt;/)
})

test('an open drawer closes the sidebar when resizing from desktop to mobile', () => {
  const h = harness()
  h.get('#app').dataset.sidebar = 'open'
  h.get('#drawer').hidden = false
  h.run('syncScrim()')
  assert.equal(h.get('#app').dataset.sidebar, 'open', 'Desktop may retain its sidebar layout')
  h.setDesktop(false)
  h.run('syncScrim()')
  assert.equal(h.get('#app').dataset.sidebar, 'closed', 'The mobile sidebar must not cover the drawer')
  assert.equal(h.get('#sidebar').inert, true)
  assert.equal(h.get('#scrim').hidden, false)
})

test('paused and finished goals do not claim preparation is pending or untouched', () => {
  const h = harness()
  for (const status of ['paused', 'done', 'cancelled']) {
    h.context.goalState = status
    const html = h.run(`commitmentHtml({
      id: "goal-1", title: "Report", status: goalState, revision: 2,
      preparation: {state: "idle"}, watch: {type: "deadline"}, deadline: "2099-12-31",
      completionEvidence: "Reviewed and sent"
    }, [{
      id: "prep-1", commitmentId: "goal-1", revision: 1,
      delivery: {status: "pending", expiresAt: "2099-12-31T00:00:00Z"},
      outcome: {signal: "completed"}, verification: {passed: true}
    }])`)
    assert.doesNotMatch(html, /尚未准备|等待合适时机|临近截止时准备/)
    assert.match(html, /当前不自动跟进/)
    if (status !== 'paused') {
      assert.doesNotMatch(html, /data-action="goal-prepare"|目标状态或内容已变化/)
      assert.match(html, /不再准备/)
    } else assert.match(html, /已暂停准备和提醒/)
    assert.match(html, /data-signal="completed"[^>]*aria-pressed="true"/)
  }
})

test('expired, disabled, and reviewed results never promise a later reminder', () => {
  const h = harness()
  const offline = h.run('preparationHtml({ id: "prep-1", researchStopped: true, delivery: { status: "pending", expiresAt: "2099-01-01T00:00:00Z" } })')
  assert.doesNotMatch(offline, /等待合适时机|提醒有效至/)
  for (const [delivery, enabled, expected] of [
    [{ status: 'pending', expiresAt: '2000-01-01T00:00:00Z' }, true, /提醒已过期，不会再推送/],
    [{ status: 'pending', expiresAt: '2099-01-01T00:00:00Z' }, false, /主动提醒已关闭/],
    [{ status: 'reviewed', expiresAt: '2099-01-01T00:00:00Z' }, true, /你已评阅这份结果，不再另行提醒/],
  ]) {
    h.context.resultDelivery = delivery
    h.context.remindersEnabled = enabled
    const html = h.run('preparationHtml({ id: "prep-1", commitmentId: "goal-1", goalStatus: "active", delivery: resultDelivery, proactiveEnabled: remindersEnabled })')
    assert.match(html, expected)
    assert.doesNotMatch(html, /等待合适时机|提醒有效至/)
  }
})

test('Mark reviewed is an explicit action for the current pending result and keeps the question open', async () => {
  for (const [language, label] of [['en', 'Mark reviewed'], ['zh-CN', '标为已读']]) {
    const h = harness(language)
    const calls = []
    h.context.sendReview = async (path, options) => { calls.push({ path, ...JSON.parse(JSON.stringify(options)) }); return { reviewed: true } }
    h.context.reviewButton = { dataset: { action: 'preparation-feedback', signal: 'reviewed', id: 'goal-1', preparationId: 'prep-1' } }
    h.run(`api = sendReview; renderProactivePanel = async () => {}; toast = () => {};
      COMMITMENTS.items = [{ id: 'goal-1', status: 'active', revision: 2, preparation: { state: 'ready', artifactId: 'prep-1' } }];
      COMMITMENTS.preparations = [{ id: 'prep-1', commitmentId: 'goal-1', revision: 2, question: 'Who is it for?',
        delivery: { status: 'pending', expiresAt: '2099-01-01' } }];
      S.brief = { items: [{ kind: 'drafts', count: 2, drafts: [{id: 'prep-1', title: 'One'}, {id: 'prep-2', title: 'Two'}] }] }`)
    const view = () => h.run('commitmentHtml(COMMITMENTS.items[0], COMMITMENTS.preparations)')
    assert.ok(view().includes('>' + label + '</button>'))
    assert.equal(calls.length, 0)
    const summary = element(), detail = element(), card = element()
    detail.dataset.preparationId = 'prep-1'
    detail.querySelector = () => summary
    card.dataset.goalId = 'goal-1'
    card.querySelectorAll = (selector) => selector === 'details[data-preparation-id]' ? [detail] : []
    h.get('#commitmentList').querySelectorAll = () => [card]
    h.run("S.panel = 'proactive'")
    await h.run('handleAction({ target: { closest: () => reviewButton } })')
    assert.equal(summary.focused, true)
    assert.deepEqual(calls, [{ path: 'feedback', method: 'POST', body: { commitmentId: 'goal-1', preparationId: 'prep-1', signal: 'reviewed' } }])
    assert.equal(h.run('S.brief.items[0].count'), 1)
    assert.equal(h.run('S.brief.items[0].drafts[0].id'), 'prep-2')
    for (const change of [{ revision: 1 }, { delivery: { status: 'pending', expiresAt: '2000-01-01' } },
      { delivery: { status: 'delivered' } }, { delivery: { status: 'reviewed' } }]) {
      h.context.change = change
      assert.doesNotMatch(h.run('preparationHtml({...COMMITMENTS.preparations[0], ...change}, COMMITMENTS.items[0])'), /data-signal="reviewed"/)
    }
    h.run("COMMITMENTS.preparations[0].delivery.status = 'reviewed'")
    assert.match(view(), /data-answer-preparation="prep-1"/)
  }
})

test('crediting an already completed goal preserves completion evidence without a second status change', async () => {
  const h = harness()
  const calls = []
  h.context.recordResultFeedback = async (path, options) => { calls.push({ path, ...JSON.parse(JSON.stringify(options)) }); return {} }
  h.context.completedButton = { dataset: { action: 'preparation-feedback', signal: 'completed', id: 'goal-1', preparationId: 'prep-1' } }
  h.run(`api = recordResultFeedback; renderProactivePanel = async () => {}; toast = () => {};
    showCommitmentEditor = () => { throw new Error("Must not request completion again") };
    COMMITMENTS.items = [{id: "goal-1", status: "done", completionEvidence: "Original verified delivery"}]`)
  await h.run('handleAction({target: {closest: () => completedButton}})')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, 'feedback')
  assert.equal(calls[0].body.signal, 'completed')
  assert.equal(h.run('COMMITMENTS.items[0].completionEvidence'), 'Original verified delivery')
})

test('goal evidence displays readable criteria instead of raw identifiers and JSON', () => {
  const h = harness()
  const html = h.run(`evidenceHtml({
    id: "goal1", source: "commitment:goal_opaque_123",
    excerpt: JSON.stringify({title: "Weekly <report>", successCriteria: "Ready for review", nextAction: "Outline findings", deadline: "2026-10-30"})
  })`)
  assert.match(html, /已确认目标/)
  assert.match(html, /\[goal1\]/)
  assert.match(html, /完成标准/)
  assert.match(html, /Ready for review/)
  assert.match(html, /Weekly &lt;report&gt;/)
  assert.doesNotMatch(html, /commitment:goal_opaque_123|"successCriteria"|"nextAction"/)
})

test('disabled goal actions regain their matching result or pause control after refresh', async () => {
  for (const action of ['preparation-feedback', 'goal-status']) {
    const h = harness()
    const before = element()
    before.dataset = action === 'preparation-feedback'
      ? { action, id: 'goal-1', preparationId: 'older-result', signal: 'accepted' }
      : { action, id: 'goal-1', status: 'paused' }
    let disabled = false
    Object.defineProperty(before, 'disabled', {
      get: () => disabled,
      set(value) { disabled = value; if (value) h.document.activeElement = h.document.body },
    })
    const other = element()
    other.dataset = { action: 'preparation-feedback', id: 'goal-1', preparationId: 'newer-result', signal: 'accepted' }
    const after = element()
    after.dataset = action === 'preparation-feedback'
      ? { ...before.dataset }
      : { action, id: 'goal-1', status: 'active' }
    after.focus = () => { h.document.activeElement = after }
    const card = element()
    card.dataset.goalId = 'goal-1'
    card.querySelectorAll = () => [other, after]
    h.get('#commitmentList').querySelectorAll = () => [card]
    h.get('#drawer').hidden = false
    h.document.activeElement = before
    h.context.goalActionButton = before
    h.run('S.panel = "proactive"; api = async () => ({}); renderProactivePanel = async () => {}; toast = () => {}')
    await h.run('handleAction({target: {closest: () => goalActionButton}})')
    assert.equal(h.document.activeElement, after, 'Restore the same artifact signal, or the replacement resume button')
    assert.equal(other.focused, undefined, 'Do not jump to the newest result with the same signal')
  }
})

test('goal action completion does not steal focus from a control chosen during the request', async () => {
  const h = harness()
  const editorInput = { isConnected: true }
  const button = element()
  button.dataset = { action: 'goal-status', id: 'goal-1', status: 'paused' }
  const replacement = element()
  replacement.dataset = { action: 'goal-status', id: 'goal-1', status: 'active' }
  const card = element()
  card.dataset.goalId = 'goal-1'
  card.querySelectorAll = () => [replacement]
  h.get('#commitmentList').querySelectorAll = () => [card]
  h.get('#drawer').hidden = false
  h.context.goalActionButton = button
  h.context.moveFocusDuringRequest = async () => { h.document.activeElement = editorInput; return {} }
  h.run('S.panel = "proactive"; api = moveFocusDuringRequest; renderProactivePanel = async () => {}; toast = () => {}')
  await h.run('handleAction({target: {closest: () => goalActionButton}})')
  assert.equal(h.document.activeElement, editorInput)
  assert.equal(replacement.focused, undefined)
})

let failures = 0
for (const { name, run } of tests) {
  try {
    await run()
    console.log(`✓ ${name}`)
  } catch (error) {
    failures++
    console.error(`✗ ${name}\n  ${error.stack ?? error}`)
  }
}
console.log(`${tests.length - failures}/${tests.length} frontend regression checks passed`)
process.exitCode = failures ? 1 : 0
