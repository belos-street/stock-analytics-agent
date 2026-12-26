/**
 * P5 spike：OpenAI 兼容的回放模型服务器。
 * 真实 LLM 在 temperature≈0 下也不保证确定性（S1 判据），这里用本地 HTTP 服务
 * 按脚本逐条回放 chat/completions 响应（支持流式 SSE 与 tool_calls），
 * 让 createInvestAgent / ChatOpenAI 走真实请求链路，无需改 src 代码。
 */

export interface ReplayToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface ReplayStep {
  /** 最终文本回答（流式时按 chunkSize 切片发送） */
  text?: string
  /** 本轮返回的工具调用（有则优先于 text） */
  toolCalls?: ReplayToolCall[]
}

export interface ReplayServer {
  baseURL: string
  requests: Array<Record<string, unknown>>
  stop: () => void
}

/** 启动回放服务器；把 OPENAI_BASE_URL / OPENAI_API_KEY / DEFAULT_MODEL 指到它 */
export function startReplayServer(steps: ReplayStep[]): ReplayServer {
  const requests: Array<Record<string, unknown>> = []
  let index = 0

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (!url.pathname.endsWith('/chat/completions')) {
        return new Response('not found', { status: 404 })
      }
      const body = (await req.json()) as Record<string, unknown>
      requests.push(body)
      const step = steps[index]
      const responseId = `chatcmpl-spike-${index}`
      index += 1
      if (!step) {
        return new Response('replay steps exhausted', { status: 500 })
      }
      const stream = body.stream === true
      if (stream) {
        return new Response(sseBody(step, responseId), {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          }
        })
      }
      return new Response(JSON.stringify(jsonBody(step, responseId)), {
        headers: { 'Content-Type': 'application/json' }
      })
    }
  })

  return {
    baseURL: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true)
  }
}

/** 把进程环境指向回放服务器（createInvestAgent 从 env 读配置） */
export function useReplayEnv(baseURL: string): void {
  process.env.OPENAI_API_KEY = 'spike-replay-key'
  process.env.DEFAULT_MODEL = 'replay-model'
  process.env.OPENAI_BASE_URL = baseURL
  process.env.OPENAI_APPEND_V1 = 'false'
}

function splitChunks(text: string, size = 8): string[] {
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size))
  }
  return chunks
}

function baseChunk(id: string): Record<string, unknown> {
  return {
    id,
    object: 'chat.completion.chunk',
    created: 1790000000,
    model: 'replay-model'
  }
}

/** 构造流式 SSE 响应体：文本切片或 tool_calls 参数分片，最后 [DONE] */
function sseBody(step: ReplayStep, id: string): string {
  const lines: string[] = []
  const send = (payload: Record<string, unknown>) => {
    lines.push(`data: ${JSON.stringify(payload)}\n\n`)
  }

  if (step.toolCalls && step.toolCalls.length > 0) {
    const first = baseChunk(id)
    send({
      ...first,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            content: null,
            tool_calls: step.toolCalls.map((call, i) => ({
              index: i,
              id: call.id,
              type: 'function',
              function: {
                name: call.name,
                arguments: JSON.stringify(call.args)
              }
            }))
          },
          finish_reason: null
        }
      ]
    })
    send({
      ...baseChunk(id),
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
    })
  } else {
    const text = step.text ?? ''
    const chunks = splitChunks(text)
    chunks.forEach((chunk, i) => {
      send({
        ...baseChunk(id),
        choices: [
          {
            index: 0,
            delta:
              i === 0
                ? { role: 'assistant', content: chunk }
                : { content: chunk },
            finish_reason: null
          }
        ]
      })
    })
    send({
      ...baseChunk(id),
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    })
  }
  lines.push('data: [DONE]\n\n')
  return lines.join('')
}

/** 构造非流式 JSON 响应体 */
function jsonBody(step: ReplayStep, id: string): Record<string, unknown> {
  const message = step.toolCalls?.length
    ? {
        role: 'assistant',
        content: null,
        tool_calls: step.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) }
        }))
      }
    : { role: 'assistant', content: step.text ?? '' }
  return {
    id,
    object: 'chat.completion',
    created: 1790000000,
    model: 'replay-model',
    choices: [
      {
        index: 0,
        message,
        finish_reason: step.toolCalls?.length ? 'tool_calls' : 'stop'
      }
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  }
}
