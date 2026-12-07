// Finds string literals containing Hangul in TypeScript source, so a test can count screen text left outside keys
// (i18n.test.ts). The typescript package is not available when tests run, so just enough is parsed by hand:
// comments, strings in ', " and ` (code again inside ${ }) and regex literals are told apart.
export interface Hit {
  line: number
  text: string
}

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/
/** after these words a / starts a regex, not a division */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'else', 'do', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await'])
const WORD = /[A-Za-z0-9_$]/

/** every string literal in the code (a template gives one piece between each ${ }) */
export function literals(source: string): Hit[] {
  const hits: Hit[] = []
  const lineAt = (at: number) => source.slice(0, at).split('\n').length
  const add = (from: number, to: number) => {
    const text = source.slice(from, to)
    hits.push({ line: lineAt(from), text })
  }
  let i = 0
  /** the last meaningful character or word seen; tells a regex from a division */
  let last = ''
  /** when ( opens, was it preceded by if/while/for/with; after that ) a / is a regex */
  const parens: boolean[] = []
  let regexAfterParen = false
  /** brace depth where each ${ was opened */
  const templates: number[] = []
  let depth = 0

  const regexAllowed = (): boolean => {
    if (last === '') return true
    if (last === ')') return regexAfterParen
    if (last === ']' || last === '}') return false
    if (WORD.test(last[0])) return BEFORE_REGEX.has(last)
    return true
  }
  /** Reads template text from i, stopping after the closing ` or after opening a ${ . */
  const template = () => {
    const from = i
    while (i < source.length) {
      const c = source[i]
      if (c === '\\') i += 2
      else if (c === '`') {
        add(from, i)
        i++
        last = '`'
        return
      } else if (c === '$' && source[i + 1] === '{') {
        add(from, i)
        i += 2
        templates.push(depth)
        depth++
        last = '{'
        return
      } else i++
    }
    add(from, source.length)
  }
  const quoted = (quote: string) => {
    const from = ++i
    while (i < source.length && source[i] !== quote && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1
    add(from, Math.min(i, source.length))
    i++
    last = quote
  }

  while (i < source.length) {
    const c = source[i]
    const next = source[i + 1]
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end < 0 ? source.length : end + 2
    } else if (c === '"' || c === "'") quoted(c)
    else if (c === '`') {
      i++
      template()
    } else if (c === '/' && regexAllowed()) {
      i++
      let inClass = false
      while (i < source.length && source[i] !== '\n' && (inClass || source[i] !== '/')) {
        if (source[i] === '\\') i++
        else if (source[i] === '[') inClass = true
        else if (source[i] === ']') inClass = false
        i++
      }
      i++
      while (i < source.length && WORD.test(source[i])) i++
      last = '/re/'
    } else if (c === '}' && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
      templates.pop()
      depth--
      i++
      template()
    } else if (WORD.test(c)) {
      const from = i
      while (i < source.length && WORD.test(source[i])) i++
      last = source.slice(from, i)
    } else {
      if (c === '{') depth++
      else if (c === '}') depth--
      else if (c === '(') parens.push(['if', 'while', 'for', 'with'].includes(last))
      else if (c === ')') regexAfterParen = parens.pop() ?? false
      if (c.trim() !== '') last = c
      i++
    }
  }
  return hits
}

/** only those containing Hangul */
export const hangulStrings = (source: string): Hit[] => literals(source).filter((hit) => HANGUL.test(hit.text))
