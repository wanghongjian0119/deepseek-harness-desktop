/**
 * Assemble one self-contained backend payload from a repository checkout.
 *
 * A payload carries the bundled Node runtime, the hoisted production
 * dependency closure from `desktop-linux/deploy-root` (which includes the dsh
 * CLI itself, so its lib/ and shipped agent-presets travel inside
 * `runtime/node_modules/@deepseek-ai/dsh`), and the built frontend dist
 * (shipped inside the deployed `dsh-web-frontend`). It ends with a keyless
 * boot smoke that runs the staged CLI over a scratch `$DSH_HOME` and asserts
 * the served index carries the `__DSH_BOOT__` boot manifest — the same
 * readiness signal the desktop window waits for. The smoke is the update
 * gate: a payload that cannot boot is never activated.
 *
 * The closure lives under `runtime/node_modules` rather than the payload
 * root: electron-builder's extraResources copy hard-excludes a source root's
 * own `node_modules` directory, while nested ones pass through.
 *
 * The closure is flat — one physical copy per package. `pnpm deploy --legacy`
 * still writes package-local `node_modules` trees, and
 * {@link flattenDeployedClosure} drops the ones repeating a closure entry; see
 * there for why a duplicate copy breaks the running backend.
 *
 * Two consumers share this module: the build-time script
 * (`scripts/assemble-payload.ts`, system pnpm via `pnpm dlx`, Node runtime
 * downloaded from nodejs.org or `DSH_DESKTOP_NODE_MIRROR`) and the in-app
 * source updater (bootstrapped
 * pnpm running on the bundled Node, reusing the running payload's Node
 * executable).
 *
 * Deployment flags mirror `scripts/build-exe-for-python-sdk.ts`: the legacy
 * hoisted linker is required because the profile module fallback
 * (`healProfilesModuleFallback`) resolves bare plugin rows through the flat
 * installation `node_modules`, and `--prod` drops workspace peers that are
 * also devDependencies — the deploy root lists every peer explicitly and
 * `verify-runtime-closure` enforces it.
 * @module @deepseek-ai/dsh-desktop-linux/payload-builder
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, cp, lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { launchServer, DEFAULT_READY_TIMEOUT_MS } from './server-launcher.ts'
import { indexCarriesBootManifest } from './boot-manifest.ts'
import { PAYLOAD_FORMAT } from './payload.ts'

/** The dependency-only manifest whose closure is the payload. */
const DEPLOY_ROOT_PACKAGE = 'dsh-desktop-web-runtime-pkg'
/** Pinned Node runtime for download-path builds; must satisfy the repo engines (>=24.9). */
const NODE_VERSION = 'v24.22.2'
/** Docs shipped by pnpm deploy that the payload does not need. */
const DEPLOY_ONLY_DOCS = ['README.md', 'README.zh.md', 'README.i18n.yaml']

/** Options for {@link assemblePayload}. */
export interface AssemblePayloadOptions {
  /** The repository root whose built artifacts become the payload. */
  sourceRoot: string
  /** The payload output directory (created, and cleared if it exists). */
  outDir: string
  /** Scratch directory for downloads, extraction, and the smoke home. */
  stageDir: string
  /**
   * The full pnpm invocation prefix as `[command, ...args]`: the build
   * script passes `['pnpm', 'dlx', 'pnpm@<version>']`, the updater passes
   * `[<bundled node>, <pnpm.cjs>]` (the bundled Node is not on PATH). The
   * closure deploy and the workspace restore run through it.
   */
  pnpmArgs: readonly string[]
  /**
   * Run-level pnpm flags for the commands that resolve packages — the closure
   * deploy and the workspace restore install — inserted after the invocation
   * prefix. Omitted by the build-time script, which runs on the developer's own
   * registry and store.
   *
   * The in-app updater passes `pnpmRegistryArgs(registryUrl, storeDir, cacheDir)` here.
   * Without them the deploy resolves against the store pnpm derives from
   * `PNPM_HOME` — under the update scratch directory, wiped and therefore empty
   * on every run — and re-fetches the whole graph from the registry.
   */
  pnpmFlags?: readonly string[]
  /** Upstream ref recorded in the manifest; the update check compares it. */
  sourceRef?: string
  /**
   * Copy this existing Node executable into the payload instead of
   * downloading one — the in-app updater reuses the running payload's Node.
   */
  nodeBinarySource?: string
  /**
   * Subprocess environment for pnpm and the rest of the assemble steps.
   * The in-app updater passes a closed env with an isolated pnpm store;
   * omitted, the process environment plus `CI=true` (the build-time path).
   */
  env?: NodeJS.ProcessEnv
  /** Log sink; defaults to `console.log`. */
  onLog?: (message: string) => void
}

interface NodeDistTarget {
  fileName: string
  nodeBinary: string
}

/** Resolve the Node dist target for the current platform, or fail loud. */
function nodeDistTarget(): NodeDistTarget {
  if (process.platform === 'linux' && process.arch === 'x64') {
    return { fileName: `node-${NODE_VERSION}-linux-x64.tar.xz`, nodeBinary: 'node/bin/node' }
  }
  if (process.platform === 'linux' && process.arch === 'arm64') {
    return { fileName: `node-${NODE_VERSION}-linux-arm64.tar.xz`, nodeBinary: 'node/bin/node' }
  }
  if (process.platform === 'darwin' && process.arch === 'x64') {
    return { fileName: `node-${NODE_VERSION}-darwin-x64.tar.gz`, nodeBinary: 'node/bin/node' }
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return { fileName: `node-${NODE_VERSION}-darwin-arm64.tar.gz`, nodeBinary: 'node/bin/node' }
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    return { fileName: `node-${NODE_VERSION}-win-x64.zip`, nodeBinary: 'node/node.exe' }
  }
  throw new Error(`assemble-payload: unsupported target ${process.platform}-${process.arch}`)
}

/** Module-level log sink, set per {@link assemblePayload} call. */
let log: (message: string) => void = console.log
/** Subprocess env, set per {@link assemblePayload} call. */
let childEnv: NodeJS.ProcessEnv = { ...process.env, CI: 'true' }

/**
 * Subprocess output lines carried in a failure message; see {@link run}.
 * Tools report the cause of a failure on their last lines, so the tail is what
 * makes a message self-explaining.
 */
const FAILURE_OUTPUT_TAIL_LINES = 20

/** Run one subprocess, forwarding its output lines; failures include the command and its last output lines. */
async function run(label: string, command: string, args: string[], cwd: string): Promise<void> {
  const printable = [command, ...args].map(part => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ')
  log(`${label}: ${printable}`)
  const tail: string[] = []
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    const forward = (chunk: Buffer): void => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line !== '') {
          log(line)
          tail.push(line)
          if (tail.length > FAILURE_OUTPUT_TAIL_LINES) tail.shift()
        }
      }
    }
    child.stdout.on('data', forward)
    child.stderr.on('data', forward)
    child.once('error', (error) => { reject(new Error(`assemble-payload: ${label} failed to spawn: ${error.message} (${printable})`)) })
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise()
        return
      }
      const status = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`
      const detail = tail.length === 0 ? '' : `\n${tail.join('\n')}`
      reject(new Error(`assemble-payload: ${label} failed (${status}): ${printable}${detail}`))
    })
  })
}

/** Verify the built artifacts the payload needs exist. */
function verifyBuiltArtifacts(sourceRoot: string): void {
  const cliEntry = join(sourceRoot, 'apps/cli/lib/bin.js')
  const distIndex = join(sourceRoot, 'apps/web/dist/index.html')
  if (!existsSync(cliEntry) || !existsSync(distIndex)) {
    throw new Error(
      'assemble-payload: built artifacts missing; run `pnpm run build` in the source checkout first '
      + `(checked ${cliEntry} and ${distIndex})`,
    )
  }
}

/**
 * Copy one package directory into the payload without its `node_modules`.
 *
 * pnpm links workspace peers into each package's own `node_modules`, including
 * the pair `@deepseek-ai/cordis` / `@deepseek-ai/cordis-plugin-include`, which
 * link to each other. A dereferencing copy that enters either tree recurses
 * until the kernel reports ELOOP, so every `node_modules` directory below the
 * package root is omitted: the deploy root supplies each peer once, as the flat
 * closure the payload ships.
 * @param source - package directory, or a link to one, inside the checkout.
 * @param destination - payload path the package is copied to.
 */
async function copyPackageTree(source: string, destination: string): Promise<void> {
  const resolved = await realpath(source)
  await cp(resolved, destination, {
    recursive: true,
    dereference: true,
    filter: path => {
      const inside = relative(resolved, path)
      return inside === '' || !inside.split(sep).includes('node_modules')
    },
  })
}

/**
 * Restore direct packages that pnpm's legacy hoister places beside the deploy
 * source instead of in the target. The deploy root supplies every peer, so
 * package-local node_modules trees are omitted to preserve one flat closure.
 */
async function restoreLegacyHoists(sourceRoot: string, payload: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(payload, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  const sourceNodeModules = join(sourceRoot, 'desktop-linux/deploy-root/node_modules')
  const restored: string[] = []
  for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
    const destination = join(payload, 'node_modules', dependency)
    if (existsSync(destination)) continue
    const source = join(sourceNodeModules, dependency)
    if (!existsSync(source)) {
      throw new Error(`assemble-payload: deployed dependency ${dependency} is absent from both ${destination} and ${source}`)
    }
    await mkdir(dirname(destination), { recursive: true })
    await copyPackageTree(source, destination)
    restored.push(dependency)
  }
  const stillMissing = Object.keys(manifest.dependencies ?? {})
    .filter(dependency => !existsSync(join(payload, 'node_modules', dependency)))
  if (stillMissing.length > 0) {
    throw new Error(`assemble-payload: staged dependencies remain missing: ${stillMissing.join(', ')}`)
  }
  if (restored.length > 0) log(`assemble-payload: restored legacy deploy hoists: ${restored.join(', ')}`)
}

/**
 * Whether a staged package link points at a directory that contains the payload.
 *
 * Materializing such a link means copying a directory into its own subtree,
 * which fails with EINVAL. It only arises for a build whose payload lands inside
 * the checkout it was built from.
 * @param payloadDir - absolute payload directory the links are materialized under.
 * @param sourceDir - absolute link target, after resolution.
 * @returns true when the link must be dropped rather than copied.
 */
export function stagedLinkContainsPayload(payloadDir: string, sourceDir: string): boolean {
  return payloadDir === sourceDir || payloadDir.startsWith(sourceDir + sep)
}

/**
 * Package name a staged link installs, when the link is one of the entries pnpm
 * hoists directly beside the closure.
 * @param nodeModules - absolute `node_modules` directory holding the link.
 * @param link - absolute path of the link itself.
 * @returns the package name, or undefined for links nested below a package.
 */
export function stagedLinkPackageName(nodeModules: string, link: string): string | undefined {
  const segments = link.slice(nodeModules.length + 1).split(sep)
  if (segments.length === 1) return segments[0]
  if (segments.length === 2 && segments[0]?.startsWith('@') === true) return `${segments[0]}/${segments[1]}`
  return undefined
}

/** Replace deploy-time package links with real copies and drop the links that are not part of the closure. */
async function materializeStagedLinks(payload: string): Promise<void> {
  const nodeModules = join(payload, 'node_modules')
  const manifest = JSON.parse(readFileSync(join(payload, 'package.json'), 'utf8')) as {
    name?: string
    dependencies?: Record<string, string>
  }
  // The hoisted store links every workspace project, and the legacy deploy
  // carries those links over even when the closure never names them: the
  // desktop shell and the Python runtime deploy root are both leaks of that
  // kind. Only the declared closure belongs in the payload.
  const closure = new Set([manifest.name, ...Object.keys(manifest.dependencies ?? {})])
  let remaining = await findSymlink(nodeModules)
  while (remaining !== undefined) {
    const segments = remaining.slice(nodeModules.length + 1).split(sep)
    const binIndex = segments.lastIndexOf('.bin')
    if (binIndex >= 0) {
      await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
      remaining = await findSymlink(nodeModules)
      continue
    }
    const destination = remaining
    const name = stagedLinkPackageName(nodeModules, destination)
    if (name !== undefined && !closure.has(name)) {
      await rm(destination, { recursive: true, force: true })
      log(`assemble-payload: dropped staged link outside the runtime closure: ${name}`)
      remaining = await findSymlink(nodeModules)
      continue
    }
    const source = await realpath(destination)
    if (stagedLinkContainsPayload(payload, source)) {
      await rm(destination, { recursive: true, force: true })
      log(`assemble-payload: dropped staged link into the payload's own source tree: ${destination}`)
      remaining = await findSymlink(nodeModules)
      continue
    }
    await rm(destination, { recursive: true, force: true })
    await copyPackageTree(source, destination)
    remaining = await findSymlink(nodeModules)
  }
}

/** Return the first symbolic link below a directory, if one exists. */
async function findSymlink(directory: string): Promise<string | undefined> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) return path
    if (metadata.isDirectory()) {
      const nested = await findSymlink(path)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** One package directory directly inside a `node_modules` directory. */
interface InstalledPackage {
  /** Name as the importer writes it, scope included. */
  readonly name: string
  /** Absolute path to the package directory. */
  readonly directory: string
}

/** List the packages directly inside one `node_modules` directory, expanding scoped names. */
async function listInstalledPackages(nodeModules: string): Promise<InstalledPackage[]> {
  const installed: InstalledPackage[] = []
  for (const entry of await readdir(nodeModules, { withFileTypes: true })) {
    // `.bin` holds command shims, not packages, and every other dot entry is metadata.
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue
    const path = join(nodeModules, entry.name)
    if (!entry.name.startsWith('@')) {
      installed.push({ name: entry.name, directory: path })
      continue
    }
    for (const scoped of await readdir(path, { withFileTypes: true })) {
      if (scoped.name.startsWith('.') || !scoped.isDirectory()) continue
      installed.push({ name: `${entry.name}/${scoped.name}`, directory: join(path, scoped.name) })
    }
  }
  return installed
}

/**
 * Read one package's declared version.
 * @param directory - the package directory holding the manifest.
 * @returns the declared version, or undefined when the directory has no readable manifest.
 */
function readPackageVersion(directory: string): string | undefined {
  let manifest: { version?: unknown }
  try {
    manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { version?: unknown }
  } catch {
    // Without a version the copy cannot be proven redundant, so the caller keeps it.
    return undefined
  }
  return typeof manifest.version === 'string' ? manifest.version : undefined
}

/**
 * Select the package-local copies that repeat a flat closure entry.
 * @param entries - nested entries as `[name, version]`; an undefined version means no readable manifest.
 * @param closureVersions - version the closure root holds under each name.
 * @returns names whose nested copy is interchangeable with the closure root's, in the given order.
 */
export function redundantClosureCopies(
  entries: readonly (readonly [string, string | undefined])[],
  closureVersions: ReadonlyMap<string, string>,
): string[] {
  return entries
    .filter(([name, version]) => version !== undefined && closureVersions.get(name) === version)
    .map(([name]) => name)
}

/**
 * Every `node_modules` directory below the closure root, outermost first.
 *
 * The walk covers any depth, not just a package's own `node_modules`: a package
 * that ships one further down (the desktop shell's `deploy-root` does) holds the
 * same duplicates and would otherwise slip past. The outermost-first order lets
 * a caller remove a whole tree and skip the entries it took with it.
 */
async function nestedNodeModules(payload: string): Promise<string[]> {
  const root = join(payload, 'node_modules')
  const found: string[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(directory, entry.name)
      if (entry.name === 'node_modules' && path !== root) found.push(path)
      await visit(path)
    }
  }
  await visit(root)
  return found
}

/**
 * Drop the package-local `node_modules` trees the legacy deploy re-creates.
 *
 * `pnpm deploy --legacy --config.node-linker=hoisted` flattens the closure into
 * `runtime/node_modules`, but still writes a `node_modules` directory inside
 * some deployed packages. A nested copy of a package the closure root already
 * holds gives Node two module instances, so a `unique symbol` one instance
 * registered reads back `undefined` from the other: `dsh-tools`' scheduler key
 * failed exactly that way and every tool call threw "Cannot read properties of
 * undefined (reading 'prepare')".
 *
 * A nested copy is dropped only when the closure root holds the same name at the
 * same version. A genuine version conflict stays, because dropping it would
 * change which copy that package's importers resolve.
 * @param payload - the payload's `runtime` directory, whose `node_modules` holds the closure.
 */
export async function flattenDeployedClosure(payload: string): Promise<void> {
  const closureVersions = new Map<string, string>()
  for (const installed of await listInstalledPackages(join(payload, 'node_modules'))) {
    const version = readPackageVersion(installed.directory)
    if (version !== undefined) closureVersions.set(installed.name, version)
  }
  const redundantIn = async (nested: string): Promise<{ installed: InstalledPackage[]; redundant: Set<string>; unreadable: number }> => {
    const installed = await listInstalledPackages(nested)
    const entries = installed.map(entry => [entry.name, readPackageVersion(entry.directory)] as const)
    return {
      installed,
      unreadable: entries.filter(([, version]) => version === undefined).length,
      redundant: new Set(redundantClosureCopies(entries, closureVersions)),
    }
  }
  // Plan before removing: dropping a whole tree takes its descendants with it, so
  // a count taken during the removal walk would under-report what actually went.
  const plan: { nested: string; total: number; drop: InstalledPackage[] }[] = []
  let dropped = 0
  let unreadable = 0
  for (const nested of await nestedNodeModules(payload)) {
    const measured = await redundantIn(nested)
    const { installed, redundant } = measured
    unreadable += measured.unreadable
    // A tree of only real entries stays; an emptied one enters the plan so it goes too.
    if (redundant.size === 0 && installed.length > 0) continue
    plan.push({ nested, total: installed.length, drop: installed.filter(entry => redundant.has(entry.name)) })
    dropped += redundant.size
  }
  for (const { nested, total, drop } of plan) {
    // An ancestor's removal already took this tree.
    if (!existsSync(nested)) continue
    if (drop.length === total) await rm(nested, { recursive: true, force: true })
    else for (const entry of drop) await rm(entry.directory, { recursive: true, force: true })
  }
  if (dropped > 0) log(`assemble-payload: dropped ${dropped} package-local dependencies that repeated the flat closure`)
  if (unreadable > 0) log(`assemble-payload: kept ${unreadable} package-local directories with no readable manifest, so their version could not be compared`)
  // Re-walk rather than trust the count: the boot smoke boots a payload whose
  // closure still holds duplicate copies, so a regression here ships silently.
  const survivors: string[] = []
  for (const nested of await nestedNodeModules(payload)) {
    for (const entry of (await redundantIn(nested)).installed) {
      const version = readPackageVersion(entry.directory)
      if (version !== undefined && closureVersions.get(entry.name) === version) survivors.push(entry.directory)
    }
  }
  if (survivors.length > 0) {
    throw new Error(`assemble-payload: duplicate package copies survive the flatten pass: ${survivors.join(', ')}`)
  }
}

/**
 * Base URL holding the pinned Node distribution and its `SHASUMS256.txt`.
 *
 * `DSH_DESKTOP_NODE_MIRROR` names a mirror root that lays out releases the same
 * way (`<root>/<version>/`), for networks that cannot reach nodejs.org. The
 * mirror serves the upstream SHASUMS256.txt, so the checksum below still
 * verifies the archive against the publisher's manifest.
 * @returns The origin-and-path prefix an artifact URL is built from.
 */
function nodeDistBaseUrl(): string {
  const mirror = process.env.DSH_DESKTOP_NODE_MIRROR?.trim()
  return mirror === undefined || mirror === ''
    ? `https://nodejs.org/dist/${NODE_VERSION}`
    : `${mirror.replace(/\/+$/, '')}/${NODE_VERSION}`
}

/** Download the pinned Node runtime archive and verify its SHA256. */
async function downloadNodeRuntime(target: NodeDistTarget, destinationDir: string): Promise<string> {
  const baseUrl = nodeDistBaseUrl()
  const checksums = await fetch(`${baseUrl}/SHASUMS256.txt`).then(async (response) => {
    if (!response.ok) throw new Error(`assemble-payload: failed to fetch SHASUMS256.txt (HTTP ${response.status})`)
    return await response.text()
  })
  const expected = checksums.split('\n')
    .map(line => line.trim())
    .find(line => line.endsWith(`  ${target.fileName}`) || line.endsWith(` *${target.fileName}`))
    ?.split(/\s+/)[0]
  if (expected === undefined) {
    throw new Error(`assemble-payload: ${target.fileName} missing from ${baseUrl}/SHASUMS256.txt`)
  }
  const archivePath = join(destinationDir, target.fileName)
  const response = await fetch(`${baseUrl}/${target.fileName}`)
  if (!response.ok) throw new Error(`assemble-payload: failed to download Node runtime (HTTP ${response.status})`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw new Error(`assemble-payload: Node runtime checksum mismatch for ${target.fileName} (expected ${expected}, got ${actual})`)
  }
  await writeFile(archivePath, bytes)
  return archivePath
}

/** Extract just the Node executable from a dist archive into the payload's node/ directory. */
async function extractNodeRuntime(archivePath: string, nodeDir: string): Promise<void> {
  await mkdir(nodeDir, { recursive: true })
  const extractDir = join(dirname(archivePath), 'extract')
  await rm(extractDir, { recursive: true, force: true })
  await mkdir(extractDir, { recursive: true })
  // tar handles .tar.xz/.tar.gz everywhere and zip on Windows 10 1803+ (bsdtar).
  await run('extract node runtime', 'tar', ['-xf', archivePath, '-C', extractDir], dirname(archivePath))
  const entries = await readdir(extractDir)
  const inner = entries.length === 1 ? join(extractDir, entries[0] as string) : extractDir
  // The official binaries are self-contained (full ICU is compiled in); npm and
  // share/ docs are not needed by the backend. The Node-API headers are needed
  // though — see below.
  const executable = process.platform === 'win32' ? join(inner, 'node.exe') : join(inner, 'bin', 'node')
  if (!existsSync(executable)) {
    throw new Error(`assemble-payload: no node executable found at ${executable} in ${archivePath}`)
  }
  const target = process.platform === 'win32' ? join(nodeDir, 'node.exe') : join(nodeDir, 'bin', 'node')
  await mkdir(dirname(target), { recursive: true })
  await cp(executable, target)
  // The upstream build compiles Node-API addons (`native/system` builds `flock`)
  // and resolves their headers from `dirname(process.execPath)/../include/node`,
  // i.e. this very directory. Shipping only the binary makes every source update
  // fail with "Node-API headers missing"; keep the headers beside it.
  const headers = join(inner, 'include', 'node')
  if (existsSync(headers)) {
    await cp(headers, join(nodeDir, 'include', 'node'), { recursive: true })
  }
  await rm(extractDir, { recursive: true, force: true })
}

/**
 * Fetch the backend index, honoring the boot token handshake used by newer
 * dsh versions: the readiness URL carries `?token=<t>` and the server swaps
 * it for an HttpOnly cookie (303 + Set-Cookie) before serving the GUI. A bare
 * `fetch(url + '/')` follows the 303 but drops the token, so the index 401s;
 * this performs the exchange and replays the cookie. Older backends serve the
 * index directly with no handshake.
 * @param url - the readiness URL (may carry a `?token=` query).
 * @returns the final index status and body.
 */
async function fetchBootIndex(url: string): Promise<{ status: number; html: string }> {
  const handshake = await fetch(url, { redirect: 'manual' })
  const setCookie = handshake.headers.get('set-cookie')
  if (setCookie === null) {
    // No token→cookie exchange (older backend): the handshake is the index.
    return { status: handshake.status, html: await handshake.text() }
  }
  const cookie = setCookie.split(';')[0] as string
  const response = await fetch(`${new URL(url).origin}/`, { headers: { cookie } })
  return { status: response.status, html: await response.text() }
}

/** Boot the staged CLI over a scratch home and assert the GUI serves. */
async function runSmoke(payload: string, smokeHome: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(payload, 'payload.json'), 'utf8')) as { cliEntry: string; nodeBinary: string }
  log('assemble-payload: smoke-booting the staged backend over a scratch DSH_HOME')
  const server = launchServer({
    nodeBinary: join(payload, manifest.nodeBinary),
    cliEntry: join(payload, manifest.cliEntry),
    env: { DSH_HOME: smokeHome },
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    onLine: (line) => { log(`  [smoke dsh web] ${line}`) },
  })
  try {
    const url = await server.url
    const { status, html } = await fetchBootIndex(url)
    if (status !== 200) throw new Error(`assemble-payload: smoke index returned HTTP ${status}`)
    if (!indexCarriesBootManifest(html)) {
      throw new Error('assemble-payload: smoke index does not carry the __DSH_BOOT__ boot manifest; the GUI cannot boot')
    }
    log(`assemble-payload: smoke passed — ${url} serves the boot manifest`)
  } finally {
    await server.stop()
  }
}

/** Recursively compute a directory's total size in bytes. */
export async function dirSize(directory: string): Promise<number> {
  let total = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) total += await dirSize(path)
    else total += (await stat(path)).size
  }
  return total
}

/** Sidebar bundle that owns the in-app brand row. */
const SIDEBAR_CLIENT_PATH = [
  'runtime', 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar', 'lib', 'client.js',
] as const

/** Locale bundle owning the `brand.localBuild` string the brand row renders. */
const LOCALE_CLIENT_PATH = [
  'runtime', 'node_modules', '@deepseek-ai', 'dsh-client-locale', 'lib', 'client.js',
] as const

/** Brand name the payload ships in place of upstream's "DSH Local Build". */
const BRAND_NAME = 'DeepSeek Harness'

/** Version-chip paint: the DeepSeek brand blue behind white type. */
const BRAND_CHIP_STYLE = [
  [/(^|;)color:var\(--dsw-alias-label-primary-inverted\)/, '$1color:#fff'],
  [/(^|;)background:var\(--dsw-alias-label-primary\)/, '$1background:var(--dsw-static-deepseek-450)'],
] as const

/**
 * Version-chip declarations per upstream variant. A source build renders the
 * 6px/10px `buildVersion` chip under the brand name; a release build renders
 * the 8px/16px `buildRevision` one beside it. Both grow to 10px of type, but
 * only the source chip's box has to grow with it — the release chip's 16px box
 * already fits 10px, and shrinking it would be a regression.
 */
const BRAND_CHIP_GROWTH: readonly (readonly [string, readonly (readonly [RegExp, string])[]])[] = [
  ['buildVersion', [
    [/(^|;)font-size:[\d.]+px/, '$1font-size:10px'],
    [/(^|;)line-height:[\d.]+px/, '$1line-height:14px'],
    [/(^|;)height:[\d.]+px/, '$1height:14px'],
    [/(^|;)border-radius:[\d.]+px/, '$1border-radius:3px'],
    [/(^|;)padding:0 [\d.]+px/, '$1padding:0 4px'],
  ]],
  ['buildRevision', [[/(^|;)font-size:[\d.]+px/, '$1font-size:10px']]],
]

/** Class only the stacked source-build layout carries; a release build has none. */
const BRAND_STACK_ROW = 'localBuildBrand'

/**
 * Boxes holding the stacked row: the row itself plus the two wrappers the
 * sidebar and the layout each draw around it.
 */
const BRAND_STACK_BOXES = ['localBuildBrand', 'brandIdentity', 'brandName'] as const

/**
 * Height the boxes must reach to hold the pinned row: 18px title + 1px gap +
 * 14px chip. `..._logoRow` clips with `overflow:hidden`, so a shorter box
 * truncates the brand.
 */
const BRAND_STACK_HEIGHT = '33px'

/** Root build record stating which public values the client artifacts embed. */
export const CLIENT_BUILD_RECORD_RELATIVE = ['.dsh-build', 'client-build-environment.json'] as const

/**
 * Read the client build profile from the root build's record.
 *
 * The record is the build's own statement of the values it embedded, so payload
 * assembly never infers the profile from artifact contents. A missing record
 * means the artifacts were not built by the root build, which is a misconfigured
 * run rather than a payload to patch around.
 * @param recordPath - absolute path of `.dsh-build/client-build-environment.json`.
 * @returns whether the client artifacts were built with the `official` profile.
 * @throws when the record is absent, naming the build command that writes it.
 */
export function readsOfficialClientBuild(recordPath: string): boolean {
  if (!existsSync(recordPath)) {
    throw new Error(
      `assemble-payload: ${recordPath} is missing; run \`pnpm run build:official\` before assembling the payload`,
    )
  }
  const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { environment?: Record<string, string> }
  return record.environment?.DSH_CLIENT_BUILD_PROFILE === 'official'
}

/**
 * Dress the sidebar brand row as "DeepSeek Harness" at release legibility.
 *
 * Two independent rewrites, each best-effort on its own:
 *
 * A. **Name.** Upstream compiles the row's label from the `brand.localBuild`
 * locale entry, which reads "DSH Local Build" — local builds are not what this
 * payload is, so both dictionaries are retitled to {@link BRAND_NAME}.
 *
 * B. **Type.** Upstream renders that row in two mutually exclusive ways. When
 * `localBuildVersion()` yields a value — always true for a payload compiled
 * from source — the name and the version chip are stacked in a fixed-height box
 * that is sized for a 6px chip. Only a release build, whose `localBuildVersion()`
 * compiles to `undefined`, gets the release treatment: the full-size
 * `..._fallbackBrandName` beside a chip whose box already fits a legible label.
 * The rewrite pins the stacked variant to that same standard — 17px title, a
 * 10px chip on brand colours, and a box tall enough for both — rather than
 * inheriting whatever the upstream revision happened to ship.
 *
 * Class names carry a per-build hash prefix (`cguSKG_`, `ViNb6q_`, …), so match
 * on the `_localBuildTitle`-style suffix rather than a literal prefix.
 *
 * Cosmetic and best-effort by design: if upstream restructures the markup the
 * patterns simply do not match, and the payload is left exactly as built.
 * Failing an update over a font size would be a poor trade.
 * @param payload - assembled payload root containing `runtime/`.
 */
export async function applyBrandTweaks(payload: string, officialClientBuild: boolean): Promise<void> {
  if (officialClientBuild) {
    // The official profile already ships what these rewrites approximate: the
    // `ui-brand-official` slots render the whale mark and the wordmark, and the
    // document title reads `DSH_CLIENT_TITLE`. Restyling on top of that would
    // force the release boxes to the stacked-layout height and distort the
    // 24px wordmark, so the bundles stay exactly as built.
    log('assemble-payload: official client profile owns the brand; leaving the sidebar and locale bundles as built')
    return
  }
  await retitleBrandName(payload)
  await resizeBrandRow(payload)
}

/**
 * Retitle the `brand.localBuild` locale entry in both dictionaries.
 * @param payload - assembled payload root containing `runtime/`.
 */
async function retitleBrandName(payload: string): Promise<void> {
  const target = join(payload, ...LOCALE_CLIENT_PATH)
  if (!existsSync(target)) {
    log('assemble-payload: locale bundle absent, skipping brand name patch')
    return
  }
  const source = readFileSync(target, 'utf8')
  // Both the zh and en dictionaries carry the key on its own line; the label is
  // the only thing to change, so the key and its quoting survive verbatim. The
  // built bundles quote labels with backticks, but a source-level bundle may use
  // either quote, so the pattern accepts all three.
  const retitled = source.replace(/("brand\.localBuild"\s*:\s*)(["'`])[^"'`]*\2/g, `$1$2${BRAND_NAME}$2`)
  if (retitled === source) {
    // An unchanged file means either the key moved or the dictionary already
    // ships this name. Both leave the payload as built, but only the first is a
    // sign to re-check the patch, so report the value actually found.
    const current = /"brand\.localBuild"\s*:\s*(["'`])([^"'`]*)\1/.exec(source)?.[2]
    log(current === BRAND_NAME
      ? `assemble-payload: brand name already reads ${BRAND_NAME}, nothing to retitle`
      : `assemble-payload: brand.localBuild value not rewritten (${current === undefined ? 'no entry found' : JSON.stringify(current)}); upstream copy moved, leaving the name alone`)
    return
  }
  await writeFile(target, retitled)
  log(`assemble-payload: brand name retitled to ${BRAND_NAME}`)
}

/**
 * Enlarge the brand row to release sizing and paint its version chip.
 * @param payload - assembled payload root containing `runtime/`.
 */
async function resizeBrandRow(payload: string): Promise<void> {
  const target = join(payload, ...SIDEBAR_CLIENT_PATH)
  if (!existsSync(target)) {
    log('assemble-payload: sidebar bundle absent, skipping brand sizing patch')
    return
  }
  // Rewrite the declarations in place rather than the whole rule: upstream
  // owns property order and may add more of them. Each pattern anchors on the
  // start of the declaration so `height:` cannot match inside `line-height:`.
  //
  // Global, because one class carries several rules: a windows-titlebar
  // variant precedes the base rule, and a non-global replace stops at the
  // variant, whose body holds none of the rewritten properties and therefore
  // reads as a miss — leaving the base rule, the one carrying the box height,
  // at upstream's size.
  const restyle = (css: string, suffix: string, changes: readonly (readonly [RegExp, string])[]): string =>
    css.replace(new RegExp(`([A-Za-z0-9]+_${suffix})\\{([^}]*)\\}`, 'g'), (rule, selector: string, body: string) => {
      let next = body
      for (const [pattern, replacement] of changes) next = next.replace(pattern, replacement)
      return next === body ? rule : `${selector}{${next}}`
    })
  const original = readFileSync(target, 'utf8')
  let css = original
  // 12px/13px upstream -> the 17px/18px the release path uses; the box below is
  // sized for this title, not for the one it replaces.
  css = restyle(css, 'localBuildTitle', [
    [/font-size:[\d.]+px/, 'font-size:17px'],
    [/line-height:[\d.]+px/, 'line-height:18px'],
  ])
  for (const [suffix, changes] of BRAND_CHIP_GROWTH) {
    css = restyle(css, suffix, [...changes, ...BRAND_CHIP_STYLE])
  }
  // Only the stacked layout outgrows its box. The release layout sets the same
  // 17px name beside a 16px chip in a 24px box, which already fits.
  const carriesStackRow = new RegExp(`[A-Za-z0-9]+_${BRAND_STACK_ROW}\\{`).test(css)
  if (carriesStackRow) {
    for (const suffix of BRAND_STACK_BOXES) {
      css = restyle(css, suffix, [[/(^|;)height:[\d.]+px/, `$1height:${BRAND_STACK_HEIGHT}`]])
    }
  }
  // Every rule either changed or did not. An unchanged file with the classes
  // still present means upstream now ships this styling itself (it does as of
  // 0.1.6-alpha.2); unchanged and class-less means the markup moved out from
  // under the patterns, which is the case worth re-checking.
  if (css === original) {
    log(carriesStackRow
      ? 'assemble-payload: sidebar brand row already at the target sizing, nothing to restyle'
      : 'assemble-payload: no localBuild* classes in the sidebar bundle; upstream markup changed, leaving it alone')
    return
  }
  await writeFile(target, css)
  log('assemble-payload: sidebar brand row enlarged to release sizing')
}

/**
 * pnpm argv for the closure deploy: the invocation prefix, the run-level flags
 * carrying registry and store configuration, the deploy flags, and the target
 * directory.
 *
 * A production deploy excludes devDependencies, so a patch declared for a
 * devDependency has nothing to apply to and pnpm 11 fails the deploy outright
 * with ERR_PNPM_UNUSED_PATCH. Upstream declares one for @electron/osx-sign,
 * which only electron-builder reaches. Allowing unused patches downgrades that
 * to a warning; a patch whose package is in the closure still applies.
 * @param pnpmArgs - the invocation prefix whose first element is the executable.
 * @param pnpmFlags - run-level flags; see {@link AssemblePayloadOptions.pnpmFlags}.
 * @param target - directory the hoisted closure is deployed into.
 * @returns argv for pnpm, executable excluded.
 */
export function closureDeployArgs(pnpmArgs: readonly string[], pnpmFlags: readonly string[], target: string): string[] {
  return [
    ...pnpmArgs.slice(1),
    ...pnpmFlags,
    '--filter', DEPLOY_ROOT_PACKAGE,
    'deploy', '--legacy', '--prod',
    '--config.node-linker=hoisted',
    '--config.auto-install-peers=false',
    '--config.link-workspace-packages=true',
    '--config.allowUnusedPatches=true',
    target,
  ]
}

/**
 * Assemble a payload from a built checkout into `outDir`. The last step is
 * the boot smoke: a payload that does not serve the GUI manifest fails the
 * whole build, so a caller can activate the output without re-verifying.
 * @param options - source checkout, output, pnpm invocation, and Node source.
 * @throws on any step failure; the output directory is left for inspection.
 */
export async function assemblePayload(options: AssemblePayloadOptions): Promise<void> {
  const { sourceRoot, outDir, stageDir, pnpmArgs, pnpmFlags = [], sourceRef, nodeBinarySource } = options
  log = options.onLog ?? console.log
  childEnv = options.env ?? { ...process.env, CI: 'true' }
  verifyBuiltArtifacts(sourceRoot)
  if (!existsSync(join(sourceRoot, 'desktop-linux/deploy-root/package.json'))) {
    throw new Error(
      'assemble-payload: the source checkout has no desktop-linux/deploy-root/package.json; '
      + 'call ensureDesktopDeployRoot(sourceRoot) before assemblePayload when building upstream without desktop-linux',
    )
  }
  await run('verify runtime closure', pnpmArgs[0] ?? 'pnpm', [
    ...pnpmArgs.slice(1),
    'exec', 'tsx', 'scripts/verify-runtime-closure.ts', '--manifest', 'desktop-linux/deploy-root/package.json',
  ], sourceRoot)
  await rm(outDir, { recursive: true, force: true })
  await rm(stageDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })
  await mkdir(stageDir, { recursive: true })

  const runtimeDir = join(outDir, 'runtime')
  await run('deploy closure', pnpmArgs[0] ?? 'pnpm', closureDeployArgs(pnpmArgs, pnpmFlags, runtimeDir), sourceRoot)
  // pnpm's legacy deploy re-resolves the workspace and prunes package-level
  // devDependency links from the source install; restore them so the checkout
  // stays healthy after a payload build. Not frozen: the deploy-root manifest
  // may have changed since the committed lockfile.
  await run('restore workspace install', pnpmArgs[0] ?? 'pnpm', [
    ...pnpmArgs.slice(1),
    ...pnpmFlags,
    'install', '--no-frozen-lockfile',
  ], sourceRoot)
  await restoreLegacyHoists(sourceRoot, runtimeDir)
  await materializeStagedLinks(runtimeDir)
  await flattenDeployedClosure(runtimeDir)
  for (const name of DEPLOY_ONLY_DOCS) await rm(join(runtimeDir, name), { force: true })
  // Before the smoke boot, so what gets verified is what ships.
  await applyBrandTweaks(outDir, readsOfficialClientBuild(join(sourceRoot, ...CLIENT_BUILD_RECORD_RELATIVE)))

  const target = nodeDistTarget()
  if (nodeBinarySource !== undefined) {
    const destination = join(outDir, target.nodeBinary)
    await mkdir(dirname(destination), { recursive: true })
    await cp(nodeBinarySource, destination)
    if (process.platform !== 'win32') await chmod(destination, 0o755)
    // Carry the Node-API headers along with the binary. The next source update
    // compiles native addons with this node and resolves their headers from
    // `dirname(execPath)/../include/node`, so a payload seeded from a source
    // tree only reuses its sibling `include/node`.
    const sourceHeaders = join(dirname(nodeBinarySource), '..', 'include', 'node')
    if (existsSync(sourceHeaders)) {
      await cp(sourceHeaders, join(outDir, 'node', 'include', 'node'), { recursive: true })
    }
  } else {
    const archivePath = await downloadNodeRuntime(target, stageDir)
    await extractNodeRuntime(archivePath, join(outDir, 'node'))
    const nodeBinaryPath = join(outDir, target.nodeBinary)
    if (process.platform !== 'win32') await chmod(nodeBinaryPath, 0o755)
  }

  const manifest: Record<string, string | number> = {
    format: PAYLOAD_FORMAT,
    cliEntry: 'runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
    nodeBinary: target.nodeBinary,
  }
  if (sourceRef !== undefined) manifest.sourceRef = sourceRef
  await writeFile(join(outDir, 'payload.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  await runSmoke(outDir, join(stageDir, 'smoke-home'))
  log(`assemble-payload: payload ready at ${outDir}`)
}
