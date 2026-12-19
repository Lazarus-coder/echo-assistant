import { runtimeText } from './lib/runtime-language.mjs'
import { APP_LANGUAGES, normalizeLanguage, languageText } from './lib/language.mjs'
import { localizeWebAsset } from './public/ui-locale.mjs'
import { spawn } from 'node:child_process'
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { readProfile } from './lib/profile.mjs'
import { bindAddress, describeListener } from './lib/listener.mjs'
import { promises as fs } from 'node:fs'
import { loadConfig, saveConfig, upstreamCreds, deepMerge, checkLegacyProfile, ATTENTION_STYLES, P, DATA, ROOT } from './lib/config.mjs'
import { loadEnvFile } from './lib/env.mjs'
import { modelRequestOptions, thinkingOptions } from './lib/upstream.mjs'
import { log } from './lib/log.mjs'
import { readJSON, writeJSON, nowIso, clip, assertId, newId } from './lib/util.mjs'
import {
  listConversations,
  hasDefaultTitle,
  conversationTitle,
  getConversation,
  createConversation,
  deleteConversation,
  patchConversation,
  appendMessage,
  mutateConversation,
  exportMarkdown,
  truncateFrom,
  mutateState,
  MAIN_ID,
  readState,
} from './lib/store.mjs'
import { runTurn } from './lib/chat.mjs'
import { maybeDigest, updateDigest, estimateTokens } from './lib/context.mjs'
import { buildGraph, graphStats, queryGraph, entitySummary } from './lib/graph.mjs'
import { McpHub } from './lib/mcp.mjs'
import {
  ensureCore,
  loadCore,
  saveCore,
  listObservations,
  recalledFactsForReply,
  memoryStats,
  extractMemory,
  retrieve,
  deleteObservation,
  appendObservation,
  forgetScan,
  forgetById,
  setProtected,
  recallForgetting,
  readForgettingLog,
  strengthOf,
  logForgetting,
} from './lib/memory.mjs'
import { runDream, dreamStatus, dreamRunning, updateLoop } from './lib/dream.mjs'
import { returnBrief } from './lib/brief.mjs'
import { inQuietHours } from './lib/attention.mjs'
import { proactiveTick, proactiveStatus, proactivePreview } from './lib/proactive.mjs'
import { applyFeedback, agencyStats, messageWithFeedback, optionalReminderTopic, setTopicMute } from './lib/agency.mjs'
import { listCommitments, createCommitment, updateCommitment, requestPreparation, answerPreparation, prepareDueCommitments, cancelCommitmentWork } from './lib/commitments.mjs'
import { discoverNeeds, cancelDiscovery, researchStatus, validateResearchSettings } from './lib/discovery.mjs'
import { cancelAndDrainResearch } from './lib/research.mjs'
import { saveResearchDocument, listResearchDocuments, getResearchDocument, clearResearchDocuments } from './lib/research-sources.mjs'
import { validateHarnessConfig, listRuns, getRun, decideApproval, artifactFile, recoverRuns, cancelHarnessRuns, clearRuns } from './lib/harness.mjs'
import { getRelationships, saveRelationshipProfile, createRelationshipPerson, updateRelationshipPerson, deleteRelationshipPerson } from './lib/relationships.mjs'
import { webSearch, searchWithFallback, engineStatus } from './lib/search.mjs'
import { nativeSearch } from './lib/native.mjs'
import { generateImage, saveImage, parseDataUrl } from './lib/media.mjs'
import {
  ingestScreenEvent,
  screenStatus,
  setScreenConfig,
  requestCapture,
  markCaptureHandled,
  digestScreenSession,
  pruneScreenData,
  workingContext,
} from './lib/screen.mjs'
import { pruneStorage, storageStats, sweepTempCaptures, ensureStorageDirs, privateCaptureSpool } from './lib/storage.mjs'
import { record, metricsSummary } from './lib/metrics.mjs'
import { polishText, MODES } from './lib/polish.mjs'
import { prepareNote, noteDestination, cancelNotePreparation, cancelNotePreparations, failInterruptedNotes } from './lib/note-preparation.mjs'
import { aheadSettings, aheadReady, cancelAhead, dismissAhead, prepareAhead, readAheadItem, setAhead } from './lib/ahead.mjs'
import { ingestFrame, companionStatus, pendingBubbles, setCompanion, openBubble, dismissBubble, expireBubble } from './lib/companion.mjs'
import {
  UPSTREAM_PRESETS,
  modelCredentials,
  SEARCH_PROVIDERS,
  searchBindingEnv,
  MEMORY_PROFILES,
  DEFAULT_SEARCH_ORDER,
  searchProviderCatalog,
  memoryProfileValues,
} from './lib/providers.mjs'

// 版本号只有一个来源：package.json（自测里有一条断言禁止两边漂移）
const VERSION = await (async () => {
  try {
    const raw = await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')
    return JSON.parse(raw).version || '0.0.0-dev'
  } catch {
    return '0.0.0-dev'
  }
})()
const COOKIE = 'echo_s'
const MAX_BODY = 1.5 * 1024 * 1024

/* ---------------------------------- auth ----------------------------------- */

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex')
  return { salt, hash }
}

function verifyPassword(password, { salt, hash }) {
  try {
    const candidate = crypto.scryptSync(String(password ?? ''), salt, 64)
    return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'))
  } catch {
    return false
  }
}

// Serialize the read and write together so a concurrent login cannot undo revocation.
let authWrites = Promise.resolve()
function mutateAuth(update) {
  const work = authWrites.then(async () => {
    const auth = await readProfile(P.auth, {})
    if (update(auth) === false) return false
    await writeJSON(P.auth, auth, { mode: 0o600 })
    authState.passwordSet = Boolean(auth.password)
    return true
  })
  authWrites = work.catch(() => {})
  return work
}

function setFirstPassword(password, res) {
  return mutateAuth(auth => {
    if (auth.password) throw Object.assign(new Error('password_exists'), { status: 409 })
    auth.password = hashPassword(password)
    auth.setAt = nowIso()
    auth.sessions = {}
    createSession(auth, res)
  })
}

function sessionId(req) {
  const cookie = parseCookies(req.headers.cookie ?? '')[COOKIE]
  return cookie && crypto.createHash('sha256').update(cookie).digest('hex')
}

async function authed(req, auth) {
  if (isLocalToolsRequest(req) && req.headers['x-echo-local'] && req.headers['x-echo-local'] === await ensureLocalToken()) return true
  const id = sessionId(req)
  return id && Date.parse(auth.sessions?.[id]?.expiresAt) > Date.now()
}

async function ensureLocalToken() {
  const file = path.join(DATA, 'local.token')
  try {
    const token = (await fs.readFile(file, 'utf8')).trim()
    if (token) return token
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const secret = crypto.randomBytes(24).toString('hex')
  await fs.mkdir(DATA, { recursive: true, mode: 0o700 })
  await fs.writeFile(file, secret, { mode: 0o600 })
  return secret
}

function isLoopback(req) {
  const ip = req.socket?.remoteAddress ?? ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function isLocalToolsRequest(req, checkOrigin = true) {
  if (!isLoopback(req)) return false
  try {
    const target = new URL(`http://${req.headers.host}`)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) return false
    return !checkOrigin || !req.headers.origin || new URL(req.headers.origin).origin === target.origin
  } catch {
    return false
  }
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function parseCookies(str) {
  const out = {}
  for (const part of String(str).split(';')) {
    const i = part.indexOf('=')
    // 邻居应用写进浏览器的 cookie 可能带畸形编码，解码失败要保留原值而不是抛 URIError（issue #1）
    if (i > 0) out[part.slice(0, i).trim()] = safeDecode(part.slice(i + 1).trim())
  }
  return out
}

function createSession(auth, res) {
  const secret = crypto.randomBytes(24).toString('hex')
  auth.sessions ??= {}
  for (const [k, v] of Object.entries(auth.sessions)) if (!(Date.parse(v?.expiresAt) > Date.now())) delete auth.sessions[k]
  auth.sessions[crypto.createHash('sha256').update(secret).digest('hex')] = { createdAt: nowIso(), expiresAt: new Date(Date.now() + 90 * 864e5).toISOString() }
  res.setHeader('set-cookie', `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${90 * 86400}`)
}

const loginAttempts = new Map()
function rateLimited(ip) {
  const rec = loginAttempts.get(ip)
  if (!rec) return false
  if (Date.now() - rec.first > 5 * 60000) {
    loginAttempts.delete(ip)
    return false
  }
  return rec.count >= 10
}

/* -------------------------------- helpers ---------------------------------- */

const apiErrorMessages = {
  'lan_requires_password': ['请先切换为仅本机访问并重启 Echo，再关闭口令验证。', 'Switch to local access and restart Echo before turning off password protection.'],
  'invalid_setting': ['请检查设置内容。', 'Check your settings and try again.'],
  'invalid_language': ['请选择英语或简体中文', 'Choose English or Simplified Chinese.'],
  'unknown_run_route': ['运行记录地址无效', 'Unknown run route'],
  'not found': ['未找到这项内容', 'Item not found'],
  'bad path': ['路径无效', 'Invalid path'],
  'unknown_relationship_route': ['人物资料地址无效', 'Unknown relationship route'],
  'invalid_note': ['请检查随手记编号和内容，正文需为 1 至 4000 个字符。', 'Check the note ID and use 1 to 4,000 characters of text.'],
  'invalid_note_reminder': ['请重新选择提醒所用的 Mac 应用。', 'Choose a Mac app for the reminder again.'],
  'notes_full': ['已有 100 条随手记，请删除一条后再保存。', 'You have 100 notes. Delete one to save another.'],
  'local_tools_only': ['请在这台 Mac 的浏览器中操作', 'Open Echo in a browser on this Mac'],
  'privacy_reset_running': ['正在清除个人资料，请稍后重试', 'A privacy reset is in progress. Try again shortly.'],
  'unknown route': ['未知的请求地址', 'Unknown route'],
  'loopback_only': ['请在本机操作', 'Use a browser on this Mac'],
  'bad_current': ['当前口令不正确', 'The current password is incorrect'],
  'weak': ['口令至少需要 6 个字符', 'Use a password with at least 6 characters'],
  'invalid request URL': ['请求网址无效', 'Invalid request URL'],
  'method not allowed': ['此请求方法不可用', 'Method not allowed'],
  'invalid id': ['标识无效', 'Invalid identifier'],
}

function send(res, status, body, headers = {}) {
  if (status >= 400 && !body?.message && Object.hasOwn(apiErrorMessages, body?.error)) {
    body = { ...body, message: languageText(...apiErrorMessages[body.error]) }
  }
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(payload)
}

// The stored snapshots let the disclosure check for changed facts. Chat clients need only their IDs.
function publicRecall(recalled) {
  if (!Array.isArray(recalled)) return []
  return recalled.filter((fact) => typeof fact?.id === 'string').map(({ id }) => ({ id }))
}

function publicChatMessage(message) {
  if (!message) return message
  const { reasoningReplay, ...visible } = message
  return Object.hasOwn(visible, 'recalled') ? { ...visible, recalled: publicRecall(visible.recalled) } : visible
}

async function publicConversation(conv) {
  const messages = conv.messages ?? []
  const agency = messages.some((m) => m?.proactive || m?.companion) ? (await readState()).agency : null
  return { ...conv, title: conversationTitle(conv), messages: messages.map((m) => {
    const message = publicChatMessage(messageWithFeedback(m, conv.id, agency?.outcomes))
    const key = optionalReminderTopic(m)?.topicKey
    return key ? { ...message, topicMuted: Boolean(agency?.mutedTopics?.[key]) } : message
  }) }
}

function publicChatEvent(event) {
  if (event.type === 'meta') {
    const { system, memory, ...meta } = event
    return { ...meta, memory: publicRecall(memory) }
  }
  if (event.type === 'done') return { ...event, message: publicChatMessage(event.message) }
  if (event.type === 'error' && event.assistant) return { ...event, assistant: publicChatMessage(event.assistant) }
  return event
}

async function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(Object.assign(new Error(runtimeText('server.bodyTooLarge')), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        const body = JSON.parse(raw)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return reject(Object.assign(new Error(runtimeText('server.invalidBody')), { status: 400 }))
        }
        resolve(body)
      } catch {
        reject(Object.assign(new Error(runtimeText('server.invalidJson')), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

function sseWrite(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
}

async function serveStatic(req, res, url) {
  const map = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/app.js': 'app.js',
    '/style.css': 'style.css',
    '/manifest.webmanifest': 'manifest.webmanifest',
    '/logo.svg': 'logo.svg',
    '/mini.html': 'mini.html',
    '/mini.js': 'mini.js',
  }
  const file = Object.hasOwn(map, url.pathname) && map[url.pathname]
  if (!file) return send(res, 404, 'not found')
  const full = path.join(PUBLIC_DIR, file)
  try {
    const stat = await fs.stat(full)
    const language = normalizeLanguage(url.searchParams.get('lang'), (await loadConfig()).language)
    const localized = file.endsWith('.html') || file.endsWith('.js') || file.endsWith('.webmanifest')
    let body = await fs.readFile(full)
    if (localized) {
      let source = localizeWebAsset(file, body.toString('utf8'), language)
      if (file.endsWith('.html')) {
        for (const asset of ['app.js', 'mini.js', 'manifest.webmanifest', 'style.css', 'logo.svg']) {
          const st = await fs.stat(path.join(PUBLIC_DIR, asset))
          source = source.replaceAll(`"/${asset}"`, `"/${asset}?v=${Math.round(st.mtimeMs)}&amp;lang=${language}"`)
        }
      }
      body = Buffer.from(source)
    }
    const headers = {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': file.endsWith('.html') ? 'no-store' : 'no-cache',
      ...(localized ? { 'content-language': language } : {}),
    }
    const etag = localized ? '"' + crypto.createHash('sha256').update(body).digest('base64url') + '"' : `W/"${stat.mtimeMs}-${stat.size}"`
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...headers, etag })
      return res.end()
    }
    send(res, 200, body, { ...headers, etag })
  } catch (err) {
    send(res, 500, `static error: ${err.message}`)
  }
}

const PUBLIC_DIR = path.join(ROOT, 'public')

/* --------------------------------- runtime --------------------------------- */

const inflight = new Map()
const busyConversations = () => new Set(inflight.keys())
let mcp = new McpHub({})
let cfg = await loadConfig()
const launchEnvNames = new Set(Object.keys(process.env))
let bootedAt = Date.now()
let authState = { passwordSet: false }

async function refreshConfig() {
  cfg = await loadConfig()
  return cfg
}

async function connectMcp() {
  try {
    await mcp.close()
  } catch {}
  mcp = new McpHub(cfg.mcpServers ?? {})
  if (Object.keys(cfg.mcpServers ?? {}).length) await mcp.connectAll()
  return mcp.status()
}

async function generateTitle(conversationId, userText, assistantText) {
  try {
    const { apiKey, baseUrl, configured } = upstreamCreds()
    if (!configured) return
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      ...modelRequestOptions(baseUrl, apiKey),
      body: JSON.stringify({
        model: cfg.upstream.utilityModel || cfg.upstream.defaultModel,
        messages: [
          { role: 'system', content: runtimeText('server.titlePrompt') },
          { role: 'user', content: runtimeText('server.titleInput', clip(userText, 600), clip(assistantText, 400)) },
        ],
        max_tokens: 40,
        temperature: 0.2,
        ...thinkingOptions(baseUrl),
      }),
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) return
    const data = await res.json()
    const title = String(data.choices?.[0]?.message?.content ?? '').trim().replace(/^["'「《]+|["'」》]+$/g, '').slice(0, 30)
    if (title) await mutateConversation(conversationId, conv => {
      if (hasDefaultTitle(conv)) { conv.title = title; conv.defaultTitle = false }
    })
  } catch (err) {
    log.debug(runtimeText('server.titleFailed'), err.message)
  }
}

async function maybeExtractMemory(conv, assistant) {
  try {
    const user = [...conv.messages].reverse().find((m) => m.role === 'user')
    if (!user || user.proactive) return
    const out = await extractMemory({ userText: user.content, assistantText: assistant.content, cfg, source: conv.id })
    return out
  } catch (err) {
    log.warn(runtimeText('server.extractionFailed'), err.message)
  }
}

/* ------------------------------ 引导与提供方 ------------------------------ */

function onboardingState() {
  const creds = upstreamCreds()
  const usable = creds.configured && Boolean(cfg.upstream?.defaultModel?.trim())
  return {
    needed: !usable,
    completed: cfg.onboarding?.completed === true,
    usable,
    hasKey: Boolean(creds.apiKey),
    hasBaseUrl: Boolean(creds.baseUrl),
    apiKeyEnv: creds.apiKeyEnv,
    baseUrlEnv: creds.baseUrlEnv,
    baseUrl: creds.baseUrl,
    modelCount: (cfg.upstream.models ?? []).length,
    searchOrder: cfg.search?.order ?? DEFAULT_SEARCH_ORDER,
    profile: cfg.memory?.profile ?? 'standard',
  }
}

/** 合并写入 data/echo.env（只动指定键，其它行原样保留），并立即生效。 */
/** 档位 → 具体配置：memoryProfileValues 给的是跨段补丁，必须在顶层合并。 */
function applyProfilePatch(patch, profileId) {
  const values = profileId ? memoryProfileValues(profileId) : null
  if (!values) return patch
  const { profile, ...rest } = values
  return deepMerge(deepMerge(patch, { memory: { profile } }), rest)
}

let envWrites = Promise.resolve()
function writeEnvValues(values) {
  const work = envWrites.then(() => persistEnvValues(values))
  envWrites = work.catch(() => {})
  return work
}

async function persistEnvValues(values) {
  const file = P.env
  const applied = new Map()
  for (const [k, v] of Object.entries(values ?? {})) {
    if (v === undefined || v === null) continue
    // 键名不合法或值里带换行的条目直接拒收：写进文件会注入出别的环境变量
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /[\r\n]/.test(String(v))) {
      log.warn(runtimeText('server.skippedEnvEntry', clip(k, 40)))
      continue
    }
    applied.set(k, String(v))
  }
  if (!applied.size) return []
  let raw = ''
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const lines = raw ? raw.replace(/\n$/, '').split('\n').filter((line) => {
    const key = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line.trim())?.[1]
    return !applied.has(key)
  }) : []
  for (const [key, value] of applied) if (value) lines.push(`${key}=${value}`)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    await fs.writeFile(temp, lines.length ? lines.join('\n') + '\n' : '', { mode: 0o600, flag: 'wx' })
    await fs.rename(temp, file)
    for (const [key, value] of applied) {
      if (value) process.env[key] = value
      else delete process.env[key]
    }
  } finally {
    await fs.rm(temp, { force: true })
  }
  return [...applied.keys()]
}

function wizardConnection(body) {
  const current = upstreamCreds()
  const baseUrl = String(body.baseUrl || current.baseUrl).trim().replace(/\/+$/, '')
  const apiKey = String(body.apiKey ?? '').trim()
  const changed = baseUrl !== current.baseUrl
  const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }) }
  if (baseUrl) {
    if (!URL.canParse(baseUrl) || !/^https?:\/\//.test(baseUrl) || /[\r\n]/.test(baseUrl)) fail(runtimeText('server.invalidEndpoint'))
    const parsed = new URL(baseUrl)
    if (parsed.username || parsed.password || parsed.search || parsed.hash) fail(runtimeText('server.endpointContainsCredentials'))
  }
  if (apiKey && !baseUrl) fail(runtimeText('server.missingKeyEndpoint'))
  if (/[\r\n]/.test(apiKey)) fail(runtimeText('server.multilineKey'))
  const target = modelCredentials(baseUrl, apiKey || (changed ? '' : current.apiKey))
  if (target.keyless && apiKey) fail(runtimeText('server.localModelNoKey'))
  if (changed && !target.configured) fail(runtimeText('server.replacementKeyRequired'))
  if (changed && launchEnvNames.has(current.baseUrlEnv)) fail(runtimeText('server.restartForEnvChange', current.baseUrlEnv))
  if (apiKey && launchEnvNames.has(current.apiKeyEnv) && apiKey !== process.env[current.apiKeyEnv]) fail(runtimeText('server.restartForEnvChange', current.apiKeyEnv))
  return { ...current, ...target, changed }
}

// Credential names come from the installed profile. A settings request may change their values.
function providerSettings(patch, supplied = {}) {
  const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }) }
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) fail(runtimeText('server.invalidProviderEnv'))
  const env = { ...supplied }
  const current = upstreamCreds(cfg)
  const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!object(patch) || ('upstream' in patch && !object(patch.upstream)) || ('search' in patch && !object(patch.search))) fail(runtimeText('server.invalidProviderSettings'))
  if (patch.search && 'providers' in patch.search && !object(patch.search.providers)) fail(runtimeText('server.invalidSearchSettings'))
  const up = patch.upstream ?? {}
  if ('apiKey' in up) fail(runtimeText('server.modelKeyLocation'))
  for (const field of ['defaultModel', 'utilityModel', 'defaultImageModel']) {
    if (field in up && typeof up[field] !== 'string') fail(runtimeText('server.invalidModelId'))
  }
  for (const field of ['models', 'imageModels']) {
    if (field in up && (!Array.isArray(up[field]) || up[field].some((m) => typeof (m?.id ?? m) !== 'string' || !(m?.id ?? m).trim()))) fail(runtimeText('server.missingModelId'))
  }
  const providers = searchProviderCatalog(cfg)
  const names = new Set(['OPENAI_API_KEY', 'OPENAI_BASE_URL', current.apiKeyEnv, current.baseUrlEnv,
    ...Object.values(SEARCH_PROVIDERS).map((p) => p.envVar), ...providers.map((p) => p.envVar)].filter(Boolean))
  for (const [name, value] of Object.entries(env)) {
    if (!names.has(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(runtimeText('server.unknownProviderEnv'))
    if (typeof value !== 'string' || /[\r\n]/.test(value)) fail(runtimeText('server.multilineProviderEnv'))
    if (launchEnvNames.has(name) && value !== process.env[name]) fail(runtimeText('server.restartForEnvChange', name))
  }
  for (const name of ['apiKeyEnv', 'baseUrlEnv']) {
    if (name in up && up[name] !== current[name]) fail(runtimeText('server.configureEnvLocally'))
  }
  if ('baseUrl' in up || current.baseUrlEnv in env) {
    const clean = (v) => typeof v === 'string' ? v.trim().replace(/\/+$/, '') : fail(runtimeText('server.invalidEndpointType'))
    const configBase = 'baseUrl' in up ? clean(up.baseUrl) : undefined
    const envBase = current.baseUrlEnv in env ? clean(env[current.baseUrlEnv]) : undefined
    if (envBase && configBase && envBase !== configBase) fail(runtimeText('server.endpointMismatch'))
    const baseUrl = envBase || configBase || ''
    if (baseUrl) wizardConnection({ baseUrl, apiKey: env[current.apiKeyEnv] })
    else if (env[current.apiKeyEnv]) fail(runtimeText('server.missingKeyEndpoint'))
    else if (launchEnvNames.has(current.baseUrlEnv) && current.baseUrl) fail(runtimeText('server.restartForEnvChange', current.baseUrlEnv))
    if (!launchEnvNames.has(current.baseUrlEnv)) env[current.baseUrlEnv] = baseUrl
    if (baseUrl && baseUrl !== current.baseUrl) {
      patch.upstream = { models: [], defaultModel: '', utilityModel: '', imageModels: [], defaultImageModel: '', fallback: [], ...up, baseUrl, providerChangedAt: nowIso() }
      patch.screen = { visionModel: '', ...patch.screen }
      patch.companion = { model: '', ...patch.companion }
    } else patch.upstream = { ...up, baseUrl }
  } else if (current.keyless && env[current.apiKeyEnv]) fail(runtimeText('server.localModelNoKey'))
  for (const provider of providers) {
    const next = patch.search?.providers?.[provider.id]
    if (next === undefined) continue
    if (!object(next)) fail(runtimeText('server.invalidSearchProviderSettings'))
    delete next.credentialRevision
    if ('envVar' in next && next.envVar !== provider.envVar) fail(runtimeText('server.configureSearchEnvLocally'))
    if ('apiKey' in next) fail(runtimeText('server.searchKeyLocation'))
    if (!Object.hasOwn(next, 'endpoint') || (next.endpoint || SEARCH_PROVIDERS[provider.id].endpoint) === provider.endpoint) continue
    if (provider.needsKey && !env[provider.envVar]) fail(runtimeText('server.replacementSearchKeyRequired', provider.label))
    if (provider.id === 'custom' && Object.keys(cfg.search.providers.custom?.headers ?? {}).length) {
      // Deep-merge must not carry unmentioned authenticated headers to another server.
      if (next.headers && Object.keys(cfg.search.providers.custom.headers).some((name) => !Object.hasOwn(next.headers, name))) fail(runtimeText('server.replacementHeadersRequired'))
      next.headers ??= null
    }
  }
  for (const provider of providers) {
    const previous = cfg.search.providers[provider.id] ?? {}
    const change = patch.search?.providers?.[provider.id] ?? {}
    const headers = [...Object.values(previous.headers ?? {}), ...Object.values(change.headers ?? {})]
    if (!provider.needsKey && !(provider.id === 'custom' && headers.length)) continue
    const variables = headers.filter((v) => typeof v === 'string' && v.startsWith('env:')).map((v) => v.slice(4))
    if (provider.needsKey) variables.push(provider.envVar)
    const moved = 'endpoint' in change && (change.endpoint || SEARCH_PROVIDERS[provider.id].endpoint) !== provider.endpoint
    if (!moved && !('headers' in change) && !variables.some((name) => Object.hasOwn(env, name))) continue
    // Publish a matching ID in both files. A partial save or stale search cannot mix versions.
    const revision = crypto.randomUUID()
    patch.search ??= {}
    patch.search.providers ??= {}
    patch.search.providers[provider.id] = { ...change, credentialRevision: revision }
    env[searchBindingEnv(provider.id)] = revision
  }
  return env
}

/** BYOK 引导页第二步用：拿 key 去问端点有哪些模型。 */
async function discoverModels({ baseUrl, apiKey, configured }) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '')
  if (!/^https?:\/\//.test(base)) throw new Error(runtimeText('server.fullUrlRequired'))
  if (!configured) throw new Error(runtimeText('server.missingApiKey'))
  const res = await fetch(`${base}/models`, {
    ...modelRequestOptions(base, apiKey),
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) {
    await res.body?.cancel()
    const hint = [401, 403].includes(res.status) ? runtimeText('server.checkModelListPermission') : runtimeText('server.checkEndpointOrModel')
    throw new Error(runtimeText('server.modelListHttpError', res.status, hint))
  }
  let data
  try {
    data = await res.json()
  } catch {
    throw new Error(runtimeText('server.invalidProviderJson'))
  }
  const rows = data?.data ?? data?.models
  if (!Array.isArray(rows)) throw new Error(runtimeText('server.emptyModelList'))
  const models = [...new Set(rows.map((m) => typeof m === 'string' ? m : m?.id).filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
  return { baseUrl: base, count: models.length, models: models.slice(0, 400) }
}

async function permissionsReport(req) {
  const listener = describeListener(server.address())
  const { configured } = upstreamCreds()
  const has = (cmd, args = ['--version']) =>
    new Promise((resolve) => {
      const p = spawn(cmd, args, { stdio: 'ignore' })
      p.on('error', () => resolve(false))
      p.on('exit', (code) => resolve(code === 0))
    })
  const [swiftc, screencapture] = await Promise.all([
    has('/usr/bin/xcrun', ['--find', 'swiftc']),
    fs
      .access('/usr/sbin/screencapture')
      .then(() => true)
      .catch(() => false),
  ])
  return {
    node: process.version,
    platform: process.platform,
    port: listener.port,
    bind: listener.bind === 'all' ? runtimeText('server.lanBinding') : runtimeText('server.localBinding'),
    lanAddresses: listener.lanAddresses, lanUrl: listener.lanUrl,
    authRequired: cfg.requirePassword === true,
    canSetInitialPassword: !authState.passwordSet && isLocalToolsRequest(req),
    configured,
    runningUnderLaunchd: process.ppid === 1 || Boolean(process.env.XPC_SERVICE_NAME),
    dataDir: DATA,
    tools: { swiftc, screencapture },
    notes: {
      screen: runtimeText('server.screenPermissionGuide'),
      swifts: swiftc ? runtimeText('server.compilerAvailable') : runtimeText('server.compilerMissing'),
      notifications: runtimeText('server.notificationGuide'),
      persist: runtimeText('server.startupGuide'),
      store: runtimeText('server.storageGuide'),
    },
  }
}

/** 屏幕录制权限探测：真抓一张（会触发系统弹窗），据此判断是否授权。 */
async function screenPermissionProbe() {
  const file = path.join(await privateCaptureSpool(), `.perm-probe-${crypto.randomUUID()}.jpg`)
  try {
    const ok = await new Promise((resolve) => {
      const p = spawn('/usr/sbin/screencapture', ['-x', '-t', 'jpg', file], { stdio: 'ignore' })
      p.on('error', () => resolve(false))
      p.on('exit', (code) => resolve(code === 0))
    })
    const size = await fs.stat(file).then((s) => s.size).catch(() => 0)
    return {
      granted: ok && size > 2000,
      bytes: size,
      hint: ok && size > 2000 ? runtimeText('server.permissionGranted') : runtimeText('server.screenPermissionMissing'),
    }
  } finally {
    await fs.rm(file, { force: true }).catch(() => {})
  }
}

/* ---------------------------------- routes --------------------------------- */

function noteId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw Object.assign(new Error('invalid_note'), { status: 400 })
  }
  return value.toLowerCase()
}

function validNoteReminder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false
  const { bundleId, name } = value
  return typeof bundleId === 'string' && bundleId.length <= 255 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(bundleId) &&
    bundleId.split('.').every((part) => /[a-z0-9]/i.test(part)) &&
    typeof name === 'string' && name.length > 0 && name.length <= 120 && name === name.trim() &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name) && /[^\s\p{Cf}]/u.test(name)
}

// A POST body or authentication check can finish after a full reset has already returned.
let resetGeneration = 0
// Invalidate the menu bar's app list through its existing summary poll, including after a restart.
let reminderRevision = bootedAt
function checkResetGeneration(started) {
  if (wiping || started !== resetGeneration) throw Object.assign(new Error('privacy_reset_running'), { status: 409 })
}

const hostChanges = new Set([
  'password', 'auth', 'onboarding/test', 'onboarding/complete', 'screen', 'screen/capture', 'screen/digest',
  'companion', 'companion/frame', 'companion/pause', 'permissions/screen-test', 'storage/prune', 'memory/wipe', 'mcp/reload',
])

async function api(req, res, url) {
  const startedGeneration = resetGeneration
  const seg = url.pathname.split('/').filter(Boolean) // ['api', ...]
  const method = req.method
  cfg = await loadConfig()
  const p = seg.slice(1).join('/')
  const lan = server.address()?.address === '0.0.0.0'
  const local = isLocalToolsRequest(req)
  const health = method === 'GET' && p === 'health'
  if (!health && !lan && !isLocalToolsRequest(req, false)) return send(res, 403, { error: 'local_tools_only' })
  if (method !== 'GET' && req.headers['x-echo-request'] !== 'echo' && !(p === 'login' && !req.headers.origin)) {
    return send(res, 403, { error: 'csrf', message: runtimeText('server.missingCsrfHeader') })
  }
  if (method !== 'GET' && !local && hostChanges.has(p)) return send(res, 403, { error: 'local_tools_only' })
  // Changing config on disk must never leave a running LAN listener open.
  if (!health && (cfg.requirePassword === true || lan)) {
    const auth = await readProfile(P.auth, {})
    if (!auth.password) {
      if (method === 'POST' && p === 'password') return setupPassword(req, res)
      return send(res, 401, { error: 'no_password', message: runtimeText('server.setPasswordFirst') })
    }
    if (!await authed(req, auth)) {
      if (method === 'POST' && p === 'login') return doLogin(req, res)
      return send(res, 401, { error: 'unauthorized', message: runtimeText('server.signInRequired') })
    }
  }

  if (method === 'GET' && p === 'health') {
    const { address, port } = server.address()
    return send(res, 200, { ok: true, version: VERSION, uptime: Math.round((Date.now() - bootedAt) / 1000),
      ...(isLoopback(req) ? { listener: { address, port } } : {}) })
  }

  if (method === 'POST' && p === 'login') return doLogin(req, res)
  if (method === 'POST' && p === 'logout') {
    const id = sessionId(req)
    if (id) await mutateAuth(auth => { delete auth.sessions?.[id] })
    res.setHeader('set-cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`)
    return send(res, 200, { ok: true })
  }
  if (method === 'POST' && p === 'password') return changePassword(req, res, lan)
  if (method === 'PATCH' && p === 'auth') {
    const body = await readBody(req)
    if (typeof body.required !== 'boolean') return send(res, 400, { error: 'invalid_setting' })
    if (lan && !body.required) return send(res, 409, { error: 'lan_requires_password' })
    cfg = await saveConfig({ requirePassword: body.required })
    log.warn(runtimeText('server.accessControl', cfg.requirePassword ? runtimeText('server.passwordEnabled') : runtimeText('server.passwordDisabled')))
    return send(res, 200, { required: cfg.requirePassword, passwordSet: authState.passwordSet })
  }

  if (method === 'GET' && p === 'bootstrap') {
    const conversations = await listConversations()
    return send(res, 200, {
      version: VERSION,
      config: publicConfig(cfg, req),
      localTools: isLocalToolsRequest(req),
      ...(isLocalToolsRequest(req) ? { aheadReady: aheadReady(cfg, await readState()) } : {}),
      conversations,
      main: conversations.find((c) => c.id === MAIN_ID) ?? null,
      memory: await memoryStats(),
      followUps: (await listCommitments()).commitments.filter((c) => c.status === 'active').length,
      dream: await dreamStatus(),
      proactive: await proactiveStatus({ busyConversations }),
      mcp: mcp.status(),
      upstream: upstreamReady(),
    })
  }

  if (method === 'GET' && p === 'brief') {
    return send(res, 200, await returnBrief({ since: url.searchParams.get('since') ?? undefined }))
  }

  if (method === 'GET' && p === 'summary') {
    const state = await readState()
    const main = await getConversation(MAIN_ID)
    const stats = await memoryStats()
    const [storage, screen] = await Promise.all([storageStats(), screenStatus({ includeEvents: 4 })])
    return send(res, 200, {
      ok: true,
      listener: describeListener(server.address()),
      ...(req.headers['x-echo-local'] && isLocalToolsRequest(req) ? { reminderRevision } : {}),
      ...(isLocalToolsRequest(req) ? { aheadReady: aheadReady(cfg, state) } : {}),
      version: VERSION,
      language: cfg.language,
      busy: inflight.size,
      unread: main?.unread ?? 0,
      proactiveLastAt: state?.proactive?.lastAt ?? null,
      proactiveToday: state?.proactive?.daily?.count ?? 0,
      dreamLastAt: state?.dream?.at ?? null,
      loops: (state?.dream?.loops ?? []).length,
      nudges: (state?.dream?.nudges ?? []).length,
      memory: stats,
      forgetting: stats.forgetting,
      storage: { screenshotsMB: storage.screenshots.mb, uploadsMB: storage.uploads.mb, screenBudgetMB: storage.screenshots.budgetMB, uploadsBudgetMB: storage.uploads.budgetMB },
      screen: {
        enabled: screen.enabled,
        mode: screen.mode,
        intervalMinutes: screen.intervalMinutes,
        idleSkipSeconds: cfg.screen?.idleSkipSeconds ?? 180,
        lastAt: screen.lastAt,
        captureRequested: screen.captureRequested,
        captureReason: screen.captureReason,
        activity: screen.events[0]?.activity ?? null,
        app: screen.events[0]?.app ?? null,
      },
      enabled: { proactive: cfg.proactive.enabled, dream: cfg.dream.enabled, search: cfg.search.enabled, memory: cfg.memory.enabled, screen: cfg.screen?.enabled, companion: cfg.companion?.enabled },
      companion: {
        enabled: cfg.companion?.enabled === true,
        paused: Boolean(state?.companion?.pausedUntil && Date.parse(state.companion.pausedUntil) > Date.now()),
        intervalSeconds: cfg.companion?.intervalSeconds ?? 20,
        pending: (await pendingBubbles({ busyConversations: () => new Set(inflight.keys()) })).length,
      },
      mainTitle: conversationTitle(main ?? { id: MAIN_ID }),
      lastPreview: clip(String(main?.messages?.at(-1)?.content ?? ''), 80),
    })
  }

  if (method === 'PATCH' && p === 'settings') {
    const body = await readBody(req)
    let patch = body.config ?? {}
    if (!local && !(Object.keys(body).length === 1 && Object.keys(patch).length === 1 && Object.hasOwn(patch, 'language'))) {
      return send(res, 403, { error: 'local_tools_only' })
    }
    if (typeof patch !== 'object' || Array.isArray(patch) || Object.hasOwn(patch, 'requirePassword')) {
      return send(res, 400, { error: 'invalid_setting' })
    }
    if (patch && typeof patch === 'object' && 'language' in patch && !APP_LANGUAGES.includes(patch.language)) {
      return send(res, 400, { error: 'invalid_language' })
    }
    const env = providerSettings(patch, body.env)
    if (Object.hasOwn(patch, 'attention')) {
      const a = patch.attention
      if (!a || typeof a !== 'object' || Array.isArray(a)) return send(res, 400, { error: runtimeText('server.invalidReminderSettings') })
      if (Object.hasOwn(a, 'style') && !ATTENTION_STYLES.includes(a.style)) {
        return send(res, 400, { error: runtimeText('server.invalidReminderStyle') })
      }
    }
    if ((patch.harness !== undefined || patch.mcpServers !== undefined || body.restartMcp) && !isLocalToolsRequest(req)) {
      return send(res, 403, { error: 'local_tools_only', message: runtimeText('server.localWorkspaceOnly') })
    }
    if (patch.harness !== undefined) patch.harness = await validateHarnessConfig(patch.harness, cfg.harness)
    if (patch.proactive?.research !== undefined) {
      if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only', message: runtimeText('server.localResearchOnly') })
      patch.proactive.research = validateResearchSettings(patch.proactive.research, cfg.proactive?.research)
    }
    // 记忆档位是预设：选档就把具体旋钮一次性写实，避免"档位与数值打架"
    if (patch.memory?.profile) patch = applyProfilePatch(patch, patch.memory.profile)
    const written = await writeEnvValues(env)
    cfg = await saveConfig(patch)
    if (patch.upstream || written.length || patch.memory || patch.screen || patch.proactive) cancelAhead()
    if (patch.proactive?.research) {
      if (!cfg.proactive.research.enabled || !cfg.proactive.research.discoverChats) await cancelDiscovery(runtimeText('server.researchPermissionChanged'))
      if (!cfg.proactive.research.enabled) {
        cancelCommitmentWork(runtimeText('server.researchDisabled'), { researchOnly: true })
        await cancelAndDrainResearch(runtimeText('server.researchDisabled'))
      }
      else kickPreparation()
    }
    if (patch.harness !== undefined || patch.mcpServers !== undefined) cancelHarnessRuns(runtimeText('server.toolPermissionsChanged'))
    if (written.length) log.info(runtimeText('server.providerEnvSaved', written.join(',')))
    if (patch.mcpServers !== undefined || body.restartMcp) await connectMcp()
    return send(res, 200, { config: publicConfig(cfg, req), mcp: mcp.status() })
  }
  if (method === 'GET' && p === 'settings') return send(res, 200, { config: publicConfig(cfg, req), mcp: mcp.status() })

  if (method === 'GET' && p === 'harness') {
    return send(res, 200, {
      config: isLocalToolsRequest(req) ? cfg.harness : { ...cfg.harness, workspaceRoot: '' },
      local: isLocalToolsRequest(req),
    })
  }
  if (method === 'PATCH' && p === 'harness') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only', message: runtimeText('server.openLocalWorkspace') })
    const body = await readBody(req)
    const harness = await validateHarnessConfig(body.config ?? body, cfg.harness)
    if (JSON.stringify(harness) !== JSON.stringify(cfg.harness)) cancelHarnessRuns(runtimeText('server.workspacePermissionsChanged'))
    cfg = await saveConfig({ harness })
    return send(res, 200, { config: cfg.harness, local: true })
  }
  if (seg[1] === 'runs') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only', message: runtimeText('server.localRunsOnly') })
    if (method === 'GET' && !seg[2]) return send(res, 200, { runs: await listRuns({ conversationId: url.searchParams.get('conversationId') || undefined }) })
    if (seg[2]) {
      const runId = assertId(seg[2])
      if (method === 'GET' && !seg[3]) return send(res, 200, { run: await getRun(runId) })
      if (method === 'POST' && seg[3] === 'approvals' && seg[4] && !seg[5]) {
        const body = await readBody(req)
        return send(res, 200, await decideApproval(runId, seg[4], body.decision))
      }
      if (method === 'GET' && seg[3] === 'artifacts' && seg[4] && seg[5] && !seg[6]) {
        const artifact = await artifactFile(runId, seg[4], safeDecode(seg[5]))
        const buffer = await fs.readFile(artifact.file)
        return send(res, 200, buffer, {
          'content-type': artifact.mime,
          'content-disposition': `attachment; filename="${artifact.name}"`,
          'cache-control': 'no-store',
        })
      }
    }
    return send(res, 404, { error: 'unknown_run_route' })
  }

  if (method === 'POST' && p === 'conversations') {
    const body = await readBody(req)
    const conv = await createConversation({ title: body.title, model: body.model, system: body.system })
    return send(res, 200, await publicConversation(conv))
  }
  if (method === 'GET' && p === 'conversations') return send(res, 200, { conversations: await listConversations() })

  if (seg[1] === 'conversations' && seg[2]) {
    const id = assertId(seg[2])
    const action = seg[3]
    if (method === 'GET' && action === 'messages' && seg.length === 6 && seg[5] === 'recalled-facts') {
      const messageId = assertId(seg[4])
      const conv = await getConversation(id)
      const reply = conv?.messages?.find((message) => message.id === messageId && message.role === 'assistant')
      if (!reply) return send(res, 404, { error: runtimeText('server.replyNotFound') })
      return send(res, 200, await recalledFactsForReply(reply.recalled))
    }
    if (method === 'GET' && !action) {
      const conv = await getConversation(id)
      if (!conv) return send(res, 404, { error: 'not found' })
      return send(res, 200, await publicConversation(conv))
    }
    if (method === 'PATCH' && !action) {
      const body = await readBody(req)
      if ('workspaceMode' in body) {
        if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only', message: runtimeText('server.localWorkspaceMode') })
        if (inflight.has(id)) return send(res, 409, { error: 'busy', message: runtimeText('server.waitForRun') })
      }
      const conv = await patchConversation(id, body)
      return send(res, conv ? 200 : 404, conv ? await publicConversation(conv) : { error: 'not found' })
    }
    if (method === 'DELETE' && !action) {
      if (id === MAIN_ID) return send(res, 400, { error: runtimeText('server.cannotDeleteMain') })
      await deleteConversation(id)
      return send(res, 200, { ok: true })
    }
    if (method === 'POST' && action === 'truncate') {
      const body = await readBody(req)
      const conv = await truncateFrom(id, String(body.messageId ?? ''))
      if (!conv) return send(res, 404, { error: 'not found' })
      return send(res, 200, { messageCount: conv.messages.length })
    }
    if (method === 'GET' && action === 'export') {
      const conv = await getConversation(id)
      if (!conv) return send(res, 404, { error: 'not found' })
      const md = exportMarkdown(conv)
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="echo-${id}.md"`,
      })
      return res.end(md)
    }
  }

  if (method === 'GET' && seg[1] === 'uploads' && seg[2]) {
    const file = path.basename(seg[2])
    const full = path.join(P.uploads, file)
    if (!full.startsWith(P.uploads)) return send(res, 400, { error: 'bad path' })
    try {
      const body = await fs.readFile(full)
      const ext = path.extname(file).slice(1).toLowerCase()
      const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext] ?? 'application/octet-stream'
      return send(res, 200, body, { 'content-type': mime, 'cache-control': 'private, max-age=31536000, immutable' })
    } catch {
      return send(res, 404, { error: 'not found' })
    }
  }

  if (method === 'POST' && p === 'images') {
    const body = await readBody(req)
    const result = await generateImage({
      prompt: body.prompt,
      model: body.model ?? cfg.upstream.defaultImageModel,
      conversationId: body.conversationId,
    })
    if (body.conversationId) {
      const conversationId = assertId(String(body.conversationId))
      const msg = {
        id: newId('m'),
        role: 'assistant',
        content: runtimeText('server.imageReady', result.prompt),
        images: [{ url: result.path, prompt: result.prompt, model: result.model }],
        model: result.model,
        createdAt: nowIso(),
        usage: result.usage ?? null,
      }
      if (await appendMessage(conversationId, msg)) result.message = msg
    }
    return send(res, 200, result)
  }

  /* ------------------------------ 屏幕感知 ------------------------------ */
  if (method === 'POST' && p === 'screen') {
    const body = await readBody(req)
    if (body.fromCapture === true && body.captureFailed === true) {
      const issue = body.captureIssue === 'screen_permission_required' ? body.captureIssue : 'capture_failed'
      await markCaptureHandled({ ok: false, error: issue })
      return send(res, 200, { skipped: issue })
    }
    const result = await ingestScreenEvent({
      text: body.text,
      imageDataUrl: body.image,
      app: body.app,
      title: body.title,
      ts: body.ts,
      hidIdleSeconds: body.hidIdleSeconds,
    })
    if (body.fromCapture) await markCaptureHandled({ ok: !result.error, error: result.error })
    return send(res, 200, result)
  }
  if (method === 'GET' && p === 'screen') {
    const [status, storage] = [await screenStatus(), await storageStats()]
    return send(res, 200, { screen: status, storage })
  }
  if (method === 'PATCH' && p === 'screen') {
    const body = await readBody(req)
    const screen = await setScreenConfig(body.screen ?? body)
    cancelAhead()
    return send(res, 200, { screen, status: await screenStatus() })
  }
  if (method === 'POST' && p === 'screen/capture') {
    const body = await readBody(req)
    const result = await requestCapture(body.reason ?? 'manual')
    return send(res, 200, { ok: result.requested, ...result })
  }
  if (method === 'POST' && p === 'screen/digest') {
    const r = await digestScreenSession({ force: true })
    return send(res, 200, r)
  }

  /* -------------------------------- 存储 ------------------------------- */
  if (method === 'GET' && p === 'storage') return send(res, 200, await storageStats())
  if (method === 'POST' && p === 'storage/prune') {
    const report = await pruneStorage({ force: true })
    const swept = await sweepTempCaptures()
    return send(res, 200, { report, swept, stats: await storageStats() })
  }

  if (seg[1] === 'ahead') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
    if (backgroundSuspended) return send(res, 409, { error: 'privacy_reset_running' })
    if (method === 'GET' && p === 'ahead') {
      const state = await readState()
      if (url.searchParams.get('settings') === '1') return send(res, 200, aheadSettings(cfg, state))
      const item = await readAheadItem(state)
      const settings = aheadSettings(cfg, state.ahead?.item && !item ? await readState() : state)
      checkResetGeneration(startedGeneration)
      return send(res, 200, { ...settings, item })
    }
    if (method === 'PUT' && p === 'ahead') {
      const body = await readBody(req)
      checkResetGeneration(startedGeneration)
      if (typeof body?.enabled !== 'boolean') return send(res, 400, { error: 'invalid_setting' })
      if (!await setAhead(cfg, body.enabled, body.destinationKey)) return send(res, 409, { error: 'destination_changed' })
      if (body.enabled) kickAhead()
      return send(res, 200, { enabled: body.enabled })
    }
    if (method === 'DELETE' && seg.length === 3) {
      await dismissAhead(seg[2])
      return send(res, 200, { ok: true })
    }
    return send(res, 404, { error: 'unknown route' })
  }

  if (seg[1] === 'notes') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
    if (url.pathname.includes('//')) return send(res, 404, { error: 'unknown route' })
    if (method === 'GET' && seg.length <= 3) {
      const { notes = [], attention } = await readState()
      if (p === 'notes/reminders') {
        // The Mac matches app activations locally. Polling never sends it note text or requests a capture.
        const reminders = notes.filter((note) => validNoteReminder(note.remindIn)).map(({ id, remindIn }) => ({ id, remindIn }))
        const screen = cfg.screen?.enabled && reminders.length ? await workingContext() : null
        const now = Date.now()
        const canPrompt = !inflight.size && !inQuietHours(now, cfg.proactive?.quietHours) &&
          !(Date.parse(attention?.pausedUntil) > now) &&
          !(screen?.freshness === 'fresh' && ['meeting', 'deep'].includes(screen.focus))
        checkResetGeneration(startedGeneration)
        return send(res, 200, { reminders, canPrompt })
      }
      checkResetGeneration(startedGeneration)
      if (p === 'notes') return send(res, 200, { notes })
      const id = noteId(seg[2])
      const note = notes.find((item) => item.id === id)
      return note ? send(res, 200, { note }) : send(res, 404, { error: 'not found' })
    }
    if (method === 'POST' && p === 'notes') {
      const limit = 32 * 1024 // Includes room for 4,000 JSON-escaped UTF-16 code units.
      if (Number(req.headers['content-length']) > limit) return send(res, 413, { error: 'invalid_note' })
      const body = await readBody(req, limit)
      const id = noteId(body.id)
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text || text.length > 4000) return send(res, 400, { error: 'invalid_note' })
      const { remindIn, prepare = false } = body
      if (typeof prepare !== 'boolean' || (prepare && !remindIn) || (remindIn !== undefined && !validNoteReminder(remindIn))) {
        return send(res, 400, { error: 'invalid_note_reminder' })
      }
      const destination = prepare ? noteDestination(await loadConfig()) : null
      let note, created = false
      await mutateState((state) => {
        checkResetGeneration(startedGeneration)
        const notes = state.notes ??= []
        note = notes.find((n) => n.id === id)
        if (note) {
          if (note.text !== text || note.remindIn?.bundleId !== remindIn?.bundleId ||
              note.remindIn?.name !== remindIn?.name || Boolean(note.preparation) !== prepare) {
            throw Object.assign(new Error('invalid_note'), { status: 409 })
          }
          return
        }
        if (notes.length >= 100) throw Object.assign(new Error('notes_full'), { status: 409 })
        note = { id, text, createdAt: nowIso(), ...(remindIn ? { remindIn } : {}) }
        if (prepare) note.preparation = { status: 'preparing' }
        created = true
        notes.unshift(note)
      })
      checkResetGeneration(startedGeneration)
      if (created && remindIn) reminderRevision++
      if (created && prepare) prepareNote(note, destination)
      return send(res, 200, { note })
    }
    if (method === 'DELETE' && (seg.length === 3 || (seg.length === 4 && seg[3] === 'reminder'))) {
      const id = noteId(seg[2])
      await mutateState((state) => {
        checkResetGeneration(startedGeneration)
        cancelNotePreparation(id)
        if (seg.length === 4) {
          const note = state.notes?.find((item) => item.id === id)
          if (note?.preparation?.status === 'preparing') delete note.preparation
          if (note) delete note.remindIn
        } else state.notes = (state.notes ?? []).filter((note) => note.id !== id)
      })
      checkResetGeneration(startedGeneration)
      reminderRevision++
      return send(res, 200, { ok: true })
    }
    return send(res, 404, { error: 'unknown route' })
  }

  if (seg[1] === 'relationships') {
    if (method === 'GET' && seg.length === 2) return send(res, 200, await getRelationships())
    if (method === 'PATCH' && p === 'relationships/profile') return send(res, 200, await saveRelationshipProfile(await readBody(req)))
    if (method === 'POST' && p === 'relationships/people') return send(res, 200, { person: await createRelationshipPerson(await readBody(req)) })
    if (seg[2] === 'people' && seg[3] && seg.length === 4) {
      const id = assertId(seg[3])
      if (method === 'PATCH') return send(res, 200, { person: await updateRelationshipPerson(id, await readBody(req)) })
      if (method === 'DELETE') {
        const removed = await deleteRelationshipPerson(id)
        return send(res, removed ? 200 : 404, removed ? { ok: true } : { error: runtimeText('server.personNotFound') })
      }
    }
    return send(res, 404, { error: 'unknown_relationship_route' })
  }

  if (method === 'GET' && p === 'backup') {
    const convs = []
    for (const m of await listConversations()) {
      const c = await getConversation(m.id)
      if (c) convs.push(c)
    }
    const state = await readState()
    const bundle = {
      product: 'Echo',
      version: VERSION,
      at: nowIso(),
      config: { ...publicConfig(cfg, req), upstream: { models: cfg.upstream.models.map((m) => m.id), defaultModel: cfg.upstream.defaultModel } },
      conversations: convs,
      memory: {
        core: await loadCore(),
        observations: await listObservations({ limit: 5000, includeInactive: true }),
        graph: await readJSON(path.join(DATA, 'memory', 'graph.json'), null),
        forgettingLog: await readForgettingLog({ limit: 200 }),
      },
      agency: await agencyStats(),
      commitments: state.commitments ?? [],
      preparations: state.preparations ?? [],
      commitmentWork: state.commitmentWork ?? { runs: [] },
      proactiveDiscovery: state.proactiveDiscovery ?? {},
      researchDocuments: await Promise.all((await listResearchDocuments()).map((document) => getResearchDocument(document.id))),
      agencyOutcomes: state.agency?.outcomes ?? {},
      relationship: await getRelationships(),
      note: runtimeText('server.backupExcludesCredentials'),
    }
    if (isLocalToolsRequest(req)) {
      checkResetGeneration(startedGeneration)
      bundle.notes = state.notes ?? []
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename="echo-backup-${new Date().toISOString().slice(0, 10)}.json"`,
    })
    return res.end(JSON.stringify(bundle, null, 2))
  }

  if (method === 'POST' && p === 'memory/wipe') {
    const body = await readBody(req)
    if (body.confirm !== 'WIPE') return send(res, 400, { error: 'confirm_required', message: runtimeText('server.confirmWipe') })
    const scope = body.scope === 'all' ? 'all' : 'memory'
    const before = await memoryStats()
    const wiped = await wipeEverything({ includeConversations: scope === 'all', local: isLocalToolsRequest(req) })
    log.warn(runtimeText('server.wipedByUser', scope))
    return send(res, 200, { ok: true, scope, before, wiped, stats: await memoryStats() })
  }

  /* --------------------------- 引导 / 提供方 / 权限 --------------------------- */
  if (method === 'GET' && p === 'providers') {
    return send(res, 200, {
      upstream: UPSTREAM_PRESETS,
      search: searchProviderCatalog(cfg),
      profiles: Object.fromEntries(Object.entries(MEMORY_PROFILES).map(([id, v]) => [id, { label: v.label, note: v.note }])),
      onboarding: onboardingState(),
    })
  }

  if (method === 'POST' && p === 'onboarding/test') {
    const body = await readBody(req)
    try {
      const r = await discoverModels(wizardConnection(body))
      return send(res, 200, { ok: true, ...r })
    } catch (err) {
      return send(res, 200, { ok: false, error: err.message })
    }
  }

  if (method === 'POST' && p === 'onboarding/complete') {
    const body = await readBody(req)
    const password = body.password ?? ''
    if (password !== '') {
      if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'loopback_only', message: runtimeText('server.localPasswordOnly') })
      if (typeof password !== 'string' || password.length < 6) return send(res, 400, { error: 'weak', message: runtimeText('server.passwordTooShort') })
      if (authState.passwordSet) return send(res, 409, { error: 'password_exists', message: runtimeText('server.existingPassword') })
    }
    const connection = wizardConnection(body)
    if (!connection.configured) return send(res, 400, { error: 'missing_connection', message: runtimeText('server.missingConnection') })
    const defaultModel = body.defaultModel ?? (connection.changed ? '' : cfg.upstream.defaultModel)
    if (typeof defaultModel !== 'string' || !defaultModel.trim()) return send(res, 400, { error: 'missing_model', message: runtimeText('server.missingDefaultModel') })
    for (const rows of [body.models, body.imageModels]) {
      if (rows !== undefined && (!Array.isArray(rows) || rows.some((m) => typeof (m?.id ?? m) !== 'string' || !(m?.id ?? m).trim()))) {
        return send(res, 400, { error: 'invalid_models', message: runtimeText('server.missingModelId') })
      }
    }
    if (body.search?.order !== undefined && !Array.isArray(body.search.order)) return send(res, 400, { error: 'invalid_search', message: runtimeText('server.invalidSearchOrder') })
    const envValues = {}
    for (const p of searchProviderCatalog(cfg)) {
      if (p.needsKey && body.keys?.[p.envVar]) envValues[p.envVar] = String(body.keys[p.envVar]).trim()
    }
    if ((connection.changed || body.apiKey) && !launchEnvNames.has(connection.baseUrlEnv)) envValues[connection.baseUrlEnv] = connection.baseUrl
    if (body.apiKey && connection.apiKey) envValues[connection.apiKeyEnv] = connection.apiKey
    const upstream = {}
    if (body.baseUrl) upstream.baseUrl = connection.baseUrl
    if (Array.isArray(body.models)) {
      const previous = new Map((connection.changed ? [] : cfg.upstream.models).map((m) => [m.id, m]))
      upstream.models = body.models.map((m) => typeof m === 'string' ? previous.get(m) ?? { id: m, label: m, groupKind: 'discovered' } : m)
    }
    upstream.defaultModel = defaultModel.trim()
    if (typeof body.utilityModel === 'string') upstream.utilityModel = body.utilityModel.trim()
    if (Array.isArray(body.imageModels)) {
      upstream.imageModels = body.imageModels
      upstream.defaultImageModel = body.defaultImageModel ?? body.imageModels[0]?.id ?? ''
    }
    const patch = applyProfilePatch({ onboarding: { completed: true, at: nowIso() }, upstream }, body.profile !== cfg.memory.profile ? body.profile : null)
    if (body.search?.order) patch.search = { order: body.search.order.filter((x) => typeof x === 'string') }
    if (body.search?.providers) patch.search = { ...(patch.search ?? {}), providers: body.search.providers }
    if (password) patch.requirePassword = true
    const written = await writeEnvValues(providerSettings(patch, envValues))
    cfg = await saveConfig(patch)
    cancelAhead()
    if (password) await setFirstPassword(password, res)
    if (body.restartMcp) await connectMcp()
    log.info(runtimeText('server.setupComplete', cfg.upstream.baseUrl || runtimeText('server.fromEnvironment'), cfg.upstream.models.length, cfg.memory.profile, (cfg.search.order ?? []).join('→'), written.length ? runtimeText('server.savedKeys', written.join(',')) : ''))
    return send(res, 200, { ok: true, envKeys: written, onboarding: onboardingState(), config: publicConfig(cfg, req) })
  }

  if (method === 'GET' && p === 'permissions') return send(res, 200, await permissionsReport(req))
  if (method === 'POST' && p === 'permissions/screen-test') return send(res, 200, await screenPermissionProbe())

  /* ------------------------------ 伴随模式 ------------------------------ */
  if (method === 'POST' && p === 'companion/frame') {
    const body = await readBody(req)
    const result = await ingestFrame({
      text: body.text,
      app: body.app,
      title: body.title,
      ts: body.ts,
      hidIdleSeconds: Number(body.hidIdleSeconds ?? 0),
    }, { busyConversations: () => new Set(inflight.keys()) })
    return send(res, 200, result)
  }
  if (method === 'GET' && p === 'companion') return send(res, 200, await companionStatus({ includeBubbles: Number(url.searchParams.get('n') ?? 12) }))
  if (method === 'GET' && p === 'companion/pending') return send(res, 200, { bubbles: await pendingBubbles({ since: url.searchParams.get('since'), busyConversations: () => new Set(inflight.keys()) }) })
  if (method === 'PATCH' && p === 'companion') {
    const body = await readBody(req)
    return send(res, 200, await setCompanion(body.companion ?? body))
  }
  if (method === 'POST' && p === 'companion/pause') {
    const body = await readBody(req)
    return send(res, 200, await setCompanion({ pauseMinutes: Number(body.minutes ?? 30) }))
  }
  if (seg[1] === 'companion' && seg[2] && seg[3]) {
    const id = String(seg[2])
    const action = String(seg[3])
    if (method === 'POST' && action === 'open') {
      const r = await openBubble(id)
      if (!r) return send(res, 404, { error: 'not found' })
      return send(res, 200, { conversationId: r.conversationId, bubble: r.bubble })
    }
    if (method === 'POST' && action === 'expire') {
      const b = await expireBubble(id)
      if (!b) return send(res, 404, { error: 'not found' })
      return send(res, 200, { ok: true })
    }
    if (method === 'POST' && action === 'dismiss') {
      const body = await readBody(req)
      const b = await dismissBubble(id, { reason: body.reason })
      if (!b) return send(res, 404, { error: 'not found' })
      return send(res, 200, { ok: true, bubble: b, status: await companionStatus({ includeBubbles: 4 }) })
    }
  }

  /* -------------------------------- 图谱 ------------------------------- */
  if (method === 'GET' && p === 'graph') {
    const [stats, entities] = await Promise.all([graphStats(), entitySummary()])
    return send(res, 200, { stats, entities })
  }
  if (method === 'POST' && p === 'graph/rebuild') {
    const obs = await listObservations({ limit: 60 })
    const r = await buildGraph({ observations: obs, cfg, maxObs: 60 })
    return send(res, 200, { result: r, stats: await graphStats(), entities: await entitySummary() })
  }
  if (method === 'GET' && seg[1] === 'graph' && seg[2]) {
    const r = await queryGraph(safeDecode(seg[2]))
    return send(res, r ? 200 : 404, r ?? { error: 'not found' })
  }

  /* ------------------------------ 上下文与诊断 -------------------------- */
  if (method === 'GET' && p === 'context') {
    const conv = await getConversation(String(url.searchParams.get('id') ?? MAIN_ID))
    if (!conv) return send(res, 404, { error: 'not found' })
    const covers = new Set(conv.digest?.covers ?? [])
    return send(res, 200, {
      messages: conv.messages.length,
      digestChars: (conv.digest?.text ?? '').length,
      digestCovered: covers.size,
      pendingForDigest: conv.messages.filter((m) => !covers.has(m.id)).length,
      estTokens: conv.messages.reduce((a, m) => a + estimateTokens(String(m.content ?? '')) + 8, 0),
      budgetChars: cfg.upstream.contextChars,
    })
  }
  if (method === 'POST' && p === 'context/digest') {
    const body = await readBody(req)
    const conv = await getConversation(String(body.conversationId ?? MAIN_ID))
    if (!conv) return send(res, 404, { error: 'not found' })
    const r = await updateDigest({ conv, cfg, force: true })
    return send(res, 200, r)
  }
  if (method === 'GET' && p === 'diagnostics') return send(res, 200, await diagnostics())

  /* -------------------------------- 遗忘 ------------------------------- */
  if (method === 'GET' && p === 'memory/forgetting') {
    const [data, log] = [await recallForgetting({ limit: 60 }), await readForgettingLog({ limit: 20 })]
    return send(res, 200, { ...data, log })
  }
  if (method === 'POST' && p === 'memory/forget') {
    const body = await readBody(req)
    const target = await forgetById(String(body.id ?? ''), String(body.why ?? runtimeText('server.forgetByUser')))
    if (!target) return send(res, 404, { error: 'not found' })
    cancelAhead()
    return send(res, 200, { ok: true, forgotten: { id: target.id, text: target.text }, stats: await memoryStats() })
  }
  if (method === 'POST' && p === 'memory/protect') {
    const body = await readBody(req)
    const target = await setProtected(String(body.id ?? ''), body.on !== false)
    if (!target) return send(res, 404, { error: 'not found' })
    return send(res, 200, { ok: true, protected: Boolean(target.protected), status: target.status, stats: await memoryStats() })
  }
  if (method === 'POST' && p === 'memory/forget-scan') {
    const body = await readBody(req)
    const result = await forgetScan({ trigger: 'manual', dryRun: Boolean(body.dryRun) })
    return send(res, 200, { result, stats: await memoryStats() })
  }

  if (method === 'POST' && p === 'polish') {
    const body = await readBody(req)
    const mode = MODES[body.mode] ? body.mode : 'expand'
    try {
      const result = await polishText({ text: body.text, mode, conversationId: body.conversationId, cfg })
      return send(res, 200, result)
    } catch (err) {
      return send(res, err.status ?? 200, { ok: false, error: err.message, modes: Object.fromEntries(Object.entries(MODES).map(([id, m]) => [id, { label: m.label, note: m.note }])) })
    }
  }
  if (method === 'GET' && p === 'polish/modes') {
    return send(res, 200, { modes: Object.fromEntries(Object.entries(MODES).map(([id, m]) => [id, { label: m.label, note: m.note }])) })
  }

  if (method === 'POST' && p === 'chat') return streamChatHandler(req, res)
  if (method === 'POST' && p === 'chat/stop') {
    const body = await readBody(req)
    const id = body.conversationId ? assertId(body.conversationId) : null
    const ctrl = id ? inflight.get(id) : null
    if (ctrl) ctrl.abort()
    return send(res, 200, { stopped: Boolean(ctrl) })
  }

  if (method === 'GET' && p === 'memory') {
    const [core, obs, stats] = [await loadCore(), await listObservations({ limit: 400, includeInactive: true }), await memoryStats()]
    return send(res, 200, { core, observations: obs.map((o) => ({ ...o, strength: strengthOf(o, cfg) })), stats })
  }
  if (method === 'PUT' && p === 'memory/core') {
    const body = await readBody(req)
    const text = String(body.text ?? '')
    if (text.length > 40000) return send(res, 400, { error: runtimeText('server.tooLong') })
    await saveCore(text, { backup: true })
    return send(res, 200, { ok: true, stats: await memoryStats() })
  }
  if (method === 'POST' && p === 'memory/observation') {
    const body = await readBody(req)
    const obs = await appendObservation({ ...body, source: 'manual' })
    return send(res, 200, { observation: obs, stats: await memoryStats() })
  }
  if (seg[1] === 'memory' && seg[2] === 'observation' && seg[3] && method === 'DELETE') {
    const ok = await deleteObservation(seg[3])
    if (!ok) return send(res, 404, { error: 'not found' })
    cancelAhead()
    return send(res, 200, { ok: true, stats: await memoryStats() })
  }
  if (method === 'POST' && p === 'memory/search') {
    const body = await readBody(req)
    return send(res, 200, { results: await retrieve(String(body.query ?? ''), { topK: Math.min(20, body.topK ?? 10) }) })
  }

  if (method === 'POST' && p === 'dream') {
    if (dreamRunning()) return send(res, 409, { error: runtimeText('server.dreamBusy') })
    const result = await runDream({ trigger: 'manual' })
    return send(res, 200, { result, status: await dreamStatus(), memory: await memoryStats() })
  }
  if (method === 'GET' && p === 'dream') return send(res, 200, await dreamStatus())
  if (method === 'PATCH' && p === 'dream/loop') {
    const body = await readBody(req)
    const state = await updateLoop(body)
    return send(res, 200, { loops: state?.dream?.loops ?? [] })
  }

  if (method === 'GET' && p === 'agency') return send(res, 200, await agencyStats())
  if (method === 'GET' && p === 'research') return send(res, 200, { ...await researchStatus(), documents: await listResearchDocuments() })
  if (method === 'POST' && p === 'research/documents') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
    if (backgroundSuspended) return send(res, 409, { error: 'privacy_reset_running' })
    const document = await saveResearchDocument(await readBody(req, 8 * 1024 * 1024))
    return send(res, 201, { document })
  }
  if (method === 'POST' && p === 'research/reconcile') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
    kickPreparation()
    return send(res, 202, { queued: !backgroundSuspended })
  }
  if (method === 'GET' && p === 'commitments') return send(res, 200, await listCommitments())
  if (method === 'POST' && p === 'commitments') {
    const body = await readBody(req)
    if (body.scope?.folders?.length && !isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
    const commitment = await createCommitment(body)
    send(res, 201, { commitment })
    kickPreparation()
    return
  }
  if (seg[1] === 'commitments' && seg[2]) {
    const id = assertId(seg[2])
    if (method === 'PATCH' && !seg[3]) {
      const patch = await readBody(req)
      if (patch.scope?.folders?.length && !isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
      const commitment = await updateCommitment(id, patch)
      if (!commitment) return send(res, 404, { error: runtimeText('server.goalNotFound') })
      if (patch.status === 'done') record({ kind: 'commitment_completed', commitmentId: id })
      send(res, 200, { commitment })
      if (commitment.status === 'active') kickPreparation()
      return
    }
    if (method === 'POST' && seg[3] === 'prepare' && !seg[4]) {
      const commitment = await requestPreparation(id)
      if (!commitment) return send(res, 404, { error: runtimeText('server.goalNotFound') })
      send(res, 202, { queued: true, commitment })
      kickPreparation()
      return
    }
    if (method === 'POST' && seg[3] === 'answer' && !seg[4]) {
      const result = await answerPreparation(id, await readBody(req))
      send(res, 200, result)
      if (!result.duplicate) kickPreparation()
      return
    }
  }
  if (method === 'POST' && p === 'feedback') {
    const body = await readBody(req)
    const r = await applyFeedback({
      kind: body.kind, signal: String(body.signal ?? ''), conversationId: body.conversationId,
      messageId: body.messageId, commitmentId: body.commitmentId, preparationId: body.preparationId,
    })
    return send(res, 200, { ok: true, ...r, agency: await agencyStats() })
  }

  if (method === 'GET' && p === 'proactive') return send(res, 200, await proactiveStatus({ busyConversations }))
  if (method === 'GET' && p === 'proactive/preview') return send(res, 200, await proactivePreview({ busyConversations }))
  if ((method === 'PUT' || method === 'DELETE') && p === 'proactive/topic-mutes') {
    const { topicKey, conversationId, messageId } = await readBody(req)
    if (typeof topicKey !== 'string' || !/^(proactive|companion):[0-9a-f]{24}$/.test(topicKey)) return send(res, 400, { error: runtimeText('server.invalidTopic') })
    const muted = method === 'PUT'
    let selection
    if (muted) {
      if ((await readState()).agency?.mutedTopics?.[topicKey]) return send(res, 200, { topicKey, muted })
      if (conversationId !== undefined || messageId !== undefined) {
        const conv = await getConversation(assertId(conversationId))
        const id = assertId(messageId)
        selection = optionalReminderTopic(conv?.messages.find((m) => m.id === id))
      } else {
        const preview = await proactivePreview({ busyConversations })
        selection = preview.items.find((row) => !row.requested && row.topicKey === topicKey)
      }
      if (selection?.topicKey !== topicKey) return send(res, 409, { error: runtimeText('server.staleTopic') })
    }
    if (backgroundSuspended) return send(res, 409, { error: 'privacy_reset_running' })
    await setTopicMute(topicKey, selection)
    if (muted) cancelAhead()
    return send(res, 200, { topicKey, muted })
  }
  if (method === 'POST' && p === 'proactive/run') {
    const result = await proactiveTick({ busyConversations })
    return send(res, 200, { result, status: await proactiveStatus({ busyConversations }) })
  }
  if (method === 'PATCH' && p === 'proactive') {
    const body = await readBody(req)
    cfg = await saveConfig({ proactive: { enabled: Boolean(body.enabled) } })
    if (!cfg.proactive.enabled) cancelAhead()
    return send(res, 200, await proactiveStatus({ busyConversations }))
  }

  if (method === 'POST' && p === 'search/test') {
    const body = await readBody(req)
    const query = String(body.query ?? 'test')
    const started = Date.now()
    try {
      const r = await searchWithFallback({ query, cfg, count: body.count ?? 5, nativeSearch })
      return send(res, 200, { ...r, engines: await engineStatus(), ms: Date.now() - started })
    } catch (err) {
      return send(res, 200, { query, ok: false, ms: Date.now() - started, error: err.message, attempts: err.attempts ?? [], engines: await engineStatus(), results: [] })
    }
  }
  if (method === 'GET' && p === 'search/engines') return send(res, 200, { engines: await engineStatus() })

  if (method === 'GET' && p === 'mcp') return send(res, 200, { servers: mcp.status(), tools: mcp.tools() })
  if (method === 'POST' && p === 'mcp/reload') {
    if (!isLocalToolsRequest(req)) return send(res, 403, { error: 'local_tools_only' })
    cancelHarnessRuns(runtimeText('server.reloadingMcp'))
    await refreshConfig()
    return send(res, 200, { servers: await connectMcp() })
  }

  return send(res, 404, { error: 'unknown route', route: `/${p}` })
}

function upstreamReady() {
  const { apiKey, baseUrl, apiKeyEnv, baseUrlEnv, configured } = upstreamCreds()
  return { hasKey: Boolean(apiKey), baseUrl, apiKeyEnv, baseUrlEnv, configured, models: (cfg.upstream.models ?? []).map((m) => m.id) }
}

/** 隐私兜底：把记忆（可选连同会话）清空，但在遗忘日志里留一条可解释的记录。 */
let wiping = false
async function wipeEverything({ includeConversations = false, local = false } = {}) {
  if (wiping) throw Object.assign(new Error(runtimeText('server.wipeInProgress')), { status: 409 })
  wiping = true
  backgroundSuspended = true
  cancelAhead()
  if (includeConversations && local) cancelNotePreparations()
  try {
  await cancelDiscovery(runtimeText('server.privacyReset'))
  cancelCommitmentWork(runtimeText('server.privacyReset'))
  await cancelAndDrainResearch(runtimeText('server.privacyReset'))
  await clearResearchDocuments()
  await clearRuns()
  // Revoke background work before any file I/O so an in-flight run cannot restore it.
  await mutateState((s) => {
    if (includeConversations && local) delete s.notes
    delete s.ahead
    s.commitments = []
    s.preparations = []
    s.commitmentWork = { runs: [] }
    delete s.proactiveDiscovery
    delete s.relationship
    return s
  })
  if (includeConversations) for (const ctrl of inflight.values()) ctrl.abort()
  const memDir = path.join(DATA, 'memory')
  const before = await memoryStats()
  const counts = { observations: before.observations, conversations: 0 }
  await logForgetting(
    [{ id: 'ALL', text: runtimeText('server.wipedMemory', before.observations, before.total), kind: 'system', importance: 5 }],
    { trigger: 'user', kind: 'wiped', note: runtimeText('server.wipeNote') },
  )
  await fs.writeFile(path.join(memDir, 'observations.jsonl'), '')
  await fs.writeFile(path.join(memDir, 'working.jsonl'), '')
  await fs.rm(path.join(memDir, 'graph.json'), { force: true })
  const seed = runtimeText('server.clearedCoreSeed', nowIso())
  await saveCore(seed, { backup: true })
  if (includeConversations) {
    for (const m of await listConversations()) {
      if (m.id === MAIN_ID) {
        await mutateConversation(MAIN_ID, (conv) => {
          conv.messages = []
          conv.digest = null
          conv.defaultTitle = true
          conv.title = conversationTitle(conv)
        })
        continue
      }
      await deleteConversation(m.id)
      counts.conversations++
    }
  }
  await mutateState((s) => {
    s.dream = { loops: [], nudges: [], at: null }
    s.proactive = { history: [], daily: { date: null, count: 0 }, consecutiveIgnores: 0 }
    s.agency = {}
    s.attention = {}
    s.commitments = []
    s.preparations = []
    s.commitmentWork = { runs: [] }
    delete s.proactiveDiscovery
    delete s.relationship
    return s
  })
  // A memory-only wipe must not rediscover the retained chat history.
  if (cfg.proactive?.research?.enabled) cfg = await saveConfig({ proactive: { research: { enabledAt: nowIso() } } })
  return counts
  } finally {
    resetGeneration++
    if (includeConversations && local) reminderRevision++
    wiping = false
    backgroundSuspended = false
  }
}

/** 自我报告：跑过什么、多快、失败在哪——RSI 的度量面。 */
async function diagnostics() {
  const [metrics, storage, mem, graph, screen, agency] = await Promise.all([
    metricsSummary({ days: 7 }),
    storageStats(),
    memoryStats(),
    graphStats(),
    screenStatus({ includeEvents: 3 }),
    agencyStats(),
  ])
  const convs = await listConversations()
  const { apiKey, baseUrl, configured } = upstreamCreds()
  return {
    version: VERSION,
    uptimeSeconds: Math.round((Date.now() - bootedAt) / 1000),
    auth: { passwordSet: Boolean((await readProfile(P.auth, {})).password) },
    upstream: { hasKey: Boolean(apiKey), configured, baseUrl, model: cfg.upstream.defaultModel },
    features: {
      search: cfg.search.enabled,
      memory: cfg.memory.enabled,
      dream: cfg.dream.enabled,
      proactive: cfg.proactive.enabled,
      screen: cfg.screen?.enabled,
      imageIn: cfg.media?.imageInput,
      imageOut: cfg.media?.imageOutput,
    },
    counts: { conversations: convs.length, messages: convs.reduce((a, c) => a + c.messageCount, 0) },
    metrics,
    storage,
    memory: mem,
    graph,
    agency,
    research: await researchStatus(),
    search: { provider: cfg.search.provider, engines: await engineStatus() },
    screen: { enabled: screen.enabled, lastAt: screen.lastAt, todayCount: screen.todayCount, working: screen.workingCount, sessions: screen.sessions.length },
    mcp: mcp.status(),
    inflight: inflight.size,
  }
}

const modelGroups = {
  manual: ['手动配置', 'Manually configured'],
  discovered: ['已发现', 'Discovered'],
  image: ['出图', 'Generate image'],
}

function displayModel(model, language) {
  // Older onboarding rows saved the translated group alongside an unmodified ID and label.
  const kind = model.groupKind ?? (model.id === model.label && Object.keys(modelGroups).find(k => modelGroups[k].includes(model.group)))
  return Object.hasOwn(modelGroups, kind)
    ? { ...model, groupKind: kind, group: languageText(...modelGroups[kind], language) }
    : model
}

function publicConfig(c, req) {
  return {
    language: c.language,
    bind: c.bind,
    port: c.port,
    listener: describeListener(server.address()),
    auth: { required: c.requirePassword === true, passwordSet: authState.passwordSet },
    onboarding: onboardingState(),
    providers: { search: searchProviderCatalog(c), upstream: UPSTREAM_PRESETS, profiles: Object.keys(MEMORY_PROFILES) },
    upstreamConfigured: Boolean(upstreamCreds(c).configured),
    models: c.upstream.models.map(m => displayModel(m, c.language)),
    imageModels: (c.upstream.imageModels ?? []).map(m => displayModel(m, c.language)),
    defaultImageModel: c.upstream.defaultImageModel,
    media: c.media,
    defaultModel: c.upstream.defaultModel,
    utilityModel: c.upstream.utilityModel,
    generation: c.generation,
    systemPrompt: c.systemPrompt,
    search: c.search,
    memory: c.memory,
    screen: c.screen,
    companion: c.companion,
    storage: c.storage,
    dream: c.dream,
    proactive: c.proactive,
    attention: c.attention,
    harness: isLocalToolsRequest(req) ? c.harness : { ...c.harness, workspaceRoot: '' },
    mcpServers: Object.fromEntries(Object.entries(c.mcpServers ?? {}).map(([k, v]) => [k, { type: v.type, enabled: v.enabled !== false, url: v.url, command: v.command, args: v.args }])),
  }
}

async function setupPassword(req, res) {
  const body = await readBody(req)
  const password = body.password
  if (typeof password !== 'string' || password.length < 6) return send(res, 400, { error: 'weak', message: runtimeText('server.passwordTooShort') })
  await setFirstPassword(password, res)
  log.info(runtimeText('server.passwordSet'))
  return send(res, 200, { ok: true })
}

async function doLogin(req, res) {
  const ip = req.socket?.remoteAddress ?? '?'
  if (rateLimited(ip)) return send(res, 429, { error: 'too_many_attempts', message: runtimeText('server.loginBackoff') })
  const body = await readBody(req)
  const ok = await mutateAuth(auth => {
    if (!auth.password || !verifyPassword(String(body.password ?? ''), auth.password)) return false
    createSession(auth, res)
  })
  if (!ok) {
    const rec = loginAttempts.get(ip) ?? { first: Date.now(), count: 0 }
    rec.count++
    loginAttempts.set(ip, rec)
    log.warn(runtimeText('server.wrongPassword'), ip)
    return send(res, 401, { error: 'bad_password', message: runtimeText('server.badPassword') })
  }
  loginAttempts.delete(ip)
  return send(res, 200, { ok: true })
}

async function changePassword(req, res, lan) {
  const body = await readBody(req)
  const next = body.next ?? body.password
  if (typeof next !== 'string' || next.length < 6) return send(res, 400, { error: 'weak', message: runtimeText('server.passwordTooShort') })
  const keep = sessionId(req)
  const changed = await mutateAuth(auth => {
    if ((cfg.requirePassword || lan) && auth.password && !verifyPassword(body.current, auth.password)) return false
    auth.password = hashPassword(next)
    auth.setAt = nowIso()
    auth.sessions = auth.sessions?.[keep] ? { [keep]: auth.sessions[keep] } : {}
  })
  if (!changed) return send(res, 401, { error: 'bad_current', message: runtimeText('server.badPassword') })
  return send(res, 200, { ok: true })
}

/* -------------------------------- chat SSE -------------------------------- */

async function streamChatHandler(req, res) {
  const body = await readBody(req)
  const conversationId = assertId(String(body.conversationId ?? ''))
  if ('editMessageId' in body) {
    assertId(body.editMessageId)
    if (body.regenerate || typeof body.userText !== 'string' || !body.userText.trim()) return send(res, 400, { error: runtimeText('server.missingReplacement') })
  }
  if (inflight.has(conversationId)) return send(res, 409, { error: 'busy', message: runtimeText('server.busyConversation') })
  const ctrl = new AbortController()
  inflight.set(conversationId, ctrl)
  if ('workspaceMode' in body || 'editMessageId' in body) {
    try {
      const conv = await getConversation(conversationId, { afterWrites: true })
      const workspaceMode = conv?.workspaceMode ?? 'work'
      if (!conv || ('workspaceMode' in body && workspaceMode !== body.workspaceMode)) {
        inflight.delete(conversationId)
        if (!conv) return send(res, 404, { error: runtimeText('server.missingConversation') })
        return send(res, 409, { error: 'workspace_mode_changed', workspaceMode, message: runtimeText('server.modeChanged') })
      }
      if (body.editMessageId && !conv.messages.some((m) => m.role === 'user' && m.id === body.editMessageId)) {
        inflight.delete(conversationId)
        return send(res, 409, { error: runtimeText('server.messageChanged') })
      }
    } catch (error) {
      inflight.delete(conversationId)
      throw error
    }
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write(': ok\n\n')
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n')
  }, 20000)
  // 页面关掉/刷新就别继续烧 token 了
  res.on('close', () => {
    if (!res.writableEnded && inflight.get(conversationId) === ctrl) ctrl.abort()
  })

  const attachments = []
  for (const img of (Array.isArray(body.images) ? body.images : []).slice(0, cfg.media?.maxImagesPerMessage ?? 4)) {
    try {
      const dataUrl = typeof img === 'string' ? img : img?.dataUrl
      if (!dataUrl) continue
      const parsed = parseDataUrl(dataUrl)
      if (!parsed) continue
      if (parsed.buffer.length > (cfg.media?.maxImageBytes ?? 8 * 1024 * 1024)) {
        sseWrite(res, 'notice', { text: runtimeText('server.imageTooLarge', Math.round((cfg.media.maxImageBytes ?? 8e6) / 1e6)) })
        continue
      }
      const saved = await saveImage({ dataUrl, prefix: 'up' })
      attachments.push({ url: saved.path, bytes: saved.bytes })
    } catch (err) {
      log.warn(runtimeText('server.saveAttachmentFailed'), err.message)
    }
  }

  try {
    const main = await getConversation(MAIN_ID)
    if (conversationId === MAIN_ID && main?.unread) await patchConversation(MAIN_ID, { unread: 0 })
    const startedAt = Date.now()
    let doneEvt = null
    let toolCount = 0
    let failedTools = 0
    for await (const ev of runTurn({
      conversationId,
      userText: body.userText,
      editMessageId: body.editMessageId,
      regenerate: Boolean(body.regenerate),
      searchMode: body.searchMode,
      model: body.model,
      temperature: body.temperature,
      enableThinking: body.enableThinking,
      signal: ctrl.signal,
      mcp,
      images: attachments.map((a) => a.url),
      allowLocalTools: isLocalToolsRequest(req),
      onToolEvent: (event) => {
        if (!res.writableEnded && !res.destroyed) sseWrite(res, event.type, event)
      },
    })) {
      if (ev.type === 'tool_result') {
        toolCount++
        if (!ev.ok) failedTools++
      }
      if (ev.type === 'done') doneEvt = ev
      if (res.writableEnded) break
      sseWrite(res, ev.type, publicChatEvent(ev))
    }
    record({
      kind: 'turn',
      conversationId,
      model: doneEvt?.message?.model ?? body.model ?? cfg.upstream.defaultModel,
      rounds: doneEvt?.rounds ?? 1,
      ms: Date.now() - startedAt,
      ok: doneEvt?.message?.runStatus === 'completed',
      aborted: Boolean(doneEvt?.aborted),
      tools: toolCount,
      failedTools,
      usage: doneEvt?.usage ?? null,
      context: doneEvt?.message?.context ?? null,
      hasImages: attachments.length > 0,
      proactive: conversationId === MAIN_ID,
    })
    const conv = await getConversation(conversationId)
    const assistant = conv?.messages?.at(-1)
    const emptyStoppedReply = !assistant?.content?.trim() && ['failed', 'cancelled'].includes(assistant?.runStatus)
    if (assistant?.role === 'assistant' && !body.regenerate && !emptyStoppedReply) {
      const user = [...(conv?.messages ?? [])].reverse().find((m) => m.role === 'user')
      if (conv && conv.messages.filter((m) => m.role === 'user').length === 1 && conv.id !== MAIN_ID && hasDefaultTitle(conv)) {
        generateTitle(conversationId, user?.content ?? '', assistant.content).catch(() => {})
      }
      maybeExtractMemory(conv, assistant).catch((err) => log.warn(runtimeText('server.extractFailed'), err.message))
      maybeDigest(conversationId, cfg).catch((err) => log.warn(runtimeText('server.digestFailed'), err.message))
    }
  } catch (err) {
    if (err?.name !== 'AbortError') {
      log.error(runtimeText('server.streamFailed'), err.message)
      if (!res.writableEnded) sseWrite(res, 'error', { message: err.message })
    }
  } finally {
    clearInterval(heartbeat)
    inflight.delete(conversationId)
    if (!res.writableEnded) res.end()
    if (body.userText && !body.regenerate) kickPreparation()
  }
}

/* --------------------------------- server ---------------------------------- */

const server = http.createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader(
    'content-security-policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  )
  let url
  try {
    url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
  } catch {
    return send(res, 400, { error: 'invalid request URL' })
  }
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url)
    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, res, url)
    return send(res, 405, { error: 'method not allowed' })
  } catch (err) {
    const status = err?.status ?? 500
    if (status >= 500) log.error(`${req.method} ${url.pathname}`, err)
    if (!res.headersSent) send(res, status, { error: err?.message ?? 'server error' })
    else res.end()
  }
})

/* -------------------------------- schedulers -------------------------------- */

let dreamChecking = false
let lastMaintenance = 0
let lastScreenDigest = 0
const tick = setInterval(async () => {
  try {
    for (const [ip, rec] of loginAttempts) if (Date.now() - rec.first > 5 * 60000) loginAttempts.delete(ip)
    if (Date.now() - lastMaintenance > 6 * 3600000) {
      lastMaintenance = Date.now()
      await pruneStorage().catch((err) => log.warn(runtimeText('server.cleanupFailed'), err.message))
      await sweepTempCaptures().catch(() => {})
      await pruneScreenData().catch(() => {})
      await forgetScan({ trigger: 'schedule' }).catch((err) => log.warn(runtimeText('server.forgetScanFailed'), err.message))
    }
    if (cfg.screen?.enabled && Date.now() - lastScreenDigest > (cfg.screen.digestMinutes ?? 45) * 60000) {
      lastScreenDigest = Date.now()
      await digestScreenSession().catch((err) => log.warn(runtimeText('server.screenDigestFailed'), err.message))
    }
    if (!cfg.dream.enabled || dreamChecking || inflight.size) return
    dreamChecking = true
    const state = await readDreamState()
    const lastAt = state?.at ? Date.parse(state.at) : 0
    const due = Number.isFinite(lastAt) && Date.now() - lastAt > cfg.dream.intervalHours * 3600000
    if (due) {
      const lastUser = (await readState())?.lastUserMessageAt
      const idleOk = !lastUser || Date.now() - Date.parse(lastUser) > cfg.dream.minIdleMinutes * 60000
      const stats = await memoryStats()
      const conversations = await listConversations()
      const hasMaterial = stats.observations > 0 || conversations.some((c) => c.messageCount > 0)
      if (idleOk && hasMaterial) {
        log.info(runtimeText('server.dreamStarted'))
        await runDream({ trigger: 'schedule' })
      }
    }
  } catch (err) {
    log.error(runtimeText('server.dreamScheduleFailed'), err.message)
  } finally {
    dreamChecking = false
  }
}, 5 * 60 * 1000)

async function readDreamState() {
  return (await readState())?.dream ?? null
}

let proactiveBusy = false
let lastProactiveAttempt = 0
let backgroundSuspended = false
let preparationWork = null
let aheadWork
function kickAhead() {
  if (backgroundSuspended || aheadWork) return
  // Provider errors can include private prompts. Keep this optional attempt silent.
  aheadWork = prepareAhead(busyConversations).catch(() => {}).finally(() => { aheadWork = null })
}
function kickPreparation() {
  kickAhead()
  if (backgroundSuspended || preparationWork) return
  preparationWork = (async () => {
    await discoverNeeds()
    if (!backgroundSuspended) await prepareDueCommitments()
  })().catch((err) => log.warn(runtimeText('server.preparationFailed'), err.message)).finally(() => { preparationWork = null })
}
const preparationTimer = setInterval(kickPreparation, 60000)
const proactiveTimer = setInterval(async () => {
  if (!cfg.proactive.enabled || proactiveBusy) return
  const tickMs = Math.max(1, cfg.proactive.tickMinutes ?? 5) * 60000
  if (Date.now() - lastProactiveAttempt < tickMs) return
  lastProactiveAttempt = Date.now()
  proactiveBusy = true
  try {
    // Let a prepared result replace the ordinary nudge for the same project.
    await aheadWork
    if (backgroundSuspended) return
    const result = await proactiveTick({ busyConversations })
    if (!result.acted && result.skipped !== 'quiet_hours' && result.skipped !== 'disabled') log.debug(runtimeText('server.proactiveSkipped'), result.skipped)
  } catch (err) {
    log.error(runtimeText('server.proactiveScheduleFailed'), err.message)
  } finally {
    proactiveBusy = false
  }
}, 60000)

/* --------------------------------- startup --------------------------------- */

async function boot() {
  checkLegacyProfile()
  if (!(await fs.stat(P.config).catch(() => null)) && !(await getConversation(MAIN_ID))) {
    const hostLanguage = normalizeLanguage(Intl.DateTimeFormat().resolvedOptions().locale, 'en')
    const systemLanguage = normalizeLanguage(process.env.ECHO_LANGUAGE, hostLanguage)
    cfg = await saveConfig({ language: systemLanguage })
  }
  const auth = await readProfile(P.auth, {})
  await readState()
  await fs.mkdir(DATA, { recursive: true, mode: 0o700 })
  await fs.mkdir(path.join(P.convDir), { recursive: true })
  await fs.mkdir(P.logs, { recursive: true })
  await ensureStorageDirs()
  await recoverRuns()
  await mutateState(failInterruptedNotes)
  await ensureLocalToken()
  const envResult = await loadEnvFile(P.env)
  await ensureCore()
  await createConversation({ isMain: true })
  await refreshConfig()
  await connectMcp()
  lastMaintenance = Date.now()
  await pruneStorage().catch(() => {})
  await sweepTempCaptures().catch(() => {})

  const port = Number(process.env.ECHO_PORT ?? cfg.port)
  const mode = process.env.ECHO_BIND ?? cfg.bind
  authState.passwordSet = Boolean(auth.password)
  const bind = bindAddress(mode, cfg.requirePassword, authState.passwordSet)
  if (mode === 'all' && bind === '127.0.0.1') log.warn(runtimeText('server.localPasswordFallback'))

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, bind, resolve)
  })

  const listener = describeListener(server.address())
  log.info(runtimeText('server.started', VERSION, listener.address, listener.port, envResult.loaded ? runtimeText('server.loaded') : runtimeText('server.none')))
  log.info(runtimeText('server.localAddress', listener.port))
  if (listener.lanUrl) log.info(runtimeText('server.lanAddress', listener.lanUrl))
  const { baseUrl, configured } = upstreamCreds()
  log.info(runtimeText('server.upstreamStatus', baseUrl, configured ? runtimeText('server.configured') : runtimeText('server.missing'), cfg.upstream.defaultModel))
  log.info(runtimeText('server.memoryStatus', JSON.stringify(await memoryStats())))
  kickPreparation()
}

async function shutdown(signal) {
  log.info(runtimeText('server.stoppingOnSignal', signal))
  clearInterval(tick)
  clearInterval(proactiveTimer)
  clearInterval(preparationTimer)
  cancelAhead()
  cancelNotePreparations()
  cancelDiscovery(runtimeText('server.stopping')).catch(() => {})
  cancelCommitmentWork(runtimeText('server.stopping'))
  cancelAndDrainResearch(runtimeText('server.stopping')).catch(() => {})
  for (const [, ctrl] of inflight) ctrl.abort()
  cancelHarnessRuns(runtimeText('server.stopping'))
  try {
    await mcp.close()
  } catch {}
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 4000)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (err) => log.error('unhandledRejection', err))
process.on('uncaughtException', (err) => log.error('uncaughtException', err))

boot().catch((err) => {
  log.error(runtimeText('server.startFailed'), err)
  process.exit(1)
})
