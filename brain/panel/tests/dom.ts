/** A DOM node in one line, for test failures: `<textarea#id.class>`, `#text "…"`, `#document`. */
export function nodeLabel(node: Node): string {
  if (node instanceof Element) {
    const id = node.id ? `#${node.id}` : ''
    const classes = typeof node.className === 'string' ? node.className.trim().split(/\s+/).filter(Boolean) : []
    return `<${node.tagName.toLowerCase()}${id}${classes.map((c) => `.${c}`).join('')}>`
  }
  if (node.nodeType === Node.TEXT_NODE) return `#text ${JSON.stringify((node.textContent ?? '').slice(0, 40))}`
  return node.nodeName
}
