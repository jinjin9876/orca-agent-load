// Japanese text, one file per area (ja/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './ja/common'
import controls from './ja/controls'
import err from './ja/err'
import extras from './ja/extras'
import help from './ja/help'
import now from './ja/now'
import setup from './ja/setup'
import space from './ja/space'
import wait from './ja/wait'
import work from './ja/work'

export const JA: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
