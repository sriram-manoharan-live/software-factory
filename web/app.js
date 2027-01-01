// Action Center UI. Renders only with textContent/attributes (ticket text is untrusted).
const STATUS = {
  blocked: 'Blocked', ready: 'Ready', running: 'Running', needs_input: 'Needs input', failed: 'Failed', done: 'Done', closed: 'Closed'
}
const SVG = 'http://www.w3.org/2000/svg'
const state = { projects: [], current: null, view: null, selected: null, pipeline: null, sup: null, focusStage: null, agents: null, open: new Set(), settingsNode: null, home: null, views: new Map(), viewsLoading: false, again: false }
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

// Redraws happen every few seconds. Elements marked data-keep keep their scroll position, focus and
// anything typed but not yet saved.
document.addEventListener('input', (e) => { if (e.target.dataset?.keep) e.target.dataset.dirty = '1' })
function redraw(root, draw) {
  const kept = [...root.querySelectorAll('[data-keep]')].map((n) => ({ key: n.dataset.keep, value: n.value, checked: n.checked, dirty: n.dataset.dirty, focus: n === document.activeElement, at: [n.selectionStart, n.selectionEnd], top: n.scrollTop, left: n.scrollLeft }))
  draw()
  for (const k of kept) {
    const n = root.querySelector(`[data-keep="${CSS.escape(k.key)}"]`)
    if (!n) continue
    if (k.dirty) { n.value = k.value; n.checked = k.checked; n.dataset.dirty = '1' }
    n.scrollTop = k.top
    n.scrollLeft = k.left
    if (k.focus) { n.focus({ preventScroll: true }); if (k.at[0] != null) n.setSelectionRange(...k.at) }
  }
}
const clean = (...nodes) => nodes.forEach((n) => delete n.dataset.dirty)

/** "Updated 10:42:03", or what went wrong: the page never goes quietly stale. */
function stamp(error) {
  const s = $('#stamp')
  s.textContent = error ? `Not updating: ${error}` : `Updated ${new Date().toLocaleTimeString()}`
  s.classList.toggle('bad', Boolean(error))
}

function renderLegend() {
  $('#legend').replaceChildren(...Object.entries(STATUS).map(([k, v]) => el('span', { style: `--c:${cssVar(k)}` }, v)))
}

async function loadProjects() {
  state.projects = await call('GET', '/api/projects')
  const list = $('#project-list')
  if (!state.projects.length) return list.replaceChildren(el('li', { class: 'muted' }, 'No projects yet. Start one: open a project issue in the tickets repo and add the sf:started label.'))
  list.replaceChildren(
    ...state.projects.map((p) =>
      el('li', {}, el('button', { 'aria-current': p.id === state.current, on: { click: () => openProject(p.id) } },
        p.name,
        el('div', { class: 'sub' }, `${p.run?.state && p.run.state !== 'idle' ? p.run.state : p.phase} · ${p.active} active · ${p.done} done${p.run?.qa ? ` · QA ${p.run.qa.state}` : ''}`, p.needsInput ? el('span', { style: 'color:var(--s-needs_input)' }, ` · ${p.needsInput} need input`) : null)))
    )
  )
}

async function openProject(id, route = {}) {
  if (state.current !== id) { state.view = null; state.selected = null; $('#drawer').hidden = true }
  state.current = id
  markTab()
  state.focusStage = route.stage ?? null
  if (route.ticket) state.selected = route.ticket
  const want = route.ticket ? `${id}/ticket/${route.ticket}` : route.stage ? `${id}/stage/${route.stage}` : id
  if (decodeURIComponent(location.hash.slice(1)) !== want) history.replaceState(null, '', `#${want}`)
  await refresh()
  loadProjects()
  if (route.stage) document.getElementById(`lane-${route.stage}`)?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'center' })
}

async function refresh() {
  // A project view can take seconds to build (tracker calls); never stack refreshes on top of one.
  // Asked while one is under way (a click, a page change): run once more when it finishes.
  if (state.loading) return void (state.again = true)
  state.loading = true
  const wanted = state.current
  try {
    if (!wanted) await renderHome()
    else {
      const [view, sup] = await Promise.all([call('GET', `/api/projects/${encodeURIComponent(wanted)}`), call('GET', '/api/supervisor').catch(() => null)])
      if (state.current === wanted) {
        state.view = view
        state.sup = sup
        // An open menu would close under the person using it.
        if (document.activeElement?.tagName !== 'SELECT') {
          renderProject()
          if (state.selected) renderDrawer(state.selected, false)
        }
      }
    }
    stamp()
  } catch (e) {
    // Keep what is on screen; only say that it is old.
    stamp(e.message)
    if (state.current && !state.view) $('#main').replaceChildren(el('section', { class: 'empty' }, `Could not load project: ${e.message}`))
  } finally {
    state.loading = false
    if (state.again) { state.again = false; refresh() }
  }
}

function renderProject() {
  const v = state.view
  const p = v.project
  const head = el('div', { class: 'phead' },
    el('div', {}, el('h1', {}, p.name),
      el('div', { class: 'muted' }, ...[
        p.repo ? el('a', { href: `https://github.com/${p.repo}`, target: '_blank', rel: 'noopener' }, p.repo) : 'no repo yet',
        trackerLink(p),
        `${v.levels.length} stage${v.levels.length === 1 ? '' : 's'} · ${v.tickets.length} ticket${v.tickets.length === 1 ? '' : 's'}`
      ].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x])))),
    el('div', { class: 'row' },
      ...runControls(p),
      askLevelControl(p, v),
      el('button', { class: `btn${p.interact ? ' primary' : ''}`, title: p.interact ? 'Agents wait for your answers' : 'Agents decide for themselves', on: { click: async () => { await call('POST', `/api/projects/${encodeURIComponent(p.id)}/interact`, { on: !p.interact }); toast(p.interact ? 'Agents now decide for themselves' : 'Agents will now wait for your answers'); refresh() } } }, `Interact: ${p.interact ? 'on' : 'off'}`),
      el('button', { class: 'btn', disabled: !v.ready.length, on: { click: async () => { const r = await call('POST', `/api/projects/${p.id}/start-ready`, {}); toast(`Started ${r.started.join(', ') || 'nothing'}`); refresh() } } }, `▶ Start ready (${v.ready.length})`),
      el('button', { class: 'btn', on: { click: refresh } }, '↻ Refresh')))
  const stats = el('div', { class: 'stats' }, ...Object.entries(STATUS).filter(([k]) => k !== 'closed').map(([k, label]) =>
    el('div', { class: 'stat' }, el('span', { class: 'dot', style: `--c:${cssVar(k)}` }, label), el('b', {}, (v.counts[k] || 0) + (k === 'done' ? v.counts.closed || 0 : 0)))))
  redraw($('#main'), () => $('#main').replaceChildren(head, renderSupervisor(p.id), renderDecisions(v), stats, renderGraph(v), renderDocs(p.id), renderRunLog(p)))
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

const QA_COLOR = { running: 'var(--s-running)', passed: 'var(--s-done)', failed: 'var(--s-failed)' }

/** Final QA: shown once a run has finished (it starts by itself then) or once it has ever run. */
function qaControls(p) {
  const run = p.run ?? { state: 'idle' }
  const qa = run.qa
  if (!qa && run.state !== 'done') return []
  const label = !qa ? 'final QA not run' : qa.state === 'running' ? 'final QA running' : `final QA ${qa.state} · ${qa.passed ?? 0} passed, ${qa.failed ?? 0} failed`
  const badge = el('span', { class: 'dot runstate', style: `--c:${qa ? QA_COLOR[qa.state] : 'var(--s-blocked)'}`, title: qa?.summary ?? 'Tests the whole finished project end to end, with screenshots and video' }, label)
  const start = async () => {
    try { await call('POST', `/api/projects/${encodeURIComponent(p.id)}/qa`, {}); toast('Final QA agent opened in Orca') } catch (e) { toast(e.message) }
    refresh()
    loadProjects()
  }
  const results = qa?.ticket ? trackerLink({ id: p.id }) : null
  return [badge, results ? el('span', { class: 'muted' }, 'results on the ', results) : null, el('button', { class: `btn${run.state === 'done' && qa?.state !== 'running' ? ' primary' : ''}`, disabled: qa?.state === 'running', on: { click: start } }, qa ? '🧪 Test entire project again' : '🧪 Test entire project')].filter(Boolean)
}

function preprodControls(p) {
  if (p.phase !== 'planned') return []
  const pp = p.preprod
  const badge = el('span', { class: 'dot runstate', style: `--c:${pp?.state === 'running' ? 'var(--s-running)' : pp ? 'var(--s-done)' : 'var(--s-blocked)'}`, title: pp?.summary ?? 'Architecture, security, code and adversarial review, then simplify, over the whole repo' }, pp ? `pre-prod ${pp.state}` : p.lean ? 'pre-prod: at end of run' : 'pre-prod: per ticket')
  const go = async () => {
    if (!window.confirm('Run the Prod ready phase now? Other tickets pause (running stages finish) until it is done.')) return
    try { await call('POST', `/api/projects/${encodeURIComponent(p.id)}/prod-ready`, {}); toast('Prod ready phase opened in Orca; tickets paused until it is done') } catch (e) { toast(e.message) }
    refresh()
    loadProjects()
  }
  return [badge, el('button', { class: 'btn', disabled: pp?.state === 'running', on: { click: go } }, '🚀 Prod ready')]
}

function healControls(p) {
  const h = p.heal
  if (p.phase !== 'planned') return []
  const label = !h ? 'healing not planned' : h.state === 'planning' ? 'planning healing' : h.state === 'clean' ? 'healing: nothing to fix' : h.state === 'fixing' ? `fixing ${h.tickets?.length ?? 0} ticket(s)` : `healing planned · ${h.tickets?.length ?? 0} ticket(s)`
  const badge = el('span', { class: 'dot runstate', style: `--c:${h?.state === 'planned' ? 'var(--s-blocked)' : h?.state === 'fixing' ? 'var(--s-running)' : 'var(--s-done)'}`, title: h?.summary ?? 'Self-healing: analyse this project\'s logs, create fix tickets as a final stage' }, label)
  const go = async (verb, msg) => {
    try { await call('POST', `/api/projects/${encodeURIComponent(p.id)}/${verb}`, {}); toast(msg) } catch (e) { toast(e.message) }
    refresh()
    loadProjects()
  }
  return [
    badge,
    el('button', { class: 'btn', disabled: h?.state === 'planning', on: { click: () => go('heal-plan', 'Healing planner opened in Orca') } }, '🩹 Plan healing'),
    h?.tickets?.length && h.state !== 'fixing' ? el('button', { class: 'btn primary', on: { click: () => go('heal-fix', 'Working on healing fixes; logs purged') } }, '🔧 Work on healing fixes') : null
  ].filter(Boolean)
}

function runControls(p) {
  const run = p.run ?? { state: 'idle', runs: 0 }
  const badge = el('span', { class: 'dot runstate', style: `--c:${RUN_COLOR[run.state]}` }, `${run.state}${run.runs ? ` · run ${run.runs}` : ''}${run.state === 'running' && run.level != null ? ` · stage ${run.level + 1}` : ''}`)
  const b = (label, verb, primary) => el('button', { class: `btn${primary ? ' primary' : ''}`, on: { click: () => projectAction(p.id, verb) } }, label)
  // A finished project: Replan is the main action; Redo runs it again without resetting tickets.
  if (run.state === 'done') return [badge, b('↻ Replan', 'replan', true), b('▶ Redo project', 'start'), ...preprodControls(p), ...qaControls(p), ...healControls(p)]
  return [
    badge,
    run.state === 'running' ? b('⏸ Pause', 'pause') : run.state === 'paused' ? b('▶ Resume', 'resume', true) : b('▶ Start project', 'start', true),
    b('↻ Replan', 'replan'),
    ...preprodControls(p),
    ...qaControls(p),
    ...healControls(p)
  ]
}

const ASK = { none: "Don't ask (agents decide)", major: 'Ask: major design', all: 'Ask: major + minor' }
function askLevelControl(p, v) {
  const sel = el('select', { class: 'num', title: 'Which design decisions agents stop to ask you about', 'data-keep': `ask:${p.id}` },
    ...Object.entries(ASK).map(([k, label]) => el('option', { value: k, ...(k === v.askLevel ? { selected: 'selected' } : {}) }, label)))
  sel.onchange = async () => { try { await call('POST', `/api/projects/${encodeURIComponent(p.id)}/ask-level`, { level: sel.value }); toast(ASK[sel.value]) } catch (e) { toast(e.message) } refresh() }
  return sel
}

function designView(t, q) {
  let choice = q.recommended ?? null
  const note = el('textarea', { class: 'answer', rows: '2', placeholder: 'Optional note or your own answer…', 'data-keep': `note:${t.id}` })
  const cards = q.options.map((o) => {
    const radio = el('input', { type: 'radio', name: `d-${t.id}`, ...(o.key === choice ? { checked: 'checked' } : {}) })
    radio.onchange = () => { choice = o.key }
    return el('label', { class: 'opt' }, radio, el('span', {}, el('b', {}, `${o.key}. ${o.label}`), o.key === q.recommended ? el('span', { class: 'pill' }, 'recommended') : null, o.detail ? el('div', { class: 'muted' }, o.detail) : null))
  })
  const send = async (pick) => {
    try { await call('POST', `/api/tickets/${t.id}/answer`, { choice: pick ?? '', note: note.value }); clean(note); note.value = ''; toast(`${t.id}: decision sent`) } catch (e) { toast(e.message) }
    refresh()
  }
  return el('div', { class: 'decision design' },
    el('div', { class: 'dq' }, el('span', { class: `pill lvl-${q.level}` }, q.level === 'major' ? 'Major design' : 'Minor design'), el('b', {}, ` ${q.title}`), el('span', { class: 'muted' }, ` · ${fmtTime(q.at)}`)),
    q.prompt !== q.title ? el('pre', {}, q.prompt) : null,
    el('div', { class: 'opts' }, ...cards), note,
    el('div', { class: 'row' }, el('button', { class: 'btn primary', on: { click: () => send(choice) } }, 'Submit decision'), el('button', { class: 'btn', on: { click: () => send(q.recommended) } }, 'Use recommended')))
}

function questionView(t, compact) {
  const q = t.question
  if (!q) return null
  if (q.kind === 'design') return designView(t, q)
  const text = el('input', { type: 'text', placeholder: 'Type an answer…', class: 'answer', 'data-keep': `answer:${t.id}${compact ? '' : ':drawer'}` })
  const send = async (answer) => {
    try { await call('POST', `/api/tickets/${t.id}/answer`, { answer }); clean(text); text.value = ''; toast(`${t.id}: answered`) } catch (e) { toast(e.message) }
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
  return el('section', { class: 'sup decisions' }, el('b', {}, `Needs you (${waiting.length})`),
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
  const max = el('input', { type: 'number', min: 1, max: 32, value: sup.settings.maxAgents, 'aria-label': 'Max agents', class: 'num', 'data-keep': 'sup-max' })
  const auto = el('input', { type: 'checkbox', checked: sup.settings.autoStart, 'aria-label': 'Auto-start ready tickets', 'data-keep': 'sup-auto' })
  const save = async () => {
    try {
      await call('POST', '/api/supervisor/config', { maxAgents: Number(max.value), autoStart: auto.checked })
      clean(max, auto)
      state.settingsNode = null
      toast(`Saved: up to ${max.value} agents, auto-start ${auto.checked ? 'on' : 'off'}`)
    } catch (e) { toast(e.message) }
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
    s?.memory && (s.memory.level !== 'ok' || s.deferred?.length) ? el('div', { class: 'callout' }, `Memory ${s.memory.level}: ${s.memory.freePct}% free, swap ${s.memory.swapPct}% of RAM. New starts wait.${s.deferred?.length ? ` Parked until there is room: ${s.deferred.join(', ')}.` : ''}`) : null,
    el('div', { class: 'sup-grid' },
      el('div', {}, meter('Claude session', s?.usage?.sessionPct, sup.limits.sessionPausePct), meter('Claude weekly', s?.usage?.weeklyPct, sup.limits.weeklyPausePct),
        el('div', { class: 'muted', style: 'margin-top:8px' }, sup.cycle.strategy === 'spread' ? `Parallel tickets are spread across agents · limit ${sup.cycle.switchAtPct}% usage` : `Agent cycle for new tickets · now ${PROVIDER[sup.cycle.current] ?? sup.cycle.current} · moves on at ${sup.cycle.switchAtPct}% usage`),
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

function renderGraph(v, onOpen = renderDrawer) {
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
    const g = el('svg:g', { class: `node${state.selected === t.id ? ' sel' : ''}`, transform: `translate(${n.x},${n.y})`, tabindex: 0, on: { click: () => onOpen(t.id) } })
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
  return el('div', { class: 'graph-wrap', 'data-keep': `graph:${v.project.id}` }, svg)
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

function renderDrawer(id, repaint = true) {
  state.selected = id
  const t = state.view?.tickets.find((x) => x.id === id)
  const d = $('#drawer')
  if (!t) return (d.hidden = true)
  d.hidden = false
  const pct = t.contextPct
  const prompt = el('textarea', { 'data-keep': `prompt:${id}`, placeholder: 'Custom prompt for this ticket\'s agent (blank = re-run current stage)' })
  d.dataset.keep = 'drawer'
  redraw($('.shell'), () => d.replaceChildren(
    el('div', { class: 'row', style: 'justify-content:space-between;margin:0' }, el('span', { class: 'dot', style: `--c:${t.color}` }, STATUS[t.status]), el('button', { class: 'btn', on: { click: () => { state.selected = null; d.hidden = true; renderProject() } } }, 'Close')),
    el('h3', {}, t.id), el('div', {}, t.title),
    el('div', { class: 'muted', style: 'margin-top:4px' }, el('a', { href: t.url, target: '_blank', rel: 'noopener' }, 'Issue'), t.prUrl ? ' · ' : '', t.prUrl ? el('a', { href: t.prUrl, target: '_blank', rel: 'noopener' }, 'Pull request') : '', ` · ${t.linearState}`),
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
  ))
  // Opening a ticket highlights it in the tree; a refresh has just drawn the tree already.
  if (repaint) renderProject()
}

function trackerLink(p) {
  const url = p.url ?? state.projects.find((x) => x.id === p.id)?.trackerUrl
  return url ? el('a', { href: url, target: '_blank', rel: 'noopener' }, p.url ? 'Project issue' : 'Summary issue') : null
}

function markTab() {
  $('.shell').classList.toggle('home', !state.current)
  $('#tab-home').classList.toggle('on', !state.current)
  $('#tab-center').classList.toggle('on', Boolean(state.current))
}

function goHome() {
  state.current = null
  state.selected = null
  $('#drawer').hidden = true
  markTab()
  loadProjects()
  refresh()
}

/** A <details> that stays open across the 5s refresh. */
function fold(key, title, ...kids) {
  const node = el('details', { open: state.open.has(key), on: { toggle: () => (node.open ? state.open.add(key) : state.open.delete(key)) } }, el('summary', {}, title), ...kids)
  return node
}

async function post(path, body, done) {
  try { await call('POST', path, body); toast(done) } catch (e) { toast(e.message) }
  refresh()
}

async function renderSettings() {
  const [agents, sup] = await Promise.all([call('GET', '/api/agents'), call('GET', '/api/supervisor')])
  const s = agents.settings
  // Rebuild when settings changed elsewhere (command line, plugin), unless there are unsaved edits.
  const signature = JSON.stringify([s.order, s.strategy, s.maxPerProvider, s.switchAtPct, s.codexModel, s.cursorModel, s.models, sup.settings])
  if (state.settingsNode && (state.settingsNode.dataset.signature === signature || state.settingsNode.querySelector('[data-dirty]'))) return state.settingsNode
  const byId = Object.fromEntries(agents.agents.map((a) => [a.id, a]))
  const order = [...s.order, ...agents.agents.map((a) => a.id).filter((a) => !s.order.includes(a))]
  const on = new Set(s.order)
  const list = el('ol', { class: 'agentlist' })
  const drawList = () => list.replaceChildren(...order.map((id, i) => {
    const box = el('input', { type: 'checkbox', checked: on.has(id), on: { change: () => (box.checked ? on.add(id) : on.delete(id)) } })
    const move = (by) => () => { order.splice(i + by, 0, ...order.splice(i, 1)); list.dataset.dirty = '1'; drawList() }
    const a = byId[id]
    return el('li', {}, el('label', {}, box, ` ${a.label}`),
      el('span', { class: 'muted' }, `${a.pct != null ? ` ${a.pct}% used` : ''}${a.unavailable ? ` · ${a.unavailable}` : ' · available'}`),
      el('span', {}, el('button', { class: 'btn sm', disabled: i === 0, title: 'Earlier', on: { click: move(-1) } }, '↑'), el('button', { class: 'btn sm', disabled: i === order.length - 1, title: 'Later', on: { click: move(1) } }, '↓')))
  }))
  drawList()
  const num = (value, max) => el('input', { type: 'number', min: 1, max, value, class: 'num' })
  const text = (value) => el('input', { type: 'text', value, placeholder: 'default', class: 'model' })
  const strategy = el('select', {}, ...[['cycle', 'One agent until it fills, then the next'], ['spread', 'Spread parallel tickets across agents']].map(([v, label]) => el('option', { value: v, selected: s.strategy === v }, label)))
  const maxAgents = num(sup.settings.maxAgents, 32)
  const auto = el('input', { type: 'checkbox', checked: sup.settings.autoStart })
  const per = num(s.maxPerProvider, 32)
  const at = num(s.switchAtPct, 100)
  const codex = text(s.codexModel)
  const cursor = text(s.cursorModel)
  const models = Object.fromEntries(agents.stages.map((st) => [st.id, text(s.models[st.id] ?? s.models.default)]))
  const save = async () => {
    try {
      await call('POST', '/api/supervisor/config', { maxAgents: Number(maxAgents.value), autoStart: auto.checked })
      await call('POST', '/api/agents', { order: order.filter((a) => on.has(a)), strategy: strategy.value, maxPerProvider: per.value, switchAtPct: at.value, codexModel: codex.value.trim(), cursorModel: cursor.value.trim(), models: Object.fromEntries(Object.entries(models).map(([k, n]) => [k, n.value.trim()])) })
      toast('Settings saved')
      clean(...state.settingsNode.querySelectorAll('[data-dirty]'))
      state.settingsNode = null
    } catch (e) { toast(e.message) }
    refresh()
  }
  const field = (label, input) => el('label', { class: 'field' }, el('span', { class: 'muted' }, label), input)
  state.settingsNode = el('section', { class: 'sup settings' }, fold('settings', 'Configuration · agents, parallel tickets, models',
    el('div', { class: 'sup-grid' },
      el('div', {}, el('div', { class: 'muted' }, 'Agents, in the order they are used'), list),
      el('div', { class: 'fields' }, field('How tickets share agents', strategy), field('Tickets in parallel (total)', maxAgents), field('Tickets per agent', per), field('Stop giving an agent tickets at % usage', at), field('Start ready tickets automatically', auto)),
      el('div', { class: 'fields' }, field('Codex model', codex), field('Cursor model', cursor), fold('models', 'Claude model per stage', el('div', { class: 'fields' }, ...agents.stages.map((st) => field(st.label, models[st.id])))))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', on: { click: save } }, 'Save settings'))))
  state.settingsNode.dataset.signature = signature
  // Every field counts as an unsaved edit once touched.
  state.settingsNode.querySelectorAll('input, select').forEach((n, i) => (n.dataset.keep = `setting:${i}`))
  return state.settingsNode
}

/** The agents that actually ran a ticket's stages, else the one it is on. */
const usedAgents = (t) => [...new Set([...t.stages.map((s) => s.provider), t.provider].filter(Boolean))].map((p) => PROVIDER[p] ?? p).join(', ')

function ticketRow(p, t, agents) {
  const stages = t.stages.filter((s) => s.status === 'done').length
  const started = t.stages.some((s) => s.status !== 'pending')
  const open = () => { location.hash = `${p.id}/ticket/${t.id}` }
  let action = null
  if (t.status === 'ready' || t.status === 'blocked') {
    const pin = agents.settings.pins[t.id] ?? ''
    const pick = el('select', { 'aria-label': `Agent for ${t.id}`, on: { change: () => (pick.blur(), post(`/api/tickets/${t.id}/agent`, { agent: pick.value }, `${t.id}: ${pick.value ? `will use ${PROVIDER[pick.value]}` : 'agent chosen automatically'}`)) } },
      el('option', { value: '', selected: !pin }, 'Auto'), ...agents.settings.order.map((a) => el('option', { value: a, selected: pin === a }, PROVIDER[a])))
    action = el('span', {}, pick, t.status === 'ready' ? el('button', { class: 'btn sm primary', on: { click: () => post(`/api/tickets/${t.id}/start`, {}, `${t.id}: started`) } }, '▶ Start') : null)
  } else if (t.status !== 'done' && t.status !== 'closed') {
    action = el('span', {}, t.hasTerminal ? el('button', { class: 'btn sm', on: { click: () => post(`/api/tickets/${t.id}/act`, {}, `${t.id}: continued`) } }, '⚡ Continue') : null,
      el('button', { class: 'btn sm', on: { click: open } }, 'Open'))
  } else action = el('button', { class: 'btn sm', on: { click: open } }, 'Open')
  return el('tr', {},
    el('td', {}, el('a', { href: t.url, target: '_blank', rel: 'noopener' }, t.id)),
    el('td', { class: 'title' }, t.title),
    el('td', {}, el('span', { class: 'dot', style: `--c:${cssVar(t.status)}` }, STATUS[t.status])),
    el('td', {}, t.status === 'done' || t.status === 'closed' ? 'Finished' : t.stageLabel ? `${t.stageLabel} (${stages}/${t.stages.length})` : t.status === 'blocked' ? el('span', { class: 'muted' }, `after ${t.blockedBy.join(', ')}`) : '-'),
    el('td', {}, started || t.hasTerminal ? usedAgents(t) || '-' : '-'),
    el('td', {}, t.prUrl ? el('a', { href: t.prUrl, target: '_blank', rel: 'noopener' }, 'PR') : ''),
    el('td', {}, action))
}

function projectCard(v, agents) {
  const p = v.project
  const done = (v.counts.done || 0) + (v.counts.closed || 0)
  const pct = v.tickets.length ? Math.round((done / v.tickets.length) * 100) : 0
  // Needs input, failed and running first; finished last.
  const rank = ['needs_input', 'failed', 'running', 'ready', 'blocked', 'done', 'closed']
  const rows = [...v.tickets].sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status))
  return el('section', { class: 'sup card-project' },
    el('div', { class: 'sup-head' },
      el('div', {}, el('h2', {}, el('a', { href: `#${p.id}` }, p.name)),
        el('div', { class: 'muted links' }, ...[
          trackerLink(p),
          p.repo ? el('a', { href: `https://github.com/${p.repo}`, target: '_blank', rel: 'noopener' }, 'GitHub') : null,
          el('a', { href: `#${p.id}` }, 'Action Center')
        ].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x])))),
      el('div', { class: 'row', style: 'margin:0' }, ...runControls(p), askLevelControl(p, v),
        el('button', { class: 'btn', disabled: !v.ready.length, on: { click: () => post(`/api/projects/${p.id}/start-ready`, {}, 'Started ready tickets') } }, `▶ Start ready (${v.ready.length})`),
        el('button', { class: `btn${p.interact ? ' primary' : ''}`, on: { click: () => post(`/api/projects/${p.id}/interact`, { on: !p.interact }, p.interact ? 'Agents now decide for themselves' : 'Agents will now wait for your answers') } }, `Interact: ${p.interact ? 'on' : 'off'}`))),
    el('div', { class: 'progress' }, el('b', {}, `${done} of ${v.tickets.length} done (${pct}%)`),
      el('span', { class: 'muted' }, ` · ${v.counts.running || 0} running · ${v.counts.ready || 0} ready · ${v.counts.blocked || 0} waiting${v.counts.needs_input ? ` · ${v.counts.needs_input} need input` : ''}${v.counts.failed ? ` · ${v.counts.failed} failed` : ''}`),
      el('div', { class: 'meter big' }, el('i', { style: `width:${pct}%` }))),
    fold(`tree:${p.id}`, 'Dependency tree', renderGraph(v, (id) => { location.hash = `${p.id}/ticket/${id}` })),
    el('div', { class: 'tablewrap', 'data-keep': `table:${p.id}` }, el('table', { class: 'tickets' },
      el('thead', {}, el('tr', {}, ...['Ticket', 'Title', 'Status', 'Stage', 'Agent', 'PR', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, ...rows.map((t) => ticketRow(p, t, agents))))))
}

/** Reading a project's issues can take a while, so each card fills in as its view arrives. */
async function loadViews(projects) {
  if (state.viewsLoading) return
  state.viewsLoading = true
  const first = [...projects].sort((a, b) => (b.run?.state === 'running') - (a.run?.state === 'running'))
  for (const p of first) {
    try {
      state.views.set(p.id, await call('GET', `/api/projects/${encodeURIComponent(p.id)}`))
    } catch (e) {
      state.views.set(p.id, { error: e.message, project: p })
    }
    if (!state.current) drawHome()
  }
  state.viewsLoading = false
}

function drawHome() {
  const home = state.home
  if (!home || state.current) return
  // Do not pull a menu or a field out from under the person using it.
  const focused = document.activeElement
  if (focused?.tagName === 'SELECT' && focused.closest('.card-project')) return
  const { projects, agents, sup, settings } = home
  const s = sup.status
  const head = el('div', { class: 'phead' }, el('div', {}, el('h1', {}, 'Software Factory'),
    el('div', { class: 'muted' }, el('span', { class: 'dot', style: `--c:${sup.running ? 'var(--s-done)' : 'var(--s-blocked)'}` }, sup.running ? 'Supervisor running' : 'Supervisor stopped'),
      s ? ` · agents ${s.active}/${s.maxAgents}` : '', ...agents.agents.filter((a) => !a.unavailable || a.pct).map((a) => ` · ${a.label} ${a.pct ?? '?'}%`))),
    sup.running ? null : el('button', { class: 'btn primary', on: { click: () => post('/api/supervisor/start', {}, 'Supervisor started in Orca') } }, '▶ Start supervisor'))
  const running = [...projects].sort((a, b) => (b.run?.state === 'running') - (a.run?.state === 'running'))
  const cards = running.map((p) => {
    const v = state.views.get(p.id)
    if (!v) return el('section', { class: 'sup card-project' }, el('h2', {}, p.name), el('div', { class: 'muted' }, 'Loading tickets…'))
    return v.error ? el('section', { class: 'sup' }, `${p.name}: ${v.error}`) : projectCard(v, agents)
  })
  const main = $('#main')
  redraw(main, () => {
    // The settings panel stays where it is, so nothing in it loses focus or its place.
    if (settings.parentNode === main) {
      for (const n of [...main.children]) if (n !== settings) n.remove()
      main.prepend(head)
      main.append(...cards)
    } else main.replaceChildren(head, settings, ...cards)
  })
}

async function renderHome() {
  const [projects, agents, sup, settings] = await Promise.all([call('GET', '/api/projects'), call('GET', '/api/agents'), call('GET', '/api/supervisor'), renderSettings()])
  state.projects = projects
  state.home = { projects, agents, sup, settings }
  drawHome()
  loadViews(projects)
}

async function main() {
  renderLegend()
  state.pipeline = await call('GET', '/api/pipeline').catch(() => null)
  await loadProjects()
  const route = parseHash()
  const center = () => state.current ?? state.projects.find((p) => p.run?.state === 'running')?.id ?? state.projects[0]?.id
  $('#tab-center').addEventListener('click', (e) => { e.preventDefault(); const id = center(); if (id) location.hash = id })
  if (route.project) openProject(route.project, route)
  else goHome()
  window.addEventListener('hashchange', () => {
    const r = parseHash()
    if (r.project) openProject(r.project, r)
    else goHome()
  })
  setInterval(refresh, 5000)
}
main()
