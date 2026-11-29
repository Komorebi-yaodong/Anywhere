// Reuse the existing extracted-file envelope. Both local and remote chat projections
// display its file name rather than the contents, but canonical history keeps the path.
export function localAttachmentPath(value) {
  if (typeof value !== 'string') return ''
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return ''
  }
  return /^(?:[a-z]:[\\/]|\\\\|\/(?!\/))/i.test(value) ? value : ''
}

export function attachmentPathPart(file, includePath) {
  const name = String(file.name || 'attachment').replace(/[\r\n]/g, ' ').slice(0, 240)
  const path = localAttachmentPath(file.path)
  if (includePath && !path) return null
  const content = includePath ? `Local attachment path: ${path}` : '[Local attachment]'
  return { type: 'text', text: `file name:${name}\nfile content:\n${content}\nfile end` }
}

export function isAttachmentPathPart(part) {
  return part?.type === 'text' && /^file name:[^\r\n]+\nfile content:\nLocal attachment path: [^\r\n]+\nfile end$/.test(part.text)
}
