// German text, one file per area (de/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './de/common'
import controls from './de/controls'
import err from './de/err'
import extras from './de/extras'
import help from './de/help'
import now from './de/now'
import setup from './de/setup'
import space from './de/space'
import wait from './de/wait'
import work from './de/work'

export const DE: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
