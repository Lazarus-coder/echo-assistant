import { domainText } from './domain-language.mjs'
import { loadConfig, upstreamCreds } from './config.mjs'
import { log } from './log.mjs'
import { sourceUrl } from './search.mjs'
import { astraResult, isAstra } from './astra.mjs'
import { complete, modelRequestOptions, thinkingOptions } from './upstream.mjs'

async function modelConnection(requestedModel) {
  const cfg = await loadConfig()
  const { baseUrl, apiKey, apiKeyEnv, configured } = upstreamCreds(cfg)
  if (!baseUrl) throw new Error(domainText('native.missingEndpoint'))
  if (!configured) throw new Error(domainText('native.missingKey') + apiKeyEnv)
  const model = requestedModel || cfg.upstream.utilityModel || cfg.upstream.defaultModel
  if (!model) throw new Error(domainText('native.missingModel'))
  return { baseUrl, apiKey, model }
}

/**
 * Some gateways (e.g. Aliyun Bailian) also implement the OpenAI Responses API,
 * which carries hosted tools (web_search / web_extractor / code_interpreter / mcp).
 * Echo only uses it as the optional gateway search provider and for one-shot utility calls.
 */
async function responses({ model, input, tools = [], maxOutputTokens = 900, temperature = 0.3, timeoutMs = 60000, toolChoice, enableThinking, signal }) {
  signal?.throwIfAborted()
  const connection = await modelConnection(model)
  const astra = isAstra(connection.baseUrl, connection.model)
  const res = await fetch(`${connection.baseUrl}/responses`, {
    method: 'POST',
    ...modelRequestOptions(connection.baseUrl, connection.apiKey),
    body: JSON.stringify({
      model: connection.model,
      input,
      tools,
      max_output_tokens: maxOutputTokens,
      ...(astra ? { store: false, reasoning: { effort: 'low' } } : { temperature }),
      ...(enableThinking !== undefined ? thinkingOptions(connection.baseUrl, enableThinking, 'responses') : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const text = await res.text().catch((error) => {
      signal?.throwIfAborted()
      if (error?.name === 'AbortError') throw error
      return ''
    })
    throw new Error(`responses HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  const data = await res.json()
  signal?.throwIfAborted()
  const searchCalls = (data.output ?? []).filter((item) => item.type === 'web_search_call')
  if (astra) return { data, text: astraResult(data).content.trim(), searchCalls }
  const texts = []
  for (const item of data.output ?? []) {
    if (item.type === 'message') {
      for (const c of item.content ?? []) if (c.text) texts.push(c.text)
    } else if (item.type === 'output_text' && item.text) texts.push(item.text)
  }
  return { data, text: texts.join('\n').trim(), searchCalls }
}

export async function nativeSearch(query, { model, timeoutMs = 60000, signal } = {}) {
  // 实测对比（同一台网关、同一个问题）：
  //   enable_thinking=false 且 tool_choice=auto   → 0.6s 但根本没搜，数字是编的
  //   enable_thinking=true                        → 23–44s，搜到了（2854 个思考 token 全花在"要不要搜"上）
  //   tool_choice=required 且 enable_thinking=false → 7.5s，18 个来源，数字与多源一致 ✅
  // 强制工具调用让它不必纠结，直接搜。
  const prompt = domainText('native.searchPrompt', query)
  const { data, text, searchCalls } = await responses({
    model,
    input: prompt,
    tools: [{ type: 'web_search' }],
    toolChoice: 'required',
    maxOutputTokens: 700,
    enableThinking: false,
    timeoutMs,
    signal,
  })
  const citations = (data.output ?? []).flatMap((item) => item.type === 'message' && item.phase !== 'commentary' ? item.content ?? [] : [])
    .flatMap((part) => part.annotations ?? []).filter((entry) => entry?.type === 'url_citation')
  const sources = new Map()
  for (const item of [...citations, ...searchCalls.flatMap((call) => call.action?.sources ?? [])]) {
    const url = sourceUrl(item?.url)?.href
    if (url && !sources.has(url)) sources.set(url, { url, title: typeof item.title === 'string' ? item.title : '' })
  }
  if (!text && !sources.size) throw new Error(domainText('native.emptySearch'))
  return { query, answer: text, sources: [...sources.values()], meta: { billing: data.usage?.x_tools ?? null } }
}

/** Aliyun-hosted MCP service passed straight through the Responses API. */
export async function hostedMcpCall({ serverUrl, serverLabel = 'aliyun', serverProtocol = 'sse', headers, toolInstruction, model }) {
  const { text } = await responses({
    model,
    input: toolInstruction,
    tools: [{ type: 'mcp', server_label: serverLabel, server_url: serverUrl, server_protocol: serverProtocol, headers: headers ?? {} }],
    maxOutputTokens: 1200,
  })
  return { text }
}

/** One-shot JSON call used by memory extraction / dream / proactive decisions. */
export async function jsonTask({ system, user, model, maxTokens = 900, temperature = 0.2, timeoutMs = 45000, schemaHint, signal }) {
  signal?.throwIfAborted()
  const connection = await modelConnection(model)
  const body = {
    model: connection.model,
    messages: [
      { role: 'system', content: domainText('native.jsonPrompt', system, schemaHint ? domainText('native.schema', schemaHint) : '') },
      { role: 'user', content: user },
    ],
    max_tokens: maxTokens,
    temperature,
    ...thinkingOptions(connection.baseUrl),
    response_format: { type: 'json_object' },
  }
  const { content: raw, usage } = await complete({
    ...connection, body,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  })
  return { json: parseJSON(raw), raw, usage }
}

/** Vision call: image (data URL or http) + instruction → parsed JSON. */
export async function upstreamChatWithImage({ model, system, prompt, imageDataUrl, maxTokens = 900, timeoutMs = 90000 }) {
  const connection = await modelConnection(model)
  const { content } = await complete({
    ...connection,
    body: {
      model: connection.model,
      max_tokens: maxTokens,
      temperature: 0.2,
      ...thinkingOptions(connection.baseUrl),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: imageDataUrl } }] },
      ],
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  return parseJSON(content)
}

export function parseJSON(text) {
  const s = String(text ?? '').trim()
  const attempts = [s, s.replace(/^```(?:json)?/i, '').replace(/```$/m, '').trim()]
  const brace = /\{[\s\S]*\}|\[[\s\S]*\]/.exec(s)
  if (brace) attempts.push(brace[0])
  for (const a of attempts) {
    try {
      return JSON.parse(a)
    } catch {}
  }
  log.warn(domainText('native.parseFailed'), s.slice(0, 160))
  return null
}
