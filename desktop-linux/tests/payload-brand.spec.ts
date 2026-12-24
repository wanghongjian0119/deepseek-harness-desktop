import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  CLIENT_BUILD_RECORD_RELATIVE,
  readsOfficialClientBuild,
  requiresOfficialClientBuild,
} from '../src/payload-builder.ts'

/** Write a build record carrying one profile into a scratch repository root. */
function record(root: string, environment: Record<string, string> | undefined): string {
  const path = join(root, ...CLIENT_BUILD_RECORD_RELATIVE)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ formatVersion: 1, environment, artifacts: { fileCount: 0, sha256: '' } }))
  return path
}

describe('client build profile', () => {
  it('accepts the official profile and rejects a local one', () => {
    const officialRoot = mkdtempSync(join(tmpdir(), 'dsh-record-'))
    const localRoot = mkdtempSync(join(tmpdir(), 'dsh-record-'))
    try {
      expect(readsOfficialClientBuild(record(officialRoot, { DSH_CLIENT_BUILD_PROFILE: 'official' }))).toBe(true)
      expect(readsOfficialClientBuild(record(localRoot, { DSH_CLIENT_BUILD_PROFILE: 'local' }))).toBe(false)
      expect(readsOfficialClientBuild(record(localRoot, {}))).toBe(false)
    } finally {
      rmSync(officialRoot, { recursive: true, force: true })
      rmSync(localRoot, { recursive: true, force: true })
    }
  })

  it('names the build command when the record is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-record-'))
    try {
      expect(() => readsOfficialClientBuild(join(root, ...CLIENT_BUILD_RECORD_RELATIVE)))
        .toThrow(/run `pnpm run build:official`/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets an official record through assembly', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-record-'))
    try {
      expect(() => requiresOfficialClientBuild(record(root, { DSH_CLIENT_BUILD_PROFILE: 'official' }))).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses to assemble a payload from a local-profile build', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-record-'))
    try {
      const path = record(root, { DSH_CLIENT_BUILD_PROFILE: 'local' })
      expect(() => requiresOfficialClientBuild(path)).toThrow(/non-official client profile/u)
      expect(() => requiresOfficialClientBuild(path)).toThrow(/pnpm run build:official/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})