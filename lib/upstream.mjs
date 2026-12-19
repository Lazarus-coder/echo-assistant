import { domainText } from './domain-language.mjs'
import { astraRequest, astraResult, astraUsage, isAstra } from './astra.mjs'
import { modelCredentials } from './providers.mjs'

// Do not let a local redirect forward the model request to another destination.
export function modelRequestOptions(baseUrl, apiKey) {
  const headers = { 'content-type': 'application/json' }
  if (modelCredentials(baseUrl, apiKey).keyless) return { headers, redirect: 'error' }
  return { headers: { ...headers, authorization: `Bearer ${apiKey}` } }
}

export function isDeepSeek(baseUrl) {
  return /^https:\/\/api\.deepseek\.com(?::443)?(?:\/(?:v1|beta))?\/?$/i.test(baseUrl)
}

export function thinkingOptions(baseUrl, enabled = false, api = 'chat') {
  if (isDeepSeek(baseUrl)) {
    return api === 'responses' ? { reasoning: { effort: enabled ? 'high' : 'none' } } : { thinking: { type: enabled ? 'enabled' : 'disabled' } }
  }
  return enabled || /\/compatible-mode\/v1\/?$/.test(baseUrl) ? { enable_thinking: enabled } : {}
}

/** Streaming model client: yields deltas, returns the assembled turn. */
export async function* streamChat({ body, signal, baseUrl, apiKey, onRetry }) {
  const astra = isAstra(baseUrl, body.model)
  const payload = astra ? astraRequest(body) : { ...body, stream_options: { include_usage: true } }
  let attempt = 0
  while (true) {
    attempt++
    let res
    try {
      res = await fetch(`${baseUrl}/${astra ? 'responses' : 'chat/completions'}`, {
        method: 'POST',
        ...modelRequestOptions(baseUrl, apiKey),
        body: JSON.stringify({ ...payload, stream: true }),
        signal,
      })
    } catch (err) {
      if (signal?.aborted) throw err
      if (attempt < 3) {
        onRetry?.(err, attempt)
        await backoff(attempt, signal)
        continue
      }
      throw err
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      const retryable = res.status === 429 || res.status >= 500
      if (retryable && attempt < 3) {
        onRetry?.(new Error(`HTTP ${res.status}`), attempt)
        await backoff(attempt, signal)
        continue
      }
      const e = new Error(domainText('upstream.httpError', res.status, text.slice(0, 400)))
      e.status = res.status
      e.detail = text
      throw e
    }

    const acc = { content: '', reasoning: '', toolCalls: new Map(), finishReason: null, usage: null, model: body.model, id: null }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let gotAny = false
    let sawDone = false
    const commentary = new Set()
    try {
      frames: while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let boundary
        while ((boundary = /\r?\n\r?\n/.exec(buf))) {
          const frame = buf.slice(0, boundary.index)
          buf = buf.slice(boundary.index + boundary[0].length)
          const payload = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n').trim()
          if (!payload) continue
          if (payload === '[DONE]') { sawDone = true; break frames }
          let chunk
          try {
            chunk = JSON.parse(payload)
          } catch {
            throw new Error(domainText('upstream.frameIncomplete'))
          }
          if (chunk.error) throw new Error(chunk.error.message ?? String(chunk.error))
          gotAny = true
          if (astra) {
            if (chunk.type === 'response.output_item.added' && chunk.item?.phase === 'commentary') commentary.add(chunk.output_index)
            if (chunk.type === 'response.output_text.delta' && !commentary.has(chunk.output_index)) {
              if (typeof chunk.delta !== 'string') throw new Error(domainText('upstream.frameIncomplete'))
              acc.content += chunk.delta
              yield { type: 'delta', text: chunk.delta }
            }
            if (chunk.type === 'response.failed' || chunk.type === 'error') throw new Error(domainText('upstream.streamInterrupted'))
            if (chunk.type === 'response.incomplete') {
              if (chunk.response?.incomplete_details?.reason !== 'max_output_tokens') throw new Error(domainText('upstream.streamInterrupted'))
              acc.usage = astraUsage(chunk.response.usage)
              acc.finishReason = 'length'
              break frames
            }
            if (chunk.type !== 'response.completed') continue
            const response = chunk.response
            const result = astraResult(response)
            if (acc.content && acc.content !== result.content) throw new Error(domainText('upstream.frameIncomplete'))
            Object.assign(acc, result)
            for (const item of response.output) {
              if (item.type !== 'function_call') continue
              if (typeof item.call_id !== 'string' || !item.call_id || typeof item.arguments !== 'string' || item.status !== 'completed' || !body.tools?.some(tool => tool.function.name === item.name)) {
                throw new Error(domainText('upstream.invalidTool'))
              }
              acc.toolCalls.set(acc.toolCalls.size, { id: item.call_id, name: item.name, args: item.arguments })
            }
            if (acc.toolCalls.size) acc.responseItems = response.output
            acc.finishReason = acc.toolCalls.size ? 'tool_calls' : 'stop'
            break frames
          }
          if (chunk.id) acc.id = chunk.id
          if (chunk.model) acc.model = chunk.model
          if (chunk.usage) acc.usage = chunk.usage
          const choice = chunk.choices?.[0]
          if (!choice) continue
          const delta = choice.delta ?? {}
          if (delta.reasoning_content) {
            acc.reasoning += delta.reasoning_content
            yield { type: 'reasoning', text: delta.reasoning_content }
          }
          if (delta.content) {
            acc.content += delta.content
            yield { type: 'delta', text: delta.content }
          }
          for (const tc of delta.tool_calls ?? []) {
            const slot = acc.toolCalls.get(tc.index ?? 0) ?? { id: '', name: '', args: '' }
            if (tc.id) slot.id = tc.id
            if (tc.function?.name) slot.name += tc.function.name
            if (tc.function?.arguments) slot.args += tc.function.arguments
            acc.toolCalls.set(tc.index ?? 0, slot)
            if (tc.function?.name) yield { type: 'tool_pending', name: tc.function.name, tempId: slot.id }
          }
          if (choice.finish_reason) acc.finishReason = choice.finish_reason
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock?.()
    }

    if (!gotAny) {
      if (attempt < 3) {
        onRetry?.(new Error(domainText('upstream.empty')), attempt)
        await backoff(attempt, signal)
        continue
      }
      throw new Error(domainText('upstream.emptyRetry'))
    }
    if ((astra || !sawDone) && !acc.finishReason) throw new Error(domainText('upstream.streamInterrupted'))
    const toolCalls = []
    // A token cap or provider error can truncate even syntactically valid arguments.
    if (!acc.finishReason || acc.finishReason === 'tool_calls') {
      for (const t of acc.toolCalls.values()) {
        let args
        try { args = JSON.parse(t.args) } catch { throw new Error(domainText('upstream.invalidArguments')) }
        if (!t.name || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error(domainText('upstream.invalidTool'))
        const id = t.id || `call_${Date.now()}_${toolCalls.length}`
        if (toolCalls.some((call) => call.id === id)) throw new Error(domainText('upstream.duplicateId'))
        toolCalls.push({ id, name: t.name, args })
      }
      if (acc.finishReason === 'tool_calls' && !toolCalls.length) throw new Error(domainText('upstream.toolMissing'))
    } else if (acc.toolCalls.size && acc.finishReason === 'stop') {
      throw new Error(domainText('upstream.finishMismatch'))
    }
    return { ...(acc.responseItems && { responseItems: acc.responseItems }), content: acc.content, reasoning: acc.reasoning, toolCalls, finishReason: acc.finishReason, usage: acc.usage, model: acc.model }
  }
}

async function backoff(attempt, signal) {
  const ms = 600 * 2 ** (attempt - 1)
  await new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
  })
}

/** Non-streaming single call (used by title/digest generation). */
export async function complete({ body, baseUrl, apiKey, signal, redirect }) {
  const astra = isAstra(baseUrl, body.model)
  const res = await fetch(`${baseUrl}/${astra ? 'responses' : 'chat/completions'}`, {
    method: 'POST',
    redirect,
    ...modelRequestOptions(baseUrl, apiKey),
    body: JSON.stringify(astra ? astraRequest(body) : body),
    signal,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
  const data = await res.json()
  signal?.throwIfAborted()
  if (astra) return astraResult(data)
  return { content: data.choices?.[0]?.message?.content ?? '', usage: data.usage ?? null }
}
