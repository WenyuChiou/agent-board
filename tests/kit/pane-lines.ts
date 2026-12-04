// Flattens a rendered Claude Code pane element tree into non-empty visible display lines (#2147).
type PaneNode = {
  type?: string
  props?: { label?: unknown; placeholder?: unknown; flexDirection?: unknown }
  children?: unknown[]
}

const inlineText = (node: unknown): string => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(inlineText).join('')
  if (typeof node !== 'object') return ''
  const item = node as PaneNode
  const children = (item.children ?? []).map(inlineText).join('')
  if (item.type === 'Button' || item.type === 'Link') return String(item.props?.label ?? children)
  if (item.type === 'Input') return String(item.props?.placeholder ?? 'input')
  return children
}

export const paneLines = (node: unknown): string[] => {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node).trim()
    return text === '' ? [] : text.split('\n').filter(line => line.trim() !== '')
  }
  if (Array.isArray(node)) return node.flatMap(paneLines)
  if (typeof node !== 'object') return []
  const item = node as PaneNode
  if (item.type === 'Text' || item.type === 'Button' || item.type === 'Link' || item.type === 'Input') {
    const text = inlineText(item).trim()
    return text === '' ? [] : text.split('\n').filter(line => line.trim() !== '')
  }
  const childLines = (item.children ?? []).flatMap(paneLines)
  if (item.props?.flexDirection === 'row') {
    const joined = childLines.join(' ').replace(/\s+/g, ' ').trim()
    return joined === '' ? [] : [joined]
  }
  return childLines
}
