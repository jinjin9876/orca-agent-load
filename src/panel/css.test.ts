// Long-text checks (eight languages × dark and light × 300 and 380px) were measured in headless Chrome. This only keeps the
// CSS rules that produced that result from being removed.
import { readFile } from 'node:fs/promises'
import { assert, test } from 'orca/testing'

const css = () => readFile(new URL('./panel.css', import.meta.url), 'utf8')

test('Japanese and Chinese break between characters without punctuation starting a line (only Korean breaks by word)', async () => {
  const text = await css()
  assert.match(text, /html:lang\(ja\) body, html:lang\(zh\) body \{ word-break: normal; line-break: strict; \}/)
  assert.match(text, /word-break: keep-all/)
})

test('header, tabs and period buttons wrap instead of overflowing in a narrow width', async () => {
  const text = await css()
  assert.match(text, /header \{[^}]*flex-wrap: wrap/)
  assert.match(text, /nav \{[^}]*flex-wrap: wrap/)
  assert.match(text, /\.seg \{[^}]*flex-wrap: wrap/)
  assert.match(text, /\.fresh \{ position: relative; margin-left: auto; \}/)
  assert.match(text, /@media \(max-width: 339px\) \{ \.seg button \{ padding: 0 6px; \} \}/)
})
