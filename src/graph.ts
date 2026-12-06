// Dependency DAG of a project's tickets: validation, stage levels, ready set and layout.
// Tickets in the same level have no dependency on each other and can run in parallel.

export interface GraphNodeInput {
  id: string // ticket identifier, e.g. SRI-12
  title: string
  blockedBy: string[] // identifiers this ticket depends on
}

export interface GraphNode extends GraphNodeInput {
  level: number // 0 = no in-project dependencies
  blocks: string[]
  external: string[] // dependencies outside the project
}

export interface Graph {
  nodes: Record<string, GraphNode>
  levels: string[][]
  edges: { from: string; to: string }[] // from = dependency, to = dependent
}

export class CycleError extends Error {
  readonly cycle: string[]
  constructor(cycle: string[]) {
    super(`dependency cycle: ${cycle.join(' -> ')}`)
    this.cycle = cycle
  }
}

/** Find one cycle (as a path that returns to its start), or null. */
export function findCycle(deps: Record<string, string[]>): string[] | null {
  const color: Record<string, 0 | 1 | 2> = {}
  const stack: string[] = []
  const visit = (n: string): string[] | null => {
    color[n] = 1
    stack.push(n)
    for (const d of deps[n]) {
      if (!(d in deps)) continue
      if (color[d] === 1) return stack.slice(stack.indexOf(d)).concat(d)
      if (!color[d]) {
        const c = visit(d)
        if (c) return c
      }
    }
    stack.pop()
    color[n] = 2
    return null
  }
  for (const n of Object.keys(deps).sort()) {
    if (!color[n]) {
      const c = visit(n)
      if (c) return c
    }
  }
  return null
}

export function buildGraph(inputs: GraphNodeInput[]): Graph {
  const ids = new Set(inputs.map((n) => n.id))
  if (ids.size !== inputs.length) throw new Error('duplicate ticket ids in graph input')
  const deps: Record<string, string[]> = {}
  for (const n of inputs) deps[n.id] = [...new Set(n.blockedBy)].filter((d) => ids.has(d)).sort()
  const cycle = findCycle(deps)
  if (cycle) throw new CycleError(cycle)

  const level: Record<string, number> = {}
  const levelOf = (id: string): number => {
    if (id in level) return level[id]
    const l = deps[id].length ? 1 + Math.max(...deps[id].map(levelOf)) : 0
    level[id] = l
    return l
  }
  const nodes: Record<string, GraphNode> = {}
  const edges: Graph['edges'] = []
  for (const n of inputs) {
    nodes[n.id] = {
      ...n,
      blockedBy: deps[n.id],
      external: [...new Set(n.blockedBy)].filter((d) => !ids.has(d)).sort(),
      level: levelOf(n.id),
      blocks: []
    }
  }
  for (const id of Object.keys(nodes).sort(compareIds)) {
    for (const d of nodes[id].blockedBy) {
      nodes[d].blocks.push(id)
      edges.push({ from: d, to: id })
    }
  }
  const levels: string[][] = []
  for (const id of Object.keys(nodes).sort(compareIds)) (levels[nodes[id].level] ??= []).push(id)
  return { nodes, levels, edges }
}

/** Natural order for identifiers: SRI-2 before SRI-10. */
export function compareIds(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true })
}

/** Tickets whose in-project dependencies are all done and that are not done/running themselves. */
export function readyTickets(g: Graph, isDone: (id: string) => boolean, isActive: (id: string) => boolean): string[] {
  return g.levels
    .flat()
    .filter((id) => !isDone(id) && !isActive(id) && g.nodes[id].blockedBy.every(isDone))
}

export interface Layout {
  width: number
  height: number
  nodes: Record<string, { x: number; y: number; w: number; h: number }>
  edges: { from: string; to: string; path: string }[]
}

/** Columns by level (left to right), rows by order within a level. Deterministic. */
export function layoutGraph(g: Graph, opts = { colW: 260, rowH: 96, nodeW: 220, nodeH: 72, pad: 24 }): Layout {
  const nodes: Layout['nodes'] = {}
  const rows = Math.max(1, ...g.levels.map((l) => l.length))
  g.levels.forEach((ids, col) =>
    ids.forEach((id, row) => {
      nodes[id] = { x: opts.pad + col * opts.colW, y: opts.pad + row * opts.rowH, w: opts.nodeW, h: opts.nodeH }
    })
  )
  const edges = g.edges.map(({ from, to }) => {
    const a = nodes[from]
    const b = nodes[to]
    const x1 = a.x + a.w
    const y1 = a.y + a.h / 2
    const x2 = b.x
    const y2 = b.y + b.h / 2
    const mx = (x1 + x2) / 2
    return { from, to, path: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}` }
  })
  return {
    width: opts.pad * 2 + Math.max(1, g.levels.length) * opts.colW - (opts.colW - opts.nodeW),
    height: opts.pad * 2 + rows * opts.rowH - (opts.rowH - opts.nodeH),
    nodes,
    edges
  }
}
