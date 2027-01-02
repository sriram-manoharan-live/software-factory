// Software Factory sidebar panel. Status chips filter the ticket list; the focused (or selected)
// ticket shows its pipeline, a decision panel when its agent is waiting, and its history; project
// runs can be started, paused, resumed and replanned.
import {
  atom,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  host,
  IconButton,
  Input,
  Link,
  List,
  ListItem,
  on,
  plugin,
  Progress,
  read,
  Row,
  set,
  shell,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { STATUS_LABEL, ticketForWorkspace, type ProjectRow, type Snapshot, type TicketRow, type TicketStatus } from './model.ts'
import './protocol.ts'

type Ctx = { branch?: string | null; displayName?: string | null } | null
const snapshot = atom<Snapshot | null>(null)
const focusCtx = atom<Ctx>(null)
const selected = atom<string | null>(null)
const filter = atom<TicketStatus | null>('filter', null, { persist: 'plugin' })
const draft = atom('draft', '')
const answer = atom('answer', '')
const message = atom<{ ok: boolean; text: string } | null>(null)

const STAGE_ICON: Record<string, 'check' | 'play' | 'error' | 'next'> = { done: 'check', running: 'play', failed: 'error', skipped: 'next' }
const CHIP_TONE: Record<TicketStatus, 'warning' | 'danger' | 'success' | 'accent' | 'neutral'> = { running: 'warning', needs_input: 'danger', failed: 'danger', done: 'success', closed: 'success', ready: 'accent', blocked: 'neutral' }
const CHIPS: TicketStatus[] = ['running', 'needs_input', 'failed', 'ready', 'blocked', 'done']
const RUN_TONE = { idle: 'neutral', running: 'warning', paused: 'danger', done: 'success' } as const
const QA_TONE = { running: 'warning', passed: 'success', failed: 'danger' } as const

async function loadContext(): Promise<void> {
  try {
    set(focusCtx, await host.call('workspace.readContext'))
  } catch {
    set(focusCtx, null)
  }
}

function report(id: string, r: { ok: boolean; message: string }): void {
  set(message, { ok: r.ok, text: r.ok ? `${id}: ${r.message || 'sent'}` : `${id}: ${r.message}` })
}

async function run(kind: 'sf.act' | 'sf.start' | 'sf.close', id: string, prompt?: string): Promise<void> {
  const r = kind === 'sf.act' ? await plugin.request('sf.act', prompt ? { id, prompt } : { id }) : await plugin.request(kind, { id })
  report(id, r)
  if (r.ok && kind === 'sf.act' && prompt) set(draft, '')
}

async function reply(id: string, text: string): Promise<void> {
  const r = await plugin.request('sf.answer', { id, answer: text })
  report(id, r)
  if (r.ok) set(answer, '')
}

async function projectAction(p: ProjectRow, action: 'start' | 'pause' | 'resume' | 'replan' | 'qa' | 'heal-plan' | 'heal-fix'): Promise<void> {
  report(p.name, await plugin.request('sf.project', { id: p.id, action }))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('sf.changed', (s) => set(snapshot, s)))
  ctx.subscriptions.push(on('workspace.changed', (e) => set(focusCtx, (e as { context: Ctx }).context)))
  void plugin.request('sf.snapshot').then((s) => set(snapshot, s))
  void loadContext()
}

function DecisionPanel({ t }: { t: TicketRow }) {
  const q = t.question
  const text = read(answer)
  if (!q) return null
  return (
    <Callout tone="danger" title={q.kind === 'design' ? `${q.level === 'major' ? 'Major' : 'Minor'} design: ${q.title ?? ''}` : q.kind === 'permission' ? 'Permission requested' : q.kind === 'choice' ? 'Agent asks you to choose' : 'Agent asks'} icon="bell">
      <Stack gap="xs">
        <Code block>{q.prompt.slice(0, 1500)}</Code>
        {q.options.length ? (
          <Row gap="xs" wrap>
            {q.options.map((o) => (
              <Button size="sm" variant={o.key === (q.recommended ?? '1') ? 'solid' : 'outline'} tone={o.key === (q.recommended ?? '1') ? 'accent' : 'neutral'} onPress={() => reply(t.id, o.key)}>
                {`${o.key}. ${o.label}`.slice(0, 60)}
              </Button>
            ))}
          </Row>
        ) : null}
        <Input label="Answer" labelHidden placeholder="Type an answer…" value={text} onChange={(v) => set(answer, v)} onSubmit={(v) => (v.trim() ? reply(t.id, v) : undefined)} />
        <Button size="sm" disabled={!text.trim()} onPress={() => reply(t.id, text)}>
          Send answer
        </Button>
      </Stack>
    </Callout>
  )
}

function History({ t }: { t: TicketRow }) {
  if (!t.history.length) return null
  return (
    <Collapsible title={`History (${t.history.length})`} description={`run ${t.run}`}>
      <List label="History">
        {t.history.map((h) => (
          <ListItem
            title={`${h.event} · ${h.stage ?? '-'}`}
            description={`${new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · run ${h.run ?? 1}${h.model ? ` · ${h.model.replace('claude-', '')}` : ''}${h.note ? ` · ${h.note.slice(0, 100)}` : ''}`}
            icon={h.event === 'done' ? 'check' : h.event === 'fail' ? 'error' : h.event === 'needs-input' ? 'bell' : h.event === 'answer' ? 'agent' : 'play'}
          />
        ))}
      </List>
    </Collapsible>
  )
}

function Handoff({ t }: { t: TicketRow }) {
  const cycle = read(snapshot)?.cycle
  const others = cycle?.agents.filter((a) => a.id !== t.provider && a.unavailable !== 'not installed' && a.unavailable !== 'not signed in') ?? []
  if (!t.provider || t.status === 'done' || !others.length) return null
  return (
    <Row gap="xs" wrap>
      {others.map((a) => (
        <Button size="sm" variant="outline" icon="agent" onPress={async () => report(t.id, await plugin.request('sf.handoff', { id: t.id, to: a.id }))}>
          {`Hand off to ${a.label}`}
        </Button>
      ))}
    </Row>
  )
}

function StartOn({ t }: { t: TicketRow }) {
  const cycle = read(snapshot)?.cycle
  const usable = cycle?.agents.filter((a) => a.unavailable !== 'not installed' && a.unavailable !== 'not signed in') ?? []
  if (t.piped || (t.status !== 'ready' && t.status !== 'blocked') || !usable.length) return null
  return (
    <Row gap="xs" wrap>
      {[...usable, { id: 'auto', label: 'any agent' }].map((a) => (
        <Button size="sm" variant="outline" icon="agent" onPress={async () => report(t.id, await plugin.request('sf.pin', { id: t.id, agent: a.id }))}>
          {`Start on ${a.label}`}
        </Button>
      ))}
    </Row>
  )
}

function TicketCard({ t }: { t: TicketRow }) {
  const text = read(draft)
  const active = t.status === 'running' || t.status === 'needs_input' || t.status === 'failed'
  return (
    <Card title={`${t.icon} ${t.id} · ${t.title}`} description={`${t.project} · ${t.label}${t.stageLabel && t.status !== 'done' ? ` · ${t.stageLabel}` : ''}${t.run ? ` · run ${t.run}` : ''}`}>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Text size="xs" tone="accent">{t.agent ? `Agent: ${t.agent}` : 'No agent yet'}</Text>
          <Link onPress={() => shell.openExternal(t.link)}>Open in Action Center</Link>
        </Row>
        <Handoff t={t} />
        <StartOn t={t} />
        {t.piped ? (
          <Progress label={`Pipeline ${t.done}/${t.total}`} value={Math.round((t.done / t.total) * 100)} />
        ) : (
          <Text muted size="xs">
            {t.status === 'done' ? 'Completed outside the pipeline (no stages ran for this ticket).' : 'The pipeline has not started for this ticket.'}
          </Text>
        )}
        {t.status === 'needs_input' ? (
          t.question ? (
            <DecisionPanel t={t} />
          ) : (
            <Callout tone="danger" title="Agent is waiting for you" icon="bell">
              <Text>Answer in the agent terminal, or send a prompt below.</Text>
            </Callout>
          )
        ) : null}
        {t.contextPct !== null ? <Progress label={`Context ${t.contextPct}%`} value={t.contextPct} /> : null}
        {t.compactDue ? (
          <Callout tone="warning" title={`Context at ${t.contextPct}%`} icon="warning">
            <Text>Compaction runs automatically before the next stage. Compact now if the agent is idle.</Text>
          </Callout>
        ) : null}
        <List label="Stages">
          {t.stages.map((s) => (
            <ListItem
              title={s.label}
              description={s.status === 'pending' ? undefined : `${s.status}${s.model ? ` · ${s.model.replace('claude-', '')}` : ''}`}
              icon={STAGE_ICON[s.status] ?? 'more'}
              current={s.id === t.stage}
            />
          ))}
        </List>
        <Textarea label="Prompt" labelHidden placeholder="Prompt for this ticket's agent (blank = continue current stage)" value={text} rows={2} onChange={(v) => set(draft, v)} />
        <Row gap="xs" wrap>
          {t.status === 'done' ? (
            <Button icon="close" onPress={() => run('sf.close', t.id)}>
              Close workspace
            </Button>
          ) : active ? (
            <Button icon="play" tone="accent" variant="solid" onPress={() => run('sf.act', t.id, text.trim() || undefined)}>
              {text.trim() ? 'Send prompt' : 'Continue stage'}
            </Button>
          ) : (
            <Button icon="play" tone="accent" variant="solid" disabled={t.status === 'blocked'} onPress={() => run('sf.start', t.id)}>
              Start ticket
            </Button>
          )}
          {active ? (
            <Button icon="layers" variant="outline" onPress={() => run('sf.act', t.id, '/compact')}>
              Compact
            </Button>
          ) : null}
          {t.prUrl ? (
            <Button icon="open-external" variant="ghost" onPress={() => shell.openExternal(t.prUrl as string)}>
              PR
            </Button>
          ) : null}
        </Row>
        <History t={t} />
      </Stack>
    </Card>
  )
}

function Projects({ projects }: { projects: ProjectRow[] }) {
  const shown = projects.filter((p) => p.planned || p.state !== 'idle')
  if (!shown.length) return null
  return (
    <Collapsible title={`Projects (${shown.length})`} defaultOpen>
      <Stack gap="sm">
        {shown.map((p) => (
          <Stack gap="xs">
            <Row justify="between" align="center">
              <Text weight="medium" truncate>
                {p.name}
              </Text>
              <Text size="xs" tone={RUN_TONE[p.state]}>{`${p.state}${p.stage !== null && p.state === 'running' ? ` · stage ${p.stage + 1}` : ''}${p.runs ? ` · run ${p.runs}` : ''}`}</Text>
            </Row>
            <Progress label={`${p.done} of ${p.total} done`} value={p.total ? Math.round((p.done / p.total) * 100) : 0} />
            {p.last ? (
              <Text muted size="xs" truncate>
                {p.last}
              </Text>
            ) : null}
            {p.qa ? (
              <Text size="xs" tone={QA_TONE[p.qa.state]}>
                {p.qa.summary ? `${p.qa.label} · ${p.qa.summary}` : p.qa.label}
              </Text>
            ) : null}
            <Row gap="sm" wrap>
              <Link onPress={async () => report(p.name, await plugin.request('sf.openProject', { id: p.id }))}>Tree & docs in Orca</Link>
              <Link onPress={() => shell.openExternal(p.link)}>Project panel</Link>
              {p.trackerUrl ? <Link onPress={() => shell.openExternal(p.trackerUrl as string)}>Issues</Link> : null}
              {p.laneLink ? <Link onPress={() => shell.openExternal(p.laneLink as string)}>{`Stage ${(p.stage as number) + 1} lane`}</Link> : null}
            </Row>
            {p.tree.length ? (
              <Collapsible title="Dependency tree" description={`${p.tree.length} stages`}>
                <List label="Dependency tree">
                  {p.tree.map((s) => (
                    <ListItem title={`Stage ${s.stage}`} description={s.tickets.join('   ·   ')} />
                  ))}
                </List>
              </Collapsible>
            ) : null}
            <Row gap="xs" wrap>
              {p.state === 'running' ? (
                <Button size="sm" icon="pause" onPress={() => projectAction(p, 'pause')}>
                  Pause
                </Button>
              ) : p.state === 'paused' ? (
                <Button size="sm" icon="play" tone="accent" variant="solid" onPress={() => projectAction(p, 'resume')}>
                  Resume
                </Button>
              ) : p.state === 'done' ? null : (
                <Button size="sm" icon="play" tone="accent" variant="solid" onPress={() => projectAction(p, 'start')}>
                  Start project
                </Button>
              )}
              <Button size="sm" icon="bell" variant={p.interact ? 'solid' : 'outline'} onPress={async () => report(p.name, await plugin.request('sf.interact', { id: p.id, on: !p.interact }))}>
                {`Interact: ${p.interact ? 'on' : 'off'}`}
              </Button>
              {/* A finished project: Replan is the main action; Redo runs it again without resetting tickets. */}
              <Button size="sm" icon="refresh" {...(p.state === 'done' ? { tone: 'accent', variant: 'solid' } : { variant: 'outline' })} onPress={() => projectAction(p, 'replan')}>
                Replan
              </Button>
              {p.state === 'done' ? (
                <Button size="sm" icon="play" variant="outline" onPress={() => projectAction(p, 'start')}>
                  Redo project
                </Button>
              ) : null}
              {/* Final QA starts by itself when a run finishes; this runs it (again) by hand. */}
              {p.planned ? (
                <Button size="sm" icon="play" variant="outline" disabled={p.heal?.state === 'planning'} onPress={() => projectAction(p, 'heal-plan')}>
                  Plan healing
                </Button>
              ) : null}
              {p.heal?.tickets && p.heal.state !== 'fixing' ? (
                <Button size="sm" icon="play" variant="outline" onPress={() => projectAction(p, 'heal-fix')}>
                  Work on healing fixes
                </Button>
              ) : null}
              {p.state === 'done' || p.qa ? (
                <Button size="sm" icon="play" variant="outline" disabled={p.qa?.state === 'running'} onPress={() => projectAction(p, 'qa')}>
                  {p.qa ? 'Test entire project again' : 'Test entire project'}
                </Button>
              ) : null}
            </Row>
          </Stack>
        ))}
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  const sel = read(selected)
  const msg = read(message)
  const only = read(filter)
  if (!snap) return <Text muted>Loading factory status…</Text>
  const focused = ticketForWorkspace(snap.tickets, read(focusCtx))
  const current = snap.tickets.find((t) => t.id === sel) ?? focused
  const c = snap.counts
  const count = (s: TicketStatus) => (s === 'done' ? c.done + c.closed : c[s])
  const list = only ? snap.tickets.filter((t) => t.status === only) : snap.tickets
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Software Factory</Heading>
        <IconButton icon="open-external" label="Open Action Center" onPress={() => shell.openExternal(snap.actionCenterUrl)} />
      </Row>
      <Row gap="xs" wrap>
        {CHIPS.filter((s) => count(s) > 0 || s === only).map((s) => (
          <Button size="xs" variant={only === s ? 'solid' : 'outline'} tone={CHIP_TONE[s]} tooltip={only === s ? 'Show all tickets' : `Show only ${STATUS_LABEL[s].toLowerCase()} tickets`} onPress={() => set(filter, only === s ? null : s)}>
            {`${count(s)} ${STATUS_LABEL[s].toLowerCase()}`}
          </Button>
        ))}
        {only ? (
          <Button size="xs" variant="ghost" onPress={() => set(filter, null)}>
            All
          </Button>
        ) : null}
      </Row>
      {msg ? (
        <Callout tone={msg.ok ? 'success' : 'danger'} title={msg.ok ? 'Sent' : 'Failed'}>
          <Text>{msg.text}</Text>
        </Callout>
      ) : null}
      {snap.cycle ? (
        <Text size="xs" muted>
          {`New tickets: ${snap.cycle.agents.map((a) => `${a.id === snap.cycle!.current ? '▶ ' : ''}${a.label}${a.pct !== null ? ` ${a.pct}%` : ''}${a.unavailable ? ` (${a.unavailable})` : ''}`).join(' → ')}`}
        </Text>
      ) : null}
      {snap.cycle ? (
        <Row gap="xs" wrap>
          <Button
            size="xs"
            variant={snap.cycle.strategy === 'spread' ? 'solid' : 'outline'}
            tooltip="Parallel tickets use different agents, or one agent until it fills"
            onPress={async () => report('Agents', await plugin.request('sf.strategy', { strategy: snap.cycle!.strategy === 'spread' ? 'cycle' : 'spread' }))}
          >
            {`Spread across agents: ${snap.cycle.strategy === 'spread' ? 'on' : 'off'}`}
          </Button>
          <Link onPress={() => shell.openExternal(snap.actionCenterUrl)}>Home & settings</Link>
        </Row>
      ) : null}
      <Projects projects={snap.projects} />
      {current ? <TicketCard t={current} /> : null}
      {list.length ? (
        <List label={only ? `${STATUS_LABEL[only]} tickets` : 'Tickets'}>
          {list.map((t) => (
            <ListItem
              title={`${t.icon} ${t.id} ${t.title}`}
              description={`${t.label}${t.stageLabel && t.status !== 'done' ? ` · ${t.stageLabel}` : ''} · ${t.progress}${t.agent && (t.status === 'running' || t.status === 'needs_input') ? ` · ${t.agent}` : ''}${t.question ? ' · decision needed' : ''}${t.compactDue ? ' · compact soon' : ''}`}
              current={t.id === current?.id}
              onPress={() => set(selected, t.id === sel ? null : t.id)}
            />
          ))}
        </List>
      ) : (
        <EmptyState icon="layers" title={only ? `No ${STATUS_LABEL[only].toLowerCase()} tickets` : 'No tickets yet'} description={only ? 'Pick another status, or All.' : 'Start a project in the tickets repo (GitHub Issues), or run sf start <TICKET>.'} />
      )}
    </Stack>
  )
}
