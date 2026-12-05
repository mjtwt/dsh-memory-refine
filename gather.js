/**
 * Session events -> refinement material.
 *
 * Pure functions only. This module never touches the filesystem, never opens a
 * session store, and never writes memory: it takes the event array that the
 * host hands it (ctx.sessionQuery) and returns text plus bookkeeping numbers.
 *
 * Staying pure is what makes it verifiable. The same array can be replayed from
 * a dumped session log in a sandbox, so a change here can be checked without
 * restarting the app — which matters, because a plugin code change only takes
 * effect after a full restart.
 *
 * No concrete user file name ever appears in here: a session id and a generic
 * source label are passed in, nothing is assumed.
 */

const pad2 = (n) => String(n).padStart(2, '0')

export function dayKey(time) {
  const d = new Date(time)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function hhmmss(time) {
  return new Date(time).toTimeString().slice(0, 8)
}

export function hhmm(time) {
  return new Date(time).toTimeString().slice(0, 5).replace(':', '')
}

export function shortSessionId(sessionId) {
  const raw = String(sessionId ?? '').replace(/^session-/, '')
  return (raw.split('-')[0] || 'x').slice(0, 8)
}

/* ------------------------------------------------------- host-injected */

/**
 * 宿主注入事件的来源白名单。
 *
 * 依据（app.asar 内 `dsh-time-context/lib/index.js`）：注入插件用
 * `createUserMessage({ source: { kind: <插件名>, form: 'snapshot' } })` 往事件流里
 * 追加一条**独立的** user 消息。所以 source.kind 的值就是注入来源插件的名字，
 * 而不是一个封闭枚举。
 *
 * 正因为它会随插件增减而变化，这里只做白名单匹配，**绝不做「不在白名单就丢」
 * 的反向判断**：将来宿主接上新的正常来源时，反向判断会把真实消息当注入删掉，
 * 而且不会报错 —— 只是那些话从此再也搜不到，是最难发现的一类故障。
 */
const INJECTED_KIND_LIST = [
  'time-context',
  'runtime-context',
  'goal',
  'tool-goal',
  'user-approval',
  'repeat-tool-reminder',
  'tool-jobs',
  // 这两类正文目前都裹在 <system-reminder> 里，文本剥离本来也能剥干净（实测
  // agent-instructions 44 条 28 万字、skill-catalog 23 条 4.5 万字，一条不剩）。
  // 仍然写进名单，是为了不依赖"裹在哪个标签里"这个前提：按来源拦是确定的，
  // 文本剥是碰巧。顺带让 unknownKinds 恢复成真正的"从没见过"。
  'agent-instructions',
  'skill-catalog',
]

/** 全部已知的非用户来源。用来区分「已知但这次放行」和「从没见过的」。 */
const KNOWN_KINDS = new Set(['user', ...INJECTED_KIND_LIST])

/**
 * 查原话要拦的：全部九类。
 *
 * goal / tool-goal 在这里也必须拦 —— 那是宿主替用户写的目标摘要，不是用户说的话。
 * 实测（31 场）4 条共 3,037 字、均长 759，是用户原话均长（49 字）的 15 倍；
 * 放进「原话」里就是一整段别人的话冒充用户。
 */
const BLOCKED_FOR_HISTORY = new Set(INJECTED_KIND_LIST)

/**
 * 取提炼素材时要拦的：扣掉 goal / tool-goal。
 *
 * 这两类留着，是因为素材要回答「这场在忙什么」。只留两人对话，提炼出来会缺上下文。
 * 其余五类（批准提示、工具提醒、后台通知、AGENTS.md 正文、技能目录）对提炼没用，仍然拦。
 */
const BLOCKED_FOR_GATHER = new Set(INJECTED_KIND_LIST.filter((k) => k !== 'goal' && k !== 'tool-goal'))

/** 取 source.kind；没有 source、不是对象、kind 不是字符串时一律返回 ''。 */
function kindOfSource(source) {
  return source && typeof source === 'object' && typeof source.kind === 'string' ? source.kind : ''
}

function blockedKinds(purpose) {
  return purpose === 'history' ? BLOCKED_FOR_HISTORY : BLOCKED_FOR_GATHER
}

/**
 * 这条事件的来源在某个用途下要不要整条丢。
 *
 * 只看来源，不看正文长什么样 —— 正文可以被改写（`Time sampled` 换个措辞、
 * 加个前缀），来源标记不会。
 */
export function isHostInjected(event, purpose = 'gather') {
  const kind = kindOfSource(event?.data?.source)
  return kind !== '' && blockedKinds(purpose).has(kind)
}

/**
 * 来源归一：keep 还是 drop。顺手把「从没见过的来源」记账。
 *
 * 记账不是统计好玩，是这套办法唯一的预警：只能点名拦，新来源第一次一定放行，
 * 唯一能被发现的痕迹就是这里多出一个陌生名字。
 */
function classifySource(source, purpose, stats) {
  const kind = kindOfSource(source)
  if (!kind) return 'keep' // 没有来源标记：不臆测，放行
  if (kind === 'user') return 'keep'
  if (blockedKinds(purpose).has(kind)) return 'drop'
  if (!KNOWN_KINDS.has(kind)) stats.unknownKinds[kind] = (stats.unknownKinds[kind] ?? 0) + 1
  return 'keep'
}

/**
 * 整条丢弃的统一记账。user/message 与 agent/inbox/spliced 两条载体共用，
 * 保证 droppedSystemMsg（总数）与 droppedBySource（细分）口径一致。
 *
 * 注意 droppedInjection 是**字符数**、这里是**条数**，两者不能混用：
 * 按来源排除不产生任何字符剥离，所以不能顺手去加 droppedInjection。
 */
function dropInjected(stats, kind) {
  stats.droppedSystemMsg++
  if (kind) stats.droppedBySource[kind] = (stats.droppedBySource[kind] ?? 0) + 1
}

/* --------------------------------------------------------------- injection */

/**
 * A user/message event can carry engine-injected text (the prompt-injection
 * file, a runtime snapshot) alongside what the human actually typed. That text
 * is not something the user said and must never end up in the material.
 */
export function stripInjection(text) {
  if (!text) return { text: '', dropped: 0 }
  let t = text
  let dropped = 0
  for (;;) {
    const start = t.indexOf('<system-reminder>')
    if (start < 0) break
    const endTag = '</system-reminder>'
    const end = t.indexOf(endTag, start)
    const cutEnd = end < 0 ? t.length : end + endTag.length
    dropped += cutEnd - start
    t = t.slice(0, start) + t.slice(cutEnd)
  }
  // A bare runtime snapshot block: no tags, recognised by its opening line.
  const rt = t.indexOf('Current runtime context.')
  if (rt >= 0) {
    dropped += t.length - rt
    t = t.slice(0, rt)
  }
  return { text: t.trim(), dropped }
}

/**
 * Clean one user content array: engine-injected text is stripped from its text
 * parts, and a message that turns out to be nothing but injection is dropped
 * entirely. Returns null when the human said nothing here.
 *
 * Both carriers of a user message run through this — `user/message` and the
 * `agent/inbox/spliced` fallback — because skipping it on either one lets an
 * AGENTS.md update notice land in the material as if the user had typed it.
 */
export function cleanUserContent(content, stats) {
  if (!Array.isArray(content) || content.length === 0) {
    stats.droppedSystemMsg++
    return null
  }
  const cleaned = []
  let onlyInjection = true
  for (const c of content) {
    if (c?.type !== 'text') {
      cleaned.push(c)
      onlyInjection = false
      continue
    }
    const { text, dropped } = stripInjection(String(c.text ?? ''))
    stats.droppedInjection += dropped
    if (text) {
      cleaned.push({ ...c, text })
      onlyInjection = false
    }
  }
  if (onlyInjection || cleaned.length === 0) {
    stats.droppedSystemMsg++
    return null
  }
  return cleaned
}

/* --------------------------------------------------------------- watermark */

const WATERMARK_NAME = 'memory-refine:watermark'
const WATERMARK_RE = /<!--\s*memory-refine:watermark\s+([^>]*?)-->/g

/**
 * The marker a memory_gather result carries. It records how far the material
 * actually reached, which is the only durable place a watermark needs to live:
 * the session log already stores every tool result, so there is no state file
 * to grow without bound and nothing to keep in sync.
 */
export function formatWatermark({ session, seq, time, turns }) {
  return `<!--${WATERMARK_NAME} session=${session} seq=${seq} time=${time} turns=${turns}-->`
}

export function parseWatermark(text) {
  if (typeof text !== 'string' || text === '') return null
  const re = new RegExp(WATERMARK_RE.source, 'g')
  let last = null
  let m
  while ((m = re.exec(text)) !== null) {
    const attrs = {}
    for (const chunk of m[1].trim().split(/\s+/)) {
      const i = chunk.indexOf('=')
      if (i > 0) attrs[chunk.slice(0, i)] = chunk.slice(i + 1)
    }
    last = {
      session: attrs.session ?? '',
      seq: Number(attrs.seq ?? 0) || 0,
      time: Number(attrs.time ?? 0) || 0,
      turns: Number(attrs.turns ?? 0) || 0,
    }
  }
  return last
}

export function eventText(event) {
  const parts = []
  const msg = event?.data?.message
  const blocks = Array.isArray(msg?.content) ? msg.content : []
  for (const c of blocks) if (c?.type === 'text') parts.push(String(c.text ?? ''))
  return parts.join('\n')
}

/**
 * Find the watermark left by the previous gather run, read straight out of the
 * session log. Returns null when this session has never been gathered, which
 * means "no boundary yet: show everything".
 */
export function deriveWatermark(events, options = {}) {
  const wantSession = options.sessionId ? String(options.sessionId) : ''
  const byCallId = new Map()
  for (const e of events) {
    if (e?.type === 'tool/call' && e.data?.callId) byCallId.set(String(e.data.callId), String(e.data.name ?? ''))
  }

  let best = null
  for (const e of events) {
    if (e?.type !== 'tool/result') continue
    const msg = e.data?.message ?? {}
    const callId = String(msg.toolCallId ?? e.data?.toolCallId ?? '')
    const name = byCallId.get(callId) ?? ''
    if (name !== 'memory_gather') continue
    const wm = parseWatermark(eventText(e))
    if (!wm) continue
    if (wantSession && wm.session && wm.session !== wantSession) continue
    if (!best || wm.seq >= best.seq) best = wm
  }
  return best
}

/* ----------------------------------------------------------------- records */

/**
 * @param events 事件流
 * @param options.purpose 'gather'（默认，取提炼素材）| 'history'（查原话）
 *
 * 两种用途拦的不是同一批来源：查原话时 goal / tool-goal 也要拦（宿主写的目标
 * 摘要不是用户的话），取素材时反而要留（否则不知道这场在忙什么）。机制共用，
 * 名单分开。
 */
export function collectRecords(events, options = {}) {
  const purpose = options.purpose === 'history' ? 'history' : 'gather'
  const stats = {
    droppedInjection: 0,
    droppedSystemMsg: 0,
    droppedBySource: {},
    unknownKinds: {},
    emptyAssistant: 0,
    reasoningChars: 0,
    myTurns: 0,
    replacedSurface: 0,
    toolCalls: 0,
  }
  const records = []

  for (const e of events) {
    if (!e || typeof e.type !== 'string') continue
    if (e.surfaceOp && typeof e.surfaceOp === 'object') stats.replacedSurface++

    if (e.type === 'user/message') {
      // 先按来源排除宿主注入，再走文本清洗。顺序不能反：文本清洗只能认出
      // 它认识的写法（system-reminder / Current runtime context.），换个措辞
      // 就会漏；来源标记不会。
      if (classifySource(e.data?.source, purpose, stats) === 'drop') {
        dropInjected(stats, kindOfSource(e.data?.source))
        continue
      }
      const cleaned = cleanUserContent(e.data?.content, stats)
      if (cleaned) {
        records.push({ kind: 'user', time: e.time, seq: e.seq, content: cleaned, id: e.data?.id })
      }
    } else if (e.type === 'assistant/message') {
      records.push({
        kind: 'assistant',
        time: e.time,
        seq: e.seq,
        turn: e.data?.turn,
        step: e.data?.step,
        msg: e.data?.message,
        usage: e.data?.usage,
      })
    } else if (e.type === 'tool/call') {
      stats.toolCalls++
      records.push({
        kind: 'call',
        time: e.time,
        seq: e.seq,
        name: e.data?.name,
        callId: e.data?.callId,
        args: e.data?.arguments,
      })
    } else if (e.type === 'tool/result') {
      const m = e.data?.message ?? {}
      records.push({
        kind: 'result',
        time: e.time,
        seq: e.seq,
        callId: m.toolCallId ?? e.data?.toolCallId,
        isError: Boolean(e.data?.error) || Boolean(e.data?.isError) || Boolean(m.isError),
        text: eventText(e),
        meta: e.data?.meta,
      })
    } else if (e.type === 'agent/inbox/spliced') {
      // Only a fallback for when no user/message event was recorded.
      for (const ins of e.data?.inserted ?? []) {
        if (ins?.role !== 'user') continue
        // inserted[] 是否带 source 未经验证：有来源才按来源排，没来源不臆测。
        if (classifySource(ins.source, purpose, stats) === 'drop') {
          dropInjected(stats, kindOfSource(ins.source))
          continue
        }
        const cleaned = cleanUserContent(ins.content, stats)
        if (!cleaned) continue
        records.push({ kind: 'user', time: e.time, seq: e.seq, content: cleaned, id: ins.id, viaSplice: true })
      }
    }
  }

  records.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  return { records: dedupe(records), stats }
}

function dedupe(records) {
  const seen = new Set()
  const out = []
  for (const r of records) {
    let key = null
    if (r.kind === 'user') key = r.id || `u:${JSON.stringify(r.content).slice(0, 200)}`
    else if (r.kind === 'call') key = `c:${r.callId}`
    else if (r.kind === 'result') key = `r:${r.callId}`
    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(r)
  }
  return out
}

/**
 * A turn is one thing the user said plus everything the assistant did before
 * the next thing the user said. Grouping by turn is what keeps an incremental
 * boundary from landing mid-turn and re-showing half of an exchange.
 */
export function groupTurns(records) {
  const turns = []
  for (const r of records) {
    if (r.kind === 'user' || turns.length === 0) {
      turns.push({ user: r.kind === 'user' ? r : null, items: [] })
    }
    const t = turns[turns.length - 1]
    if (r.kind !== 'user') t.items.push(r)
  }
  return turns
}

export const turnMaxSeq = (t) => Math.max(t.user?.seq ?? -1, ...t.items.map((x) => x.seq ?? -1))
export const turnTime = (t) => Math.max(t.user?.time ?? 0, ...t.items.map((x) => x.time ?? 0))

/** Boundary test: a turn counts as new only when what the user said is past it. */
export const isTurnFresh = (t, boundarySeq) => t.user != null && (t.user.seq ?? 0) > boundarySeq

/* ------------------------------------------------------------------ render */

const demoteHeadings = (s) => s.replace(/^(#{1,5}) /gm, '$1# ')

const reasonPlaceholder = (items) => {
  const chars = items.reduce((s, it) => s + it.raw.length, 0)
  return `<!-- 推理已省略：本段 ${items.length} 处共 ${chars} 字 -->`
}

const clip = (s, max) =>
  s == null ? '' : s.length > max ? `${s.slice(0, max)}\n  …[此处省略 ${s.length - max} 字]` : s

const DEFAULT_ROLES = {
  user: '用户',
  assistant: '助手',
  gatherUser: '👤 用户',
  gatherAssistant: '🤖 助手',
}

function normalizeRoles(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const user = typeof r.user === 'string' && r.user.trim() ? r.user.trim() : DEFAULT_ROLES.user
  const assistant = typeof r.assistant === 'string' && r.assistant.trim() ? r.assistant.trim() : DEFAULT_ROLES.assistant
  const gatherUser =
    typeof r.gatherUser === 'string' && r.gatherUser.trim() ? r.gatherUser.trim() : r.user ? user : DEFAULT_ROLES.gatherUser
  const gatherAssistant =
    typeof r.gatherAssistant === 'string' && r.gatherAssistant.trim()
      ? r.gatherAssistant.trim()
      : r.assistant
        ? assistant
        : DEFAULT_ROLES.gatherAssistant
  return { user, assistant, gatherUser, gatherAssistant }
}

function renderTurns(dedup, { maxReasoning, stats, roles }) {
  const md = []
  const results = new Map()
  for (const r of dedup) if (r.kind === 'result') results.set(r.callId, r)

  let cur = null
  const flush = () => {
    if (!cur) return
    const parts = []
    if (cur.reason.length) {
      if (maxReasoning <= 0) {
        parts.push(`\n${reasonPlaceholder(cur.reason)}`)
      } else {
        const body = cur.reason.map((it) => it.truncated ?? it.text).join('\n\n').trim()
        const dropped = cur.reason.reduce((s, it) => s + (it.truncated ? it.raw.length - maxReasoning : 0), 0)
        parts.push(`\n<details>推理：\n\n${body}${dropped ? `\n\n…[共省略 ${dropped} 字]` : ''}\n</details>`)
      }
    }
    if (cur.said.length) parts.push(`\n${cur.said.join('\n\n').trim()}`)
    if (parts.length) {
      let block = `\n### ${roles.gatherAssistant} · ${hhmmss(cur.time)}`
      if (cur.tools.length) block += `  _(工具: ${[...new Set(cur.tools)].join(', ')})_`
      md.push(block + parts.join('\n'))
      stats.myTurns++
    }
    cur = null
  }

  for (const r of dedup) {
    if (r.kind === 'user') {
      flush()
      const texts = []
      for (const c of r.content) {
        if (c?.type === 'text') texts.push(String(c.text ?? '').trim())
        else texts.push(`[非文本内容: ${c?.type ?? 'unknown'}]`)
      }
      md.push(`\n### ${roles.gatherUser} · ${hhmmss(r.time)}\n${texts.filter(Boolean).join('\n')}`)
    } else if (r.kind === 'assistant') {
      const content = Array.isArray(r.msg?.content) ? r.msg.content : []
      const reason = content.filter((c) => c?.type === 'reasoning').map((c) => String(c.text ?? '')).join('\n').trim()
      const said = content.filter((c) => c?.type === 'text').map((c) => String(c.text ?? '')).join('\n').trim()
      const tools = content.filter((c) => c?.type === 'tool-call').map((c) => String(c.name ?? ''))
      const turn = r.turn ?? `seq${r.seq}`
      if (!cur || cur.turn !== turn) {
        flush()
        cur = { turn, time: r.time, reason: [], said: [], tools: [] }
      }
      if (!reason && !said && !tools.length) {
        stats.emptyAssistant++
        continue
      }
      if (reason) {
        stats.reasoningChars += reason.length
        cur.reason.push(reason.length > maxReasoning ? { raw: reason, truncated: clip(reason, maxReasoning) } : { raw: reason, text: reason })
      }
      if (said) cur.said.push(demoteHeadings(said))
      cur.tools.push(...tools)
    } else if (r.kind === 'call') {
      if (cur) cur.tools.push(r.name)
    }
  }
  flush()
  return { md, results }
}

function renderToolDigest(dedup, results) {
  const lines = []
  for (const r of dedup) {
    if (r.kind !== 'call') continue
    const res = results.get(r.callId)
    const outLen = res ? res.text.length : 0
    const flag = res?.isError ? ' ❌' : ''
    let arg = r.args
    try {
      const a = JSON.parse(r.args)
      arg = a.description || a.command || a.file_path || r.args
    } catch {
      /* keep the raw arguments string */
    }
    lines.push(`${hhmmss(r.time)} | ${r.name}${flag} | ${String(arg).replace(/\s+/g, ' ').slice(0, 200)} | 输出${outLen}字`)
  }
  return lines
}

/* ------------------------------------------------------------------- entry */

/**
 * Turn one session's event stream into refinement material.
 *
 * options:
 *   sessionId     logical session id, used for labelling and the watermark
 *   sourceLabel   how the source is described in the header (defaults to id)
 *   mode          'incremental' (default) | 'full'
 *   boundarySeq   watermark seq; turns at or before it are skipped
 *   maxReasoning  reasoning kept per block; 0 (default) drops it to a marker
 *   now           clock override, for deterministic tests
 */
export function gatherEvents(events, options = {}) {
  const sessionId = String(options.sessionId ?? '')
  const sourceLabel = String(options.sourceLabel ?? sessionId)
  const mode = String(options.mode ?? 'incremental') === 'full' ? 'full' : 'incremental'
  const boundarySeq = Math.max(0, Number(options.boundarySeq ?? 0) || 0)
  // 空素材时要沿用上次水印的 time/turns，否则会写出一条 time=0 turns=0 的水印把上次那条
  // 盖掉，「此前已提炼 N 轮」就凭空归零了。手动指定 boundary_seq 时拿不到这两个值，传 null。
  const boundaryTime = Number(options.boundaryTime ?? 0) || 0
  const boundaryTurns =
    options.boundaryTurns === null || options.boundaryTurns === undefined
      ? null
      : Math.max(0, Number(options.boundaryTurns) || 0)
  const maxReasoning = Math.max(0, Number(options.maxReasoning ?? 0) || 0)
  const now = Number(options.now ?? Date.now())
  const roles = normalizeRoles(options.roles)

  const { records, stats } = collectRecords(events)
  const turns = groupTurns(records)
  const freshTurns = mode === 'full' ? turns : turns.filter((t) => isTurnFresh(t, boundarySeq))
  const staleTurns = turns.length - freshTurns.length
  const dedup = freshTurns.flatMap((t) => (t.user ? [t.user] : []).concat(t.items))

  const times = dedup.map((r) => r.time).filter(Boolean).sort((a, b) => a - b)
  const lastSeq = dedup.reduce((s, r) => Math.max(s, r.seq ?? 0), 0)
  const lastTime = times.length ? times[times.length - 1] : 0
  const windowTag = times.length ? `${hhmm(times[0])}-${hhmm(times[times.length - 1])}` : '0000-0000'
  const stamp = dayKey(times[0] ?? now)
  // 精确到秒并去掉冒号：同一分钟连跑两次取料不会再把上一份素材覆盖掉，
  // 文件名也仍然是 Windows 允许的字符集（`:` 是非法字符）。
  const runTag = hhmmss(now).replace(/:/g, '')

  const empty = dedup.length === 0
  // turns 记的是「到这条水印为止累计提炼过多少轮」，不是本次新增：增量时在边界上累加，
  // 全量时边界是 0 —— 两种情况都对。手动指定边界（boundaryTurns === null）时退化成会话总轮数。
  const totalTurns = boundaryTurns === null ? turns.length : boundaryTurns + freshTurns.length
  const watermark = {
    session: sessionId,
    seq: empty ? boundarySeq : lastSeq,
    time: empty ? boundaryTime : lastTime,
    turns: totalTurns,
  }
  const watermarkLine = formatWatermark(watermark)

  const { md, results } = renderTurns(dedup, { maxReasoning, stats, roles })

  // header 必须等 renderTurns 跑完再拼：stats.myTurns 是那里面数出来的，
  // 先拼 header 会把「回复轮数」永远写成 0。
  const header = [
    `# 会话素材 · ${stamp} · ${windowTag}`,
    '',
    `- 来源: \`${sourceLabel}\``,
    `- 会话: \`${sessionId}\``,
    `- 模式: ${mode === 'full' ? '**全量**' : '增量'}`,
    mode === 'full'
      ? `- 本次新增: **${freshTurns.length} 轮**（全量重取，不按边界过滤）`
      : `- 本次新增: **${freshTurns.length} 轮** / 此处此前已提炼过: ${staleTurns} 轮${boundarySeq ? `（上次边界 seq=${boundarySeq}）` : ''}`,
    `- 内容: ${roles.user} ${dedup.filter((r) => r.kind === 'user').length} 次 / ${roles.assistant} ${stats.myTurns} 轮 / 工具调用 ${dedup.filter((r) => r.kind === 'call').length} 次（原始事件 ${events.length} 条）`,
    `- 时间窗口: ${times.length ? new Date(times[0]).toLocaleString('zh-CN', { hour12: false }) : '—'} → ${times.length ? new Date(times[times.length - 1]).toLocaleString('zh-CN', { hour12: false }) : '—'}`,
    `- 生成: ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '---',
    '',
  ].join('\n')

  const markdown = empty
    ? `${watermarkLine}\n# 会话素材 · 空\n\n- 来源: \`${sourceLabel}\`\n- 会话: \`${sessionId}\`\n- 模式: ${mode === 'full' ? '全量' : '增量'}\n- 没有任何新内容：此前的边界之后没有出现新的轮次。\n`
    : `${watermarkLine}\n${header}${md.join('\n')}\n`

  const digestLines = renderToolDigest(dedup, results)
  const digest =
    digestLines.length === 0
      ? ''
      : `# 工具调用摘要 · ${stamp} · ${windowTag} · 运行${runTag}\n\n每行: 时间 | 工具 | 意图 | 输出体量\n\n${digestLines.join('\n')}\n`

  return {
    sessionId,
    mode,
    empty,
    markdown,
    digest,
    watermark,
    watermarkLine,
    freshTurns: freshTurns.length,
    staleTurns,
    eventCount: events.length,
    windowTag,
    stamp,
    runTag,
    stats: {
      ...stats,
      droppedInjectionKB: Number((stats.droppedInjection / 1024).toFixed(1)),
      reasoningKB: Number((stats.reasoningChars / 1024).toFixed(1)),
      requestHeaderKB: Number(
        (
          events.filter((e) => e?.type === 'request/header').reduce((s, e) => s + JSON.stringify(e.data ?? {}).length, 0) / 1024
        ).toFixed(1),
      ),
    },
  }
}
