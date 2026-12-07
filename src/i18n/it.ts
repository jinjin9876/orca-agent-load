// Italian text, one file per area (it/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './it/common'
import controls from './it/controls'
import err from './it/err'
import extras from './it/extras'
import help from './it/help'
import now from './it/now'
import setup from './it/setup'
import space from './it/space'
import wait from './it/wait'
import work from './it/work'

export const IT: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
