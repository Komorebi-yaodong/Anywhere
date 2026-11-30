import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const desktop = await fs.stat(new URL('../main/core', import.meta.url)).then(() => true, () => false)
const base = new URL(desktop ? '../main/core/' : '../src/', import.meta.url)
const read = name => fs.readFile(new URL(name, base), 'utf8')
const { buildSubAgentImageMessage, prepareSubAgentImageMessage, formatSubAgentError, requestSubAgentCompletion } = await import(new URL('subAgentRequest.js', base))
const registry = await read('mcp.js')
const builtin = await read('mcp_builtin.js')
const span = (source, start, end) => {
  const index = source.indexOf(start)
  const stop = source.indexOf(end, index + start.length)
  assert.ok(index >= 0 && stop > index, start)
  return source.slice(index, stop)
}
const resolve = span(registry, 'function resolveSubAgentTool(', 'async function invokeMcpTool(').replace(/export\s*$/, '')
const dispatchStart = registry.indexOf('async function invokeMcpTool(')
const dispatchEnd = registry.indexOf('\n}', dispatchStart) + 2
const dispatch = registry.slice(dispatchStart, dispatchEnd)
const runner = span(builtin, 'async function runSubAgent(', '// --- Execution Handlers ---').replace("await import('./mcp.js')", "require('./mcp.js')")
const superagentSchema = span(builtin, '    "builtin_superagent": [', '    "builtin_tasks": [')
const managementNames = Array.from(superagentSchema.matchAll(/name: "([a-z_]+)"/g), m => m[1])
assert.ok(managementNames.includes('summon_agent') && managementNames.includes('rerun_subagent'))
const block = (name, text, detail = 'high', mimeType = 'image/png') => ({
  __anywhereToolResult: 'image',
  image: { encodedBytes: Buffer.from(text).toString('base64'), mimeType, detail },
  display: { text: name }
})
const first = block('first.png', 'img one')
const last = block('last.webp', 'img three', 'original', 'image/webp')
const batch = { __anywhereToolResult: 'image', total: 3, images: [first, last], display: { text: '[2] Failed to read.' } }
assert.equal(buildSubAgentImageMessage(first, 'single').content.length, 2)
assert.equal(buildSubAgentImageMessage({...batch, images: Array(10).fill(first)}, 'max').content.length, 11)
assert.equal(buildSubAgentImageMessage({...batch, images: Array(11).fill(first)}, 'limit'), null)
assert.equal(buildSubAgentImageMessage({...batch, images: [block('test.svg', 'invalid', 'high', 'image/svg+xml')]}, 'bad'), null)
assert.doesNotMatch(formatSubAgentError(new Error('Invalid data:image/png;base64,Zm9vYmFy')), /Zm9vYmFy/)
const toolInfo = (rawName, sourceServerId, options = {}) => ({
  rawName, sourceServerId, enabled: true, schema: {type: 'object'}, isBuiltin: true, ...options,
  serverConfig: { id: 'untrusted-config-identifier' }
})
const aliasByTool = name => `${name}_alias`
const enabled = new Map(managementNames.map(name => [aliasByTool(name), toolInfo(name, 'builtin_superagent')]))
enabled.set('view_image_alias', toolInfo('view_image', 'builtin_filesystem'))
enabled.set('view_single', toolInfo('view_image', 'builtin_filesystem'))
enabled.set('read_note', toolInfo('read_file', 'builtin_filesystem'))
enabled.set('read_stale', toolInfo('read_file', 'builtin_filesystem'))
enabled.set('read_disabled', toolInfo('read_file', 'builtin_filesystem', {enabled: false}))
enabled.set('not_granted', toolInfo('read_file', 'builtin_filesystem'))
enabled.set('list_agents', toolInfo('list_agents', 'external-test', {
  isBuiltin: false, isPersistent: true, instance: {call: async () => 'External same-name tool result.'}
}))
const byAlias = [...enabled.keys(), 'unregistered']
const allTools = byAlias.map(name => ({type: 'function', function: {name, parameters: {type: 'object'}}}))
const grants = byAlias.filter(name => name !== 'not_granted')
let apiType
let calls = []
let requests = []
let logs = []
let mode = 'normal'
let parent
const call = (name, id = name, args = {}) => ({id, type: 'function', function: {name, arguments: JSON.stringify(args)}})
const toolCalls = () => mode === 'abort'
  ? [call('view_image_alias', 'first'), call('read_note', 'must-not-execute')]
  : [call('view_image_alias', 'batch'), call('read_note'), call('view_single', 'single', {single: true}),
      call('list_agents'), call('read_stale'), call('read_disabled'), call('not_granted'), call('unregistered'),
      ...managementNames.map(name => call(aliasByTool(name)))]
const data = { getConfig: async () => ({config: {}}), resolveDefaultAssistantModel: () => 'fixture|vision' }
let exports
const context = vm.createContext({
  ...data, prepareSubAgentImageMessage, formatSubAgentError, requestSubAgentCompletion,
  getSessionKey: value => value || 'global',
  getSessionRuntime: key => ({fullToolInfoMap: key === 'fixture-window' ? enabled : new Map()}),
  fullToolInfoMap: enabled,
  invokeBuiltinTool: async (name, args, signal, context) => {
    assert.equal(context?.senderId, 'fixture-window')
    calls.push(name)
    if (name === 'view_image') {
      if (mode === 'abort') parent.abort()
      return args.single ? first : batch
    }
    assert.equal(name, 'read_file')
    return 'Text note.'
  },
  normalizeMcpTimeoutSeconds: () => 30,
  resolveProviderConfigByModel: () => ({baseUrl: 'https://fixture.invalid', apiKey: 'fixture-only', modelName: 'vision', apiType}),
  require: name => name === './data.js' ? data : exports,
  createChatCompletion: async params => {
    requests.push(JSON.parse(JSON.stringify(params)))
    if (requests.length === 1) {
      // Alias rebound after grant; it must not dispatch even if still present in the request.
      enabled.set('read_stale', toolInfo('read_file', 'builtin_filesystem'))
      const tools = toolCalls()
      return apiType === 'responses' || apiType === 'codex'
        ? {output: tools.map(({id, function: fn}) => ({type: 'function_call', call_id: id, ...fn}))}
        : {choices: [{message: {role: 'assistant', content: null, tool_calls: tools}}]}
    }
    return apiType === 'responses' || apiType === 'codex'
      ? {output: [{type: 'message', content: [{type: 'output_text', text: 'Synthetic result.'}]}]}
      : {choices: [{message: {role: 'assistant', content: 'Synthetic result.'}}]}
  }
})
exports = vm.runInContext(`${resolve}\n${dispatch}\n;({resolveSubAgentTool, invokeMcpTool})`, context)
const run = vm.runInContext(`${runner}\n;runSubAgent`, context)
const compressedUrl = 'data:image/png;base64,YQ=='
let codecCalls = 0
const fixtureOptimizer = async (result, signal) => {
  assert.equal(signal, parent.signal)
  assert.ok(result.image.encodedBytes)
  codecCalls++
  // Keep one original to cover a mixed optimized/unoptimized batch.
  return { dataUrl: result.image.mimeType === 'image/png' ? compressedUrl : 'data:image/png;base64,' + 'AAAA'.repeat(40) }
}
const launch = () => run({ task: 'Inspect fixture images', tools: grants }, {
  senderId: 'fixture-window', tools: allTools, onUpdate: text => logs.push(text), optimizeSubAgentImage: fixtureOptimizer
}, parent.signal)
for (const protocol of ['chat_completions', 'responses', 'codex', 'claude']) {
  apiType = protocol
  codecCalls = 0
  calls = []; requests = []; logs = []; parent = new AbortController()
  assert.equal(await launch(), 'Synthetic result.')
  assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['view_image_alias', 'view_single', 'read_note', 'read_stale', 'list_agents'])
  assert.deepEqual(calls, ['view_image', 'read_file', 'view_image'])
  const next = requests[1].messages
  const resultCount = toolCalls().length
  assert.equal(next[2].role, 'assistant')
  const results = next.slice(3, 3 + resultCount)
  assert.ok(results.every(item => item.role === 'tool' && typeof item.content === 'string'))
  assert.match(results[0].content, /2 image\(s\) attached/)
  assert.match(results[3].content, /External same-name tool result/)
  assert.match(results[4].content, /no longer available/)
  assert.ok(results.slice(5).every(item => item.content.includes('not granted')))
  const images = next.slice(3 + resultCount)
  assert.deepEqual(images.map(item => item.content.length), [3, 2])
  assert.deepEqual(images[0].content.slice(1).map(item => item.image_url.detail), ['high', 'original'])
  assert.equal(codecCalls, 3)
  assert.equal(images[0].content[1].image_url.url, compressedUrl)
  assert.equal(images[1].content[1].image_url.url, compressedUrl)
  assert.match(logs.join(''), /Canvas optimization saved/)
  assert.match(images[0].content[2].image_url.url, /^data:image\/webp;base64,/)
  assert.doesNotMatch(JSON.stringify(results) + logs.join(''), /data:image|encodedBytes/)
}
mode = 'abort'; calls = []; requests = []; logs = []; parent = new AbortController()
await assert.rejects(launch(), {name: 'AbortError'})
assert.equal(requests.length, 1)
assert.deepEqual(calls, ['view_image'])
console.log('PASS Sub-Agent vision: production runner bindings, image batches, tool order, deny/rebind and abort')

const cancelled = new AbortController()
const pendingCompression = prepareSubAgentImageMessage(first, 'cancel', () => new Promise(() => {}), cancelled.signal)
cancelled.abort()
await assert.rejects(pendingCompression, {name: 'AbortError'})
const fallbackLogs = []
const fallback = await prepareSubAgentImageMessage(first, 'fallback', () => Promise.reject(new Error('fixture: codec not available')), undefined, line => fallbackLogs.push(line))
assert.equal(fallback.content[1].image_url.url, `data:image/png;base64,${first.image.encodedBytes}`)
assert.match(fallbackLogs.join(''), /used validated originals/)

// Exercise the actual provider adapters over loopback; no user keys or real settings.
const require = createRequire(import.meta.url)
let createChatCompletion
if (desktop) {
  const { build } = require('esbuild')
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('chat.js', base))], bundle: true, platform: 'node',
    format: 'cjs', write: false,
    plugins: [{name: 'loopback-transport', setup(bundler) {
      bundler.onLoad({filter: /[\\/]main[\\/]core[\\/]net\.js$/}, () => ({
        contents: 'export const BRIDGE_UA_HEADER="x-fixture-ua"; export const fetchWithProxy=(input,init)=>fetch(input,init)',
        loader: 'js'
      }))
    }}]
  })
  const bundle = {exports: {}}
  new Function('require', 'module', 'exports', outputFiles[0].text)(require, bundle, bundle.exports)
  ;({createChatCompletion} = bundle.exports)
} else {
  ;({createChatCompletion} = require('../src/chat.js'))
}
const bodies = []
const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  bodies.push(JSON.parse(raw))
  res.writeHead(200, {'content-type': 'application/json'})
  if (req.url.includes('/messages')) {
    res.end(JSON.stringify({id:'fixture', type:'message', role:'assistant', content:[{type:'text', text:'ok'}], usage:{input_tokens:0, output_tokens:0}}))
  } else if (req.url.endsWith('/responses')) {
    res.end(JSON.stringify({id:'fixture', status:'completed', output:[]}))
  } else {
    res.end(JSON.stringify({id:'fixture', choices:[{message:{role:'assistant', content:'ok'}}]}))
  }
})
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const vision = await prepareSubAgentImageMessage(batch, 'fixture-call', async ({image}) => ({dataUrl: image.mimeType === 'image/png' ? compressedUrl : null}))
  const fixtureMessages = [
    {role: 'user', content: 'Inspect fixture'},
    {role: 'assistant', content: null, tool_calls: [call('view_image', 'fixture-call'), call('read_file', 'fixture-read')]},
    {role: 'tool', tool_call_id: 'fixture-call', name: 'view_image', content: 'Two images returned.'},
    {role: 'tool', tool_call_id: 'fixture-read', name: 'read_file', content: 'Synthetic note.'},
    vision
  ]
  for (const protocol of ['chat_completions', 'responses', 'codex', 'claude']) {
    await createChatCompletion({baseUrl: `http://127.0.0.1:${port}${protocol === 'claude' ? '' : '/v1'}`, apiKey: 'fixture-only', model: 'vision-fixture', apiType: protocol, messages: fixtureMessages, stream: false, retryCount: 0})
    const body = bodies.at(-1)
    if (protocol === 'claude') {
      const content = body.messages.at(-1).content
      assert.deepEqual(content.slice(0, 2).map(item => item.type), ['tool_result', 'tool_result'])
      assert.deepEqual(content.filter(item => item.type === 'image').map(item => item.source.data), [compressedUrl.split(',')[1], last.image.encodedBytes])
    } else if (protocol === 'chat_completions') {
      assert.deepEqual(body.messages.slice(-3).map(item => item.role), ['tool', 'tool', 'user'])
      assert.deepEqual(body.messages.at(-1).content.slice(1), vision.content.slice(1))
    } else {
      assert.deepEqual(body.input.slice(-3, -1).map(item => item.type), ['function_call_output', 'function_call_output'])
      assert.deepEqual(body.input.at(-1).content.slice(1).map(item => [item.type, item.image_url]), vision.content.slice(1).map(item => ['input_image', item.image_url.url]))
    }
  }
} finally {
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}
console.log('PASS Sub-Agent vision: loopback OpenAI Chat Completions, Responses, Codex and Claude wire payloads')
