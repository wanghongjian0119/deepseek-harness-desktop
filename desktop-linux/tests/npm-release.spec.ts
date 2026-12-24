import { describe, expect, it } from 'vitest'
import {
  checkRegistryRelease,
  compareVersions,
  newestRelease,
  packageDocumentUrl,
  parseVersion,
} from '../src/updater/npm-release.ts'

const REGISTRY = 'https://registry.example'

/** A fetch double answering with one package document. */
function documentFetch(document: unknown, status = 200): typeof fetch {
  return async () => new Response(JSON.stringify(document), { status })
}

/** A package document publishing the given versions, newest last. */
function published(...versions: string[]): unknown {
  return {
    'dist-tags': { latest: versions[versions.length - 1] },
    versions: Object.fromEntries(versions.map(version => [version, { version }])),
  }
}

describe('parseVersion', () => {
  it('splits a release version into a numeric core and prerelease identifiers', () => {
    expect(parseVersion('0.3.0-rc.4')).toEqual({ core: [0, 3, 0], pre: ['rc', 4] })
    expect(parseVersion('1.2.3')).toEqual({ core: [1, 2, 3], pre: [] })
  })

  it('ignores build metadata', () => {
    expect(parseVersion('1.2.3+build.5')).toEqual({ core: [1, 2, 3], pre: [] })
  })

  it('rejects anything that is not a semantic version', () => {
    expect(parseVersion('a'.repeat(40))).toBeUndefined()
    expect(parseVersion('0.3')).toBeUndefined()
  })
})

describe('compareVersions', () => {
  it('orders prereleases by their numeric tail', () => {
    expect(compareVersions('0.3.0-rc.2', '0.3.0-rc.4')).toBeLessThan(0)
    expect(compareVersions('0.3.0-rc.4', '0.3.0-rc.2')).toBeGreaterThan(0)
    expect(compareVersions('0.3.0-rc.4', '0.3.0-rc.4')).toBe(0)
  })

  it('ranks a release above its prereleases', () => {
    expect(compareVersions('0.3.0', '0.3.0-rc.4')).toBeGreaterThan(0)
  })

  it('compares numeric cores numerically, not lexically', () => {
    expect(compareVersions('0.3.10', '0.3.9')).toBeGreaterThan(0)
  })

  it('ranks a numeric identifier below an alphanumeric one', () => {
    expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBeLessThan(0)
  })

  it('rejects an unparseable version', () => {
    expect(() => compareVersions('main', '0.3.0')).toThrow(/invalid version/)
  })
})

describe('newestRelease', () => {
  it('skips prereleases while the running payload is stable', () => {
    expect(newestRelease(['0.3.0', '0.3.1-rc.1'], '0.3.0')).toBe('0.3.0')
  })

  it('considers prereleases while the running payload is one', () => {
    expect(newestRelease(['0.3.0-rc.2', '0.3.0-rc.4'], '0.3.0-rc.2')).toBe('0.3.0-rc.4')
  })

  it('returns undefined when nothing published is usable', () => {
    expect(newestRelease(['bogus'], '0.3.0')).toBeUndefined()
  })
})

describe('packageDocumentUrl', () => {
  it('encodes the scope and keeps a registry path prefix', () => {
    expect(packageDocumentUrl('https://mirror.example/npm/', '@deepseek-ai/dsh'))
      .toBe('https://mirror.example/npm/%40deepseek-ai%2Fdsh')
  })
})

describe('checkRegistryRelease', () => {
  it('offers a newer published version', async () => {
    const result = await checkRegistryRelease({
      registryUrl: REGISTRY,
      currentVersion: '0.3.0-rc.2',
      fetchImpl: documentFetch(published('0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4')),
    })
    expect(result.latestVersion).toBe('0.3.0-rc.4')
    expect(result.relation).toBe('ahead')
    expect(result.available).toBe(true)
  })

  it('reports the running version as current when the registry matches it', async () => {
    const result = await checkRegistryRelease({
      registryUrl: REGISTRY,
      currentVersion: '0.3.0-rc.4',
      fetchImpl: documentFetch(published('0.3.0-rc.4')),
    })
    expect(result.relation).toBe('identical')
    expect(result.available).toBe(false)
  })

  it('refuses a registry that only publishes older versions', async () => {
    const result = await checkRegistryRelease({
      registryUrl: REGISTRY,
      currentVersion: '0.3.0-rc.4',
      fetchImpl: documentFetch(published('0.3.0-rc.2')),
    })
    expect(result.latestVersion).toBe('0.3.0-rc.2')
    expect(result.relation).toBe('behind')
    expect(result.available).toBe(false)
  })

  it('never claims an update for a payload without a comparable version', async () => {
    const result = await checkRegistryRelease({
      registryUrl: REGISTRY,
      currentVersion: 'local-build',
      fetchImpl: documentFetch(published('0.3.0-rc.4')),
    })
    expect(result.latestVersion).toBe('0.3.0-rc.4')
    expect(result.relation).toBe('unknown')
    expect(result.available).toBe(false)
  })

  it('throws when the registry answers with an error status', async () => {
    await expect(checkRegistryRelease({
      registryUrl: REGISTRY,
      currentVersion: '0.3.0-rc.2',
      fetchImpl: documentFetch({}, 404),
    })).rejects.toThrow(/HTTP 404/)
  })
})
