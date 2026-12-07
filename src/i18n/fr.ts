// French text, one file per area (fr/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './fr/common'
import controls from './fr/controls'
import err from './fr/err'
import extras from './fr/extras'
import help from './fr/help'
import now from './fr/now'
import setup from './fr/setup'
import space from './fr/space'
import wait from './fr/wait'
import work from './fr/work'

export const FR: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
