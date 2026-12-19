import { domainText } from './domain-language.mjs'

export const isAstra = (baseUrl, model) => baseUrl === 'https://api.openai.com/v1' && model === 'gpt-6.3-astra'

// Only the live tool loop can replay encrypted reasoning. Never serialize it to history or a fallback provider.
export const replayItems = Symbol('response items')

function inputItems(message) {
  const { role, content, tool_calls: calls } = message
  if (role === 'tool') return [{ type: 'function_call_output', call_id: message.tool_call_id, output: content }]
  if (calls) {
    if (message[replayItems]) {
      const accepted = new Set(calls.map(call => call.id))
      return message[replayItems].filter(item => item.type !== 'function_call' || accepted.has(item.call_id))
    }
    return [
      ...(content ? [{ role, content }] : []),
      ...calls.map(call => ({ type: 'function_call', call_id: call.id, ...call.function })),
    ]
  }
  if (!Array.isArray(content)) return [{ role, content }]
  return [{ role, content: content.map(part => part.type === 'image_url'
    ? { type: 'input_image', image_url: part.image_url.url }
    : { type: 'input_text', text: part.text }) }]
}

export function astraRequest(body) {
  const request = {
    model: body.model, store: false, input: body.messages.flatMap(inputItems),
    max_output_tokens: body.max_tokens,
    reasoning: { effort: body.enable_thinking ? 'high' : 'low' },
  }
  if (body.tools) {
    request.tools = body.tools.map(tool => ({ type: 'function', strict: false, ...tool.function }))
    request.tool_choice = body.tool_choice
  }
  if (body.response_format) request.text = { format: body.response_format }
  return request
}

export function astraUsage(usage) {
  return usage ? { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, completion_tokens_details: usage.output_tokens_details } : null
}

export function astraResult(response) {
  if (response?.status !== 'completed' || !Array.isArray(response.output)) {
    throw new Error(domainText('upstream.streamInterrupted'))
  }
  const parts = response.output.filter(item => item.type === 'message' && item.phase !== 'commentary').flatMap(item => {
    if (item.status && item.status !== 'completed') throw new Error(domainText('upstream.streamInterrupted'))
    return item.content
  })
  if (parts.some(part => part.type !== 'output_text' || typeof part.text !== 'string')) {
    throw new Error(domainText('upstream.empty'))
  }
  return {
    content: parts.map(part => part.text).join(''),
    usage: astraUsage(response.usage),
  }
}
