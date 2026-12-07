// Simplified Chinese text, one file per area (zh-CN/<area>.ts). A new area adds one line here.
import type { Dict } from './index'
import common from './zh-CN/common'
import controls from './zh-CN/controls'
import err from './zh-CN/err'
import extras from './zh-CN/extras'
import help from './zh-CN/help'
import now from './zh-CN/now'
import setup from './zh-CN/setup'
import space from './zh-CN/space'
import wait from './zh-CN/wait'
import work from './zh-CN/work'

export const ZH_CN: Dict = { ...common, ...controls, ...err, ...extras, ...help, ...now, ...setup, ...space, ...wait, ...work }
