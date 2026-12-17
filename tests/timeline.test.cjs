const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createRequire } = require('node:module')

const desktopDir = process.env.HERMES_DESKTOP || path.join(os.homedir(), '.hermes/hermes-agent/apps/desktop')
const desktop = createRequire(path.join(desktopDir, 'package.json'))
const { JSDOM } = desktop('jsdom')

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' })
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: id => clearTimeout(id)
})
if (!dom.window.requestAnimationFrame) {
  dom.window.requestAnimationFrame = globalThis.requestAnimationFrame
  dom.window.cancelAnimationFrame = globalThis.cancelAnimationFrame
}

const react = desktop('react')
const { render, fireEvent, cleanup, waitFor, act } = desktop('@testing-library/react')
const runtime = desktop('react/jsx-runtime')

const pluginPath = path.join(__dirname, '../desktop/plugin.js')
const source = fs.readFileSync(pluginPath, 'utf8')

function compilePlugin(sdkMock) {
  const transformed = source
    .replace(
      /import\s*\{([\s\S]*?)\}\s*from\s*'(@hermes\/plugin-sdk|react|react\/jsx-runtime)'/g,
      (_, names, key) => {
        const arg = { '@hermes/plugin-sdk': 'sdk', react: 'react', 'react/jsx-runtime': 'runtime' }[key]
        return `const {${names}} = ${arg}`
      }
    )
    .replace(/export\s*\{([\s\S]*?)\}/, 'const __named = {$1}')
    .replace(/export\s+default\s+\{/, 'return { __named, default: {') + '\n}'

  const loader = new Function('sdk', 'react', 'runtime', transformed)
  return loader(sdkMock, react, runtime)
}

function makeAtom(initial) {
  let value = initial
  const listeners = new Set()
  return {
    get: () => value,
    set: next => {
      value = next
      for (const fn of listeners) fn(value)
    },
    subscribe: fn => {
      listeners.add(fn)
      fn(value)
      return () => listeners.delete(fn)
    },
    listen: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
}

function createHarness(options = {}) {
  const OverlayContext = react.createContext(null)
  const historyBySession = new Map(Object.entries(options.histories || {}))
  const calls = {
    request: [],
    requestProfile: [],
    profileRoutes: [],
    invalidations: []
  }

  const focusedSessionId = makeAtom(options.focusedSessionId ?? null)
  const focusedSessionOwner = makeAtom(options.focusedSessionOwner ?? null)
  const gatewayProfile = makeAtom(options.gatewayProfile ?? 'default')
  const connectionId = makeAtom(options.connectionId ?? 'local')

  // Minimal reactive query cache mirroring TanStack Query's key-prefix invalidation.
  const querySubscribers = new Set()
  const queryCache = new Map()

  function keyMatchesPrefix(key, prefix) {
    if (!Array.isArray(prefix)) return true
    if (!Array.isArray(key) || key.length < prefix.length) return false
    return prefix.every((part, idx) => key[idx] === part)
  }

  const queryClient = {
    invalidateQueries: async ({ queryKey }) => {
      calls.invalidations.push(queryKey)
      for (const sub of [...querySubscribers]) {
        if (keyMatchesPrefix(sub.queryKey, queryKey)) {
          sub.refetch()
        }
      }
    }
  }

  function useQuery({ queryKey, enabled, queryFn }) {
    const serialized = JSON.stringify(queryKey)
    const [state, setState] = react.useState(() => ({
      data: enabled ? queryCache.get(serialized) : undefined,
      isLoading: Boolean(enabled && !queryCache.has(serialized))
    }))
    const queryFnRef = react.useRef(queryFn)
    queryFnRef.current = queryFn

    const runFetch = react.useCallback(async () => {
      if (!enabled) return
      try {
        const result = await queryFnRef.current()
        queryCache.set(serialized, result)
        setState({ data: result, isLoading: false })
      } catch {
        setState(prev => ({ ...prev, isLoading: false }))
      }
    }, [enabled, serialized])

    react.useEffect(() => {
      if (!enabled) {
        setState({ data: undefined, isLoading: false })
        return undefined
      }
      setState({ data: queryCache.get(serialized), isLoading: !queryCache.has(serialized) })
      let alive = true
      const sub = {
        queryKey,
        refetch: () => {
          if (alive) void runFetch()
        }
      }
      querySubscribers.add(sub)
      void runFetch()
      return () => {
        alive = false
        querySubscribers.delete(sub)
      }
    }, [enabled, serialized, runFetch])

    return state
  }

  function useValue(atom) {
    const [val, setVal] = react.useState(() => atom.get())
    react.useEffect(() => atom.subscribe(setVal), [atom])
    return val
  }

  const routes = options.routes || []
  const host = {
    state: {
      focusedSessionId,
      focusedSessionOwner,
      gatewayProfile,
      connectionId
    },
    activeConnectionId: () => connectionId.get(),
    profileRoutes: async connId => {
      calls.profileRoutes.push(connId ?? null)
      return connId ? routes.filter(r => r.connectionId === connId) : routes
    },
    requestProfile: async (route, method, params) => {
      calls.requestProfile.push({ route, method, params })
      const key = `${route.connectionId}:${route.targetProfile || route.profile}:${params.session_id}`
      if (historyBySession.has(key)) return { messages: historyBySession.get(key) }
      if (historyBySession.has(params.session_id)) return { messages: historyBySession.get(params.session_id) }
      return { messages: [] }
    },
    request: async (method, params) => {
      calls.request.push({ method, params })
      return { messages: historyBySession.get(params.session_id) || [] }
    }
  }

  const icons = {
    ChevronUp: props => runtime.jsx('svg', { 'data-icon': 'chevron-up', ...props }),
    ChevronDown: props => runtime.jsx('svg', { 'data-icon': 'chevron-down', ...props })
  }

  const Tip = ({ children }) => children
  let registeredLocales = null

  const sdk = {
    CHAT_OVERLAY_AREA: 'chat.overlay',
    host,
    icons,
    queryClient,
    Tip,
    useChatOverlay: () => {
      const val = react.useContext(OverlayContext)
      if (!val) throw new Error('useChatOverlay requires context')
      return val
    },
    usePluginI18n: () => (key, ...args) => {
      const dict = registeredLocales?.zh || registeredLocales?.en || {}
      const entry = dict[key]
      return typeof entry === 'function' ? entry(...args) : entry || key
    },
    useQuery,
    useValue
  }

  const compiled = compilePlugin(sdk)
  const registrations = []
  const eventListeners = new Map()
  const disposers = []

  const ctx = {
    i18n: {
      register: locales => {
        registeredLocales = locales
      }
    },
    onDispose: fn => disposers.push(fn),
    onEvent: (name, fn) => {
      const set = eventListeners.get(name) || new Set()
      set.add(fn)
      eventListeners.set(name, set)
      disposers.push(() => set.delete(fn))
    },
    register: contrib => {
      registrations.push(contrib)
      return () => {
        const idx = registrations.indexOf(contrib)
        if (idx >= 0) registrations.splice(idx, 1)
      }
    }
  }

  compiled.default.register(ctx)

  const emitEvent = (name, payload) => {
    for (const fn of eventListeners.get(name) || []) fn(payload)
  }

  const disposeAll = () => {
    for (const fn of disposers.splice(0)) fn()
  }

  return {
    OverlayContext,
    calls,
    compiled,
    disposeAll,
    emitEvent,
    focusedSessionId,
    focusedSessionOwner,
    gatewayProfile,
    historyBySession,
    registrations
  }
}

const activeDisposers = []
afterEach(() => {
  cleanup()
  for (const fn of activeDisposers.splice(0)) fn()
  document.head.innerHTML = ''
  document.body.innerHTML = ''
})

test('registers exclusively in CHAT_OVERLAY_AREA and cleans up style and surface attribute on dispose', () => {
  const h = createHarness()
  activeDisposers.push(h.disposeAll)

  assert.equal(h.registrations.length, 1)
  assert.equal(h.registrations[0].area, 'chat.overlay')
  assert.equal(h.registrations[0].id, 'bar')
  assert.equal(document.head.querySelectorAll('style').length, 1)

  const fakeSurface = document.createElement('div')
  fakeSurface.setAttribute('data-chat-surface', '')
  fakeSurface.dataset.ctTopbar = 'true'
  document.body.appendChild(fakeSurface)

  h.disposeAll()
  assert.equal(document.head.querySelectorAll('style').length, 0)
  assert.equal(fakeSurface.dataset.ctTopbar, undefined)
})

test('toEntries filters non-user, display_kind, empty, background process notifications, and deduplicates row_id', () => {
  const h = createHarness()
  activeDisposers.push(h.disposeAll)
  const { toEntries } = h.compiled.__named

  const entries = toEntries([
    { role: 'assistant', row_id: 1, text: 'hello' },
    { role: 'user', row_id: 2, text: '  第一个   问题 \n 细节  ', timestamp: 1700000000 },
    { role: 'user', row_id: 2, text: '重复行号应跳过' },
    { role: 'user', row_id: 3, text: '模型切换', display_kind: 'notice' },
    { role: 'user', row_id: 4, text: '[IMPORTANT: Background process finished]' },
    { role: 'user', row_id: 5, text: '   ' },
    { role: 'user', row_id: 6, text: '第二个问题' }
  ])

  assert.equal(entries.length, 2)
  assert.equal(entries[0].rowId, 2)
  assert.equal(entries[0].preview, '第一个 问题 细节')
  assert.equal(entries[1].rowId, 6)
  assert.equal(entries[1].preview, '第二个问题')
})

test('does not render timeline bar or set topbar offset on new chat landing, empty chat, or HUD shell', async () => {
  const h = createHarness({
    histories: {
      'empty-session': [{ role: 'assistant', row_id: 1, text: 'welcome' }],
      'hud-session': [{ role: 'user', row_id: 10, text: 'HUD里的提问' }]
    }
  })
  activeDisposers.push(h.disposeAll)
  const Overlay = h.registrations[0].render

  const { rerender, container } = render(
    runtime.jsx(h.OverlayContext.Provider, {
      value: { busy: false, focused: true, landing: true, sessionId: null, width: 800, height: 600 },
      children: runtime.jsx('div', {
        'data-chat-surface': '',
        'data-session-anchor': 'workspace',
        children: runtime.jsx(Overlay, {})
      })
    })
  )

  const surface = container.querySelector('[data-chat-surface]')
  assert.equal(container.querySelector('.ct-bar'), null)
  assert.equal(surface.dataset.ctTopbar, undefined)
  assert.equal(h.calls.request.length, 0)

  // Empty conversation with runtimeId bound
  rerender(
    runtime.jsx(h.OverlayContext.Provider, {
      value: { busy: false, focused: true, landing: false, sessionId: 'empty-session', width: 800, height: 600 },
      children: runtime.jsx('div', {
        'data-chat-surface': '',
        'data-session-anchor': 'workspace',
        children: runtime.jsx(Overlay, {})
      })
    })
  )

  await waitFor(() => assert.equal(h.calls.request.length, 1))
  assert.equal(container.querySelector('.ct-bar'), null)
  assert.equal(surface.dataset.ctTopbar, undefined)

  // HUD shell must stay clean and not even fetch
  rerender(
    runtime.jsx('div', {
      'data-hud-shell': '',
      children: runtime.jsx(h.OverlayContext.Provider, {
        value: { busy: false, focused: true, landing: false, sessionId: 'hud-session', width: 420, height: 300 },
        children: runtime.jsx('div', {
          'data-chat-surface': '',
          'data-session-anchor': 'workspace',
          children: runtime.jsx(Overlay, {})
        })
      })
    })
  )

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(container.querySelector('.ct-bar'), null)
  assert.equal(container.querySelector('[data-chat-surface]').dataset.ctTopbar, undefined)
})

test('scopes timeline strictly to each chat surface in split view and cleans up when covered/unmounted', async () => {
  const h = createHarness({
    focusedSessionId: 'rt-A',
    focusedSessionOwner: { connectionId: 'local', profile: 'default' },
    histories: {
      'rt-A': [
        { role: 'user', row_id: 101, text: 'A的第一问' },
        { role: 'user', row_id: 102, text: 'A的第二问' }
      ],
      'rt-B': [
        { role: 'user', row_id: 201, text: 'B的唯一提问' }
      ]
    }
  })
  activeDisposers.push(h.disposeAll)
  const Overlay = h.registrations[0].render

  const revealsA = []
  const revealsB = []

  function SplitView({ showOverlay = true }) {
    return runtime.jsxs('div', {
      children: [
        runtime.jsxs('div', {
          'data-chat-surface': '',
          'data-session-anchor': 'workspace',
          'data-testid': 'surface-a',
          children: [
            runtime.jsx('div', { 'data-slot': 'aui_thread-viewport', 'data-following': 'true' }),
            showOverlay
              ? runtime.jsx(h.OverlayContext.Provider, {
                  value: { busy: false, focused: true, landing: false, sessionId: 'rt-A', width: 700, height: 600 },
                  children: runtime.jsx(Overlay, {})
                })
              : null
          ]
        }),
        runtime.jsxs('div', {
          'data-chat-surface': '',
          'data-session-anchor': 'session-tile:stored-B',
          'data-testid': 'surface-b',
          children: [
            runtime.jsx('div', { 'data-slot': 'aui_thread-viewport', 'data-following': 'true' }),
            showOverlay
              ? runtime.jsx(h.OverlayContext.Provider, {
                  value: { busy: false, focused: false, landing: false, sessionId: 'rt-B', width: 700, height: 600 },
                  children: runtime.jsx(Overlay, {})
                })
              : null
          ]
        })
      ]
    })
  }

  const { container, rerender } = render(runtime.jsx(SplitView, { showOverlay: true }))
  const surfaceA = container.querySelector('[data-testid="surface-a"]')
  const surfaceB = container.querySelector('[data-testid="surface-b"]')
  const vpA = surfaceA.querySelector('[data-slot="aui_thread-viewport"]')
  const vpB = surfaceB.querySelector('[data-slot="aui_thread-viewport"]')

  vpA.addEventListener('hermes:timeline-reveal', e => {
    revealsA.push(e.detail.rowId)
    e.detail.complete(false)
  })
  vpB.addEventListener('hermes:timeline-reveal', e => {
    revealsB.push(e.detail.rowId)
    e.detail.complete(false)
  })

  await waitFor(() => {
    assert.equal(surfaceA.querySelectorAll('.ct-chip').length, 2)
    assert.equal(surfaceB.querySelectorAll('.ct-chip').length, 1)
  })

  assert.deepEqual(
    [...surfaceA.querySelectorAll('.ct-chip-t')].map(el => el.textContent),
    ['A的第一问', 'A的第二问']
  )
  assert.deepEqual(
    [...surfaceB.querySelectorAll('.ct-chip-t')].map(el => el.textContent),
    ['B的唯一提问']
  )
  assert.equal(surfaceA.dataset.ctTopbar, 'true')
  assert.equal(surfaceB.dataset.ctTopbar, 'true')
  assert.equal(surfaceA.querySelector('.ct-bar').dataset.unfocused, undefined)
  assert.equal(surfaceB.querySelector('.ct-bar').dataset.unfocused, 'true')

  // Clicking chip in A only dispatches reveal on A's viewport, never B's.
  fireEvent.click(surfaceA.querySelectorAll('.ct-chip')[0])
  assert.deepEqual(revealsA, [101])
  assert.deepEqual(revealsB, [])

  // Navigating to Settings / Obsidian / Unified Inbox unmounts ChatOverlaySlot: topbar & offset vanish immediately.
  rerender(runtime.jsx(SplitView, { showOverlay: false }))
  assert.equal(surfaceA.querySelector('.ct-bar'), null)
  assert.equal(surfaceB.querySelector('.ct-bar'), null)
  assert.equal(surfaceA.dataset.ctTopbar, undefined)
  assert.equal(surfaceB.dataset.ctTopbar, undefined)
})

test('readActiveIndex stays strictly scoped to own surface and accounts for topInset in DOM fallback', () => {
  const h = createHarness()
  activeDisposers.push(h.disposeAll)
  const { readActiveIndex, BAR_HEIGHT } = h.compiled.__named

  const surfaceA = document.createElement('div')
  surfaceA.setAttribute('data-chat-surface', '')
  const vpA = document.createElement('div')
  vpA.setAttribute('data-slot', 'aui_thread-viewport')
  vpA.dataset.following = 'false'
  vpA.getBoundingClientRect = () => ({ top: 100, height: 500 })

  const msg1 = document.createElement('div')
  msg1.setAttribute('data-message-id', 'history:10')
  msg1.getBoundingClientRect = () => ({ top: 110, height: 40 })
  const msg2 = document.createElement('div')
  msg2.setAttribute('data-message-id', 'history:20')
  msg2.getBoundingClientRect = () => ({ top: 100 + BAR_HEIGHT + 20, height: 40 }) // <= vpTop + BAR_HEIGHT + 24
  const msg3 = document.createElement('div')
  msg3.setAttribute('data-message-id', 'history:30')
  msg3.getBoundingClientRect = () => ({ top: 320, height: 40 })
  vpA.append(msg1, msg2, msg3)
  surfaceA.append(vpA)

  // Another surface with a core timeline rail pointing at row 30 must NOT pollute surfaceA!
  const surfaceB = document.createElement('div')
  surfaceB.setAttribute('data-chat-surface', '')
  const railB = document.createElement('div')
  railB.setAttribute('data-slot', 'thread-timeline')
  const tickB = document.createElement('button')
  tickB.setAttribute('data-timeline-id', 'history:30')
  tickB.setAttribute('aria-current', 'location')
  railB.append(tickB)
  surfaceB.append(railB)
  document.body.append(surfaceA, surfaceB)

  const entries = [
    { key: 'row:10', rowId: 10, preview: 'one' },
    { key: 'row:20', rowId: 20, preview: 'two' },
    { key: 'row:30', rowId: 30, preview: 'three' }
  ]

  assert.equal(readActiveIndex(surfaceA, vpA, entries, BAR_HEIGHT), 1)
})

test('routes non-ambient profile via host.profileRoutes and scopes gateway invalidation by session_id', async () => {
  const h = createHarness({
    focusedSessionId: 'rt-bot',
    focusedSessionOwner: { connectionId: 'local', profile: 'bot2' },
    gatewayProfile: 'default',
    routes: [{ connectionId: 'local', mode: 'local', profile: 'bot2', targetProfile: 'bot2' }],
    histories: {
      'local:bot2:rt-bot': [{ role: 'user', row_id: 7, text: '给 bot2 的问题' }]
    }
  })
  activeDisposers.push(h.disposeAll)
  const Overlay = h.registrations[0].render

  const { container } = render(
    runtime.jsx(h.OverlayContext.Provider, {
      value: { busy: false, focused: true, landing: false, sessionId: 'rt-bot', width: 700, height: 600 },
      children: runtime.jsx('div', {
        'data-chat-surface': '',
        'data-session-anchor': 'workspace',
        children: runtime.jsx(Overlay, {})
      })
    })
  )

  await waitFor(() => {
    assert.equal(container.querySelectorAll('.ct-chip').length, 1)
  })
  assert.equal(container.querySelector('.ct-chip-t').textContent, '给 bot2 的问题')
  assert.equal(h.calls.requestProfile.length, 1)
  assert.equal(h.calls.request.length, 0)

  // Emit event for another session: should only invalidate that session's key, not 'rt-bot'
  await act(async () => {
    h.emitEvent('message.complete', { session_id: 'other-session' })
    await new Promise(resolve => setTimeout(resolve, 230))
  })
  assert.deepEqual(h.calls.invalidations[h.calls.invalidations.length - 1], [
    'conversation-timeline',
    'history',
    'other-session'
  ])
  assert.equal(h.calls.requestProfile.length, 1)

  // Emit event for 'rt-bot': triggers targeted refresh of 'rt-bot'
  h.historyBySession.set('local:bot2:rt-bot', [
    { role: 'user', row_id: 7, text: '给 bot2 的问题' },
    { role: 'user', row_id: 8, text: '第二轮追问' }
  ])
  await act(async () => {
    h.emitEvent('message.complete', { session_id: 'rt-bot' })
    await new Promise(resolve => setTimeout(resolve, 230))
  })

  await waitFor(() => {
    assert.equal(container.querySelectorAll('.ct-chip').length, 2)
  })
})

test('performJump aligns target turn cleanly below BAR_HEIGHT and prev/next buttons step within bounds', async () => {
  const h = createHarness({
    focusedSessionId: 'rt-jump',
    focusedSessionOwner: { connectionId: 'local', profile: 'default' },
    histories: {
      'rt-jump': [
        { role: 'user', row_id: 11, text: '首条提问' },
        { role: 'user', row_id: 22, text: '第二条提问' },
        { role: 'user', row_id: 33, text: '第三条提问' }
      ]
    }
  })
  activeDisposers.push(h.disposeAll)
  const Overlay = h.registrations[0].render
  const { BAR_HEIGHT } = h.compiled.__named

  const { container } = render(
    runtime.jsxs('div', {
      'data-chat-surface': '',
      'data-session-anchor': 'workspace',
      children: [
        runtime.jsxs('div', {
          'data-slot': 'aui_thread-viewport',
          'data-following': 'true',
          children: [
            runtime.jsx('div', {
              'data-slot': 'aui_turn-pair',
              children: runtime.jsx('div', { 'data-message-id': 'history:11' })
            }),
            runtime.jsx('div', {
              'data-slot': 'aui_turn-pair',
              children: runtime.jsx('div', { 'data-message-id': 'history:22' })
            }),
            runtime.jsx('div', {
              'data-slot': 'aui_turn-pair',
              children: runtime.jsx('div', { 'data-message-id': 'history:33' })
            })
          ]
        }),
        runtime.jsx(h.OverlayContext.Provider, {
          value: { busy: false, focused: true, landing: false, sessionId: 'rt-jump', width: 700, height: 600 },
          children: runtime.jsx(Overlay, {})
        })
      ]
    })
  )

  await waitFor(() => assert.equal(container.querySelectorAll('.ct-chip').length, 3))

  const viewport = container.querySelector('[data-slot="aui_thread-viewport"]')
  viewport.scrollTop = 200
  viewport.getBoundingClientRect = () => ({ top: 100, height: 500 })
  const scrollCalls = []
  viewport.scrollTo = opts => {
    scrollCalls.push(opts)
    viewport.scrollTop = opts.top
  }

  const turns = container.querySelectorAll('[data-slot="aui_turn-pair"]')
  turns[0].getBoundingClientRect = () => ({ top: 120, height: 60 })
  turns[1].getBoundingClientRect = () => ({ top: 260, height: 60 })
  turns[2].getBoundingClientRect = () => ({ top: 420, height: 60 })

  const revealedIds = []
  viewport.addEventListener('hermes:timeline-reveal', event => {
    revealedIds.push(event.detail.rowId)
    event.detail.complete(event.detail.id)
  })

  // Following bottom => active is last (index 2): Next disabled, Prev enabled
  const prevBtn = container.querySelector('button[aria-label="上一条提问"]')
  const nextBtn = container.querySelector('button[aria-label="下一条提问"]')
  await waitFor(() => {
    assert.equal(nextBtn.disabled, true)
    assert.equal(prevBtn.disabled, false)
  })

  // Click Prev => jumps to row 22; delta = 260 - 100 - (BAR_HEIGHT + 8) = 116 => scrollTop = 316
  fireEvent.click(prevBtn)
  await waitFor(() => assert.ok(scrollCalls.length >= 1))
  assert.deepEqual(revealedIds, [22])
  assert.equal(scrollCalls[0].top, 200 + (260 - 100 - (BAR_HEIGHT + 8)))

  // Click chip 1 => jumps to row 11, Prev becomes disabled
  fireEvent.click(container.querySelectorAll('.ct-chip')[0])
  await waitFor(() => assert.deepEqual(revealedIds, [22, 11]))
  assert.equal(prevBtn.disabled, true)
  assert.equal(nextBtn.disabled, false)
})

test('switching runtimeId immediately replaces chips without stale leak and busy toggle refreshes current session', async () => {
  const h = createHarness({
    focusedSessionId: 'rt-1',
    focusedSessionOwner: { connectionId: 'local', profile: 'default' },
    histories: {
      'rt-1': [{ role: 'user', row_id: 1, text: '会话一的提问' }],
      'rt-2': [{ role: 'user', row_id: 2, text: '会话二的提问' }]
    }
  })
  activeDisposers.push(h.disposeAll)
  const Overlay = h.registrations[0].render

  const wrap = (sessionId, busy = false) =>
    runtime.jsx('div', {
      'data-chat-surface': '',
      'data-session-anchor': 'workspace',
      children: runtime.jsx(h.OverlayContext.Provider, {
        value: { busy, focused: true, landing: false, sessionId, width: 700, height: 600 },
        children: runtime.jsx(Overlay, {})
      })
    })

  const { container, rerender } = render(wrap('rt-1', false))
  await waitFor(() => assert.equal(container.querySelector('.ct-chip-t')?.textContent, '会话一的提问'))

  // Switch to rt-2
  h.focusedSessionId.set('rt-2')
  rerender(wrap('rt-2', false))
  await waitFor(() => {
    const texts = [...container.querySelectorAll('.ct-chip-t')].map(el => el.textContent)
    assert.deepEqual(texts, ['会话二的提问'])
  })

  // Toggle busy on rt-2 -> invalidates ONLY rt-2
  h.historyBySession.set('rt-2', [
    { role: 'user', row_id: 2, text: '会话二的提问' },
    { role: 'user', row_id: 3, text: '会话二的新追问' }
  ])
  rerender(wrap('rt-2', true))
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 230))
  })
  await waitFor(() => {
    const texts = [...container.querySelectorAll('.ct-chip-t')].map(el => el.textContent)
    assert.deepEqual(texts, ['会话二的提问', '会话二的新追问'])
  })
  assert.deepEqual(h.calls.invalidations[h.calls.invalidations.length - 1], [
    'conversation-timeline',
    'history',
    'rt-2'
  ])
})


function liveChat(h, sessionId, busy = false) {
  const Overlay = h.registrations[0].render
  const view = (id, running) => runtime.jsxs('div', {
    'data-chat-surface': '',
    children: [
      runtime.jsx('div', { 'data-slot': 'aui_thread-viewport', 'data-following': 'true' }, id),
      runtime.jsx(h.OverlayContext.Provider, {
        value: { sessionId: id, busy: running, focused: true, landing: false, width: 720 },
        children: runtime.jsx(Overlay, {})
      })
    ]
  })
  const { container, rerender } = render(view(sessionId, busy))
  const viewport = () => container.querySelector('[data-slot="aui_thread-viewport"]')
  const prompt = (id, text) => {
    const node = document.createElement('div')
    node.dataset.role = 'user'
    node.dataset.slot = 'aui_user-message-root'
    node.dataset.messageId = id
    const body = document.createElement('span')
    body.dataset.slot = 'aui_user-message-text'
    body.textContent = text
    node.append(body, '编辑')
    viewport().append(node)
    return node
  }
  return {
    container, viewport, prompt,
    texts: () => [...container.querySelectorAll('.ct-chip-t')].map(n => n.textContent),
    change: (running, id = sessionId) => rerender(view(id, running))
  }
}

test('first prompt appears and jumps before any history row, survives stale history, then binds the receipt', async () => {
  const h = createHarness()
  activeDisposers.push(h.disposeAll)
  const chat = liveChat(h, 'first', true)
  await waitFor(() => assert.equal(h.calls.request.length, 1))
  chat.prompt('user-turn1', '正在运行')
  await waitFor(() => assert.deepEqual(chat.texts(), ['正在运行']))
  const jumps = []
  chat.viewport().addEventListener('hermes:timeline-reveal', event => {
    jumps.push([event.detail.id, event.detail.rowId])
    event.detail.complete(event.detail.id)
  })
  chat.viewport().scrollTo = () => {}
  fireEvent.click(chat.container.querySelector('.ct-chip'))
  assert.deepEqual(jumps, [['user-turn1', undefined]])
  await act(async () => {
    h.emitEvent('message.start', { session_id: 'first' })
    await new Promise(resolve => setTimeout(resolve, 230))
  })
  assert.deepEqual(chat.texts(), ['正在运行'])
  h.historyBySession.set('first', [
    { role: 'user', row_id: 9, text: '正在运行（已保存）', display_metadata: '{"submission_id":"turn1"}' }
  ])
  chat.change(false)
  h.emitEvent('message.complete', { session_id: 'first' })
  assert.deepEqual(chat.texts(), ['正在运行'])
  await waitFor(() => assert.deepEqual(chat.texts(), ['正在运行（已保存）']))
  fireEvent.click(chat.container.querySelector('.ct-chip'))
  assert.deepEqual(jumps.at(-1), ['history:9', 9])
  assert.equal(h.calls.request.length, 3) // initial, start, combined busy + completion
})

test('repeated prompts keep distinct occurrences and highlight the live one, with no duplicates after sync', async () => {
  const first = { role: 'user', row_id: 10, text: '继续' }
  const h = createHarness({ histories: { repeat: [first] } })
  activeDisposers.push(h.disposeAll)
  const chat = liveChat(h, 'repeat')
  await waitFor(() => assert.deepEqual(chat.texts(), ['继续']))
  chat.prompt('history-synthetic-user-row-10', '继续')
  chat.change(true)
  chat.prompt('user-next', '继续')
  const rail = document.createElement('div')
  rail.dataset.slot = 'thread-timeline'
  rail.innerHTML = '<button data-timeline-id="user-next" aria-current="location" aria-label="继续"></button>'
  chat.viewport().after(rail)
  await waitFor(() => {
    assert.deepEqual(chat.texts(), ['继续', '继续'])
    assert.equal(chat.container.querySelector('.ct-pos')?.textContent, '2/2')
  })
  h.historyBySession.set('repeat', [first, { ...first, row_id: 11 }])
  await waitFor(() => assert.ok(chat.container.querySelector('[data-ct-key="row:11"]')))
  assert.deepEqual(chat.texts(), ['继续', '继续'])
  assert.equal(chat.container.querySelector('.ct-pos').textContent, '2/2')
})

test('rejects drafts, notifications and rolled back sends, isolates panes and runtime changes', async () => {
  const h = createHarness()
  activeDisposers.push(h.disposeAll)
  const a = liveChat(h, 'A', true)
  const b = liveChat(h, 'B', true)
  a.viewport().innerHTML = '<textarea>草稿</textarea><div data-role="assistant" data-message-id="user-fake">回复</div>'
  a.prompt('user-note', '[IMPORTANT: Background process finished]')
  const turn = a.prompt('user-a', '第一问')
  b.prompt('user-b', '另一个窗口')
  await waitFor(() => {
    assert.deepEqual(a.texts(), ['第一问'])
    assert.deepEqual(b.texts(), ['另一个窗口'])
  })
  const correction = a.prompt('user-followup', '补充')
  await waitFor(() => assert.deepEqual(a.texts(), ['第一问', '补充']))
  correction.remove()
  await waitFor(() => assert.deepEqual(a.texts(), ['第一问']))
  turn.remove()
  await waitFor(() => assert.deepEqual(a.texts(), []))
  b.change(true, 'C')
  assert.deepEqual(b.texts(), [])
  b.prompt('user-c', '切换会话')
  await waitFor(() => assert.deepEqual(b.texts(), ['切换会话']))
})

test('shows a send before runtime binding, preserves it on binding, and ignores queued messages', async () => {
  const h = createHarness()
  activeDisposers.push(h.disposeAll)
  const chat = liveChat(h, null, true)
  chat.prompt('user-queued-other', '排队中')
  chat.prompt('user-send', '新对话')
  await waitFor(() => assert.deepEqual(chat.texts(), ['新对话']))
  assert.equal(h.calls.request.length, 0)
  chat.change(true, 'bound')
  chat.prompt('user-send', '新对话')
  await waitFor(() => assert.deepEqual(chat.texts(), ['新对话']))
  assert.equal(h.calls.request[0].params.session_id, 'bound')
})

test('a new occurrence without an anchor cannot merge into an older identical prompt', async () => {
  const h = createHarness({ histories: { old: [{ role: 'user', row_id: 20, text: '继续' }] } })
  activeDisposers.push(h.disposeAll)
  const chat = liveChat(h, 'old')
  await waitFor(() => assert.deepEqual(chat.texts(), ['继续']))
  chat.prompt('user-later', '继续')
  await waitFor(() => assert.deepEqual(chat.texts(), ['继续', '继续']))
  chat.change(true)
  assert.deepEqual(chat.texts(), ['继续', '继续'])
  h.historyBySession.set('old', [
    { role: 'user', row_id: 20, text: '继续' },
    { role: 'user', row_id: 22, text: '继续', display_metadata: { submission_id: 'later' } }
  ])
  await waitFor(() => assert.ok(chat.container.querySelector('[data-ct-key="row:22"]')))
  assert.deepEqual(chat.texts(), ['继续', '继续'])
})
