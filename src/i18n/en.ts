// English text, one file per area (en/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './en/common'
import controls from './en/controls'
import err from './en/err'
import extras from './en/extras'
import help from './en/help'
import now from './en/now'
import setup from './en/setup'
import space from './en/space'
import wait from './en/wait'
import work from './en/work'

export const EN: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
