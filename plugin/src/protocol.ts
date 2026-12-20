// Panel <-> worker contract, declared once for both sides.
import type { Snapshot } from './model.ts'
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Current tickets, counts and settings the panel needs. */
    'sf.snapshot': { output: Snapshot }
    /** Prompt a ticket's agent in its Orca terminal (blank prompt re-runs the current stage). */
    'sf.act': { input: { id: string; prompt?: string }; output: { ok: boolean; message: string } }
    /** Start a ticket's workspace, agent and conductor. */
    'sf.start': { input: { id: string }; output: { ok: boolean; message: string } }
    /** Answer what a waiting agent asked (option key or text). */
    'sf.answer': { input: { id: string; answer: string }; output: { ok: boolean; message: string } }
    /** Start, pause, resume or replan a project run, or (qa) open its final QA agent. */
    'sf.project': { input: { id: string; action: 'start' | 'pause' | 'resume' | 'replan' | 'qa' | 'heal-plan' | 'heal-fix'; goal?: string }; output: { ok: boolean; message: string } }
    /** Open a project's page (tree and documentation) in an Orca browser tab. */
    'sf.openProject': { input: { id: string }; output: { ok: boolean; message: string } }
    /** Move a ticket to another agent, mid-stage if need be. */
    'sf.handoff': { input: { id: string; to: string }; output: { ok: boolean; message: string } }
    /** How parallel tickets share agents. */
    'sf.strategy': { input: { strategy: string }; output: { ok: boolean; message: string } }
    /** Choose the agent a ticket starts on ('auto' leaves it to the strategy). */
    'sf.pin': { input: { id: string; agent: string }; output: { ok: boolean; message: string } }
    /** Whether a project's agents wait for answers or decide for themselves. */
    'sf.interact': { input: { id: string; on: boolean }; output: { ok: boolean; message: string } }
    /** Remove a done ticket's workspace. */
    'sf.close': { input: { id: string }; output: { ok: boolean; message: string } }
  }
  interface PluginPanelEvents {
    'sf.changed': Snapshot
  }
}
