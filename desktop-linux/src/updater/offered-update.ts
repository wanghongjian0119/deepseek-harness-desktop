/**
 * Persist which release the Update Center has already auto-opened for.
 *
 * Without this, every cold start re-opens the center whenever a newer release
 * exists. The record holds the payload ref the offer was made for — a release
 * version such as `0.3.0-rc.4`, or a commit SHA recorded by older builds.
 * Manual menu opens are unaffected.
 * @module @deepseek-ai/dsh-desktop-linux/offered-update
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from '../payload.ts'

/** Payload refs a payload directory may be named after, and so may be offered. */
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** On-disk record under `$DSH_HOME/desktop/offered-update.json`. */
interface OfferedUpdateRecord {
  /** Payload ref (release version or commit SHA) last auto-offered. */
  offeredSha: string
}

/** Absolute path of the offered-update record for a harness home. */
export function offeredUpdatePath(home: string = dshHome()): string {
  return join(home, 'desktop', 'offered-update.json')
}

/**
 * Read the last auto-offered ref, if any.
 * @param home - harness home; defaults to {@link dshHome}.
 * @returns the ref, or `undefined` when missing/malformed.
 */
export function readOfferedUpdateSha(home: string = dshHome()): string | undefined {
  const path = offeredUpdatePath(home)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<OfferedUpdateRecord>
    if (typeof parsed.offeredSha === 'string' && REF_PATTERN.test(parsed.offeredSha)) {
      return parsed.offeredSha
    }
  } catch {
    // Corrupt or unreadable record: treat as never offered.
  }
  return undefined
}

/**
 * Record that the Update Center has auto-opened for this payload ref.
 * @param sha - release version or commit SHA of the offered payload.
 * @param home - harness home; defaults to {@link dshHome}.
 */
export function writeOfferedUpdateSha(sha: string, home: string = dshHome()): void {
  if (!REF_PATTERN.test(sha)) {
    throw new Error(`offered-update: invalid sha ${JSON.stringify(sha)}`)
  }
  const path = offeredUpdatePath(home)
  mkdirSync(dirname(path), { recursive: true })
  const record: OfferedUpdateRecord = { offeredSha: sha }
  writeFileSync(path, `${JSON.stringify(record)}\n`)
}
