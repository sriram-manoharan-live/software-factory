// Stage prompts. Every stage has a default instruction (shown in `sf config` and `sf prompts`); put
// your own text under `prompts.<stage>` in config.json and it is added to that stage's prompt, with
// the instruction to follow it over the defaults where they differ. The full stage guidance is in
// skills/sf-stage/SKILL.md; these are its one-line summaries.
import type { FactoryConfig, StageId } from './config.ts'
import { STAGE_IDS } from './config.ts'

export const DEFAULT_PROMPTS: Record<StageId, string> = {
  plan: 'Read the ticket, its acceptance criteria and the merged code it depends on. Write a short implementation plan (approach, files, tests, risks) to .sf/tickets/<ID>.md. Do not write code yet.',
  implement: 'Build the plan with an automated test for every acceptance criterion and a regression test for every bug fix. Keep the change scoped to the ticket and run the test suite until it passes.',
  commit_push: 'Commit on the ticket branch with the message "<ID>: <summary>", never on main, and open or update the pull request with `sf pr open`.',
  advisor: 'Get an independent review of the approach from the strongest model. Apply the advice you agree with and note what you declined and why.',
  simplify: "Run /simplify on the branch's changes, apply its fixes and re-run the tests.",
  security_review: 'Run /security-review. Fix every real finding and re-run the tests.',
  code_review: 'Run /code-review on the branch diff. Fix confirmed findings and re-run the tests.',
  adversarial_review: 'Run `sf adversary <ID>` so a different model reviews the diff. Treat high and medium findings as real until checked, fix them with tests, and explain any you reject on the PR.',
  pr_comments: 'Ask Copilot to review, then fix or answer every unresolved review thread and resolve it with `sf pr-resolve`. The stage is not done while any thread is open.',
  sync_main: 'Merge origin/main into the branch, resolve conflicts keeping both sides intent, and re-run the full test suite.',
  push: 'Commit any remaining changes and push the branch.',
  qa: 'Run /sf-manual-qa. It executes real test cases and posts the results to the Linear ticket. Report done only when every case passes.',
  merge: 'Only run when the automatic merge failed, usually conflicts with main: merge origin/main, resolve, run the tests, push and report done.'
}

/** The text you added for a stage (empty when the stage still has its default prompt). Pure. */
export function customPrompt(cfg: Pick<FactoryConfig, 'prompts'>, stage: StageId): string {
  const text = (cfg.prompts[stage] ?? '').replace(/\s+/g, ' ').trim()
  return text === DEFAULT_PROMPTS[stage] ? '' : text
}

/** Every stage with its effective prompt and whether you changed it. Pure. */
export function promptTable(cfg: Pick<FactoryConfig, 'prompts'>): { stage: StageId; prompt: string; custom: boolean }[] {
  return STAGE_IDS.map((stage) => ({ stage, prompt: cfg.prompts[stage] ?? DEFAULT_PROMPTS[stage], custom: customPrompt(cfg, stage) !== '' }))
}
