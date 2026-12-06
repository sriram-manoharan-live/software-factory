// `orca plugin check` renders the panel once per scenario with the worker on a fresh host.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: { settings: { stateDir: '/nonexistent-sf-state' } },
  live: { settings: { stateDir: '~/.software-factory/state' } }
})
