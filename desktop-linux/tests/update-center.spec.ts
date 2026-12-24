import { describe, expect, it } from 'vitest'
import { describeReleaseCheck, initialUpdateCenterState, shortRef } from '../src/updater/update-center.ts'
import type { RegistryReleaseResult, ReleaseRelation } from '../src/updater/npm-release.ts'

const CURRENT = '0.3.0-rc.2'
const LATEST = '0.3.0-rc.4'

/** One release check result, with the relation under test. */
function checked(relation: ReleaseRelation, available = false): RegistryReleaseResult {
  return { registryUrl: 'https://registry.example', currentVersion: CURRENT, latestVersion: LATEST, relation, available }
}

describe('shortRef', () => {
  it('shortens a full SHA and passes short values through', () => {
    expect(shortRef('a'.repeat(40))).toBe('a'.repeat(12))
    expect(shortRef('abc123')).toBe('abc123')
    expect(shortRef('0.3.0-rc.4')).toBe('0.3.0-rc.4')
    expect(shortRef(undefined)).toBeUndefined()
    expect(shortRef('')).toBeUndefined()
  })
})

describe('describeReleaseCheck', () => {
  it('offers the install for a newer published version', () => {
    const described = describeReleaseCheck(checked('ahead', true))
    expect(described.messageKind).toBe('warn')
    expect(described.message).toContain(LATEST)
    expect(described.message).toContain('可下载并安装')
  })

  it('reports the newest published version as current', () => {
    const described = describeReleaseCheck(checked('identical'))
    expect(described.messageKind).toBe('ok')
    expect(described.message).toContain('已是最新')
    expect(described.message).toContain(LATEST)
  })

  it('names a registry that publishes only older versions', () => {
    const described = describeReleaseCheck(checked('behind'))
    expect(described.messageKind).toBe('warn')
    expect(described.message).toContain('落后')
    expect(described.message).toContain(CURRENT)
    expect(described.message).toContain('不提供安装')
  })

  it('explains a payload without a comparable version', () => {
    const described = describeReleaseCheck(checked('unknown'))
    expect(described.messageKind).toBe('warn')
    expect(described.message).toContain('无法确认')
    expect(described.message).toContain('不提供安装')
  })

  it('reports an unreadable release list as an error', () => {
    const described = describeReleaseCheck({
      registryUrl: 'https://registry.example', currentVersion: CURRENT, latestVersion: undefined, relation: 'unknown', available: false,
    })
    expect(described.messageKind).toBe('err')
    expect(described.message).toContain('未能读取发布版本')
  })

  it('names an unrecorded version rather than printing undefined', () => {
    const described = describeReleaseCheck({
      registryUrl: 'https://registry.example', currentVersion: undefined, latestVersion: LATEST, relation: 'unknown', available: false,
    })
    expect(described.message).toContain('未记录')
    expect(described.message).not.toContain('undefined')
  })
})

describe('initialUpdateCenterState', () => {
  it('warns when the payload has no source ref', () => {
    const state = initialUpdateCenterState(undefined)
    expect(state.available).toBe(false)
    expect(state.messageKind).toBe('warn')
    expect(state.phase).toBe('idle')
  })

  it('prompts a check when a source ref is present', () => {
    const state = initialUpdateCenterState(CURRENT)
    expect(state.currentSha).toBe(CURRENT)
    expect(state.messageKind).toBe('busy')
    expect(state.busy).toBe(false)
    expect(state.mirrors.length).toBeGreaterThan(0)
    expect(state.registryId).toBeTruthy()
    expect(state.repo).toContain('.')
  })
})
