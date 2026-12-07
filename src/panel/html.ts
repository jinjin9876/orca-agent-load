// HTML with safely inserted text, and a function that redraws only what changed.
export class Html {
  constructor(readonly text: string) {}
}
type Part = Html | string | number | false | null | undefined | readonly Part[]

const ESCAPE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
function put(part: Part): string {
  if (part instanceof Html) return part.text
  if (Array.isArray(part)) return part.map(put).join('')
  if (part === false || part === null || part === undefined) return ''
  return String(part).replace(/[&<>"']/g, (c) => ESCAPE[c])
}
/** Every inserted value becomes text. Only what html`` built goes in as is. */
export function html(text: TemplateStringsArray, ...parts: Part[]): Html {
  return new Html(text.reduce((out, piece, i) => out + put(parts[i - 1]) + piece))
}

const keyOf = (node: Node) => (node instanceof Element ? node.getAttribute('data-k') : null)

/** Existing elements are patched so focus, hover and tooltips survive a redraw every 3 seconds. Same data-k, same element. */
function patch(old: Element, next: Element): void {
  // The open attribute showModal added to a dialog is not in the new text. Removing it would close the box on every redraw.
  // The style of a help box (its position) was also added after drawing. Removing it would briefly lift the height limit
  // and jump the scroll inside the box to the top.
  const kept = (name: string) => (name === 'open' && old.nodeName === 'DIALOG') || (name === 'style' && old.classList.contains('help-tip'))
  for (const { name } of Array.from(old.attributes)) if (!next.hasAttribute(name) && !kept(name)) old.removeAttribute(name)
  for (const { name, value } of Array.from(next.attributes)) if (old.getAttribute(name) !== value) old.setAttribute(name, value)
  const keyed = new Map(Array.from(old.childNodes).map((n) => [keyOf(n), n]))
  let at = old.firstChild
  for (const want of Array.from(next.childNodes)) {
    const key = keyOf(want)
    const same = (key && keyed.get(key)) || (at && !keyOf(at) && !key ? at : null)
    if (same && same.nodeType === want.nodeType && same.nodeName === want.nodeName) {
      if (same === at) at = same.nextSibling
      else old.insertBefore(same, at)
      if (same instanceof Element) patch(same, want as Element)
      else if (same.nodeValue !== want.nodeValue) same.nodeValue = want.nodeValue
    } else old.insertBefore(want, at)
  }
  while (at) {
    const gone = at
    at = at.nextSibling
    gone.remove()
  }
}

export function draw(root: HTMLElement, view: Html): void {
  const next = document.createElement('template')
  next.innerHTML = `<div>${view.text}</div>`
  const focused = document.activeElement?.getAttribute('data-k')
  const body = next.content.firstElementChild!
  for (const { name, value } of Array.from(root.attributes)) body.setAttribute(name, value)
  patch(root, body)
  // A select the user chose does not follow the selected attribute. If saving failed or another window changed it, set the
  // current value back.
  root.querySelectorAll<HTMLSelectElement>('select[data-now]').forEach((select) => {
    if (select.value !== select.dataset.now) select.value = select.dataset.now!
  })
  // Moving an element when row order changes drops focus.
  if (focused && document.activeElement?.getAttribute('data-k') !== focused) {
    root.querySelector<HTMLElement>(`[data-k="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true })
  }
}
