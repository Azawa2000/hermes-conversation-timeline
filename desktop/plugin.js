/**
 * Hermes 桌面插件：会话时间线（当前对话顶部提问条）
 *
 * 装在 $HERMES_HOME/desktop-plugins/conversation-timeline/plugin.js
 * 保存后桌面应用几秒内自动热加载，⌘K →「Reload desktop plugins」可强制重载。
 *
 * 设计要点：
 *  - 挂载在 `CHAT_OVERLAY_AREA`（每个 ChatView 自带对话级覆盖层），而不是全局 layout pane：
 *    1. 切到设置/智能体/插件页（Obsidian、统一收件箱等）/能力/资源库/定时任务等非对话界面时，
 *       核心的 PaneVisibleContext 自动将其卸载，绝不残留或串显；
 *    2. 新对话空白页、空对话、HUD 浮窗以及会话切换过渡期（routeSessionMismatch）均不显示；
 *    3. 每个对话视图严格读取自身 `useChatOverlay().sessionId` 与所属 `[data-chat-surface]`，
 *       分屏或多标签时也只展示该对话自己的提问，绝不跨会话串台；
 *  - 仅在有提问条目渲染时为当前 `[data-chat-surface]` 注入顶栏让位（Portal 复用
 *    `--portal-stage-header-height`，同时下移首条消息、粘性提问与多智能体浮动标识），
 *    不遮挡消息内容，离开对话或无条目时立即归零；
 *  - 支持点击 chip 精准跳转（派发 `hermes:timeline-reveal` 并按顶栏高度修正落点）、
 *    跟随阅读位置高亮与自动滚入视野、滚轮横滚、边缘渐隐提示以及上/下一条快捷跳转；
 *  - 发送时从当前会话已渲染的用户气泡即时补齐提问，历史返回后按提交标识合并；
 *  - 监听 `message.start` / `message.complete` / `session.updated` / `gateway.ready` 与
 *    当前对话 `busy` 状态切换，按会话精准刷新，不互相惊群。
 */

import {
  CHAT_OVERLAY_AREA,
  host,
  icons,
  queryClient,
  Tip,
  useChatOverlay,
  usePluginI18n,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'conversation-timeline'
const REVEAL_EVENT = 'hermes:timeline-reveal'
const EARLIER_TIMELINE_ID = '__earlier-history__'
const BAR_HEIGHT = 36
const PREVIEW_MAX = 120
const INVALIDATE_DEBOUNCE_MS = 180
const PROCESS_NOTIFICATION_RE = /^\[IMPORTANT: Background process [\s\S]*\]$/

const EN = {
  title: 'Timeline',
  prevPrompt: 'Previous prompt',
  nextPrompt: 'Next prompt',
  position: (current, total) => `${current}/${total}`,
  count: n => `${n}`
}

const LOCALES = {
  en: EN,
  zh: {
    ...EN,
    title: '时间线',
    prevPrompt: '上一条提问',
    nextPrompt: '下一条提问'
  },
  'zh-hant': {
    ...EN,
    title: '時間軸',
    prevPrompt: '上一則提問',
    nextPrompt: '下一則提問'
  }
}

// 插件不在 Tailwind 的扫描范围里，布局全部写在这段 CSS 中；颜色只用主题变量。
// 注意别把这段样式命名成 `CSS`：模块级的 `CSS` 会遮住浏览器自带的 CSS.escape。
const STYLES = `
[data-chat-surface][data-ct-topbar='true'] {
  --ct-topbar-height: ${BAR_HEIGHT}px;
}
:root[data-shell='portal'] [data-chat-surface][data-ct-topbar='true'] {
  --portal-stage-header-height: var(--ct-topbar-height, ${BAR_HEIGHT}px);
}
:root[data-shell='portal'] [data-chat-surface][data-ct-topbar='true'] .chat-agent-chip-anchor:not([data-placement='band']) {
  inset-block-start: calc(var(--ct-topbar-height, ${BAR_HEIGHT}px) + var(--portal-space-compact, 8px));
}
:root:not([data-shell='portal']) [data-chat-surface][data-ct-topbar='true'] [data-slot='aui_thread-content'] {
  padding-top: calc(var(--titlebar-height, 0px) + var(--ct-topbar-height, ${BAR_HEIGHT}px) - 0.5rem);
  --sticky-human-top: calc(var(--ct-topbar-height, ${BAR_HEIGHT}px) + 0.23rem);
}
.ct-probe {
  display: none;
}
.ct-bar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: var(--ct-topbar-height, ${BAR_HEIGHT}px);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  box-sizing: border-box;
  pointer-events: auto;
  -webkit-app-region: no-drag;
  font-size: 12px;
  color: var(--ui-text-primary);
  background: color-mix(in srgb, var(--ui-chat-surface-background, var(--ui-bg-primary, transparent)) 92%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--ui-stroke-tertiary);
  transition: opacity .15s ease;
}
.ct-bar[data-unfocused='true'] {
  opacity: .72;
}
.ct-bar[data-unfocused='true']:hover,
.ct-bar[data-unfocused='true']:focus-within {
  opacity: 1;
}
.ct-bar-list {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  padding: 0 2px;
}
.ct-bar-list::-webkit-scrollbar {
  display: none;
}
.ct-bar-list[data-fade-left='true']:not([data-fade-right='true']) {
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 100%);
  mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 100%);
}
.ct-bar-list[data-fade-right='true']:not([data-fade-left='true']) {
  -webkit-mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 18px), transparent 100%);
  mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 18px), transparent 100%);
}
.ct-bar-list[data-fade-left='true'][data-fade-right='true'] {
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 calc(100% - 18px), transparent 100%);
  mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 calc(100% - 18px), transparent 100%);
}
.ct-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  max-width: 148px;
  flex: 0 0 auto;
  padding: 0 8px 0 4px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--ui-text-secondary);
  font-size: 11px;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease, opacity .12s ease;
}
.ct-chip:hover {
  background: var(--chrome-action-hover);
  color: var(--ui-text-primary);
}
.ct-chip[data-active='true'] {
  background: color-mix(in srgb, var(--ui-accent) 14%, transparent);
  color: var(--ui-text-primary);
  font-weight: 500;
}
.ct-chip[data-active='true']:hover {
  background: color-mix(in srgb, var(--ui-accent) 18%, transparent);
}
.ct-chip:focus-visible {
  outline: 1px solid var(--ui-accent);
  outline-offset: -1px;
}
.ct-chip-n {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 3px;
  box-sizing: border-box;
  flex: none;
  border-radius: 999px;
  font-size: 9.5px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-tertiary);
  background: var(--ui-bg-quinary, var(--chrome-action-hover));
  border: 1px solid var(--ui-stroke-tertiary);
  transition: background-color .12s ease, color .12s ease, border-color .12s ease;
}
.ct-chip[data-active='true'] .ct-chip-n {
  background: var(--ui-accent);
  border-color: var(--ui-accent);
  color: #fff;
  font-weight: 600;
}
.ct-chip[data-jumping='true'] .ct-chip-n {
  border-color: var(--ui-accent);
  color: var(--ui-accent);
  animation: ct-pulse .75s ease-in-out infinite;
}
.ct-chip[data-active='true'][data-jumping='true'] .ct-chip-n {
  color: #fff;
}
.ct-chip-t {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  min-width: 0;
}
.ct-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
  padding-left: 6px;
  border-left: 1px solid var(--ui-stroke-tertiary);
}
.ct-pos {
  font-size: 10px;
  line-height: 16px;
  color: var(--ui-text-tertiary);
  font-variant-numeric: tabular-nums;
  padding: 0 3px;
  user-select: none;
}
.ct-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--ui-text-tertiary);
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease;
}
.ct-btn:hover:not(:disabled) {
  background: var(--chrome-action-hover);
  color: var(--ui-text-primary);
}
.ct-btn:disabled {
  opacity: .32;
  cursor: default;
}
.ct-btn:focus-visible {
  outline: 1px solid var(--ui-accent);
  outline-offset: -1px;
}
@keyframes ct-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: .45; }
}
@media (prefers-reduced-motion: reduce) {
  .ct-bar, .ct-chip, .ct-chip-n, .ct-btn { transition: none; }
  .ct-chip[data-jumping='true'] .ct-chip-n { animation: none; }
}
`

const collapse = text => text.replace(/\s+/g, ' ').trim()

function previewOf(text) {
  const clean = collapse(text)

  return clean.length > PREVIEW_MAX ? `${clean.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : clean
}

const pad = value => String(value).padStart(2, '0')

/** 选择器转义：老构建里 CSS.escape 可能缺席（本模块也不再遮住全局 CSS）。 */
const escapeSelector = value =>
  typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function'
    ? window.CSS.escape(String(value))
    : String(value).replace(/["\\]/g, '\\$&')

function timeLabel(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return ''
  }

  const date = new Date(seconds * 1000)
  const now = new Date()
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`

  if (date.toDateString() === now.toDateString()) {
    return time
  }

  const sameYear = date.getFullYear() === now.getFullYear()

  return sameYear
    ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
    : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
}

/** 会话记录 → 提问条目。只保留用户提问：跳过工具/助手行、显示型标记（模型切换等）与后台进程通知。 */
function toEntries(messages) {
  const entries = []
  const seen = new Set()

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== 'user' || message.display_kind) {
      continue
    }

    const text = typeof message.text === 'string' ? message.text.trim() : ''

    if (!text || PROCESS_NOTIFICATION_RE.test(text)) {
      continue
    }

    const rowId = typeof message.row_id === 'number' ? message.row_id : null

    if (rowId !== null) {
      if (seen.has(rowId)) {
        continue
      }

      seen.add(rowId)
    }

    entries.push({
      key: rowId !== null ? `row:${rowId}` : `tmp:${entries.length}:${text.slice(0, 24)}`,
      rowId,
      messageId: submissionMessageId(message.display_metadata),
      preview: previewOf(text),
      full: text,
      timestamp: typeof message.timestamp === 'number' ? message.timestamp : null
    })
  }

  return entries
}

function submissionMessageId(metadata) {
  try {
    const value = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
    return typeof value?.submission_id === 'string' && value.submission_id ? `user-${value.submission_id}` : null
  } catch {
    return null
  }
}

const USER_ROOT = '[data-slot="aui_user-message-root"][data-message-id]'
const USER_TEXT = '[data-slot="aui_user-message-text"]'
const HISTORY_ID = /^(?:history:|history-synthetic-user-row-)(\d+)$/

// 仅关心用户气泡的挂载、撤回和内容变化，输入框和流式回答不触发提问扫描。
function touchesPrompt(change) {
  if (change.target.closest?.(USER_ROOT)) return true
  if (change.type === 'attributes') return change.target.matches('[data-slot="aui_user-message-root"]')
  return [...change.addedNodes, ...change.removedNodes].some(
    node => node.nodeType === 1 && (node.matches(USER_ROOT) || node.querySelector(USER_ROOT))
  )
}

function useLivePrompts(rootRef, scope, busy, saved) {
  const [snapshot, setSnapshot] = useState(null)
  const savedCount = useRef(0)
  useLayoutEffect(() => {
    savedCount.current = saved.length
  }, [saved])

  useLayoutEffect(() => {
    const surface = rootRef.current?.closest('[data-chat-surface]')
    if (!scope || !surface) {
      setSnapshot(null)
      return
    }

    const read = () => {
      const viewport = resolveOwnViewport(surface)
      const prompts = new Map()
      let anchor = null
      for (const node of viewport?.querySelectorAll(USER_ROOT) ?? []) {
        const id = node.dataset.messageId
        const row = HISTORY_ID.exec(id)
        if (row) {
          anchor = Number(row[1])
          prompts.clear()
          continue
        }
        if (!id.startsWith('user-') || id.startsWith('user-queued-')) continue
        const text = node.querySelector(USER_TEXT)?.textContent?.trim()
        if (!text || PROCESS_NOTIFICATION_RE.test(text)) continue
        prompts.set(id, text)
      }
      const count = savedCount.current
      setSnapshot(prev => {
        const same = prev?.scope === scope
        const old = same ? prev.prompts : []
        const byId = new Map(old.map(item => [item.id, item]))
        const next = Array.from(prompts, ([id, text]) => {
          const prior = byId.get(id)
          // 新气泡只能对应其出现之后新增的历史行，连续两次“继续”也应各占一条。
          const floor = prior?.floor ?? (same ? count : 0)
          return { id, text, floor, live: prior?.live ?? (busy || same) }
        })
        if (
          same && prev.anchor === anchor && old.length === next.length &&
          next.every((p, i) => p.id === old[i].id && p.text === old[i].text)
        ) {
          return prev
        }
        return { scope, anchor, prompts: next }
      })
    }

    read()
    const observer = new MutationObserver(changes => {
      if (changes.some(touchesPrompt)) read()
    })
    observer.observe(surface, { childList: true, subtree: true, attributeFilter: ['data-message-id'] })
    return () => observer.disconnect()
  }, [rootRef, scope, busy])

  return useMemo(() => {
    if (!scope || snapshot?.scope !== scope || !snapshot.prompts.length) return saved
    const entries = saved.slice()
    const byId = new Map()
    saved.forEach((entry, index) => {
      if (entry.messageId) byId.set(entry.messageId, index)
    })
    let cursor = snapshot.anchor === null ? 0 : saved.findIndex(e => e.rowId === snapshot.anchor) + 1
    for (const { id, text, floor, live } of snapshot.prompts) {
      const preview = previewOf(text)
      let at = byId.get(id) ?? -1
      if (at < 0) {
        // 兼容没有提交标识的记录，按出现顺序逐条匹配，每条历史最多使用一次。
        for (let i = Math.max(cursor, floor); i < saved.length; i++) {
          if (!saved[i].messageId && saved[i].preview === preview) {
            at = i
            break
          }
        }
      }
      if (at >= 0) {
        cursor = at + 1
        entries[at] = { ...saved[at], messageId: id }
      } else if (live) {
        entries.push({ key: `live:${id}`, messageId: id, rowId: null, preview, full: text, timestamp: null })
      }
    }
    return entries
  }, [saved, scope, snapshot])
}

function isAmbientOwner(owner) {
  if (!owner || !owner.profile) {
    return true
  }

  const activeProfile =
    typeof host.state?.gatewayProfile?.get === 'function' ? host.state.gatewayProfile.get() : null
  const activeConn =
    typeof host.activeConnectionId === 'function'
      ? host.activeConnectionId()
      : typeof host.state?.connectionId?.get === 'function'
        ? host.state.connectionId.get()
        : null

  const ownerConn = String(owner.connectionId || '').trim()
  const currentConn = String(activeConn || '').trim()
  const sameConn =
    !ownerConn ||
    ownerConn === currentConn ||
    (ownerConn === 'local' && !currentConn) ||
    (!ownerConn && currentConn === 'local')

  return Boolean(sameConn && activeProfile && owner.profile === activeProfile)
}

async function loadHistory(runtimeId, owner) {
  const params = { session_id: runtimeId }

  if (owner && owner.connectionId && owner.profile && !isAmbientOwner(owner)) {
    const matchRoute = list =>
      (Array.isArray(list) ? list : []).find(
        candidate =>
          candidate &&
          candidate.connectionId === owner.connectionId &&
          (candidate.targetProfile === owner.profile || candidate.profile === owner.profile)
      )

    let route = null

    try {
      route = matchRoute(await host.profileRoutes(owner.connectionId))
    } catch {
      route = null
    }

    if (!route) {
      try {
        route = matchRoute(await host.profileRoutes())
      } catch {
        route = null
      }
    }

    if (route) {
      try {
        return await host.requestProfile(route, 'session.history', params, 60000)
      } catch {
        // 路由瞬态抖动或主连接已托管该会话时回落到当前网关读取。
      }
    }
  }

  return host.request('session.history', params, 60000)
}

/** 仅在当前对话的 surface 内查找自己的 transcript viewport，绝不跨窗格串查。 */
function resolveOwnViewport(surface) {
  return surface ? surface.querySelector('[data-slot="aui_thread-viewport"]') : null
}

/**
 * 当前阅读位置对应的提问下标，严格限定在当前对话的 surface 内：
 * 1) 优先读本对话核心时间线轨的 active tick（row_id → preview → index）；
 * 2) 核心轨隐藏或未挂载时，following 取末条，否则按本 viewport 内已渲染的 history:<row_id> 位置兜底。
 */
function readActiveIndex(surface, viewport, entries, topInset = BAR_HEIGHT) {
  if (!surface || !viewport || !entries.length) {
    return null
  }

  const rail = surface.querySelector('[data-slot="thread-timeline"]')
  const tick = rail ? rail.querySelector('[data-timeline-id][aria-current="location"]') : null

  if (viewport.dataset.following === 'true' && (!tick || entries.at(-1).rowId === null)) {
    return entries.length - 1
  }

  if (!tick) {
    const rowIndexMap = new Map()

    entries.forEach((entry, idx) => {
      if (entry.rowId !== null) {
        rowIndexMap.set(`history:${entry.rowId}`, idx)
        rowIndexMap.set(`history-synthetic-user-row-${entry.rowId}`, idx)
      }
      if (entry.messageId) {
        rowIndexMap.set(entry.messageId, idx)
      }
    })

    if (rowIndexMap.size > 0 && typeof viewport.getBoundingClientRect === 'function') {
      const vpTop = viewport.getBoundingClientRect().top
      const threshold = topInset + 24
      const nodes = viewport.querySelectorAll('[data-message-id]')
      let best = -1
      let firstRendered = -1

      for (const node of nodes) {
        const mid = node.getAttribute('data-message-id') || ''
        if (!rowIndexMap.has(mid)) {
          continue
        }

        const idx = rowIndexMap.get(mid)

        if (firstRendered === -1) {
          firstRendered = idx
        }

        const rect = node.getBoundingClientRect()

        if (rect.height > 0 && rect.top - vpTop <= threshold) {
          best = idx
        }
      }

      if (best !== -1) {
        return best
      }

      if (firstRendered !== -1) {
        return firstRendered
      }
    }

    return null
  }

  const id = tick.getAttribute('data-timeline-id') || ''
  const liveAt = entries.findIndex(entry => entry.messageId === id)
  if (liveAt >= 0) return liveAt
  const match = HISTORY_ID.exec(id)

  if (match) {
    const at = entries.findIndex(entry => entry.rowId !== null && String(entry.rowId) === match[1])

    if (at >= 0) {
      return at
    }
  }

  const label = tick.getAttribute('aria-label') || ''

  if (label) {
    const exact = entries.findIndex(entry => entry.preview === label)

    if (exact >= 0) {
      return exact
    }

    const loose = entries.findIndex(
      entry =>
        (label.length >= 16 && entry.preview.startsWith(label.slice(0, 16))) ||
        (entry.preview.length >= 16 && label.startsWith(entry.preview.slice(0, 16)))
    )

    if (loose >= 0) {
      return loose
    }
  }

  const raw = Number(tick.getAttribute('data-timeline-index'))

  if (Number.isFinite(raw)) {
    const first = rail.querySelector('[data-timeline-index="0"]')
    const shift = first && first.getAttribute('data-timeline-id') === EARLIER_TIMELINE_ID ? 1 : 0
    const at = raw - shift

    if (at >= 0 && at < entries.length) {
      return at
    }
  }

  return null
}

/** 跳转到当前对话内的某个提问，落点自动让出顶部提问条高度。 */
async function performJump(entry, { surface, topInset = BAR_HEIGHT, jumpRef, setActiveKey, setJumpingKey }) {
  const viewport = resolveOwnViewport(surface)

  if (!viewport || (entry.rowId === null && !entry.messageId)) {
    return
  }

  jumpRef.current?.abort()
  const controller = new AbortController()
  const timers = []
  let rafId = 0

  const clearTimers = () => {
    for (const timer of timers) {
      window.clearTimeout(timer)
    }

    timers.length = 0

    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
  }

  controller.signal.addEventListener(
    'abort',
    () => {
      clearTimers()

      if (jumpRef.current === controller) {
        delete viewport.dataset.timelineJumping
      }
    },
    { once: true }
  )

  jumpRef.current = controller
  setActiveKey(entry.key)
  setJumpingKey(entry.key)
  viewport.dataset.timelineJumping = 'true'

  const settled = new Promise(resolve => {
    let done = false
    const finish = value => {
      if (!done) {
        done = true
        window.clearTimeout(timer)
        resolve(value)
      }
    }
    const timer = window.setTimeout(() => finish(false), 8000)
    controller.signal.addEventListener('abort', () => finish(false), { once: true })

    viewport.dispatchEvent(
      new CustomEvent(REVEAL_EVENT, {
        detail: {
          id: entry.rowId === null ? entry.messageId : `history:${entry.rowId}`,
          rowId: entry.rowId ?? undefined,
          signal: controller.signal,
          complete: finish
        }
      })
    )
  })

  const revealed = await settled

  if (controller.signal.aborted) {
    return
  }

  setJumpingKey(current => (current === entry.key ? null : current))

  if (!revealed) {
    delete viewport.dataset.timelineJumping
    console.warn('[conversation-timeline] reveal did not resolve for row', entry.rowId)

    return
  }

  // 虚拟列表在跳转后会补渲染/重测行高：先立即落位，再在下一帧与稍后按误差阈值微调。
  const align = (force = false) => {
    if (controller.signal.aborted) {
      return false
    }

    const node = viewport.querySelector(`[data-message-id="${escapeSelector(revealed)}"]`)

    if (!node) {
      return false
    }

    const target = node.closest('[data-slot="aui_turn-pair"]') || node
    const delta = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - (topInset + 8)

    if (!force && Math.abs(delta) <= 2) {
      return true
    }

    const top = Math.max(0, viewport.scrollTop + delta)
    viewport.scrollTo({ top, behavior: 'auto' })

    return true
  }

  align(true)
  rafId = requestAnimationFrame(() => {
    rafId = 0
    align(false)
  })
  timers.push(window.setTimeout(() => align(false), 180))
  timers.push(window.setTimeout(() => align(false), 520))
  timers.push(
    window.setTimeout(() => {
      if (!controller.signal.aborted && jumpRef.current === controller) {
        delete viewport.dataset.timelineJumping
        viewport.dispatchEvent(new Event('scroll'))
      }
    }, 850)
  )
}

function buildChipTitle(entry, index) {
  const time = timeLabel(entry.timestamp)
  const head = time ? `#${index + 1} · ${time}` : `#${index + 1}`
  const body = entry.full.length > 600 ? `${entry.full.slice(0, 599).trimEnd()}…` : entry.full

  return `${head}\n${body}`
}

/**
 * 挂载在 `CHAT_OVERLAY_AREA` 的对话级时间线条：
 * - 仅存在于可见的 ChatView 内部；页面路由（设置/插件页/能力/资源库等）与弹窗遮罩会自动卸载；
 * - 严格绑定当前 ChatView 自己的 `chat.sessionId` 与 DOM surface；
 * - 新对话、空对话与 HUD 浮窗不渲染也不占位。
 */
function TimelineOverlay({ scheduleInvalidate }) {
  const t = usePluginI18n(ID)
  const chat = useChatOverlay()
  const runtimeId = chat.sessionId || null
  const focusedRuntimeId = useValue(host.state.focusedSessionId)
  const focusedOwner = useValue(host.state.focusedSessionOwner)
  const [pinnedOwner, setPinnedOwner] = useState(null)
  const [isHud, setIsHud] = useState(false)
  const [activeKey, setActiveKey] = useState(null)
  const [jumpingKey, setJumpingKey] = useState(null)
  const [fade, setFade] = useState({ left: false, right: false })

  const rootRef = useRef(null)
  const surfaceRef = useRef(null)
  const listRef = useRef(null)
  const jumpRef = useRef(null)
  const prevBusyRef = useRef(chat.busy)

  // 当本对话切换 runtimeId 时清空之前锁定的 owner 与跳转状态。
  useLayoutEffect(() => {
    setPinnedOwner(null)
    setActiveKey(null)
    setJumpingKey(null)
    jumpRef.current?.abort()
    jumpRef.current = null
  }, [runtimeId])

  const ownerMatchesSelf = Boolean(runtimeId && focusedOwner && (chat.focused || focusedRuntimeId === runtimeId))

  useEffect(() => {
    if (!ownerMatchesSelf) {
      return
    }

    setPinnedOwner(prev =>
      prev && prev.connectionId === focusedOwner.connectionId && prev.profile === focusedOwner.profile
        ? prev
        : focusedOwner
    )
  }, [focusedOwner, ownerMatchesSelf])

  const effectiveOwner = ownerMatchesSelf ? focusedOwner : pinnedOwner

  const historyKey = useMemo(
    () => [ID, 'history', runtimeId || '', effectiveOwner?.connectionId || '', effectiveOwner?.profile || ''],
    [effectiveOwner?.connectionId, effectiveOwner?.profile, runtimeId]
  )

  const queryEnabled = Boolean(runtimeId && !chat.landing && !isHud)

  const history = useQuery({
    queryKey: historyKey,
    enabled: queryEnabled,
    queryFn: () => loadHistory(runtimeId, effectiveOwner),
    staleTime: 15000,
    retry: 1
  })

  const saved = useMemo(() => (queryEnabled ? toEntries(history.data?.messages) : []), [history.data, queryEnabled])
  const scope = !chat.landing && !isHud && (runtimeId || chat.busy) ? historyKey : null
  const entries = useLivePrompts(rootRef, scope, chat.busy, saved)
  const visible = Boolean(scope && entries.length > 0)

  useEffect(() => () => jumpRef.current?.abort(), [])

  // 同一轮的 busy 跳变和网关事件共用一个防抖计时器，分屏也只拉取一次。
  useEffect(() => {
    const prev = prevBusyRef.current
    prevBusyRef.current = chat.busy
    if (prev !== chat.busy && queryEnabled) {
      scheduleInvalidate({ session_id: runtimeId })
    }
  }, [chat.busy, queryEnabled, runtimeId, scheduleInvalidate])

  // 同步当前 ChatView 的顶栏让位标记（只作用于本对话 surface，卸载或无条目时立刻清除）。
  useLayoutEffect(() => {
    const surface = rootRef.current?.closest('[data-chat-surface]') ?? null
    surfaceRef.current = surface

    if (!surface) {
      return undefined
    }

    const hud = Boolean(surface.closest('[data-hud-shell]'))
    setIsHud(prev => (prev === hud ? prev : hud))

    if (visible && !hud) {
      surface.dataset.ctTopbar = 'true'

      return () => {
        delete surface.dataset.ctTopbar
      }
    }

    delete surface.dataset.ctTopbar

    return undefined
  }, [visible, runtimeId])

  // 首次绘制和临时 ID 转正式行号时，在绘制前同步高亮，避免计数与选中项闪烁。
  useLayoutEffect(() => {
    if (!visible) {
      setActiveKey(null)

      return undefined
    }

    const surface = surfaceRef.current ?? rootRef.current?.closest('[data-chat-surface]') ?? null

    if (!surface) {
      return undefined
    }

    let frame = 0
    let boundViewport = null

    const compute = () => {
      frame = 0
      const viewport = resolveOwnViewport(surface)

      if (!viewport || viewport.dataset.timelineJumping === 'true') {
        return
      }

      const at = readActiveIndex(surface, viewport, entries, BAR_HEIGHT)
      setActiveKey(at === null ? null : entries[at].key)
    }

    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(compute)
      }
    }

    const bindViewport = () => {
      const next = resolveOwnViewport(surface)

      if (next === boundViewport) {
        return
      }

      if (boundViewport) {
        boundViewport.removeEventListener('scroll', schedule)
      }

      boundViewport = next

      if (boundViewport) {
        boundViewport.addEventListener('scroll', schedule, { passive: true })
      }
    }

    bindViewport()
    compute()

    const observer = new MutationObserver(() => {
      bindViewport()
      schedule()
    })

    observer.observe(surface, {
      attributeFilter: ['aria-current', 'data-message-id', 'data-following'],
      attributes: true,
      childList: true,
      subtree: true
    })

    return () => {
      cancelAnimationFrame(frame)

      if (boundViewport) {
        boundViewport.removeEventListener('scroll', schedule)
      }

      observer.disconnect()
    }
  }, [entries, visible])

  // 维护横向滚动两端的渐隐遮罩。
  const updateFade = useCallback(() => {
    const list = listRef.current

    if (!list) {
      return
    }

    const overflow = list.scrollWidth - list.clientWidth > 2
    const left = overflow && list.scrollLeft > 2
    const right = overflow && list.scrollLeft + list.clientWidth < list.scrollWidth - 2

    setFade(prev => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    if (!visible) {
      return undefined
    }

    const list = listRef.current

    if (!list) {
      return undefined
    }

    const onWheel = event => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || list.scrollWidth <= list.clientWidth) {
        return
      }

      list.scrollLeft += event.deltaY
      event.preventDefault()
    }

    updateFade()
    list.addEventListener('wheel', onWheel, { passive: false })
    list.addEventListener('scroll', updateFade, { passive: true })

    let ro = null

    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(updateFade)
      ro.observe(list)
    }

    return () => {
      list.removeEventListener('wheel', onWheel)
      list.removeEventListener('scroll', updateFade)
      ro?.disconnect()
    }
  }, [entries.length, updateFade, visible, chat.width])

  // 当前提问变化时，确保对应的 chip 滚入横条视野内。
  useEffect(() => {
    const list = listRef.current

    if (!visible || !activeKey || !list) {
      return
    }

    const chip = list.querySelector(`[data-ct-key="${escapeSelector(activeKey)}"]`)

    if (!chip) {
      return
    }

    const left = chip.offsetLeft
    const right = left + chip.offsetWidth

    if (left < list.scrollLeft) {
      list.scrollLeft = Math.max(0, left - 14)
    } else if (right > list.scrollLeft + list.clientWidth) {
      list.scrollLeft = right - list.clientWidth + 14
    }

    updateFade()
  }, [activeKey, entries.length, updateFade, visible])

  const jumpTo = useCallback(entry => {
    const surface = surfaceRef.current ?? rootRef.current?.closest('[data-chat-surface]') ?? null

    return performJump(entry, {
      surface,
      topInset: BAR_HEIGHT,
      jumpRef,
      setActiveKey,
      setJumpingKey
    })
  }, [])

  const activeIndex = useMemo(
    () => (activeKey ? entries.findIndex(entry => entry.key === activeKey) : -1),
    [activeKey, entries]
  )

  const stepBy = useCallback(
    delta => {
      if (!entries.length) {
        return
      }

      const nextIndex =
        activeIndex === -1
          ? delta > 0
            ? 0
            : entries.length - 1
          : Math.min(entries.length - 1, Math.max(0, activeIndex + delta))
      const target = entries[nextIndex]

      if (target && (target.rowId !== null || target.messageId)) {
        void jumpTo(target)
      }
    },
    [activeIndex, entries, jumpTo]
  )

  if (!visible) {
    return jsx('span', {
      'aria-hidden': true,
      className: 'ct-probe',
      ref: rootRef
    })
  }

  const showTools = entries.length >= 2 && chat.width >= 340
  const posLabel = activeIndex >= 0 ? t('position', activeIndex + 1, entries.length) : t('count', entries.length)

  return jsxs('div', {
    'aria-label': t('title'),
    className: 'ct-bar',
    'data-unfocused': chat.focused ? undefined : 'true',
    ref: rootRef,
    role: 'navigation',
    children: [
      jsx('div', {
        className: 'ct-bar-list',
        'data-fade-left': fade.left ? 'true' : undefined,
        'data-fade-right': fade.right ? 'true' : undefined,
        ref: listRef,
        children: entries.map((entry, index) => {
          const active = entry.key === activeKey
          const jumping = entry.key === jumpingKey

          return jsxs(
            'button',
            {
              className: 'ct-chip',
              type: 'button',
              'data-ct-key': entry.key,
              'data-active': active || undefined,
              'data-jumping': jumping || undefined,
              'aria-current': active ? 'location' : undefined,
              'aria-label': `${index + 1} ${entry.preview}`,
              title: buildChipTitle(entry, index),
              onClick: () => void jumpTo(entry),
              children: [
                jsx('span', { className: 'ct-chip-n', children: String(index + 1) }),
                jsx('span', { className: 'ct-chip-t', children: entry.preview })
              ]
            },
            entry.key
          )
        })
      }),
      showTools
        ? jsxs('div', {
            className: 'ct-tools',
            children: [
              jsx('span', { className: 'ct-pos', children: posLabel }),
              jsx(Tip, {
                label: t('prevPrompt'),
                children: jsx('button', {
                  'aria-label': t('prevPrompt'),
                  className: 'ct-btn',
                  disabled: activeIndex === 0,
                  onClick: () => stepBy(-1),
                  type: 'button',
                  children: jsx(icons.ChevronUp, {
                    'aria-hidden': true,
                    style: { width: 13, height: 13 }
                  })
                })
              }),
              jsx(Tip, {
                label: t('nextPrompt'),
                children: jsx('button', {
                  'aria-label': t('nextPrompt'),
                  className: 'ct-btn',
                  disabled: activeIndex === entries.length - 1,
                  onClick: () => stepBy(1),
                  type: 'button',
                  children: jsx(icons.ChevronDown, {
                    'aria-hidden': true,
                    style: { width: 13, height: 13 }
                  })
                })
              })
            ]
          })
        : null
    ]
  })
}

export {
  BAR_HEIGHT,
  buildChipTitle,
  isAmbientOwner,
  previewOf,
  readActiveIndex,
  resolveOwnViewport,
  TimelineOverlay,
  timeLabel,
  toEntries
}

export default {
  id: ID,
  name: '会话时间线',
  description: '仅在对话内显示的顶部提问条：只展示当前对话的提问，点击跳转并跟随阅读位置高亮。',
  register(ctx) {
    ctx.i18n.register(LOCALES)

    const style = document.createElement('style')
    style.textContent = STYLES
    document.head.append(style)

    // 按 session_id 防抖刷新，避免其他对话或后台任务事件触发无关重拉。
    const invalidateTimers = new Map()
    const scheduleInvalidate = event => {
      const sid = typeof event?.session_id === 'string' && event.session_id.trim() ? event.session_id.trim() : '*'
      const existing = invalidateTimers.get(sid)

      if (existing) {
        window.clearTimeout(existing)
      }

      const timer = window.setTimeout(() => {
        invalidateTimers.delete(sid)
        const queryKey = sid === '*' ? [ID, 'history'] : [ID, 'history', sid]
        void queryClient.invalidateQueries({ queryKey })
      }, INVALIDATE_DEBOUNCE_MS)

      invalidateTimers.set(sid, timer)
    }

    ctx.onDispose(() => {
      style.remove()

      for (const timer of invalidateTimers.values()) {
        window.clearTimeout(timer)
      }

      invalidateTimers.clear()

      for (const el of document.querySelectorAll('[data-ct-topbar]')) {
        delete el.dataset.ctTopbar
      }
    })

    for (const eventName of ['message.start', 'message.complete', 'session.updated', 'gateway.ready']) {
      ctx.onEvent(eventName, scheduleInvalidate)
    }

    ctx.register({
      id: 'bar',
      area: CHAT_OVERLAY_AREA,
      render: () => jsx(TimelineOverlay, { scheduleInvalidate })
    })
  }
}
