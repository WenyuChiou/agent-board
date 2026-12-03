// Flattens a rendered Claude Code pane element tree into non-empty visible display lines (#2147).
const inlineText = node => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(inlineText).join('')
  if (typeof node !== 'object') return ''
  const children = (node.children ?? []).map(inlineText).join('')
  if (node.type === 'Button' || node.type === 'Link') return String(node.props?.label ?? children)
  if (node.type === 'Input') return String(node.props?.placeholder ?? 'input')
  return children
}

export const paneLines = node => {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node).trim()
    return text === '' ? [] : text.split('\n').filter(line => line.trim() !== '')
  }
  if (Array.isArray(node)) return node.flatMap(paneLines)
  if (typeof node !== 'object') return []
  if (node.type === 'Text' || node.type === 'Button' || node.type === 'Link' || node.type === 'Input') {
    const text = inlineText(node).trim()
    return text === '' ? [] : text.split('\n').filter(line => line.trim() !== '')
  }
  const childLines = (node.children ?? []).flatMap(paneLines)
  if (node.props?.flexDirection === 'row') {
    const joined = childLines.join(' ').replace(/\s+/g, ' ').trim()
    return joined === '' ? [] : [joined]
  }
  return childLines
}
