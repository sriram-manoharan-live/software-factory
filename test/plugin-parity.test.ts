// The Orca plugin carries its own copy of the status/stage vocabulary (plugins load only their
// own files). This keeps it in step with the factory core.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as plugin from '../plugin/src/model.ts'
import { defaultConfig } from '../src/config.ts'
import { STAGES } from '../src/pipeline.ts'
import { STATUS_ICON } from '../src/status.ts'

test('plugin model matches core statuses, stages and context window', () => {
  assert.deepEqual(plugin.STATUS_ICON, STATUS_ICON)
  assert.deepEqual(plugin.STAGES.map((s) => [s.id, s.label]), STAGES.map((s) => [s.id, s.label]))
  assert.equal(plugin.WINDOW_TOKENS, defaultConfig('/h').context.windowTokens)
})
