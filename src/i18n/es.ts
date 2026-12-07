// Spanish text, one file per area (es/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './es/common'
import controls from './es/controls'
import err from './es/err'
import extras from './es/extras'
import help from './es/help'
import now from './es/now'
import setup from './es/setup'
import space from './es/space'
import wait from './es/wait'
import work from './es/work'

export const ES: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
