// Observe Sub-Agent requests without imposing a deadline beyond the shared main-chat transport.
function formatSubAgentError(error, apiKey = '') {
  const status = Number(error?.status || error?.response?.status)
  const code = String(error?.code || error?.cause?.code || error?.name || 'request_failed')
  const category = status === 401 ? 'unauthorized' : status === 429 ? 'rate_limited'
    : status >= 500 ? 'provider_error' : /timeout|timedout/i.test(code) ? 'timeout'
      : /connection|network|fetch|econn|enet|socket/i.test(code + ' ' + (error?.message || '')) ? 'network_error' : 'request_failed'
  let message = String(error?.message || (typeof error === 'string' ? error : 'No error detail available'))
  for (const secret of String(apiKey).split(/[\s,]+/).filter(Boolean)) message = message.split(secret).join('[REDACTED]')
  message = message.replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]').replace(/sk-[\w-]+/g, '[REDACTED]')
  message = message.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[IMAGE DATA REDACTED]')
  return `${Number.isFinite(status) && status >= 100 ? `HTTP ${status} / ` : ''}${category} (${code}): ${message.slice(0, 1000)}`
}

async function requestSubAgentCompletion(request, params, log, { progressMs = 15_000 } = {}) {
  const controller = new AbortController()
  const started = Date.now()
  const parentSignal = params.signal
  let progress, onAbort
  const interrupted = new Promise((_, reject) => {
    onAbort = () => {
      const error = new Error('Sub-Agent execution aborted by user.')
      error.name = 'AbortError'
      reject(error)
      controller.abort(error)
    }
    if (parentSignal?.aborted) { onAbort(); return }
    parentSignal?.addEventListener('abort', onAbort, { once: true })
  })
  log('[Request] Waiting for model response; using the main-chat transport/SDK policy, with no extra Sub-Agent time limit.')
  progress = setInterval(() => log(`[Waiting] Model response pending for ${Math.floor((Date.now() - started) / 1000)}s; not stopped.`), progressMs)
  progress.unref?.()
  try {
    const result = await Promise.race([
      interrupted,
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason
        return request({ ...params, signal: controller.signal })
      })
    ])
    log(`[Response] Model responded after ${((Date.now() - started) / 1000).toFixed(1)}s.`)
    return result
  } catch (error) {
    if (parentSignal?.aborted) log('[Stop] Model request cancelled by user.')
    else log(`[Request Failed] ${formatSubAgentError(error, params.apiKey)}`)
    throw error
  } finally {
    clearInterval(progress)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}


// Headless workers use the already inspected native payload, not nativeImage/Canvas.
// Keep attachments structured so provider adapters never receive image bytes as text.
function buildSubAgentImageMessage(result, toolCallId) {
  const entries = Array.isArray(result?.images) ? result.images : [result]
  if (entries.length > 10) return null
  const content = [{ type: 'text', text: `Images from view_image tool call ${toolCallId}, in successful input order:` }]
  const maxImageBytes = 20 * 1024 * 1024
  let remaining = 2 * maxImageBytes
  for (const entry of entries) {
    const { encodedBytes, mimeType, detail } = entry?.image || {}
    if (entry?.__anywhereToolResult !== 'image' || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) continue
    if (typeof encodedBytes !== 'string' || !encodedBytes.length || encodedBytes.length % 4 !== 0 || encodedBytes.length > Math.ceil(maxImageBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedBytes)) continue
    const bytes = (encodedBytes.length * 3) / 4 - (encodedBytes.endsWith('==') ? 2 : encodedBytes.endsWith('=') ? 1 : 0)
    if (bytes > maxImageBytes || bytes > remaining) continue
    remaining -= bytes
    content.push({ type: 'image_url', image_url: { url: `data:${mimeType};base64,${encodedBytes}`, detail: detail === 'original' ? 'original' : 'high' } })
  }
  return content.length > 1 ? { role: 'user', content } : null
}

module.exports = { formatSubAgentError, requestSubAgentCompletion, buildSubAgentImageMessage };
