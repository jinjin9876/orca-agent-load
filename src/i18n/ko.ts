// Korean text, one file per area (ko/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './ko/common'
import controls from './ko/controls'
import err from './ko/err'
import extras from './ko/extras'
import help from './ko/help'
import now from './ko/now'
import setup from './ko/setup'
import space from './ko/space'
import wait from './ko/wait'
import work from './ko/work'

export const KO: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
