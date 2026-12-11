// Action Center UI. Renders only with textContent/attributes (ticket text is untrusted).
const STATUS = {
  blocked: 'Blocked', ready: 'Ready', running: 'Running', needs_input: 'Needs input', failed: 'Failed', done: 'Done', closed: 'Closed'
}
const SVG = 'http://www.w3.org/2000/svg'
const state = { projects: [], current: null, view: null, selected: null, pipeline: null, sup: null, focusStage: null }
const PROVIDER = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor' }
const agentLabel = (provider, model) => `${PROVIDER[provider] ?? provider ?? '?'}${model ? ` · ${String(model).replace('claude-', '')}` : ''}`

/** #<project>, #<project>/stage/<n> (1-based lane) or #<project>/ticket/<ID>. */
function parseHash() {
  const [project, kind, arg] = decodeURIComponent(location.hash.slice(1)).split('/')
  return { project: project || null, stage: kind === 'stage' ? Number(arg) : null, ticket: kind === 'ticket' ? arg : null }
}
function linkFor(project, kind, arg) {
  return `${location.origin}/#${encodeURIComponent(project)}${kind ? `/${kind}/${arg}` : ''}`
}
async function copyLink(url) {
  try { await navigator.clipboard.writeText(url); toast(`Link copied: ${url}`) } catch { toast(url) }
}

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
        el('div', { class: 'sub' }, `${p.run?.state && p.run.state !== 'idle' ? p.run.state : p.phase} · ${p.active} active · ${p.done} done`, p.needsInput ? el('span', { style: 'color:var(--s-needs_input)' }, ` · ${p.needsInput} need input`) : null)))
    )
  )
}

async function openProject(id, route = {}) {
  state.current = id
  state.focusStage = route.stage ?? null
  if (route.ticket) state.selected = route.ticket
  const want = route.ticket ? `${id}/ticket/${route.ticket}` : route.stage ? `${id}/stage/${route.stage}` : id
  if (decodeURIComponent(location.hash.slice(1)) !== want) history.replaceState(null, '', `#${want}`)
  await refresh()
  loadProjects()
  if (route.stage) document.getElementById(`lane-${route.stage}`)?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'center' })
}

async function refresh() {
  // A project view can take seconds to build (Linear calls); never stack refreshes on top of one.
  if (!state.current || state.loading) return
  state.loading = true
  try {
    ;[state.view, state.sup] = await Promise.all([call('GET', `/api/projects/${encodeURIComponent(state.current)}`), call('GET', '/api/supervisor').catch(() => null)])
    renderProject()
    if (state.selected) renderDrawer(state.selected)
  } catch (e) {
    $('#main').replaceChildren(el('section', { class: 'empty' }, `Could not load project: ${e.message}`))
  } finally {
    state.loading = false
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
      ...runControls(p),
      el('button', { class: `btn${p.interact ? ' primary' : ''}`, title: p.interact ? 'Agents wait for your answers' : 'Agents decide for themselves', on: { click: async () => { await call('POST', `/api/projects/${encodeURIComponent(p.id)}/interact`, { on: !p.interact }); toast(p.interact ? 'Agents now decide for themselves' : 'Agents will now wait for your answers'); refresh() } } }, `Interact: ${p.interact ? 'on' : 'off'}`),
      el('button', { class: 'btn', disabled: !v.ready.length, on: { click: async () => { const r = await call('POST', `/api/projects/${p.id}/start-ready`, {}); toast(`Started ${r.started.join(', ') || 'nothing'}`); refresh() } } }, `▶ Start ready (${v.ready.length})`),
      el('button', { class: 'btn', on: { click: refresh } }, '↻ Refresh')))
  const stats = el('div', { class: 'stats' }, ...Object.entries(STATUS).filter(([k]) => k !== 'closed').map(([k, label]) =>
    el('div', { class: 'stat' }, el('span', { class: 'dot', style: `--c:${cssVar(k)}` }, label), el('b', {}, (v.counts[k] || 0) + (k === 'done' ? v.counts.closed || 0 : 0)))))
  $('#main').replaceChildren(head, renderSupervisor(p.id), renderDecisions(v), stats, renderGraph(v), renderDocs(p.id), renderRunLog(p))
}

// Documents are fetched once per project and the same node is reused, so the 5s refresh keeps
// whatever is open and scrolled.
const docNodes = new Map()
function renderDocs(id) {
  let node = docNodes.get(id)
  if (node) return node
  node = el('section', { class: 'sup docs', id: 'docs' }, el('b', {}, 'Project documentation'), el('div', { class: 'muted' }, 'Loading…'))
  docNodes.set(id, node)
  call('GET', `/api/projects/${encodeURIComponent(id)}/docs`)
    .then(({ docs }) => node.replaceChildren(el('b', {}, 'Project documentation'),
      ...(docs.length ? docs.map((doc) => el('details', {}, el('summary', {}, doc.title, el('span', { class: 'muted' }, ` · ${doc.path}`)), el('div', { class: 'md' }, ...markdown(doc.text)))) : [el('div', { class: 'muted' }, 'No documents in this project yet.')])))
    .catch(() => docNodes.delete(id))
  return node
}

/** Headings, lists, code fences, links and paragraphs, built as text nodes only. */
function markdown(text) {
  const out = []
  let code = null
  let list = null
  const inline = (s) => s.split(/(\[[^\]]+\]\(https?:\/\/[^)\s]+\)|`[^`]+`|\*\*[^*]+\*\*)/).map((part) => {
    const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part)
    if (link) return el('a', { href: link[2], target: '_blank', rel: 'noopener' }, link[1])
    if (part.startsWith('`') && part.endsWith('`')) return el('code', {}, part.slice(1, -1))
    if (part.startsWith('**') && part.endsWith('**')) return el('strong', {}, part.slice(2, -2))
    return part
  })
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      if (code) { out.push(el('pre', {}, code.join('\n'))); code = null } else code = []
      continue
    }
    if (code) { code.push(line); continue }
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line)
    if (item) {
      if (!list) out.push((list = el('ul')))
      list.append(el('li', {}, ...inline(item[1])))
      continue
    }
    list = null
    const head = /^(#{1,6})\s+(.*)$/.exec(line)
    if (head) out.push(el(`h${Math.min(6, head[1].length + 2)}`, {}, ...inline(head[2])))
    else if (line.trim()) out.push(el('p', {}, ...inline(line)))
  }
  if (code) out.push(el('pre', {}, code.join('\n')))
  return out
}

const RUN_COLOR = { idle: 'var(--s-blocked)', running: 'var(--s-running)', paused: 'var(--s-needs_input)', done: 'var(--s-done)' }

async function projectAction(id, verb) {
  let body = {}
  if (verb === 'replan') {
    const goal = window.prompt('What should change? (leave empty and the planner will ask you)', '')
    if (goal === null) return
    body = { goal }
  }
  try {
    const r = await call('POST', `/api/projects/${encodeURIComponent(id)}/${verb}`, body)
    toast(verb === 'replan' ? 'Planner opened in Orca; resume when the plan is updated' : `Project ${r.run?.state ?? verb}`)
  } catch (e) { toast(e.message) }
  refresh()
  loadProjects()
}

function runControls(p) {
  const run = p.run ?? { state: 'idle', runs: 0 }
  const badge = el('span', { class: 'dot runstate', style: `--c:${RUN_COLOR[run.state]}` }, `${run.state}${run.runs ? ` · run ${run.runs}` : ''}${run.state === 'running' && run.level != null ? ` · stage ${run.level + 1}` : ''}`)
  const b = (label, verb, primary) => el('button', { class: `btn${primary ? ' primary' : ''}`, on: { click: () => projectAction(p.id, verb) } }, label)
  // A finished project: Replan is the main action; Redo runs it again without resetting tickets.
  if (run.state === 'done') return [badge, b('↻ Replan', 'replan', true), b('▶ Redo project', 'start')]
  return [
    badge,
    run.state === 'running' ? b('⏸ Pause', 'pause') : run.state === 'paused' ? b('▶ Resume', 'resume', true) : b('▶ Start project', 'start', true),
    b('↻ Replan', 'replan')
  ]
}

function questionView(t, compact) {
  const q = t.question
  if (!q) return null
  const text = el('input', { type: 'text', placeholder: 'Type an answer…', class: 'answer' })
  const send = async (answer) => {
    try { await call('POST', `/api/tickets/${t.id}/answer`, { answer }); toast(`${t.id}: answered`) } catch (e) { toast(e.message) }
    refresh()
  }
  return el('div', { class: 'decision' },
    el('div', { class: 'dq' }, el('b', {}, q.kind === 'permission' ? 'Permission requested' : q.kind === 'choice' ? 'Choose' : 'Question'), el('span', { class: 'muted' }, ` · ${fmtTime(q.at)}`)),
    el('pre', { class: compact ? 'clip' : '' }, q.prompt),
    q.options.length ? el('div', { class: 'row' }, ...q.options.map((o) => el('button', { class: `btn${o.key === '1' ? ' primary' : ''}`, on: { click: () => send(o.key) } }, `${o.key}. ${o.label}`))) : null,
    el('div', { class: 'row' }, text, el('button', { class: 'btn', on: { click: () => text.value.trim() && send(text.value) } }, 'Send answer')))
}

function renderDecisions(v) {
  const waiting = v.tickets.filter((t) => t.status === 'needs_input')
  if (!waiting.length) return el('span')
  return el('section', { class: 'sup decisions' }, el('b', {}, `Decisions needed (${waiting.length})`),
    ...waiting.map((t) => el('div', { class: 'dec-item' }, el('div', {}, el('span', { class: 'dot', style: `--c:${cssVar('needs_input')}` }, `${t.id} `), t.title, t.stageLabel ? el('span', { class: 'muted' }, ` · ${t.stageLabel}`) : null),
      questionView(t, true) ?? el('div', { class: 'muted' }, 'Waiting for the agent to show its question…'))))
}

function renderRunLog(p) {
  const log = (p.run?.log ?? []).slice(-10).reverse()
  if (!log.length) return el('span')
  return el('section', { class: 'sup' }, el('b', {}, 'Project runs'),
    el('ul', { class: 'events' }, ...log.map((e) => el('li', {}, el('span', { class: 'muted' }, `${new Date(e.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} `), el('b', {}, e.kind), ` ${e.message}`))))
}

function renderHistory(t) {
  const rows = [...t.history].reverse().slice(0, 40)
  if (!rows.length) return null
  const dur = (h, i, all) => {
    if (h.event !== 'done' && h.event !== 'fail') return ''
    const start = all.slice(i + 1).find((x) => x.stage === h.stage && x.event === 'start')
    return start ? ` · ${Math.max(1, Math.round((h.at - start.at) / 60000))}m` : ''
  }
  return el('div', {}, el('h4', {}, 'History'),
    el('table', { class: 'agents hist' }, el('tbody', {}, ...rows.map((h, i) => el('tr', {},
      el('td', { class: 'muted' }, `${fmtTime(h.at)}`), el('td', { class: 'muted' }, `run ${h.run}`),
      el('td', {}, h.stage ? (state.pipeline?.stages.find((s) => s.id === h.stage)?.label ?? h.stage) : '-'),
      el('td', {}, el('span', { class: 'dot', style: `--c:${h.event === 'done' ? 'var(--s-done)' : h.event === 'fail' ? 'var(--s-failed)' : h.event === 'needs-input' ? 'var(--s-needs_input)' : h.event === 'start' ? 'var(--s-running)' : 'var(--s-ready)'}` }, h.event + dur(h, i, rows))),
      el('td', { class: 'muted' }, [h.model?.replace('claude-', ''), h.note].filter(Boolean).join(' · ').slice(0, 120)))))))
}

const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function meter(label, pct, limit) {
  if (pct === null || pct === undefined) return el('div', { class: 'muted' }, `${label}: unknown`)
  return el('div', {}, `${label} ${pct}%`, el('span', { class: 'muted' }, ` (pause at ${limit}%)`),
    el('div', { class: `meter${pct >= limit ? ' hot' : pct >= limit - 15 ? ' warn' : ''}` }, el('i', { style: `width:${Math.min(100, pct)}%` })))
}

function renderSupervisor(projectId) {
  const sup = state.sup
  if (!sup) return el('section', { class: 'sup muted' }, 'Supervisor status unavailable')
  const s = sup.status
  const pill = !sup.running ? ['stopped', 'var(--s-blocked)'] : s.paused ? ['paused', 'var(--s-needs_input)'] : ['running', 'var(--s-done)']
  const max = el('input', { type: 'number', min: 1, max: 32, value: sup.settings.maxAgents, 'aria-label': 'Max agents', class: 'num' })
  const auto = el('input', { type: 'checkbox', checked: sup.settings.autoStart, 'aria-label': 'Auto-start ready tickets' })
  const save = async () => {
    try { await call('POST', '/api/supervisor/config', { maxAgents: Number(max.value), autoStart: auto.checked }); toast('Supervisor settings saved') } catch (e) { toast(e.message) }
    refresh()
  }
  const agents = (s?.agents ?? []).filter((a) => a.project === projectId)
  const events = (s?.events ?? []).filter((e) => !e.project || e.project === projectId).slice(0, 8)
  return el('section', { class: 'sup' },
    el('div', { class: 'sup-head' },
      el('div', {}, el('b', {}, 'Supervisor '), el('span', { class: 'dot', style: `--c:${pill[1]}` }, pill[0]),
        s ? el('span', { class: 'muted' }, ` · last check ${fmtTime(s.beat)} · agents ${s.active}/${s.maxAgents} · queue ${s.queue.length}`) : el('span', { class: 'muted' }, ' · never run')),
      el('div', { class: 'row', style: 'margin:0;align-items:center' },
        el('label', {}, 'Max agents ', max), el('label', {}, auto, ' auto-start'),
        el('button', { class: 'btn', on: { click: save } }, 'Save'),
        sup.running ? null : el('button', { class: 'btn primary', on: { click: async () => { await call('POST', '/api/supervisor/start', {}); toast('Supervisor started in Orca'); setTimeout(refresh, 3000) } } }, '▶ Start supervisor'))),
    s?.paused ? el('div', { class: 'callout' }, `Paused: ${s.pauseReason}${s.pauseUntil ? ` until ${fmtTime(s.pauseUntil)}` : ''}. Running stages finish; new stages and starts wait.`) : null,
    el('div', { class: 'sup-grid' },
      el('div', {}, meter('Claude session', s?.usage?.sessionPct, sup.limits.sessionPausePct), meter('Claude weekly', s?.usage?.weeklyPct, sup.limits.weeklyPausePct),
        el('div', { class: 'muted', style: 'margin-top:8px' }, `Agent cycle for new tickets · now ${PROVIDER[sup.cycle.current] ?? sup.cycle.current} · moves on at ${sup.cycle.switchAtPct}% usage`),
        el('div', { class: 'row', style: 'margin-top:4px' }, ...(s?.providers ?? []).map((p, i) => el('span', { class: `pill ${p.unavailable ? 'off' : 'on'}`, title: p.unavailable ?? 'available' },
          `${i + 1}. ${PROVIDER[p.id] ?? p.id}${p.pct != null ? ` ${p.pct}%` : ''}${p.unavailable ? ` — ${p.unavailable}` : ' ✓'}`)))),
      el('div', {}, el('div', { class: 'muted' }, `Agents in this project (${agents.length})`),
        agents.length ? el('table', { class: 'agents' }, el('tbody', {}, ...agents.map((a) => el('tr', {},
          el('td', {}, el('span', { class: 'dot', style: `--c:${cssVar(a.status)}` }, a.id)),
          el('td', {}, a.stageLabel ?? '-'), el('td', { class: 'muted' }, a.agentState ?? '-'),
          el('td', {}, el('span', { class: 'pill' }, agentLabel(a.provider, a.model))), el('td', { class: 'muted' }, a.retries ? `${a.retries} retries` : ''))))) : el('div', { class: 'muted' }, 'none running')),
      el('div', {}, el('div', { class: 'muted' }, 'Recent supervisor events'),
        events.length ? el('ul', { class: 'events' }, ...events.map((e) => el('li', {}, el('span', { class: 'muted' }, `${fmtTime(e.at)} `), el('b', {}, e.kind), ` ${e.message}`))) : el('div', { class: 'muted' }, 'nothing yet'))))
}

function renderGraph(v) {
  const L = v.layout
  const svg = el('svg:svg', { width: L.width, height: L.height + 20, viewBox: `0 -20 ${L.width} ${L.height + 20}`, role: 'img', 'aria-label': 'Ticket dependency tree' })
  v.levels.forEach((ids, i) => {
    const first = L.nodes[ids[0]]
    const cur = v.level === i && v.project.run?.state === 'running'
    const focused = state.focusStage === i + 1
    const lastNode = L.nodes[ids[ids.length - 1]]
    if (focused) svg.append(el('svg:rect', { x: first.x - 8, y: -18, width: first.w + 16, height: lastNode.y + lastNode.h - first.y + 30, rx: 10, class: 'lane-focus' }))
    svg.append(el('svg:text', { id: `lane-${i + 1}`, x: first.x, y: -4, class: 'sub lane-label', fill: cur ? 'var(--s-running)' : 'currentColor', 'font-size': 11, opacity: cur || focused ? 1 : 0.6, 'font-weight': cur ? 700 : 400, on: { click: () => copyLink(linkFor(v.project.id, 'stage', i + 1)) } },
      el('svg:title', {}, 'Copy a link to this lane'), `${cur ? '▶ ' : ''}STAGE ${i + 1} · ${ids.length} parallel${v.level !== null && i < v.level ? ' · done' : ''} 🔗`))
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
      el('svg:text', { x: 14, y: 56, class: 'sub' }, `${STATUS[t.status]}${t.stageLabel && t.status !== 'done' ? ` · ${t.stageLabel}` : ''}${piped ? ` · ${doneStages}/${t.stages.length}` : ''}${t.hasTerminal && t.provider ? ` · ${PROVIDER[t.provider] ?? t.provider}` : ''}`)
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
    t.hasTerminal ? el('div', { style: 'margin-top:6px' }, el('span', { class: 'pill' }, agentLabel(t.provider, t.model)), el('span', { class: 'muted' }, ` ${t.agentState ?? 'starting'}${t.retries ? ` · ${t.retries} automatic retries` : ''}`)) : null,
    el('div', { class: 'muted', style: 'margin-top:4px' }, el('a', { href: linkFor(state.current, 'ticket', t.id), on: { click: (e) => { e.preventDefault(); copyLink(linkFor(state.current, 'ticket', t.id)) } } }, '🔗 Copy link to this ticket')),
    pct === null ? null : el('div', { style: 'margin-top:10px' }, `Context ${pct}%${pct >= 60 ? ' — compaction due at next stage' : ''}`, el('div', { class: `meter${pct >= 80 ? ' hot' : pct >= 60 ? ' warn' : ''}` }, el('i', { style: `width:${pct}%` }))),
    questionView(t, false),
    t.provider && t.status !== 'done' && t.status !== 'closed' ? el('div', { class: 'row' }, el('span', { class: 'muted' }, 'Hand off to'),
      ...Object.entries(PROVIDER).filter(([p]) => p !== t.provider || !t.hasTerminal).map(([p, label]) => el('button', { class: 'btn', on: { click: async () => {
        try { await call('POST', `/api/tickets/${t.id}/handoff`, { to: p }); toast(`${t.id}: handed off to ${label}`) } catch (e) { toast(e.message) }
        refresh()
      } } }, label))) : null,
    el('ol', { class: 'stages' }, ...t.stages.map((s) => {
      // The agent that ran (or runs) this stage; the configured model for stages not reached yet.
      const ran = s.provider || s.model ? agentLabel(s.provider ?? 'claude', s.model) : null
      const planned = state.pipeline?.stages.find((x) => x.id === s.id)?.model
      return el('li', { class: s.status }, el('span', { class: 'dot', style: `--c:${s.status === 'done' ? 'var(--s-done)' : s.status === 'running' ? t.color : s.status === 'failed' ? 'var(--s-failed)' : 'var(--line)'}` }), s.label, el('span', { class: ran ? '' : 'muted' }, ran ? ` · ${ran}` : planned ? ` · ${planned.replace('claude-', '')}` : ''))
    })),
    prompt,
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', disabled: t.status === 'blocked' || t.status === 'closed', on: { click: async () => {
        try { await call('POST', `/api/tickets/${t.id}/${t.hasTerminal ? 'act' : 'start'}`, { prompt: prompt.value, force: true }); toast(`${t.id}: sent`) } catch (e) { toast(e.message) }
        refresh()
      } } }, t.hasTerminal ? '⚡ Send to agent' : '▶ Start'),
      el('button', { class: 'btn', disabled: !t.hasTerminal, on: { click: async () => { await call('POST', `/api/tickets/${t.id}/act`, { prompt: '/compact' }); toast('Compacting') } } }, 'Compact'),
      t.status === 'done' && t.hasWorkspace ? el('button', { class: 'btn', on: { click: () => quickAction(t) } }, 'Close workspace') : null),
    renderHistory(t)
  )
  renderProject()
}

async function main() {
  renderLegend()
  state.pipeline = await call('GET', '/api/pipeline').catch(() => null)
  await loadProjects()
  const route = parseHash()
  if (route.project) openProject(route.project, route)
  else if (state.projects.length === 1) openProject(state.projects[0].id)
  window.addEventListener('hashchange', () => {
    const r = parseHash()
    if (r.project) openProject(r.project, r)
  })
  setInterval(refresh, 5000)
}
main()
