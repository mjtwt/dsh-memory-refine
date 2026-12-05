/**
 * Host half of the memory-refine bundle.
 *
 * Two layers live here:
 *   1. a runtime skill carrying the refinement protocol (no disk effect);
 *   2. seven tools: four are the only path through which this plugin can touch
 *      the user's memory files or the prompt-injection layer, one turns a
 *      session log into refinement material (read-only), one is a
 *      read-only keyword recall that hands back line numbers instead of whole
 *      files (see search.js), and one searches the raw words of past sessions
 *      (see history.js).
 *
 * The write path is deliberately paranoid, because the thing it edits is the
 * one file the user cannot regenerate. Every write goes through:
 *   read -> version check -> dry diff -> **the user is asked, in a real dialog**
 *   -> backup -> write -> read back and compare.
 * If the dialog is unavailable the write is refused outright rather than
 * silently downgraded to an unattended save.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { CONFIG_FILE, readConfig, updateConfig } from './config.js'
import { PROTOCOL } from './protocol.js'
import { deriveWatermark, eventText, gatherEvents, shortSessionId } from './gather.js'
import { makeHistoryTool } from './history.js'
import { injectPick, recall } from './search.js'
import { buildSea } from './sea.js'
import {
  DSH_HOME,
  MEMORY_DIR,
  diffSummary,
  dropBackup,
  list,
  read,
  readRaw,
  relPath,
  remove,
  resolveTarget,
  versionOf,
  write,
} from './memory.js'

export const inject = ['skills', 'tools', 'commands']

const SKILL = {
  name: 'memory-refine',
  description:
    '提炼长期记忆：把长对话里的偏好、约定、稳定事实、行为规则整理成候选条目，由用户逐条点头后才写进记忆文件。',
  whenToUse:
    '当用户说「提炼」「记一下」「更新记忆」「整理一下我们聊过的」，或一轮很长的对话告一段落、出现值得长期保留的内容时。不要每轮对话都调用。',
  source: 'runtime',
  content: PROTOCOL,
  invocation: { modelInvocable: true, userInvocable: true },
}

const LAYER_LABEL = { inject: '注入层', index: '索引', topic: '常记', archive: '存档' }
const MAX_IMPORT_BYTES = 2 * 1024 * 1024

/* ------------------------------------------------------------------ list */

const LIST_TOOL = {
  name: 'memory_list',
  description:
    '列出记忆文件与注入层（AGENTS.md）的层级、大小、行数、修改时间和版本号。改任何记忆之前先用它确认目标文件和版本号。',
  parameters: {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        enum: ['all', 'inject', 'memory'],
        description: 'all=全部（默认）；inject=只看注入层；memory=只看记忆文件',
      },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        home: { type: 'string' },
        memoryDir: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              layer: { type: 'string' },
              size: { type: 'integer' },
              lines: { type: 'integer' },
              mtime: { type: 'string' },
              version: { type: 'string' },
            },
            required: ['path', 'layer', 'size', 'lines', 'mtime', 'version'],
            additionalProperties: false,
          },
        },
      },
      required: ['home', 'memoryDir', 'files'],
      additionalProperties: false,
    },
    render(_args, value) {
      const rows = value.files.map((f) => {
        const label = LAYER_LABEL[f.layer] ?? f.layer
        return `${label}  ${f.path}  ·  ${f.size}B  ${f.lines}行  ${f.mtime}  ${f.version}`
      })
      return [
        {
          type: 'text',
          text: [`DSH_HOME: ${value.home}`, `记忆目录: ${value.memoryDir}`, '', ...rows].join('\n'),
        },
      ]
    },
  },
  async execute(args) {
    return { home: DSH_HOME, memoryDir: MEMORY_DIR, files: list(args?.scope ?? 'all') }
  },
}

/* ------------------------------------------------------------------ read */

export const READ_TOOL = {
  name: 'memory_read',
  description:
    '读取某个记忆文件或注入层文件的正文（分页；不指定 limit 时单次最多给 8KB，超出会明确告诉你）。**为了找某件事不要用它整份翻**——先用 memory_recall 定位到行，再看要不要读。返回的 version 要原样带进 memory_write，用来防止覆盖掉你看过之后别人做的改动。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '如 memory/示例主题.md，或 AGENTS.md' },
      offset: { type: 'integer', description: '起始行（从 1 起），默认 1' },
      limit: { type: 'integer', description: '读多少行，默认 250，上限 2000' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        version: { type: 'string' },
        size: { type: 'integer' },
        lines: { type: 'integer' },
        offset: { type: 'integer' },
        returned: { type: 'integer' },
        bytes: { type: 'integer' },
        capped: { type: 'boolean' },
        truncated: { type: 'boolean' },
        content: { type: 'string' },
      },
      required: [
        'path',
        'version',
        'size',
        'lines',
        'offset',
        'returned',
        'bytes',
        'capped',
        'truncated',
        'content',
      ],
      additionalProperties: false,
    },
    render(_args, value) {
      const last = value.offset + value.returned - 1
      let tail
      if (value.capped) {
        tail = `（本次给到 ${(value.bytes / 1024).toFixed(1)}KB 就停下了，全文 ${value.size}B；要别的位置传 offset）`
      } else {
        tail = value.truncated ? '（后面还有，用 offset 继续）' : '（已到末尾）'
      }
      const head = `# ${value.path} · ${value.size}B · 全文 ${value.lines} 行 · 版本 ${value.version} · 本次第 ${value.offset}–${last} 行 ${tail}`
      return [{ type: 'text', text: `${head}\n\n${value.content}` }]
    },
  },
  async execute(args) {
    const abs = resolveTarget(args?.path)
    if (!existsSync(abs)) throw new Error(`文件不存在：${relPath(abs)}`)
    return read(abs, { offset: args?.offset, limit: args?.limit })
  },
}

/* ---------------------------------------------------------------- recall */

/**
 * 召回工具。只读，不落盘，所以没有确认框，也不需要 expected_version。
 *
 * 它的价值全在返回格式上：给的是「路径:起-止行 + 版本 + 现成的 memory_read
 * 参数」，让模型从「整份读 33KB」变成「读这 5 行」。所以 render 里必须把
 * offset / limit 写出来 —— 否则模型拿到行号还是得自己算。
 */
export const RECALL_TOOL = {
  name: 'memory_recall',
  description:
    '按关键词召回长期记忆里的相关片段（返回现成片段 + 文件路径 + 行号 + 版本号，不返回全文）。用户问"你还记得…吗""之前说过的…""我们定过什么"，或你准备说"没聊过这个"之前，直接用它——不必等用户点名要查。**它返回的片段通常已经够回答，看完直接答，不要再 memory_read 复读一遍**；只有片段被标了「截断」、或答案明显落在片段之外，才用返回的 offset 读那几行。任何情况下都不要整份 memory_read。存档层默认不参与，要翻旧版显式传 scope:"all"。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          '关键词或短语，越短越准。取问题里的**实体词**，不要拿整句去搜：「你还记得那次算缓存命中率的事吗」→ 查「缓存命中」。**一个词只查一次**——查了「沙盘验收」就别再串一个「沙盘」，后者是前者的前缀，返回的段六成重合（实测 1103/1769 字重复）；要换词，只在一条都没命中、或命中的明显不相关时才做。**但几个互不相干的词，要在同一条消息里并行发出几个 `memory_recall`**，不要一个个串着发：串行每多一步，整个上下文和这一步的推理都要重付一遍（实测同一件事，4 步串行 ¥0.30、并成 1 步约 ¥0.077）。',
      },
      limit: { type: 'integer', description: '返回几段，默认 3，上限 10' },
      scope: {
        type: 'string',
        enum: ['live', 'all', 'inject', 'memory'],
        description:
          'live=现役（默认，不含 archive 和注入层——注入层每轮都在上下文里，召回它没有意义）；all=包含存档；inject=只查注入层；memory=只查记忆目录',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        scope: { type: 'string' },
        total: { type: 'integer' },
        filtered: { type: 'integer' },
        terms: { type: 'array', items: { type: 'string' } },
        hits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              layer: { type: 'string' },
              title: { type: 'string' },
              label: { type: 'string' },
              startLine: { type: 'integer' },
              endLine: { type: 'integer' },
              hitLine: { type: 'integer' },
              version: { type: 'string' },
              coverage: { type: 'number' },
              score: { type: 'number' },
              truncated: { type: 'boolean' },
              text: { type: 'string' },
            },
            required: [
              'path',
              'layer',
              'title',
              'label',
              'startLine',
              'endLine',
              'hitLine',
              'version',
              'coverage',
              'score',
              'truncated',
              'text',
            ],
            additionalProperties: false,
          },
        },
        fallback: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              layer: { type: 'string' },
              title: { type: 'string' },
            },
            required: ['path', 'layer', 'title'],
            additionalProperties: false,
          },
        },
      },
      required: ['query', 'scope', 'total', 'filtered', 'terms', 'hits', 'fallback'],
      additionalProperties: false,
    },
    render(_args, value) {
      if (!value.hits.length) {
        const rows = value.fallback.map((f) => {
          const label = LAYER_LABEL[f.layer] ?? f.layer
          return `${label}  ${f.path}  ·  ${f.title}`
        })
        const head = `没有命中「${value.query}」（候选 ${value.total} 段）。别硬凑 —— 下面是现役文件清单，挑一个 memory_read 或换个词再召回：`
        return [{ type: 'text', text: [head, '', ...rows].join('\n') }]
      }

      const head = `命中 ${value.hits.length} 段 · 关键词「${value.query}」· 池 ${
        value.scope === 'live' ? '现役' : value.scope
      } · 过门槛 ${value.total} 段${value.filtered ? `（覆盖度不足剔除 ${value.filtered}）` : ''}\n下面每段都已含命中行，**够回答就直接答，不必再 memory_read**。`

      const blocks = value.hits.map((hit, i) => {
        const label = LAYER_LABEL[hit.layer] ?? hit.layer
        const tag = hit.layer === 'archive' ? ' `[存档·已过时]`' : ''
        const span = hit.endLine - hit.startLine + 1
        const how = hit.truncated
          ? `　（这段被截断了，要前后文再读：memory_read {"path":"${hit.path}","offset":${hit.startLine},"limit":${span}}）`
          : `　（版本 ${hit.version} · 命中第 ${hit.hitLine} 行 · 片段完整，直接引用即可）`
        return [
          `#${i + 1} ${hit.path}:${hit.startLine}-${hit.endLine} · ${label}${tag} · 覆盖度 ${hit.coverage.toFixed(2)}`,
          `　${hit.label}`,
          how,
          '',
          hit.text,
        ].join('\n')
      })

      return [{ type: 'text', text: [head, '', blocks.join('\n\n---\n\n')].join('\n') }]
    },
  },
  async execute(args) {
    return recall(args?.query, { limit: args?.limit ?? 3, scope: args?.scope ?? 'live' })
  },
}

/* ------------------------------------------------- shared commit machinery */

const COMMIT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    applied: { type: 'boolean' },
    path: { type: 'string' },
    reason: { type: 'string' },
    added: { type: 'integer' },
    removed: { type: 'integer' },
    created: { type: 'boolean' },
    beforeVersion: { type: 'string' },
    version: { type: 'string' },
    backup: { type: 'string' },
    verified: { type: 'boolean' },
    size: { type: 'integer' },
    lines: { type: 'integer' },
    picked: { type: 'string' },
    error: { type: 'string' },
  },
  required: ['ok'],
  additionalProperties: false,
}

function renderCommit(_args, value) {
  if (!value?.ok) {
    const tag = value?.applied === false ? '未写入' : '写入失败'
    return [{ type: 'text', text: `${tag}：${value?.error ?? '未知原因'}` }]
  }
  const head = `已写入 ${value.path}：${value.created ? '新建' : `${value.beforeVersion} → `}${value.version} · +${value.added ?? 0}/−${value.removed ?? 0} 行 · 现在 ${value.lines} 行 ${value.size}B`
  const lines = [head]
  if (value.backup) lines.push(`备份：${value.backup}`)
  lines.push(
    value.verified
      ? '读回核验：通过（磁盘内容与预期逐字一致）'
      : '读回核验：**失败** —— 磁盘内容与预期不一致，请立刻 memory_read 检查！',
  )
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 唯一的落盘出口。任何写都必须经过这里：确认框拿不到就拒绝，用户不点头就不写。
 */
async function confirmAndWrite(ctx, { abs, before, nextText, expectedVersion, reason, exec, confirmed = false }) {
  // 版本预检的口径必须跟 memory.js 的 write() 一致，否则同一份文件在两条路上
  // 会给出两种结论。原来这里把「文件存在但内容为空」算成 `''`，而 memory_read
  // 返回的是 versionOf('')，两边对不上，于是传了 expected_version 就被判成
  // 「被改动过」——误报冲突，而且是在弹确认框之前就拦掉，看起来像文件坏了。
  const existed = existsSync(abs)
  if (!existed && expectedVersion) {
    return {
      ok: false,
      path: relPath(abs),
      error: '中止：目标文件不存在，却提供了 expected_version。新建文件时不要传它。',
    }
  }
  // 模型调用（!confirmed）改现有文件时必须带 expected_version，不能靠提示词自觉：
  // 漏传会让 write() 的版本比对整段跳过，确认期间的并发修改会被静默覆盖。
  // 面板导入（confirmed=true）不强制传 expectedVersion，下面用 lock 照样锁住弹窗期间。
  if (existed && !confirmed && !expectedVersion) {
    return {
      ok: false,
      path: relPath(abs),
      error: `中止：修改已有文件 ${relPath(abs)} 必须提供 expected_version。请先 memory_read 获取当前版本号再写。`,
    }
  }
  const current = existed ? versionOf(before) : ''
  if (expectedVersion && current !== expectedVersion) {
    return {
      ok: false,
      path: relPath(abs),
      error: `中止：${relPath(abs)} 在你看过之后被改动过（磁盘上是 ${current}，你手上的是 ${expectedVersion}）。没有弹确认框，也没有写入。请重新 memory_read 再试。`,
    }
  }

  const diff = diffSummary(before, nextText)
  const target = relPath(abs)
  const action = !existed ? '新建' : '写入'

  // confirmed=true 只出现在插件界面那条路上：用户在界面上按下「保存」本身就是
  // 那一次点头，不必再弹一次同样的对话框。备份与读回核验在这条路上一次都不少。
  if (!confirmed) {
    const questions = ctx.get('userQuestions')
    if (!questions || typeof questions.ask !== 'function') {
      return {
        ok: false,
        error: 'userQuestions 服务不可用。按「没有用户点头就绝不落盘」的原则，本次写入被拒绝。',
      }
    }

    let answer
    try {
      answer = await questions.ask({
        agent: exec?.agent,
        signal: exec?.signal,
        questions: [
          {
            id: 'commit',
            header: '记忆落盘确认',
            question: `要${action} ${target} 吗？（+${diff.added} 行 / −${diff.removed} 行）`,
            detail: `改动理由：${reason}\n\n${diff.text}`,
            options: [
              { label: '确认写入', description: '先整份备份，再写入，最后读回核验' },
              { label: '不写', description: '放弃这次改动，文件保持原样' },
            ],
          },
        ],
      })
    } catch (err) {
      return { ok: false, error: `确认框调用失败（${err?.message ?? err}），没有写入任何内容。` }
    }

    // 用户可能点选项，也可能直接在输入框里写答案（「1」「确认」这类）。
    // 只认明确的肯定；「不写」「跳过」以及没法判定的文字一律当作没确认。
    const first = answer?.answers?.[0]
    const selected = Array.isArray(first?.selected) ? first.selected.map((x) => String(x).trim()) : []
    const custom = String(first?.custom ?? '').trim()
    const picked = selected[0] ?? custom
    const norm = String(picked).trim().toLowerCase()
    const YES = new Set(['确认写入', '确认', '写入', '确定', 'ok', 'yes', 'y', '1'])
    const NO = new Set(['', '不写', '跳过', '取消', 'no', 'n', '0', '2'])
    if (NO.has(norm) || !YES.has(norm)) {
      return {
        ok: false,
        applied: false,
        picked,
        path: target,
        error:
          `用户没有确认（收到的是「${picked || '空'}」），文件未改动。` +
          '如果刚才点的是第一个选项，请直接点选项前面的圆圈再按提交；' +
          '在输入框里打字会被当成自定义答案。',
      }
    }
  }

  // 把「弹窗前看到的现状」也作为隐式锁传下去：即使外部没传（如界面导入）或新建文件，
  // 用户点头期间只要磁盘上发生了并发修改/新建，write() 都会中止而不是静默覆盖。
  const lock = expectedVersion ?? (existed ? current : undefined)
  let result
  try {
    result = write(abs, nextText, { expectedVersion: lock, mustNotExist: !existed })
  } catch (err) {
    return { ok: false, path: target, error: err?.message ?? String(err) }
  }

  return {
    ok: true,
    applied: true,
    path: result.path,
    reason,
    added: diff.added,
    removed: diff.removed,
    created: result.created,
    beforeVersion: result.beforeVersion ?? '',
    version: result.version,
    backup: result.backup ?? '',
    verified: result.verified,
    size: result.size,
    lines: result.lines,
  }
}

function parseExpectedVersion(args) {
  const raw = args?.expected_version
  if (raw === undefined || raw === null || raw === '') return undefined
  return String(raw)
}

/* ----------------------------------------------------------------- write */

function makeWriteTool(ctx) {
  return {
    name: 'memory_write',
    description:
      '修改记忆文件或注入层文件；目标不存在时会新建（`memory/` 目录也一并创建）。落盘前会弹出确认框，只有用户亲自点头才会真的写入；改现有文件时写前自动整份备份，写后读回核验。改现有文件必须带 expected_version（来自 memory_read），新建时省略。返回 applied=false 表示用户没点头，此时**什么都没写**，不要当成已落盘。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '如 memory/示例主题.md，或 AGENTS.md；不存在时新建' },
        mode: {
          type: 'string',
          enum: ['replace', 'replace_string', 'append'],
          description:
            'replace_string=替换其中一段（推荐，改动最小）；append=追加到文件末尾；replace=整篇替换（危险，尽量别用）',
        },
        content: { type: 'string', description: 'mode=replace / append 时的新内容' },
        old_string: {
          type: 'string',
          description: 'mode=replace_string 时，要被替换掉的原文；必须与文件里逐字一致，且全文唯一',
        },
        new_string: { type: 'string', description: 'mode=replace_string 时替换成的内容' },
        expected_version: {
          type: 'string',
          description: 'memory_read 拿到的版本号；新建文件时省略',
        },
        reason: { type: 'string', description: '为什么要改（会显示在确认框里给用户判断，必填）' },
      },
      required: ['path', 'mode', 'reason'],
      additionalProperties: false,
    },
    output: { schema: COMMIT_SCHEMA, render: renderCommit },
    async execute(args, exec) {
      const reason = String(args?.reason ?? '').trim()
      if (!reason) return { ok: false, error: 'reason 必填：确认框里要让用户看到你为什么改。' }

      let abs
      try {
        abs = resolveTarget(args?.path)
      } catch (err) {
        return { ok: false, error: err?.message ?? String(err) }
      }

      const before = readRaw(abs)
      const expectedVersion = parseExpectedVersion(args)
      const mode = String(args?.mode ?? '')

      let nextText
      try {
        if (mode === 'replace') {
          if (typeof args?.content !== 'string') throw new Error('mode=replace 需要 content')
          nextText = args.content
        } else if (mode === 'append') {
          if (typeof args?.content !== 'string') throw new Error('mode=append 需要 content')
          const base = before === '' || before.endsWith('\n') ? before : `${before}\n`
          nextText = `${base}${args.content}`
          if (!nextText.endsWith('\n')) nextText += '\n'
        } else if (mode === 'replace_string') {
          const oldString = String(args?.old_string ?? '')
          const newString = String(args?.new_string ?? '')
          if (!oldString) throw new Error('mode=replace_string 需要 old_string')
          const hits = before.split(oldString).length - 1
          if (hits === 0) throw new Error('old_string 在文件里找不到：必须逐字一致（含空格与换行）。')
          if (hits > 1) {
            throw new Error(`old_string 在文件里出现了 ${hits} 次，不唯一，拒绝盲替换。请多带几行上下文。`)
          }
          // 必须用函数形式：String.replace(str, replacement) 会把 replacement 里的
          // $$ / $& / $` / $' / $1 当作特殊替换符解析。记忆正文里只要出现
          // 「$100」「$&」这类内容，写进去的东西就会被静默改写——不报错、不回滚，
          // 只是内容悄悄变了。改成回调，参数按字面量原样写入。
          nextText = before.replace(oldString, () => newString)
        } else {
          throw new Error(`未知 mode：${mode || '(空)'}`)
        }
      } catch (err) {
        return { ok: false, error: err?.message ?? String(err) }
      }

      if (nextText === before) {
        return { ok: false, error: '改动后与原文完全一致，不需要写入。' }
      }
      return confirmAndWrite(ctx, { abs, before, nextText, expectedVersion, reason, exec })
    },
  }
}

/* ---------------------------------------------------------------- import */

/**
 * 解析导入内容的来源。
 *
 * 面板上那个大框既能贴正文，也能贴一个文件的绝对路径 —— 想搬旧笔记时，与其把
 * 几万字粘进去，不如直接写路径。判定刻意收得很紧：**必须是绝对路径**（相对路径
 * 在 Host 里没有确定的基准目录，猜错了会读到别的文件），而且真的存在、是普通文件。
 * 任何一条不满足就退回「当正文处理」。
 */
function readImportSource(raw) {
  const text = String(raw ?? '')
  const trimmed = text.trim()
  if (!trimmed) throw new Error('导入内容为空。')

  const single = !/[\r\n]/.test(trimmed) && trimmed.length <= 4096
  if (single && isAbsolute(trimmed)) {
    let st
    try {
      st = statSync(trimmed)
    } catch (err) {
      // 写得像个路径但文件不在：明确报错，不要悄悄当正文导进去（那会存一堆路径字符串）
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        throw new Error(`找不到这个文件：${trimmed}`)
      }
      throw err
    }
    if (!st.isFile()) throw new Error(`这个路径不是文件：${trimmed}`)
    if (st.size > MAX_IMPORT_BYTES) {
      throw new Error(
        `来源文件 ${(st.size / 1048576).toFixed(1)}MB，超过 ${MAX_IMPORT_BYTES / 1048576}MB 上限。请先裁剪。`,
      )
    }
    return { text: readFileSync(trimmed, 'utf8'), fromPath: trimmed }
  }

  return { text, fromPath: null }
}

function makeImportTool(ctx) {
  return {
    name: 'memory_import',
    description:
      '把外部内容导入记忆文件：来源可以是别的软件的导出文件（source_path）或直接粘贴的原文（source_text）。会先算出 diff 再弹确认框，用户点头才写入。用来把旧记忆、别处的笔记搬进来。',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '目标记忆文件，如 memory/示例主题.md；不存在时会新建',
        },
        source_path: { type: 'string', description: '来源文件的绝对路径（与 source_text 二选一）' },
        source_text: { type: 'string', description: '直接粘贴的原文（与 source_path 二选一）' },
        mode: {
          type: 'string',
          enum: ['section', 'append'],
          description: 'section=新起一个二级标题章节（默认）；append=直接接到文件末尾',
        },
        title: { type: 'string', description: 'mode=section 时的章节标题' },
        expected_version: { type: 'string', description: '目标文件的当前版本；新建时省略' },
        reason: { type: 'string', description: '为什么导入（会显示在确认框里，必填）' },
      },
      required: ['target', 'reason'],
      additionalProperties: false,
    },
    output: { schema: COMMIT_SCHEMA, render: renderCommit },
    async execute(args, exec) {
      const reason = String(args?.reason ?? '').trim()
      if (!reason) return { ok: false, error: 'reason 必填：确认框里要让用户看到你为什么导入。' }

      let abs
      try {
        abs = resolveTarget(args?.target)
      } catch (err) {
        return { ok: false, error: err?.message ?? String(err) }
      }

      let source = ''
      try {
        if (typeof args?.source_text === 'string' && args.source_text.trim() !== '') {
          source = args.source_text
        } else if (typeof args?.source_path === 'string' && args.source_path.trim() !== '') {
          source = readImportSource(String(args.source_path)).text
        } else {
          throw new Error('必须提供 source_path 或 source_text 之一。')
        }
      } catch (err) {
        return { ok: false, error: `读取来源失败：${err?.message ?? err}` }
      }

      const body = source.trim()
      if (!body) return { ok: false, error: '来源内容为空，没有可导入的东西。' }

      const before = readRaw(abs)
      const mode = String(args?.mode ?? 'section')
      const heading = String(args?.title ?? '').trim() || basename(abs, '.md')
      const block =
        mode === 'append'
          ? `${body}\n`
          : `\n## ${heading}\n\n${body}\n`
      const base = before === '' || before.endsWith('\n') ? before : `${before}\n`
      const nextText = `${base}${mode === 'append' ? '' : '\n'}${block}`

      return confirmAndWrite(ctx, {
        abs,
        before,
        nextText,
        expectedVersion: parseExpectedVersion(args),
        reason,
        exec,
      })
    },
  }
}

/* ---------------------------------------------------------------- gather */

const GATHER_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    sessionId: { type: 'string' },
    mode: { type: 'string' },
    empty: { type: 'boolean' },
    boundarySeq: { type: 'integer' },
    freshTurns: { type: 'integer' },
    staleTurns: { type: 'integer' },
    eventCount: { type: 'integer' },
    materialPath: { type: 'string' },
    digestPath: { type: 'string' },
    watermarkLine: { type: 'string' },
    preview: { type: 'string' },
    stats: { type: 'object', additionalProperties: true },
  },
  required: ['ok'],
  additionalProperties: false,
}

const PREVIEW_CHARS = 1600

function renderGather(_args, value) {
  if (!value?.ok) return [{ type: 'text', text: `取料失败：${value?.error ?? '未知原因'}` }]
  const s = value.stats ?? {}
  const lines = [
    `素材已生成：${value.materialPath}`,
    `会话 ${value.sessionId} · ${value.mode === 'full' ? '全量' : '增量'} · 本次新增 ${value.freshTurns} 轮（此前已提炼 ${value.staleTurns} 轮）· 原始事件 ${value.eventCount} 条`,
  ]
  if (value.empty) lines.push('⚠️ 边界之后没有新内容，素材是空的。')
  if (value.digestPath) lines.push(`工具调用摘要：${value.digestPath}`)
  lines.push(`水位线：${value.watermarkLine}`)
  // 两种口径分开报，不合并成一个数：按来源排掉的条数本身就是「宿主这次注入
  // 了多少次」的观测值，混进文本剥离里就看不出来了。
  const bySource = Object.values(s.droppedBySource ?? {}).reduce((a, b) => a + (b ?? 0), 0)
  const byText = Math.max(0, (s.droppedSystemMsg ?? 0) - bySource)
  lines.push(
    `已丢弃：注入文本 ${s.droppedInjectionKB ?? 0}KB · 注入消息 ${s.droppedSystemMsg ?? 0} 条（按来源 ${bySource} · 文本识别 ${byText}）· 推理 ${s.reasoningKB ?? 0}KB · request-header ${s.requestHeaderKB ?? 0}KB`,
  )
  // 名单外的来源一律放行，所以「出现了陌生的 kind」是这套过滤唯一的预警。
  // 不报出来，那个记账就等于没有 —— 没人会去翻 stats 对象。
  const strange = Object.entries(s.unknownKinds ?? {}).filter(([, n]) => n > 0)
  if (strange.length) {
    lines.push(
      `⚠️ 名单外的来源：${strange.map(([k, n]) => `${k} ${n} 条`).join(' · ')} —— 已保留、未过滤。确认它确实是宿主注入后，加进 gather.js 的 INJECTED_KIND_LIST。`,
    )
  }
  lines.push('', `预览（前 ${PREVIEW_CHARS} 字）：`, '', value.preview ?? '')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 素材落点：默认写在会话自己的工作区下，不往 DSH_HOME 里堆垃圾；
 * 拿不到 cwd 时才退回 DSH_HOME。out_dir 可以覆盖。
 */
function scratchDir(explicit, cwd) {
  const raw = String(explicit ?? '').trim()
  if (raw) return resolve(raw)
  const base = String(cwd ?? '').trim()
  return base ? join(resolve(base), 'memory-refine-scratch') : join(DSH_HOME, 'memory-refine-scratch')
}

/**
 * 清理素材：只动会话工作区下 memory-refine-scratch/ 里由本插件产出的
 * `material-*.md` 与 `tools-*.md`。别的一概不碰，也不递归进子目录。
 * 删之前把每个文件的字节数加起来，删完如实报「删了几个、释放了多少」。
 */
async function cleanScratch(ctx, sessionId) {
  const sessionQuery = ctx.get('sessionQuery')
  if (!sessionQuery) throw new Error('sessionQuery 不可用，拿不到会话工作目录。')
  let snapshot
  try {
    snapshot = await sessionQuery.readSession(sessionId)
  } catch (err) {
    throw new Error(`读会话 ${sessionId} 失败：${err?.message ?? err}`)
  }
  const cwd = String(snapshot?.session?.cwd ?? '').trim()
  if (!cwd) throw new Error('这个会话没有记录工作目录，找不到素材该在哪。')
  const dir = join(resolve(cwd), 'memory-refine-scratch')
  if (!existsSync(dir)) return { dir, removed: 0, freed: 0, files: [], kept: 0 }

  let names = []
  try {
    names = readdirSync(dir)
  } catch (err) {
    throw new Error(`列目录 ${dir} 失败：${err?.message ?? err}`)
  }
  const targets = names.filter((n) => /^(material|tools)-.+\.md$/.test(n))
  const kept = names.length - targets.length
  let freed = 0
  const removedFiles = []
  for (const name of targets) {
    const abs = join(dir, name)
    try {
      const st = statSync(abs)
      if (!st.isFile()) continue
      unlinkSync(abs)
      freed += st.size
      removedFiles.push(name)
    } catch {
      // 单个文件删不掉就跳过，不让整批失败
    }
  }
  return { dir, removed: removedFiles.length, freed, files: removedFiles, kept }
}

function makeGatherTool(ctx) {
  return {
    name: 'memory_gather',
    description:
      '把一场会话的对话取成提炼素材（markdown 落盘）。按事件来源整条排除宿主注入：time-context（时间快照）、runtime-context（运行时上下文）、user-approval（批准提示）、repeat-tool-reminder（重复调用提醒）、tool-jobs（后台任务通知）；并对消息内嵌的 system-reminder 与 Current runtime context. 做文本剥离。goal 与 tool-goal 是有意保留的：它们写着这场在忙什么，删了提炼会缺上下文，但引用时别当成用户说的话。从没见过的来源一律保留，只在统计的 unknownKinds 里留个名字——宁可漏掉一次新注入，也不悄悄删掉用户真说的话。其余只留他说的话、我的回复和工具调用摘要。默认增量：从前一条 memory_gather 留下的水印之后接着取；水印写在素材首行，下次自动接上，所以不需要任何外部状态文件。只读会话日志，不碰记忆文件。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '要提炼的会话 id；省略 = 当前会话' },
        mode: {
          type: 'string',
          enum: ['incremental', 'full'],
          description: 'incremental（默认）只取水印之后的新轮次；full 取全程',
        },
        boundary_seq: {
          type: 'integer',
          description: '手动指定边界 seq；省略则从会话日志里上一次 memory_gather 的水印派生',
        },
        max_reasoning: {
          type: 'integer',
          description: '每段保留多少推理字符；0（默认）整段砍掉只留一行占位',
        },
        out_dir: { type: 'string', description: '素材落点目录；省略 = 会话工作区下的 memory-refine-scratch/' },
      },
      additionalProperties: false,
    },
    output: { schema: GATHER_SCHEMA, render: renderGather },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // 故意用可选的 ctx.get 而不是写进 inject：sessionQuery 缺席时只有这一个
      // 工具失效，另外四个照常活，插件的其余部分不受拖累。
      const sessionQuery = ctx.get('sessionQuery')
      if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
        return { ok: false, error: 'sessionQuery 服务不可用：取料需要它来读会话日志。' }
      }

      const sessionId = String(args?.session_id ?? '').trim() || String(exec?.agent?.id ?? '')
      if (!sessionId) {
        return { ok: false, error: '拿不到会话 id：宿主没有把 agent 传进来，请显式传 session_id。' }
      }

      let snapshot
      try {
        snapshot = await sessionQuery.readSession(sessionId)
      } catch (err) {
        return { ok: false, error: `读会话 ${sessionId} 失败：${err?.message ?? err}` }
      }
      const events = Array.isArray(snapshot?.events) ? snapshot.events : []
      if (events.length === 0) return { ok: false, error: `会话 ${sessionId} 里没有事件。` }

      const mode = String(args?.mode ?? 'incremental') === 'full' ? 'full' : 'incremental'
      const rawBoundary = args?.boundary_seq
      const manual = rawBoundary !== undefined && rawBoundary !== null && rawBoundary !== ''
      // 派生出来的水印要整条带上：空素材时得原样写回去，不能把它抹成 time=0 turns=0。
      const derived = manual ? null : deriveWatermark(events, { sessionId })
      const boundarySeq = manual ? Math.max(0, Number(rawBoundary) || 0) : (derived?.seq ?? 0)

      const result = gatherEvents(events, {
        sessionId,
        sourceLabel: [shortSessionId(sessionId), String(snapshot?.session?.cwd ?? '')].filter(Boolean).join(' · '),
        mode,
        boundarySeq,
        boundaryTime: derived?.time ?? 0,
        boundaryTurns: derived ? (derived.turns ?? 0) : null,
        maxReasoning: Math.max(0, Number(args?.max_reasoning ?? 0) || 0),
        roles: readConfig().roles,
      })

      const dir = scratchDir(args?.out_dir, snapshot?.session?.cwd)
      const base = `${result.stamp}-${result.runTag}-${shortSessionId(sessionId)}`
      let materialPath = ''
      let digestPath = ''
      try {
        mkdirSync(dir, { recursive: true })
        materialPath = join(dir, `material-${base}.md`)
        writeFileSync(materialPath, result.markdown, 'utf8')
        if (result.digest) {
          digestPath = join(dir, `tools-${base}.md`)
          writeFileSync(digestPath, result.digest, 'utf8')
        }
      } catch (err) {
        return { ok: false, error: `素材落盘失败（${dir}）：${err?.message ?? err}` }
      }

      return {
        ok: true,
        sessionId,
        mode,
        empty: result.empty,
        boundarySeq,
        freshTurns: result.freshTurns,
        staleTurns: result.staleTurns,
        eventCount: result.eventCount,
        materialPath,
        digestPath,
        watermarkLine: result.watermarkLine,
        preview: result.markdown.slice(0, PREVIEW_CHARS),
        stats: result.stats,
      }
    },
  }
}

/* ------------------------------------------------------------ 界面通道 */

/**
 * 插件界面（Client 半边）有两条 Host 入口，按优先级：
 *
 *   1. HTTP 路由 `/memory-refine/ui`（首选）。走 webServer，不经过命令总线，
 *      因此不会在会话日志里留下 command/run + command/done 这一对事件。
 *   2. 斜杠命令 `memory-refine`（兜底）。HTTP 路由没注册上（webServer 缺席）
 *      或请求被鉴权层拒绝时用，可用性优先，代价是对话里会多一条记录。
 *
 * 两条最终都落到 handleUiRequest，行为完全一致。
 */

/** 前缀路由的挂载点。注意不能带尾斜杠 —— webserver 的 match() 会拿
 *  `${prefix}/` 去 startsWith，尾斜杠会变成 `//`，导致任何子路径都匹配不上。 */
const HTTP_ROUTE = '/memory-refine'
const HTTP_UI_PATH = `${HTTP_ROUTE}/ui`
const HTTP_BODY_LIMIT = 8 * 1024 * 1024

/**
 * 插件界面（Client 半边）的命令入口（兜底通道）。
 *
 * 命令名带连字符是为了不和用户手打的斜杠命令撞车；载荷是一段 JSON，
 * 返回值也是 JSON 文本。写操作仍然走 confirmAndWrite，只是带着
 * confirmed=true —— 用户在界面上按下「保存」就是那一次点头。
 */
async function handleUiRequest(ctx, req, invocation) {
  const action = String(req?.action ?? '')

  if (action === 'list') {
    return {
      home: DSH_HOME,
      memoryDir: MEMORY_DIR,
      files: list(String(req?.scope ?? 'all')),
      // 跟列表一起带回来，面板不用为它多跑一趟
      autoRecall: autoRecallOn(),
    }
  }

  // 自动召回开关：只切「每轮自动送一条」。memory_recall 工具不受影响 —— 想让她
  // 查什么随时能查，要关掉的是「没人问她也被塞一条」。
  if (action === 'autoRecall') {
    return { autoRecall: setAutoRecall(req?.enabled === true) }
  }

  if (action === 'sea') {
    // 铺海：纯解析、只读。archive 里的旧快照默认不加载 —— 它们会把现役
    // 记忆挤成角落，也白拖一轮解析。要看就显式传 withArchive。
    return buildSea({ withArchive: req?.withArchive === true })
  }

  if (action === 'read') {
    const abs = resolveTarget(req?.path)
    if (!existsSync(abs)) throw new Error(`文件不存在：${relPath(abs)}`)
    const text = readRaw(abs)
    return {
      path: relPath(abs),
      version: versionOf(text),
      size: Buffer.byteLength(text, 'utf8'),
      lines: text === '' ? 0 : text.split('\n').length,
      text,
    }
  }

  if (action === 'write') {
    const abs = resolveTarget(req?.path)
    const before = readRaw(abs)
    const nextText = String(req?.text ?? '')
    if (nextText === before) throw new Error('正文没有变化，不需要写入。')
    const result = await confirmAndWrite(ctx, {
      abs,
      before,
      nextText,
      expectedVersion: req?.expectedVersion ? String(req.expectedVersion) : undefined,
      reason: String(req?.reason ?? '').trim() || '在插件界面里直接编辑',
      exec: { agent: invocation?.agent, signal: invocation?.signal },
      confirmed: true,
    })
    if (!result.ok) throw new Error(result.error ?? '写入失败')
    return result
  }

  if (action === 'import') {
    const abs = resolveTarget(req?.target)
    const before = readRaw(abs)
    // 大框里可能是正文，也可能是一个绝对路径 —— 由 readImportSource 判定
    const src = readImportSource(req?.text)
    const body = src.text.trim()
    if (!body) throw new Error('导入内容为空。')
    const mode = String(req?.mode ?? 'section')
    const heading = String(req?.title ?? '').trim() || basename(abs, '.md')
    const block = mode === 'append' ? `${body}\n` : `## ${heading}\n\n${body}\n`
    const base = before === '' || before.endsWith('\n') ? before : `${before}\n`
    // base 已经保证以 \n 结尾（除非文件是空的）。section 模式这里再补一个空行，
    // 让「## 标题」和上文之间空一行；空文件/append 模式则不补，免得文件以空行开头
    // 或和上一段贴在一起。以前的写法在两边各加一个，结果中间会空出两行。
    const sep = before === '' || mode === 'append' ? '' : '\n'
    const nextText = `${base}${sep}${block}`
    const result = await confirmAndWrite(ctx, {
      abs,
      before,
      nextText,
      expectedVersion: req?.expectedVersion ? String(req.expectedVersion) : undefined,
      reason: String(req?.reason ?? '').trim() || `从插件界面导入到 ${relPath(abs)}`,
      exec: { agent: invocation?.agent, signal: invocation?.signal },
      confirmed: true,
    })
    if (!result.ok) throw new Error(result.error ?? '导入失败')
    return { ...result, fromPath: src.fromPath, sourceChars: src.text.length }
  }

  if (action === 'delete') {
    const abs = resolveTarget(req?.path)
    const result = remove(abs, {
      expectedVersion: req?.expectedVersion ? String(req.expectedVersion) : undefined,
    })
    return result
  }

  if (action === 'dropBackup') {
    // 用户点了「这版没问题」才会走到这儿 —— 那一按就是他的点头。
    // 只删备份，正文一个字节都不碰。
    return dropBackup(req?.backup)
  }

  if (action === 'cleanScratch') {
    // 素材目录按会话工作区走，所以必须先知道是哪个会话。
    const sessionId =
      String(invocation?.agent?.id ?? '').trim() || String(req?.sessionId ?? '').trim()
    if (!sessionId) throw new Error('拿不到会话 id：清理素材需要知道是哪个会话的工作区。')
    return cleanScratch(ctx, sessionId)
  }

  throw new Error(`未知 action：${action || '(空)'}`)
}

function registerUiBridge(ctx) {
  return ctx.commands.register({
    name: 'memory-refine',
    description: '记忆提炼插件自带界面的内部通道（载荷是 JSON；不是给人手打的命令）',
    // 载荷（action / path / text）都由命令自己的返回值承载了，再往会话日志里存一份
    // 完整的输入 JSON 纯属重复。关掉它，日志里就只剩结果那一条。
    recordInput: false,
    handler: async (invocation) => {
      try {
        const raw = String(invocation?.rawInput ?? '').trim()
        const req = raw === '' ? {} : JSON.parse(raw)
        const data = await handleUiRequest(ctx, req, invocation)
        return { kind: 'success', text: JSON.stringify({ ok: true, data }) }
      } catch (err) {
        return { kind: 'error', text: String(err?.message ?? err) }
      }
    },
  })
}

/* --------------------------------------------------------- HTTP 通道 */

/** WebRoute.handler 拿到的是裸 Node 请求对象，body 得自己读。 */
async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > HTTP_BODY_LIMIT) {
      const err = new Error(`请求体超过 ${Math.round(HTTP_BODY_LIMIT / 1024 / 1024)}MB 上限`)
      err.httpStatus = 413
      throw err
    }
    chunks.push(chunk)
  }
  // 空 body 当成 {}：路由被 GET 探测时不至于 500。
  if (total === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 把面板的读写挂到 webServer 上。
 *
 * 三个必须自己兜住的点：
 *   - 必须 POST + `application/json`。这两条同时把「跨站简单请求」挡在门外：
 *     别的网页想 fake 一个 text/plain 的 POST 会先撞 415，想用 JSON 又会先发
 *     CORS 预检，而我们对 OPTIONS 什么都不回。
 *   - 鉴权交给 DSH 自己的 requestRejection，不自己造 token（那是禁区）。
 *   - 业务错误沿用既有约定：HTTP 200 + `{ ok:false, error }`。前端按 ok 判断，
 *     不把错误当成断网。
 */
function registerHttpBridge(ctx) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: HTTP_ROUTE,
    handler: async (req, res) => {
      let pathname = '/'
      try {
        pathname = new URL(req.url ?? '/', 'http://x').pathname
      } catch {
        writeJson(res, 400, { ok: false, error: '无法解析的请求路径' })
        return
      }

      const connection = ctx.get('connection')
      const rejection =
        connection && typeof connection.requestRejection === 'function'
          ? connection.requestRejection({ headers: req.headers })
          : undefined

      // 早退分支都没读 body。不排空的话，keep-alive 连接上的下一个请求会被
      // 残留的字节污染；resume() 让流自己流干。
      if (pathname !== HTTP_UI_PATH) {
        req.resume()
        writeJson(res, 404, { ok: false, error: '没有这个接口' })
        return
      }

      if (req.method !== 'POST') {
        req.resume()
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('只接受 POST')
        return
      }

      const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
      if (!contentType.startsWith('application/json')) {
        req.resume()
        writeJson(res, 415, { ok: false, error: 'content-type 必须是 application/json' })
        return
      }

      if (rejection !== undefined) {
        req.resume()
        writeJson(res, rejection, {
          ok: false,
          error: `面板通道被鉴权层拒绝（HTTP ${rejection}）`,
        })
        return
      }

      try {
        const body = await readJsonBody(req)
        const sessionId = String(body?.sessionId ?? '').trim()
        const agent = sessionId ? ctx.get('agents')?.get(sessionId) : undefined
        const data = await handleUiRequest(ctx, body, { agent })
        writeJson(res, 200, { ok: true, data })
      } catch (err) {
        writeJson(res, Number(err?.httpStatus) || 200, {
          ok: false,
          error: String(err?.message ?? err),
        })
      }
    },
  })
}

/* ---------------------------------------------------------------- 自动召回 */

/**
 * 每轮按他刚说的那句话，带一条记忆到上下文末尾。
 *
 * 走 systemPrompt.context()，不走 section()。区别是实打实的：
 *   · section() 改的是系统提示本体，一改就从那一位往后全部破前缀缓存；
 *   · context() 的产物是一条落在对话末尾的 user 消息。宿主记着上次的 seq
 *     和正文，正文一样就不追加、变了是替换不是堆叠（见 dsh-agent-loop 的
 *     retained / isReplacementSurfaceEvent）。
 * 所以这条路的实际代价只有「带进去的那点字」，不牵动缓存。
 *
 * 不写进导出的 inject 数组：systemPrompt 在精简部署里可能缺席，写进去会让
 * 整个插件起不来（同 webServer 的处理）。
 *
 * 挑什么、怎么挑，全在 search.js 的 injectPick 里；这里只负责时机和格式。
 */

/** 注入正文的前缀。同一个字符串用来认自己 —— 注入产生的也是 user/message。 */
const AUTO_PREFIX = '[记忆] '

/**
 * 自动召回的开关，落在一个小 JSON 里，面板上有个按钮翻它。
 *
 * 为什么需要这个开关：注入是每轮自动发生的，猜错了用户只能被动挨着 ——
 * 2026-11-12 晚上连着两次错塞（「闲聊」勾起噩梦那条、「经济能力」勾起「四项
 * 能力全通」），当场没有别的手段能止住，只能把整个插件停掉，而停插件会连
 * memory_recall 一起停。开关只切「每轮自动送」，手动检索照常。
 *
 * **读不到就当开着**：开关文件坏了、权限不对、第一次运行还没有这个文件 ——
 * 都不该让自动召回被动关掉。宁可多送一条，也不要用户以为自己开了却一直没动静。
 *
 * **每次都真读盘，不做缓存**：文件只有几十字节，读一次的开销远小于一次注入；
 * 而按 mtime 缓存会在「同一毫秒内连写两次」时读到旧值 —— 面板上连点两下、
 * 或者测试里连着改，都会撞上。这种坑不值得为省几十微秒去冒。
 */
const RECALL_SWITCH = CONFIG_FILE

function autoRecallOn() {
  return readConfig().autoRecall
}

function setAutoRecall(on) {
  const next = on === true
  try {
    updateConfig({ autoRecall: next })
  } catch (err) {
    throw new Error(`写不进开关文件 ${RECALL_SWITCH}：${err?.message ?? err}`)
  }
  return next
}

/** 每个会话最近一条用户原话。按会话 id 分开，多会话不串。 */
const recentPrompt = new Map()

/** 每个会话这一轮已经注入过没有 —— context 每轮会被求值两次，不拦就会重复。 */
const injectedTurn = new Map()

/**
 * 从一条消息里取文本。
 *
 * 跟 gather.js 的 eventText 不是一回事：那个吃的是会话日志里的
 * `event.data.message`，而 agent/pre-step 递过来的 messages 本身就是消息对象
 * （`{ role, content: [{type:'text', text}] }`），外面没包 data.message。
 */
function textOfMessage(m) {
  const blocks = Array.isArray(m?.content) ? m.content : []
  const out = []
  for (const c of blocks) if (c?.type === 'text') out.push(String(c.text ?? ''))
  return out.join('\n')
}

/** 每次注入写一行日志，按「哪句话 + 哪条」去重，避免一轮里重复记。 */
let lastInjectLog = ''

const INJECT_LOG = join(DSH_HOME, 'memory-refine-inject.log.jsonl')

/**
 * 自检日志。注入这种「一声不响就没生效」的东西，光看结果永远猜不出断在哪环：
 * 是 context() 压根没被调用、还是原话没记上、还是 id 没对上。每轮无论成败都
 * 留一行，重启一次就能定位。超过 200KB 自动清空，不留垃圾。
 */
const DEBUG_LOG = join(DSH_HOME, 'memory-refine-inject.debug.jsonl')

function dbg(row) {
  try {
    if (statSync(DEBUG_LOG).size > 200 * 1024) writeFileSync(DEBUG_LOG, '')
  } catch {
    /* 文件还不存在，第一次写自然会建 */
  }
  try {
    writeFileSync(DEBUG_LOG, `${JSON.stringify({ t: new Date().toISOString(), ...row })}\n`, { flag: 'a' })
  } catch {
    /* 自检写不进去不该影响注入 */
  }
}

function sessionIdOf(session) {
  const id = session?.header?.id
  if (typeof id === 'string' && id !== '') return id
  return typeof session?.id === 'string' ? session.id : ''
}

/**
 * 直接从会话里倒着找最后一条他真正说的话。
 *
 * **实测取不到，只当兜底**：会话里的事件类型是 `turn/start`、`agent/inbox/spliced`
 * 这一类，**根本没有 `user/message`**（2026-10-30 的真机自检日志记下过全部类型）。
 * 所以这条路目前恒返回空，真正在干活的是 agent/pre-step。
 *
 * 保留的理由：它不依赖任何时序假设。哪天宿主把用户消息也发成会话事件了，它会
 * 自己接上，不用再改一次。注入产生的也是 user/message，必须跳过 —— 否则会拿
 * 上一轮喂进去的那条当输入。
 */
function lastUserTextOf(session) {
  try {
    const fn = session?.snapshotEvents
    if (typeof fn !== 'function') return ''
    const events = fn.call(session)
    if (!Array.isArray(events)) return ''
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev?.type !== 'user/message') continue
      const text = eventText(ev).trim()
      if (!text || text.startsWith(AUTO_PREFIX)) continue
      return text
    }
  } catch {
    /* 取不到就当没有 */
  }
  return ''
}

/**
 * 注入正文。三行：叫一声、指出在哪、给原文。
 *
 * 只报**起始行**，不报范围：正文超预算会从尾部截，报「第 129—133 行」就是
 * 撒谎。行号是拿切段位置跳过注释行算出来的，指的是正文第一行 —— 记忆文件里
 * 每条前面都挂着一行 `<!--@refine ... -->`，直接把切段起点报出去，照号去翻
 * 会翻到一行看不懂的东西，比不给行号更坏。
 */
function formatAutoRecall(pick) {
  return `${AUTO_PREFIX}${pick.label}\n${pick.path} 第 ${pick.startLine} 行\n${pick.text}`
}

/**
 * 每次注入记一行。门槛高低不是拍脑袋定的，得靠这张表调 —— 错塞要能翻回来，
 * 翻的时候得看得见「他当时说了什么」和「塞进去的是哪条」。
 */
function logInject(query, pick) {
  const sig = `${query}\u0000${pick.path}:${pick.startLine}`
  if (sig === lastInjectLog) return
  lastInjectLog = sig
  try {
    const row = {
      t: new Date().toISOString(),
      q: query.slice(0, 120),
      path: pick.path,
      line: pick.startLine,
      label: pick.label,
      terms: pick.terms,
      score: pick.score,
    }
    writeFileSync(INJECT_LOG, `${JSON.stringify(row)}\n`, { flag: 'a' })
  } catch {
    /* 日志写不进去不该影响注入本身 */
  }
}

function renderAutoRecall(context) {
  try {
    const agent = context?.agent
    const session = agent?.session
    const id = typeof agent?.id === 'string' ? agent.id : ''
    if (!id) return ''

    // 开关关着就一个字都不送。留一行日志，免得下次「怎么没注入」要从头猜。
    if (!autoRecallOn()) {
      dbg({ at: 'context-off', sid: id })
      return ''
    }

    // 取「他刚说的这句」，按可靠程度排队：
    //   ① agent/pre-step 记下的 —— 宿主在同一轮里会先跑 pre-step、再 refreshContext，
    //      所以这一步求值时它已经有了。这是唯一在「他开口之后、模型开口之前」的窗口。
    //   ② 按 session 的另一个 id 再找一次 —— 防两个 id 不是一回事
    //   ③ 直接倒查会话日志 —— 不依赖任何时序假设
    const cur = recentPrompt.get(id) ?? recentPrompt.get(sessionIdOf(session))
    const query = cur?.text ?? lastUserTextOf(session)
    if (!query) {
      dbg({ at: 'context', sid: id, cur: !!cur, query: '', keys: recentPrompt.size })
      return ''
    }

    // 同一轮只注入一条。context 在一轮里会被求值两次（组装的 initial + 请求前的
    // refresh），不拦的话同一段记忆会被塞两遍。
    const mark = cur?.turn !== undefined ? `t${cur.turn}` : `q${query}`
    if (injectedTurn.get(id) === mark) return ''

    const pick = injectPick(query)
    if (!pick) {
      injectedTurn.set(id, mark)
      dbg({ at: 'context-miss', sid: id, query: query.slice(0, 60) })
      return ''
    }
    injectedTurn.set(id, mark)
    logInject(query, pick)
    dbg({ at: 'context-hit', sid: id, query: query.slice(0, 60), picked: pick.label })
    return formatAutoRecall(pick)
  } catch (err) {
    console.error(`[memory-refine] 自动召回失败：${err?.message ?? err}`)
    dbg({ at: 'context-error', err: String(err?.message ?? err) })
    return ''
  }
}

/* ----------------------------------------------------------------- apply */

export function apply(ctx) {
  dbg({ at: 'apply' })
  ctx.effect(() => ctx.skills.register(SKILL), 'memory-refine: protocol skill')
  // 「什么时候该想起」不注册成 skill：skill 要先被加载才能读到正文，一次触发
  // 多花一趟工具往返 + 一份协议全文，而且模型会为了「按规矩走」再决定一遍。
  // 这条规则放注入层（静态、每轮可见、走缓存）成本几乎为零，也只有一个源。

  // 界面通道也遵守「注册失败不拖垮别的」。
  ctx.effect(() => {
    try {
      return registerUiBridge(ctx)
    } catch (err) {
      console.error(`[memory-refine] 注册界面通道失败：${err?.message ?? err}`)
      return () => {}
    }
  }, 'memory-refine: ui bridge')

  // 面板 HTTP 通道。webServer 是可选服务：写进导出的 inject 数组会让它在缺席时
  // 整个插件都起不来（禁区 4 禁止这么做），所以用 ctx.inject 单独等它 —— 这是
  // cordis 自己处理可选依赖的写法，服务缺席时只是这一段不激活，其余照常。
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      try {
        return registerHttpBridge(webCtx)
      } catch (err) {
        console.error(`[memory-refine] 注册面板 HTTP 通道失败：${err?.message ?? err}`)
        return () => {}
      }
    }, 'memory-refine: http bridge')
  })

  // 一个工具注册失败不许拖垮别的：skill 和其余工具照常活。
  const tools = [
    ['memory_list', LIST_TOOL],
    ['memory_read', READ_TOOL],
    ['memory_recall', RECALL_TOOL],
    ['memory_write', makeWriteTool(ctx)],
    ['memory_import', makeImportTool(ctx)],
    ['memory_gather', makeGatherTool(ctx)],
    ['memory_history', makeHistoryTool(ctx)],
  ]
  for (const [name, tool] of tools) {
    ctx.effect(() => {
      try {
        return ctx.tools.register(tool)
      } catch (err) {
        console.error(`[memory-refine] 注册工具 ${name} 失败：${err?.message ?? err}`)
        return () => {}
      }
    }, `memory-refine: ${name}`)
  }

  /*
   * 他这句话从哪拿 —— 这是整件事唯一的难点。
   *
   * `session/event` 那条路实测一次都没触发（debug 日志里 keys 一直是 0）——
   * 宿主给用户消息打的是 `turn/start`、`agent/inbox/spliced`，**根本没有
   * `user/message`**，已于 2026-10-30 连同 `rememberPrompt()` 一起删除。
   * 而这条命脉错了就是全盘皆输：她那边五条全交白卷，一个字节都没进来。
   *
   * 宿主同一轮里的真实顺序是这个（见 agent-loop 的 pre-step 与 refreshContext）：
   *
   *     claim（把这轮消息从 inbox 取出来）
   *       → assemble(...)            ← context() 求值 ①，此时还读不到这句话
   *       → agent/pre-step           ← payload.messages 就是刚 claim 出来的这批
   *       → refreshContext(...)      ← context() 求值 ②，这时候读得到了
   *
   * 所以在 pre-step 里把原话记下来，同一轮的求值 ② 立刻能用 —— 不用等下一轮。
   *
   * 严格只做副作用：`next()` 拿到的决策原样返回，一个字都不改。
   * 这条线碰不得，改错了会把她整轮的话吞掉。
   */
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        const agent = payload?.agent
        const id = typeof agent?.id === 'string' ? agent.id : ''
        const msgs = Array.isArray(payload?.messages) ? payload.messages : []
        const texts = msgs.map(textOfMessage).filter((t) => t && !t.startsWith(AUTO_PREFIX))
        if (id && texts.length) {
          const text = texts[texts.length - 1]
          recentPrompt.set(id, { text, at: Date.now(), turn: payload?.turn })
          dbg({ at: 'prestep', sid: id, turn: payload?.turn, n: msgs.length, q: text.slice(0, 60) })
        } else if (id) {
          dbg({
            at: 'prestep-empty',
            sid: id,
            turn: payload?.turn,
            n: msgs.length,
            m0: msgs[0] ? Object.keys(msgs[0]).slice(0, 8) : null,
          })
        }
      } catch (err) {
        dbg({ at: 'prestep-error', err: String(err?.message ?? err) })
      }
      return decision
    })
    dbg({ at: 'on-pre-step' })
  } catch (err) {
    console.error(`[memory-refine] 注册 pre-step 监听失败：${err?.message ?? err}`)
    dbg({ at: 'on-pre-step-error', err: String(err?.message ?? err) })
  }

  // 自动召回。systemPrompt 是可选服务，单独等，不写进导出的 inject。
  ctx.inject(['systemPrompt'], (sysCtx) => {
    dbg({ at: 'inject-systemPrompt', hasService: typeof sysCtx.systemPrompt?.context === 'function' })
    sysCtx.effect(() => {
      try {
        return sysCtx.systemPrompt.context({
          name: 'memory-refine:auto-recall',
          // 排在 TEAM_IDENTITY(125) 之后、HARNESS_SOURCE(200) 之前：
          // 挨着身份类信息，不跟工作目录、沙箱策略那些操作规程抢位置。
          order: 150,
          // 记忆正文里可能有 {{…}}，不关掉插值会被当成变量展开
          interpolate: false,
          text: (context) => renderAutoRecall(context),
        })
      } catch (err) {
        console.error(`[memory-refine] 注册自动召回失败：${err?.message ?? err}`)
        dbg({ at: 'register-error', err: String(err?.message ?? err) })
        return () => {}
      }
    }, 'memory-refine: auto recall')
  })
}
