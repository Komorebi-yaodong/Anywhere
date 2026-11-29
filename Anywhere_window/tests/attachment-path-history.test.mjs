import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'

const desktop = new URL('../render/window/App.vue', import.meta.url)
const isDesktop = await fs.stat(desktop).then(() => true, () => false)
const appUrl = isDesktop ? desktop : new URL('../src/App.vue', import.meta.url)
const app = await fs.readFile(appUrl, 'utf8')
const helper = await fs.readFile(new URL('./utils/attachmentPathContext.js', appUrl), 'utf8')
const linkedSource = await fs.readFile(new URL('./utils/linkedUserMessage.js', appUrl), 'utf8')
const chat = await fs.readFile(new URL('./components/ChatMessage.vue', appUrl), 'utf8')
const ref = value => ({ value })
const messages = []
const warnings = []
let parseCalls = 0
const context = vm.createContext({
  fileList: ref([]), prompt: ref(''), sessionMcpServerIds: ref(['builtin_filesystem']),
  currentConfig: ref({mcpServers: {builtin_filesystem: {type: 'builtin', isActive: true}}}),
  showDismissibleMessage: { warning: text => warnings.push(text), error: text => warnings.push(text) },
  window: {api: {parseFileObject: async ({name}) => {
    parseCalls++
    if (name === 'unknown.blob') throw new Error('不支持的文件类型')
    return {type: 'text', text: `file name:${name}\nfile content:\nhello fixture\nfile end`}
  }}},
  scheduleAutoSave() {},
  appendLinkedUserMessage(value) {
    messages.push(context.linked({...value, storageId: `fixture-${messages.length}`, uiId: messages.length + 1}))
  }
})
const extract = (start, end) => {
  const index = app.indexOf(start)
  const stop = app.indexOf(end, index + start.length)
  assert.ok(index >= 0 && stop > index, start)
  return app.slice(index, stop)
}
const sendFile = app.match(/const sendFile = async \(\) => \{[\s\S]*?\n\};/)?.[0]
const append = app.match(/const appendCurrentInputToHistory = async \(\) => \{[\s\S]*?\n\};/)?.[0]
assert.ok(sendFile && append)
const appFunctions = extract('const fileOperationsEnabled', 'const file2fileList')
const bubbleFiles = chat.match(/const formatMessageFile = \(content\) => \{[\s\S]*?\n\};/)?.[0]
assert.ok(bubbleFiles)
vm.runInContext(`${helper.replaceAll('export function', 'function')}
${linkedSource.replaceAll('export function', 'function')}
${appFunctions}
${sendFile}
${append}
${bubbleFiles}
Object.assign(globalThis, {appendCurrentInputToHistory, attachmentPathPart, appendPathOnlyDraft, linked: createLinkedUserMessagePair, formatMessageFile});`, context)

const privatePath = 'E:\\fixture private\\report.zip'
assert.ok(context.appendPathOnlyDraft('report.zip', privatePath, 42, 1))
assert.equal(await context.appendCurrentInputToHistory(), true)
const pathOnly = messages[0]
assert.equal(pathOnly.historyMessage.storageId, pathOnly.uiMessage.storageId)
assert.match(pathOnly.historyMessage.content[0].text, /Local attachment path:/)
assert.ok(pathOnly.historyMessage.content[0].text.includes(privatePath))
assert.doesNotMatch(JSON.stringify(pathOnly.uiMessage), /fixture private/)
assert.deepEqual(Array.from(context.formatMessageFile(pathOnly.uiMessage.content)), ['report.zip'])
assert.equal(parseCalls, 0, 'path-only attachments must never be decoded')

context.fileList.value = [{name: 'notes.txt', path: '/fixture/path with spaces/notes.txt', url: 'synthetic'}]
context.prompt.value = 'Read this'
assert.equal(await context.appendCurrentInputToHistory(), true)
const normal = messages[1]
assert.equal(normal.historyMessage.content.length, 3)
assert.equal(normal.uiMessage.content.length, 2)
assert.equal(normal.historyMessage.content[1].text, normal.uiMessage.content[1].text)
assert.equal(normal.historyMessage.content[2].text.includes('/fixture/path with spaces/notes.txt'), true)

context.fileList.value = [{name: 'unknown.blob', path: '/fixture/unknown.blob', url: 'synthetic'}]
assert.equal(await context.appendCurrentInputToHistory(), true)
assert.deepEqual(Array.from(context.formatMessageFile(messages[2].uiMessage.content)), ['unknown.blob'])
assert.equal(context.attachmentPathPart({name: 'clipboard.png'}, true), null)
assert.equal(context.attachmentPathPart({name: 'a', path: 'https://example.invalid/a'}, true), null)
assert.equal(context.attachmentPathPart({name: 'a', path: '/tmp/bad\npath'}, true), null)

assert.ok(context.appendPathOnlyDraft('report.zip', privatePath, 42, 1))
context.sessionMcpServerIds.value = []
assert.equal(await context.appendCurrentInputToHistory(), false)
assert.equal(context.fileList.value.length, 1)
assert.equal(messages.length, 3)
context.fileList.value = [{name: 'notes.txt', path: privatePath, url: 'synthetic'}]
assert.equal(await context.appendCurrentInputToHistory(), true)
assert.equal(messages[3].historyMessage.content.length, 1)
assert.doesNotMatch(JSON.stringify(messages[3]), /fixture private/)
assert.equal(warnings.length, 1)

const storeUrl = isDesktop ? new URL('../main/core/conversationStore.js', import.meta.url)
  : new URL('../../backend/src/conversationStore.js', import.meta.url)
const storeModule = await import(storeUrl)
const store = storeModule.default ?? storeModule
const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'anywhere-file-path-fixture-'))
try {
  const input = JSON.parse(JSON.stringify({fullHistory: [pathOnly.historyMessage, normal.historyMessage], chat_show: [pathOnly.uiMessage, normal.uiMessage]}))
  const created = await store.createConversation({dirPath, title: 'Synthetic path history', sessionData: input})
  const conversationId = created.descriptor.conversationId
  const opened = await store.openConversation({dirPath, reference: conversationId})
  assert.match(JSON.stringify(opened.sessionData.fullHistory), /fixture private/)
  assert.doesNotMatch(JSON.stringify(opened.sessionData.chat_show), /fixture private/)
  const outbound = await store.getConversationRequestMessages({dirPath, conversationId})
  assert.match(JSON.stringify(outbound.messages), /fixture private/)
  assert.match(JSON.stringify(outbound.messages), /path with spaces/)
  if (isDesktop) {
    const remote = await store.loadRemoteConversationPage({dirPath, conversationId})
    assert.doesNotMatch(JSON.stringify(remote.messages), /fixture private|path with spaces/)
    assert.match(JSON.stringify(remote.messages), /report\.zip/)
  }
} finally {
  await fs.rm(dirPath, {recursive: true, force: true})
}
console.log('PASS local attachment paths: send/disabled/UI separation/SQLite restore/subsequent request')
