// Software Factory sidebar panel. The focused ticket's pipeline sits on top, with a compaction
// reminder and action buttons; every other ticket is listed below, red ones first.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  host,
  IconButton,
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
import { ticketForWorkspace, type Snapshot, type TicketRow } from './model.ts'
import './protocol.ts'

const snapshot = atom<Snapshot | null>(null)
type Ctx = { branch?: string | null; displayName?: string | null } | null
const focusCtx = atom<Ctx>(null)
const selected = atom<string | null>(null)
const draft = atom('draft', '')
const message = atom<{ ok: boolean; text: string } | null>(null)

const STAGE_ICON: Record<string, 'check' | 'play' | 'error' | 'next'> = { done: 'check', running: 'play', failed: 'error', skipped: 'next' }

async function loadContext(): Promise<void> {
  try {
    set(focusCtx, await host.call('workspace.readContext'))
  } catch {
    set(focusCtx, null)
  }
}

async function run(kind: 'sf.act' | 'sf.start' | 'sf.close', id: string, prompt?: string): Promise<void> {
  const r = kind === 'sf.act' ? await plugin.request('sf.act', prompt ? { id, prompt } : { id }) : await plugin.request(kind, { id })
  set(message, { ok: r.ok, text: r.ok ? `${id}: ${r.message || 'sent'}` : `${id}: ${r.message}` })
  if (r.ok && kind === 'sf.act' && prompt) set(draft, '')
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('sf.changed', (s) => set(snapshot, s)))
  ctx.subscriptions.push(on('workspace.changed', (e) => set(focusCtx, (e as { context: Ctx }).context)))
  void plugin.request('sf.snapshot').then((s) => set(snapshot, s))
  void loadContext()
}

function TicketCard({ t }: { t: TicketRow }) {
  const text = read(draft)
  const active = t.status === 'running' || t.status === 'needs_input' || t.status === 'failed'
  return (
    <Card title={`${t.icon} ${t.id} · ${t.title}`} description={`${t.project} · ${t.label}${t.stageLabel && t.status !== 'done' ? ` · ${t.stageLabel}` : ''}`}>
      <Stack gap="sm">
        <Progress label={`Pipeline ${t.done}/${t.total}`} value={Math.round((t.done / t.total) * 100)} />
        {t.status === 'needs_input' ? (
          <Callout tone="danger" title="Agent is waiting for you" icon="bell">
            <Text>Answer in the agent terminal, or send a prompt below.</Text>
          </Callout>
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
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  const sel = read(selected)
  const msg = read(message)
  if (!snap) return <Text muted>Loading factory status…</Text>
  const focused = ticketForWorkspace(snap.tickets, read(focusCtx))
  const current = snap.tickets.find((t) => t.id === sel) ?? focused
  const c = snap.counts
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Software Factory</Heading>
        <IconButton icon="open-external" label="Open Action Center" onPress={() => shell.openExternal(snap.actionCenterUrl)} />
      </Row>
      <Row gap="xs" wrap>
        <Badge tone="warning">{`${c.running} running`}</Badge>
        <Badge tone={c.needs_input ? 'danger' : 'neutral'}>{`${c.needs_input} need input`}</Badge>
        <Badge tone="success">{`${c.done + c.closed} done`}</Badge>
        <Badge tone="accent">{`${c.ready} ready`}</Badge>
      </Row>
      {msg ? (
        <Callout tone={msg.ok ? 'success' : 'danger'} title={msg.ok ? 'Sent' : 'Failed'}>
          <Text>{msg.text}</Text>
        </Callout>
      ) : null}
      {current ? <TicketCard t={current} /> : null}
      {snap.tickets.length ? (
        <List label="Tickets">
          {snap.tickets.map((t) => (
            <ListItem
              title={`${t.icon} ${t.id} ${t.title}`}
              description={`${t.label}${t.stageLabel && t.status !== 'done' ? ` · ${t.stageLabel}` : ''} · ${t.done}/${t.total}${t.compactDue ? ' · compact soon' : ''}`}
              current={t.id === current?.id}
              onPress={() => set(selected, t.id === sel ? null : t.id)}
            />
          ))}
        </List>
      ) : (
        <EmptyState icon="layers" title="No tickets yet" description="Start a project in Linear, or run sf start <TICKET>." />
      )}
    </Stack>
  )
}
