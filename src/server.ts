// Action Center: a localhost web app + JSON API over the factory.
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { agentSettings, pinAgent, setAgentSettings, tuned } from './agentsettings.ts'
import { setInteract } from './autonomy.ts'
import { answerDesign, setAskLevel } from './design.ts'
import { PROVIDER_IDS, PROVIDER_LABEL, providerState, unavailableReason, type ProviderState } from './providers.ts'
import { projectDocs } from './docs.ts'
import { handoff } from './handoff.ts'
import { STAGE_IDS } from './config.ts'
import { pauseProject, replanProject, resumeProject, startProject } from './projectrun.ts'
import { launchProjectQa } from './projectqa.ts'
import { launchPreprod } from './preprod.ts'
import { planHealing, workOnHealing } from './heal.ts'
import { actOnTicket, answerTicket, closeTicket, projectView, startReady, startTicket, type Deps, type ProjectView } from './factory.ts'
import { modelFor, STAGES } from './pipeline.ts'
import { setSettings, settings, startSupervisorPane, type SupervisorStatus } from './supervisor.ts'

const STATIC: Record<string, string> = {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/styles.css': 'styles.css'
}
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }
const ID = /^[A-Za-z0-9_.-]+$/

export interface ApiResponse {
  status: number
  body: unknown
}

/** A project's page in the tracker; a factory-only project links to its summary ticket instead. */
export function trackerUrl(p: { url?: string; summaryTicket?: string }, tickets: { url?: string }[]): string | null {
  if (p.url) return p.url
  const any = tickets.find((t) => t.url?.includes('/issue/'))?.url
  return any && p.summaryTicket ? any.replace(/\/issue\/.*$/, `/issue/${p.summaryTicket}`) : null
}

export class ViewCache {
  readonly ttlMs: number
  readonly now: () => number
  private entries = new Map<string, { at: number; view: ProjectView }>()
  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs
    this.now = now
  }
  get(id: string, load: () => ProjectView): ProjectView {
    const hit = this.entries.get(id)
    if (hit && this.now() - hit.at < this.ttlMs) return hit.view
    const view = load()
    this.entries.set(id, { at: this.now(), view })
    return view
  }
  clear(): void {
    this.entries.clear()
    this.agents = null
  }
  private agents: { at: number; state: ProviderState } | null = null
  /** Asking each CLI whether it is signed in takes seconds, so the answer is kept for a minute. */
  providers(load: () => ProviderState): ProviderState {
    if (!this.agents || this.now() - this.agents.at >= 60_000) this.agents = { at: this.now(), state: load() }
    return this.agents.state
  }
}

/** Route one API call. Pure apart from what the factory verbs do. */
export function api(base: Deps, cache: ViewCache, method: string, path: string, body: Record<string, unknown>): ApiResponse {
  const d = tuned(base)
  const parts = path.split('/').filter(Boolean) // ['api', ...]
  const [, res, id, verb] = parts
  if (id !== undefined && !ID.test(id)) return { status: 400, body: { error: 'invalid id' } }
  if (method === 'GET' && res === 'projects' && !id) {
    return {
      status: 200,
      body: d.store.listProjects().map((p) => {
        const tickets = d.store.listTickets(p.id)
        return { ...p, trackerUrl: trackerUrl(p, tickets), active: tickets.filter((t) => ['running', 'needs_input', 'failed'].includes(t.status)).length, needsInput: tickets.filter((t) => t.status === 'needs_input').length, done: tickets.filter((t) => t.status === 'done' || t.status === 'closed').length }
      })
    }
  }
  if (res === 'agents' && !id) {
    if (method === 'POST') {
      cache.clear()
      setAgentSettings(base, body)
    }
    const state = cache.providers(() => providerState(tuned(base)))
    const now = d.store.now()
    const cfg = tuned(base).cfg
    return { status: 200, body: { settings: agentSettings(base), stages: STAGES.map((s) => ({ id: s.id, label: s.label })), agents: PROVIDER_IDS.map((a) => ({ id: a, label: PROVIDER_LABEL[a], pct: state.usage[a].pct, unavailable: unavailableReason(cfg, a, state, now) })) } }
  }
  if (method === 'POST' && res === 'tickets' && id && verb === 'agent') {
    return { status: 200, body: pinAgent(base, id, typeof body.agent === 'string' && body.agent ? body.agent : null) }
  }
  if (method === 'GET' && res === 'projects' && id && verb === 'docs') return { status: 200, body: { docs: projectDocs(d, id) } }
  if (method === 'GET' && res === 'projects' && id && !verb) return { status: 200, body: cache.get(id, () => projectView(d, id)) }
  if (method === 'GET' && res === 'pipeline') {
    return { status: 200, body: { stages: STAGES.map((s) => ({ ...s, model: modelFor(s.id, {}, d.cfg) })), complexModel: d.cfg.complexModel, context: d.cfg.context, autoCompactPct: d.cfg.agent.autoCompactPct } }
  }
  if (res === 'supervisor') {
    if (method === 'GET' && !id) {
      const status = d.store.getDoc<SupervisorStatus>('supervisor')
      const fresh = status !== null && d.store.now() - status.beat < 3 * d.cfg.supervisor.tickMs
      const rotation = d.store.getDoc<{ provider: string }>('rotation')?.provider ?? d.cfg.providers.order[0]
      return { status: 200, body: { running: fresh, status, settings: settings(d), cycle: { current: rotation, strategy: d.cfg.providers.strategy, order: d.cfg.providers.order, switchAtPct: d.cfg.providers.switchAtPct }, limits: { sessionPausePct: d.cfg.supervisor.sessionPausePct, weeklyPausePct: d.cfg.supervisor.weeklyPausePct } } }
    }
    if (method === 'POST' && id === 'start') return { status: 200, body: { terminal: startSupervisorPane(d) } }
    if (method === 'POST' && id === 'config') {
      return {
        status: 200,
        body: setSettings(d, {
          ...(body.maxAgents !== undefined ? { maxAgents: Number(body.maxAgents) } : {}),
          ...(typeof body.autoStart === 'boolean' ? { autoStart: body.autoStart } : {})
        })
      }
    }
  }
  if (method === 'POST' && res === 'projects' && id && ['start', 'pause', 'resume', 'replan'].includes(verb)) {
    cache.clear()
    if (verb === 'replan') return { status: 200, body: replanProject(d, id, typeof body.goal === 'string' ? body.goal : undefined) }
    return { status: 200, body: verb === 'start' ? startProject(d, id) : verb === 'pause' ? pauseProject(d, id) : resumeProject(d, id) }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'prod-ready') {
    cache.clear()
    return { status: 200, body: { terminal: launchPreprod(d, id, true) } }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'qa') {
    cache.clear()
    return { status: 200, body: { terminal: launchProjectQa(d, id) } }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'heal-plan') {
    cache.clear()
    return { status: 200, body: { terminal: planHealing(d, id) } }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'heal-fix') {
    cache.clear()
    return { status: 200, body: workOnHealing(d, id) }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'interact') {
    cache.clear()
    return { status: 200, body: setInteract(d, id, body.on === true) }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'ask-level') {
    cache.clear()
    return { status: 200, body: setAskLevel(d, id, String(body.level ?? '')) }
  }
  if (method === 'POST' && res === 'projects' && id && verb === 'start-ready') {
    cache.clear()
    return { status: 200, body: { started: startReady(d, id) } }
  }
  if (method === 'POST' && res === 'tickets' && id) {
    cache.clear()
    if (verb === 'start') return { status: 200, body: startTicket(d, id, { force: body.force === true }) }
    if (verb === 'act') return { status: 200, body: actOnTicket(d, id, typeof body.prompt === 'string' ? body.prompt : undefined) }
    if (verb === 'close') return { status: 200, body: closeTicket(d, id) }
    if (verb === 'handoff') return { status: 200, body: handoff(d, id, String(body.to ?? '')) }
    if (verb === 'answer' && d.store.getTicket(id)?.question?.kind === 'design') return { status: 200, body: answerDesign(d, id, String(body.choice ?? body.answer ?? ''), typeof body.note === 'string' ? body.note : undefined) }
    if (verb === 'answer') return { status: 200, body: answerTicket(d, id, String(body.answer ?? '')) }
  }
  return { status: 404, body: { error: `no route for ${method} ${path}`, stages: STAGE_IDS } }
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(body)
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 64 * 1024) throw new Error('body too large')
  }
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

/** Same-origin guard: mutations must be JSON from this page (blocks cross-site form posts). */
export function allowedMutation(req: Pick<IncomingMessage, 'headers'>): boolean {
  const ct = String(req.headers['content-type'] ?? '')
  const origin = req.headers.origin
  const host = req.headers.host
  return ct.startsWith('application/json') && (!origin || origin === `http://${host}`)
}

export function createActionCenter(d: Deps, webRoot: string, cache = new ViewCache(2_000)): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    try {
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const file = STATIC[url.pathname]
        return send(res, 200, TYPES[file.split('.').pop() as string], readFileSync(join(webRoot, file), 'utf8'))
      }
      if (url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && !allowedMutation(req)) return send(res, 403, 'application/json', JSON.stringify({ error: 'cross-origin or non-JSON request refused' }))
        const body = req.method === 'POST' ? await readBody(req) : {}
        // Pages show what is known now; actions read the tracker afresh.
        d.linear.staleOk = req.method === 'GET'
        const r = api(d, cache, req.method as string, url.pathname, body)
        return send(res, r.status, 'application/json', JSON.stringify(r.body))
      }
      return send(res, 404, 'text/plain', 'not found')
    } catch (e) {
      return send(res, 500, 'application/json', JSON.stringify({ error: (e as Error).message }))
    }
  })
}
