#!/usr/bin/env node
/**
 * Audit suite entry for dsh-win-multi-bash.
 *
 * The runtime lives in audit/harness.mjs, shared imports/fixtures/helpers in
 * audit/shared.mjs, and the suite itself in ordered audit/sections/*.mjs modules.
 * Run via `pnpm run test:audit` (node smoke/prepare.mjs audit).
 *
 * Exit code 0 = all assertions passed; every failure prints a ✗ line.
 */
import { finishAudit } from './audit/harness.mjs'
import { cleanupFixtures } from './audit/shared.mjs'

await import('./audit/sections/01-helpers-bwrap-schemas.mjs')
await import('./audit/sections/02-executors.mjs')
await import('./audit/sections/03-jobs-factory-family.mjs')
await import('./audit/sections/04-ssh-registry.mjs')
await import('./audit/sections/05-ssh-transport.mjs')
await import('./audit/sections/06-ssh-auth-dialect.mjs')
await import('./audit/sections/07-sandbox-guard.mjs')
await import('./audit/sections/08-terminal.mjs')
await import('./audit/sections/09-client.mjs')
await import('./audit/sections/10-boot-integration.mjs')
await import('./audit/sections/11-misconfig.mjs')
await import('./audit/sections/12-repository.mjs')

// Drop generated fixture files before the repository-record checks and the summary.
cleanupFixtures()
finishAudit()
