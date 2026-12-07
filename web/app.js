// Action Center UI. Renders only with textContent/attributes (ticket text is untrusted).
const STATUS = {
  blocked: 'Blocked', ready: 'Ready', running: 'Running', needs_input: 'Needs input', failed: 'Failed', done: 'Done', closed: 'Closed'
}
const SVG = 'http://www.w3.org/2000/svg'
const state = { projects: [], current: null, view: null, selected: null, pipeline: null }

const $ = (s) => document.querySelector(s)
function el(tag, attrs = {}, ...kids) {
  const n = tag.startsWith('svg:') ? document.createElementNS(SVG, tag.slice(4)) : document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn)
    else if (k === 'style') n.setAttribute('style', v)
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v))
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined) n.append(k instanceof Node ? k : document.createTextNode(String(k)))
  return n
}
const cssVar = (s) => `var(--s-${s})`

async function call(method, path, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json()
  if (!r.ok) throw new Error(j.error || r.statusText)
  return j
}
function toast(msg) {
  const t = el('div', { class: 'toast', role: 'status' }, msg)
  document.body.append(t)
  setTimeout(() => t.remove(), 4000)
}

function renderLegend() {
  $('#legend').replaceChildren(...Object.entries(STATUS).map(([k, v]) => el('span', { style: `--c:${cssVar(k)}` }, v)))
}

async function loadProjects() {
  state.projects = await call('GET', '/api/projects')
  const list = $('#project-list')
  if (!state.projects.length) return list.replaceChildren(el('li', { class: 'muted' }, 'No projects yet. Start one in Linear.'))
  list.replaceChildren(
    ...state.projects.map((p) =>
      el('li', {}, el('button', { 'aria-current': p.id === state.current, on: { click: () => openProject(p.id) } },
        p.name,
        el('div', { class: 'sub' }, `${p.phase} · ${p.active} active · ${p.done} done`, p.needsInput ? el('span', { style: 'color:var(--s-needs_input)' }, ` · ${p.needsInput} need input`) : null)))
    )
  )
}

async function openProject(id) {
  state.current = id
  location.hash = id
  await refresh()
  loadProjects()
}

async function refresh() {
  if (!state.current) return
  try {
    state.view = await call('GET', `/api/projects/${encodeURIComponent(state.current)}`)
    renderProject()
    if (state.selected) renderDrawer(state.selected)
  } catch (e) {
    $('#main').replaceChildren(el('section', { class: 'empty' }, `Could not load project: ${e.message}`))
  }
}

function renderProject() {
  const v = state.view
  const p = v.project
  const head = el('div', { class: 'phead' },
    el('div', {}, el('h1', {}, p.name),
      el('div', { class: 'muted' }, ...[
        p.repo ? el('a', { href: `https://github.com/${p.repo}`, target: '_blank', rel: 'noopener' }, p.repo) : 'no repo yet',
        p.url ? el('a', { href: p.url, target: '_blank', rel: 'noopener' }, 'Linear project') : null,
        `${v.levels.length} stage${v.levels.length === 1 ? '' : 's'} · ${v.tickets.length} ticket${v.tickets.length === 1 ? '' : 's'}`
      ].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x])))),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', disabled: !v.ready.length, on: { click: async () => { const r = await call('POST', `/api/projects/${p.id}/start-ready`, {}); toast(`Started ${r.started.join(', ') || 'nothing'}`); refresh() } } }, `▶ Start ready (${v.ready.length})`),
      el('button', { class: 'btn', on: { click: refresh } }, '↻ Refresh')))
  const stats = el('div', { class: 'stats' }, ...Object.entries(STATUS).filter(([k]) => k !== 'closed').map(([k, label]) =>
    el('div', { class: 'stat' }, el('span', { class: 'dot', style: `--c:${cssVar(k)}` }, label), el('b', {}, (v.counts[k] || 0) + (k === 'done' ? v.counts.closed || 0 : 0)))))
  $('#main').replaceChildren(head, stats, renderGraph(v))
}

function renderGraph(v) {
  const L = v.layout
  const svg = el('svg:svg', { width: L.width, height: L.height + 20, viewBox: `0 -20 ${L.width} ${L.height + 20}`, role: 'img', 'aria-label': 'Ticket dependency tree' })
  v.levels.forEach((ids, i) => {
    const first = L.nodes[ids[0]]
    svg.append(el('svg:text', { x: first.x, y: -4, class: 'sub', fill: 'currentColor', 'font-size': 11, opacity: 0.6 }, `STAGE ${i + 1} · ${ids.length} parallel`))
  })
  for (const e of L.edges) {
    const hot = v.tickets.find((t) => t.id === e.from)?.status === 'done'
    svg.append(el('svg:path', { d: e.path, class: `edge${hot ? ' hot' : ''}` }))
  }
  for (const t of v.tickets) {
    const n = L.nodes[t.id]
    const doneStages = t.stages.filter((s) => s.status === 'done').length
    const piped = t.stages.some((s) => s.status !== 'pending')
    const g = el('svg:g', { class: `node${state.selected === t.id ? ' sel' : ''}`, transform: `translate(${n.x},${n.y})`, tabindex: 0, on: { click: () => renderDrawer(t.id) } })
    g.append(
      el('svg:rect', { class: 'card', width: n.w, height: n.h, rx: 10 }),
      el('svg:rect', { width: 5, height: n.h, rx: 2.5, fill: t.color }),
      el('svg:text', { x: 14, y: 20, class: 'id' }, `${t.status === 'done' || t.status === 'closed' ? '✓ ' : ''}${t.id}`),
      el('svg:text', { x: 14, y: 38 }, t.title.length > 28 ? `${t.title.slice(0, 27)}…` : t.title),
      el('svg:text', { x: 14, y: 56, class: 'sub' }, `${STATUS[t.status]}${t.stageLabel && t.status !== 'done' ? ` · ${t.stageLabel}` : ''}${piped ? ` · ${doneStages}/${t.stages.length}` : ''}`)
    )
    // Stage bar only for tickets that have been through the pipeline.
    if (piped) t.stages.forEach((s, i) => g.append(el('svg:rect', { x: 14 + i * 15, y: 62, width: 12, height: 3, rx: 1.5, fill: s.status === 'done' ? 'var(--s-done)' : s.status === 'running' ? t.color : s.status === 'failed' ? 'var(--s-failed)' : 'var(--line)' })))
    if (t.status !== 'closed' && t.status !== 'blocked' && (t.status !== 'done' || t.hasWorkspace)) {
      const icon = t.status === 'done' ? '✕' : t.hasTerminal ? '⚡' : '▶'
      const title = t.status === 'done' ? 'Close workspace' : t.hasTerminal ? 'Prompt agent in its Orca terminal' : 'Start ticket'
      g.append(el('svg:g', { class: 'act', transform: `translate(${n.w - 22},20)`, on: { click: (ev) => { ev.stopPropagation(); quickAction(t) } } },
        el('svg:title', {}, title), el('svg:circle', { r: 12 }), el('svg:text', { 'text-anchor': 'middle', y: 4 }, icon)))
    }
    svg.append(g)
  }
  return el('div', { class: 'graph-wrap' }, svg)
}

async function quickAction(t) {
  try {
    if (t.status === 'done') await call('POST', `/api/tickets/${t.id}/close`, {})
    else if (t.hasTerminal) await call('POST', `/api/tickets/${t.id}/act`, {})
    else await call('POST', `/api/tickets/${t.id}/start`, {})
    toast(`${t.id}: ${t.status === 'done' ? 'closed' : t.hasTerminal ? 'prompt sent to its Orca terminal' : 'started in Orca'}`)
  } catch (e) {
    toast(`${t.id}: ${e.message}`)
  }
  refresh()
}

function renderDrawer(id) {
  state.selected = id
  const t = state.view?.tickets.find((x) => x.id === id)
  const d = $('#drawer')
  if (!t) return (d.hidden = true)
  d.hidden = false
  const pct = t.contextPct
  const prompt = el('textarea', { placeholder: 'Custom prompt for this ticket\'s agent (blank = re-run current stage)' })
  d.replaceChildren(
    el('div', { class: 'row', style: 'justify-content:space-between;margin:0' }, el('span', { class: 'dot', style: `--c:${t.color}` }, STATUS[t.status]), el('button', { class: 'btn', on: { click: () => { state.selected = null; d.hidden = true; renderProject() } } }, 'Close')),
    el('h3', {}, t.id), el('div', {}, t.title),
    el('div', { class: 'muted', style: 'margin-top:4px' }, el('a', { href: t.url, target: '_blank', rel: 'noopener' }, 'Linear'), t.prUrl ? ' · ' : '', t.prUrl ? el('a', { href: t.prUrl, target: '_blank', rel: 'noopener' }, 'Pull request') : '', ` · ${t.linearState}`),
    el('div', { class: 'muted', style: 'margin-top:8px' }, `Blocked by: ${t.blockedBy.join(', ') || 'nothing'} · Blocks: ${t.blocks.join(', ') || 'nothing'}`),
    pct === null ? null : el('div', { style: 'margin-top:10px' }, `Context ${pct}%${pct >= 60 ? ' — compaction due at next stage' : ''}`, el('div', { class: `meter${pct >= 80 ? ' hot' : pct >= 60 ? ' warn' : ''}` }, el('i', { style: `width:${pct}%` }))),
    el('ol', { class: 'stages' }, ...t.stages.map((s) => {
      const model = state.pipeline?.stages.find((x) => x.id === s.id)?.model
      return el('li', { class: s.status }, el('span', { class: 'dot', style: `--c:${s.status === 'done' ? 'var(--s-done)' : s.status === 'running' ? t.color : s.status === 'failed' ? 'var(--s-failed)' : 'var(--line)'}` }), s.label, el('span', { class: 'muted' }, model ? ` · ${model.replace('claude-', '')}` : ''))
    })),
    prompt,
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', disabled: t.status === 'blocked' || t.status === 'closed', on: { click: async () => {
        try { await call('POST', `/api/tickets/${t.id}/${t.hasTerminal ? 'act' : 'start'}`, { prompt: prompt.value, force: true }); toast(`${t.id}: sent`) } catch (e) { toast(e.message) }
        refresh()
      } } }, t.hasTerminal ? '⚡ Send to agent' : '▶ Start'),
      el('button', { class: 'btn', disabled: !t.hasTerminal, on: { click: async () => { await call('POST', `/api/tickets/${t.id}/act`, { prompt: '/compact' }); toast('Compacting') } } }, 'Compact'),
      t.status === 'done' && t.hasWorkspace ? el('button', { class: 'btn', on: { click: () => quickAction(t) } }, 'Close workspace') : null)
  )
  renderProject()
}

async function main() {
  renderLegend()
  state.pipeline = await call('GET', '/api/pipeline').catch(() => null)
  await loadProjects()
  const fromHash = decodeURIComponent(location.hash.slice(1))
  if (fromHash) openProject(fromHash)
  else if (state.projects.length === 1) openProject(state.projects[0].id)
  setInterval(refresh, 5000)
}
main()
