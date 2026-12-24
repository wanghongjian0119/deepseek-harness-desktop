/**
 * Release check against the npm registry.
 *
 * The desktop shell ships a payload that is itself an installed `@deepseek-ai/dsh`
 * closure, so an update is a newer published version — not a newer commit. The
 * check reads the package document from the selected mirror and compares the
 * running payload's `sourceRef` with the newest version the registry publishes,
 * using semantic-version ordering. Prereleases participate only while the
 * running payload is itself a prerelease, so a `0.3.0-rc` install is never
 * silently moved onto a stable line or the other way round.
 * @module @deepseek-ai/dsh-desktop-linux/npm-release
 */

/** The published package a payload is built from. */
export const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'

/** How the registry's newest version relates to the running payload. */
export type ReleaseRelation = 'ahead' | 'identical' | 'behind' | 'unknown'

/** Options for {@link checkRegistryRelease}. */
export interface CheckRegistryReleaseOptions {
  /** Registry base URL; a trailing slash is tolerated. */
  registryUrl: string
  /** `payload.sourceRef` of the running payload; `undefined` disables the check. */
  currentVersion?: string
  /** Test hook for the HTTP fetch. */
  fetchImpl?: typeof fetch
  /** Abort this many milliseconds after the request starts. */
  timeoutMs?: number
}

/** The result of one registry release check. */
export interface RegistryReleaseResult {
  /** Registry the answer came from. */
  registryUrl: string
  currentVersion: string | undefined
  latestVersion: string | undefined
  /** True only when the registry publishes a strictly newer version. */
  available: boolean
  relation: ReleaseRelation
}

/** A version split into its numeric core and prerelease identifiers. */
export interface ParsedVersion {
  core: readonly [number, number, number]
  pre: readonly (string | number)[]
}

/** Default request budget; a stalled mirror must not hold the check open. */
const REQUEST_TIMEOUT_MS = 15_000

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const NUMERIC_SEGMENT = /^\d+$/

/**
 * Split a semantic version into comparable parts.
 * @param version - candidate version string.
 * @returns the parsed version, or undefined when it is not semver.
 */
export function parseVersion(version: string): ParsedVersion | undefined {
  const match = VERSION_PATTERN.exec(version.trim())
  if (match === null) return undefined
  const pre = match[4] === undefined
    ? []
    : match[4].split('.').map(segment => (NUMERIC_SEGMENT.test(segment) ? Number(segment) : segment))
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre }
}

/**
 * Order two prerelease identifier lists per semver precedence.
 * @param left - identifiers of the first version.
 * @param right - identifiers of the second version.
 * @returns negative when `left` precedes `right`, positive when it follows.
 */
function comparePrerelease(left: readonly (string | number)[], right: readonly (string | number)[]): number {
  if (left.length === 0 && right.length === 0) return 0
  // A version without prerelease identifiers ranks above one that has them.
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = typeof a === 'number'
    const bNumeric = typeof b === 'number'
    if (aNumeric && bNumeric) return a < b ? -1 : 1
    // Numeric identifiers always rank below alphanumeric ones.
    if (aNumeric) return -1
    if (bNumeric) return 1
    return a < b ? -1 : 1
  }
  return 0
}

/**
 * Compare two semantic versions.
 * @param left - first version.
 * @param right - second version.
 * @returns negative when `left` is older, positive when newer, 0 when equal.
 * @throws when either string is not a semantic version.
 */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined) throw new Error(`invalid version ${JSON.stringify(left)}`)
  if (b === undefined) throw new Error(`invalid version ${JSON.stringify(right)}`)
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] as number) - (b.core[index] as number)
    if (difference !== 0) return difference
  }
  return comparePrerelease(a.pre, b.pre)
}

/**
 * Pick the newest version worth installing from a set of published versions.
 *
 * Prerelease candidates are eligible while the running version is itself a
 * prerelease; a payload on a stable line never jumps onto one. A payload whose
 * version cannot be parsed (a local build, an older ref) still gets a newest
 * release named for display, and is shown stable releases in preference to
 * prereleases.
 * @param versions - published versions, in no particular order.
 * @param currentVersion - the running payload's version, when recorded.
 * @returns the newest eligible version, or undefined when there is none.
 */
export function newestRelease(versions: readonly string[], currentVersion: string | undefined): string | undefined {
  const current = currentVersion === undefined ? undefined : parseVersion(currentVersion)
  const prereleasesAllowed = current !== undefined && current.pre.length > 0
  const parsed = versions.flatMap(version => {
    const split = parseVersion(version)
    return split === undefined ? [] : [{ version, split }]
  })
  const stable = parsed.filter(entry => entry.split.pre.length === 0)
  // An unparseable running version only decides what to *name*, never what to
  // install: the caller reports `unknown` for it, so preferring prereleases
  // here is display-only.
  const pool = prereleasesAllowed
    ? parsed
    : current !== undefined
      ? stable
      : (stable.length > 0 ? stable : parsed)
  let newest: string | undefined
  for (const entry of pool) {
    if (newest === undefined || compareVersions(entry.version, newest) > 0) newest = entry.version
  }
  return newest
}

/**
 * Build the package-document URL for a registry and package name.
 * @param registryUrl - registry base URL, with or without a trailing slash.
 * @param name - package name.
 * @returns the absolute URL of the package document.
 */
export function packageDocumentUrl(registryUrl: string, name: string): string {
  return `${registryUrl.replace(/\/+$/, '')}/${encodeURIComponent(name)}`
}

/**
 * Read every version the registry publishes for the payload package.
 * @param options - registry URL, running version, and HTTP hooks.
 * @returns the release relation and the versions involved.
 * @throws when the registry does not answer or answers with a non-2xx status.
 */
export async function checkRegistryRelease(options: CheckRegistryReleaseOptions): Promise<RegistryReleaseResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const url = packageDocumentUrl(options.registryUrl, DSH_PACKAGE_NAME)
  const signal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
  const response = await fetchImpl(url, { signal, headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error(`release check failed for ${DSH_PACKAGE_NAME} on ${options.registryUrl} (HTTP ${response.status})`)
  const document = (await response.json()) as { 'dist-tags'?: Record<string, string>, versions?: Record<string, unknown> }
  const published = [
    ...Object.values(document['dist-tags'] ?? {}),
    ...Object.keys(document.versions ?? {}),
  ]
  const current = options.currentVersion
  const latestVersion = newestRelease(published, current)
  if (latestVersion === undefined) {
    return { registryUrl: options.registryUrl, currentVersion: current, latestVersion: undefined, available: false, relation: 'unknown' }
  }
  if (current === undefined || parseVersion(current) === undefined) {
    // The payload records no comparable version: name the newest release, but
    // never claim an update the shell cannot prove newer.
    return { registryUrl: options.registryUrl, currentVersion: current, latestVersion, available: false, relation: 'unknown' }
  }
  const order = compareVersions(latestVersion, current)
  const relation: ReleaseRelation = order > 0 ? 'ahead' : order === 0 ? 'identical' : 'behind'
  return { registryUrl: options.registryUrl, currentVersion: current, latestVersion, available: relation === 'ahead', relation }
}
