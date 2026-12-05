/**
 * 插件配置层（DSH_HOME/memory-refine.config.json）。
 *
 * 所有用户个性化口径（海域分栏、起始日期、忽略目录、角色称呼）都收在这里；
 * 没配时一律走中性默认值，保证新用户开箱即用，不在源码里写死私人文件名。
 *
 * 每次读盘不缓存：文件极小，读一次开销可忽略，同时避免同毫秒连写读到旧值。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const DSH_HOME = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
export const CONFIG_FILE = join(DSH_HOME, 'memory-refine.config.json')

const DEFAULT_ROLES = {
  user: '用户',
  assistant: '助手',
  gatherUser: '👤 用户',
  gatherAssistant: '🤖 助手',
}

/** 读取原始 JSON 对象；文件不存在或损坏时返回空对象，不阻断主流程。 */
function readRawJson() {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 读取归一化后的插件配置。
 * 任何字段缺省或格式非法时都安全回落到默认值，保证「配置残缺也不拖垮功能」。
 */
export function readConfig() {
  const raw = readRawJson()

  const skipDirs = Array.isArray(raw.skipDirs)
    ? raw.skipDirs.map((x) => String(x ?? '').trim()).filter(Boolean)
    : []

  const seaStart =
    typeof raw.seaStart === 'string' && Number.isFinite(Date.parse(raw.seaStart))
      ? raw.seaStart.trim()
      : null

  const seaLayers = Array.isArray(raw.seaLayers)
    ? raw.seaLayers
        .filter((item) => item && typeof item === 'object' && typeof item.file === 'string' && item.file.trim())
        .map((item, i) => ({
          id: String(item.id || `layer_${i + 1}`).trim(),
          file: item.file.trim(),
          label: String(item.label || item.file).trim(),
          zone: String(item.zone || '').trim(),
          color: String(item.color || '#4ea8de').trim(),
          hint: String(item.hint || '').trim(),
        }))
    : null

  const r = raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles) ? raw.roles : {}
  const user = typeof r.user === 'string' && r.user.trim() ? r.user.trim() : DEFAULT_ROLES.user
  const assistant =
    typeof r.assistant === 'string' && r.assistant.trim() ? r.assistant.trim() : DEFAULT_ROLES.assistant
  const gatherUser =
    typeof r.gatherUser === 'string' && r.gatherUser.trim() ? r.gatherUser.trim() : r.user ? user : DEFAULT_ROLES.gatherUser
  const gatherAssistant =
    typeof r.gatherAssistant === 'string' && r.gatherAssistant.trim()
      ? r.gatherAssistant.trim()
      : r.assistant
        ? assistant
        : DEFAULT_ROLES.gatherAssistant

  return {
    autoRecall: raw.autoRecall !== false,
    skipDirs,
    seaStart,
    seaLayers,
    roles: { user, assistant, gatherUser, gatherAssistant },
  }
}

/**
 * 局部更新配置文件（读-合并-写）。
 * 面板切 autoRecall 开关时，必须保留用户配置好的 seaLayers / skipDirs 等字段，不能整份覆盖掉。
 * 若磁盘上已有配置文件但 JSON 损坏，拒绝盲覆盖，以免把用户手改的配置抹掉。
 */
export function updateConfig(patch) {
  let base = {}
  if (existsSync(CONFIG_FILE)) {
    const raw = readFileSync(CONFIG_FILE, 'utf8')
    if (raw.trim() !== '') {
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        throw new Error(`配置文件 ${CONFIG_FILE} 不是合法 JSON，拒绝覆盖（${err?.message ?? err}）`)
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`配置文件 ${CONFIG_FILE} 根节点必须是 JSON 对象，拒绝覆盖。`)
      }
      base = parsed
    }
  }
  const next = { ...base, ...patch }
  mkdirSync(dirname(CONFIG_FILE), { recursive: true })
  writeFileSync(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}
