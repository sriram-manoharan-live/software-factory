// Turn what a waiting agent shows on screen into a decision: a permission prompt or a numbered
// choice (with its options), or a free-form question (the agent's last message). Pure.
import type { HistoryEntry, Question, TicketRecord } from './state.ts'

const OPTION = /^\s*(?:❯\s*)?(\d)\.\s+(.+?)\s*$/
const RULE = /^\s*[─╌]{10,}/

export function parseQuestion(screen: string, lastMessage: string | null, at: number): Question | null {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, ''))
  const tail = lines.slice(-25)
  const options = tail.flatMap((l) => {
    const m = OPTION.exec(l)
    return m ? [{ key: m[1], label: m[2] }] : []
  })
  if (options.length >= 2) {
    const firstOpt = tail.findIndex((l) => OPTION.test(l))
    const above = tail.slice(0, firstOpt)
    const permission = above.some((l) => /Do you want to proceed\?|Do you want to (make|allow|create)/.test(l))
    // The command or edit being approved is in the box-drawn block (│ …) above the options.
    const boxed = above.filter((l) => /^\s*│/.test(l)).map((l) => l.replace(/^\s*│\s?/, ''))
    const plain = above.filter((l) => l.trim() && !RULE.test(l) && !/^\s*│/.test(l))
    const prompt = [...(boxed.length ? boxed : []), ...plain.slice(-3)].join('\n').trim()
    return { kind: permission ? 'permission' : 'choice', prompt: prompt || 'The agent is asking you to choose', options, at }
  }
  const text = (lastMessage ?? '').trim()
  return text ? { kind: 'question', prompt: text, options: [], at } : null
}

/** Add a history entry (newest last, capped). */
export function withHistory(t: TicketRecord, e: Omit<HistoryEntry, 'run'>): TicketRecord {
  return { ...t, history: [...(t.history ?? []), { ...e, run: t.run ?? 1 }].slice(-300) }
}

/** What to type for an answer: an option key is pressed alone; text is submitted with Enter. */
export function answerInput(q: Question | null | undefined, answer: string): { text: string; enter: boolean } {
  const a = answer.trim()
  if (q?.options.some((o) => o.key === a)) return { text: a, enter: false }
  return { text: a, enter: true }
}
