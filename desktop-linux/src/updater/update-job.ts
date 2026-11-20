/**
 * Source self-update for the desktop shell.
 *
 * The official repository publishes no installers — only `master` — so an
 * update prefers a local checkout at `$DSH_DESKTOP_UPDATE_REPO_DIR` (via
 * `git fetch` + worktree) and otherwise downloads the upstream tarball,
 * bootstraps the declared pnpm on the bundled Node, installs and builds the
 * checkout, assembles a new payload
 * (reusing the running payload's Node executable instead of downloading one),
 * boot-smokes it, and atomically flips the `current` pointer. The old payload
 * directory is left in place until the next successful update; the swap only
 * happens after the new payload boots and serves the GUI manifest.
 *
 * The build tree is kept under the work directory and removed after a
 * successful swap; on failure it is left for inspection and the error names
 * its path. pnpm runs in a closed environment whose store and metadata cache
 * live under `$DSH_HOME/desktop`, so a root-owned global store (a common
 * `sudo pnpm` leftover) cannot fail the install and a repeat update reuses
 * what the previous one downloaded. Subprocesses reach the network over the
 * same route as the downloads (see {@link resolveUpdateProxy}), and the last
 * subprocess lines are attached to the thrown error (the desktop launcher
 * discards Electron stdout).
 * @module @deepseek-ai/dsh-desktop-linux/update-job
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assemblePayload } from '../payload-builder.ts'
import { payloadsDir, switchCurrentPointer } from '../payload.ts'
import { ensureDesktopDeployRoot } from '../ensure-deploy-root.ts'
import { isProxyReachable, resolveSystemProxy, type ProxyEnv } from './electron-net.ts'
import { resolveNpmRegistry } from './npm-mirrors.ts'

/**
 * Parse the `owner/repo` pair from a git remote URL (https or scp-style ssh).
 * @param remoteUrl - output of `git remote get-url origin`.
 * @returns the `owner/repo` pair, or undefined when the URL is not parseable.
 */
export function parseGitRemoteRepo(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim()
  const https = trimmed.match(/^https?:\/\/[^/:]+\/([^/]+\/[^/]+?)(?:\.git)?$/)
  if (https !== null) return https[1]
  const scp = trimmed.match(/^git@[^:]+:([^/]+\/[^/]+?)(?:\.git)?$/)
  if (scp !== null) return scp[1]
  return undefined
}

/** Compare repo strings case-insensitively, ignoring a trailing `.git`. */
function normalizeRepo(repo: string): string {
  return repo.toLowerCase().replace(/\.git$/, '')
}

/** pnpm fallback when the source manifest has no packageManager field. */
export const DEFAULT_PNPM_VERSION = '11.7.0'

/** Progress stages of one update run. */
type UpdateStage = 'download-source' | 'extract' | 'install' | 'build' | 'assemble' | 'finalize'

/** One progress event; `detail` is a short human-readable line. */
export interface UpdateProgress {
  stage: UpdateStage
  detail: string
}

/** Options for {@link runSourceUpdate}. */
export interface RunSourceUpdateOptions {
  /** `owner/repo` to fetch; must match the repository checked at runtime. */
  repo: string
  /** The upstream commit to build; a full 40-hex git SHA. */
  targetSha: string
  /** Harness home; the new payload lands in `home/desktop/payloads/<sha>`. */
  home: string
  /** Scratch directory, cleared at the start of the run. */
  workDir: string
  /** The running payload's Node executable, copied into the new payload. */
  currentNodeBinary: string
  /** npm registry for the pnpm tarball and `pnpm install`; defaults to npmmirror. */
  registryUrl?: string
  /** Local git repository to build from; falls back to $DSH_DESKTOP_UPDATE_REPO_DIR, then the tarball. */
  repoDir?: string
  /** GitHub base for tarballs; defaults to https://github.com. */
  githubBase?: string
  /** Progress sink. */
  onProgress?: (progress: UpdateProgress) => void
  /** Log sink, forwarded subprocess output and download detail. */
  onLog?: (message: string) => void
}

/** The outcome of a successful update. */
export interface RunSourceUpdateResult {
  /** The new payload root (already smoke-tested and activated). */
  payloadRoot: string
  /** The activated upstream ref. */
  sourceRef: string
}

/** How many trailing output lines a failed subprocess keeps for diagnostics. */
const FAILED_COMMAND_TAIL_LINES = 40

/** Host PATH entries GUI launches often omit; native addon scripts need them. */
const HOST_PATH_PREFIX = '/usr/bin:/bin:/usr/local/bin'

/** Environment keys the update child may inherit from the parent process. */
const UPDATE_ENV_KEEP = [
  'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'PATH',
  'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY',
] as const

/**
 * Build the subprocess environment for pnpm/tar running under Electron.
 *
 * The job must not inherit Electron's `NODE_OPTIONS` / `ELECTRON_*` (they
 * break the bundled Node), and must not use the user's global pnpm store —
 * that store is often root-owned after a `sudo pnpm`, which makes a normal
 * desktop session fail with EACCES and only `exit code 1` in the dialog.
 *
 * Lifecycle scripts (`node-pty`, `koffi`, `esbuild`, …) invoke bare `node`
 * from PATH; GUI hosts often have no system Node, so the bundled Node's
 * directory is prepended.
 *
 * @param workDir - the update scratch directory; PNPM_HOME and cache live under it.
 * @param source - the parent environment to copy proxy/PATH/HOME from.
 * @param nodeBinary - the bundled Node executable used to drive pnpm.
 * @param registryUrl - npm registry for pnpm install (and the pnpm tarball fetch uses the same URL in the job).
 * @param storeDir - pnpm content-addressable store; defaults to `workDir/pnpm-store`.
 *   The updater passes a path outside `workDir` so `rm(workDir)` does not wipe the cache.
 * @param proxy - system proxy resolved by {@link resolveUpdateProxy}, when one is live.
 * @returns a closed env for every update subprocess.
 */
export function buildUpdateChildEnv(
  workDir: string,
  source: NodeJS.ProcessEnv = process.env,
  nodeBinary?: string,
  registryUrl?: string,
  storeDir?: string,
  proxy?: ProxyEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    CI: 'true',
    GIT_TERMINAL_PROMPT: '0',
    PNPM_HOME: join(workDir, 'pnpm-home'),
    npm_config_store_dir: storeDir ?? join(workDir, 'pnpm-store'),
    // Large binary tarballs (e.g. @openai/codex ≈122MB) exceed pnpm's 60s
    // default fetch-timeout once concurrent downloads share a slow link; give
    // them headroom and keep concurrency low so each request keeps bandwidth.
    npm_config_fetch_timeout: '1800000',
    npm_config_network_concurrency: '2',
    XDG_CACHE_HOME: join(workDir, 'cache'),
  }
  if (registryUrl !== undefined && registryUrl !== '') {
    env.npm_config_registry = registryUrl
  }
  for (const key of UPDATE_ENV_KEEP) {
    const value = source[key]
    if (value !== undefined && value !== '') env[key] = value
  }
  // Re-apply after inheritance so a parent `npm_config_registry` cannot win.
  if (registryUrl !== undefined && registryUrl !== '') {
    env.npm_config_registry = registryUrl
  }
  // Same ordering for the proxy: the route downloads already take outranks an
  // inherited variable, which can outlive the client that served it. Both
  // spellings, because pnpm reads the lowercase pair and git also consults the
  // uppercase one.
  if (proxy !== undefined) {
    env.http_proxy = proxy.http_proxy
    env.https_proxy = proxy.https_proxy
    env.HTTP_PROXY = proxy.http_proxy
    env.HTTPS_PROXY = proxy.https_proxy
  }
  const path = env.PATH ?? HOST_PATH_PREFIX
  const withHost = path.split(':').includes('/usr/bin') ? path : `${HOST_PATH_PREFIX}:${path}`
  if (nodeBinary !== undefined && nodeBinary !== '') {
    const nodeDir = dirname(nodeBinary)
    env.PATH = withHost.split(':').includes(nodeDir) ? withHost : `${nodeDir}:${withHost}`
  } else {
    env.PATH = withHost
  }
  return env
}

/**
 * Prepend one directory to `env.PATH` when it is not already present.
 *
 * @param env - mutable child environment.
 * @param entry - absolute directory to put first.
 */
export function prependPathEntry(env: NodeJS.ProcessEnv, entry: string): void {
  const path = env.PATH ?? HOST_PATH_PREFIX
  env.PATH = path.split(':').includes(entry) ? path : `${entry}:${path}`
}

/**
 * Write `npm` / `npx` / `pnpm` shims that forward to the bootstrapped pnpm.cjs.
 *
 * Upstream scripts call bare `npm run …` (`build:lib`) and bare `pnpm --filter …`
 * (`build:web`). The update child only ships the bundled Node on PATH — no
 * system package managers — so those shells fail unless these shims are first.
 *
 * @param binDir - directory that will hold the shim executables (prepended to PATH).
 * @param nodeBinary - bundled Node used to run pnpm.cjs.
 * @param pnpmCjs - absolute path to the extracted pnpm.cjs.
 */
export async function ensurePackageManagerShims(
  binDir: string,
  nodeBinary: string,
  pnpmCjs: string,
): Promise<void> {
  await mkdir(binDir, { recursive: true })
  const body = [
    '#!/bin/sh',
    `exec ${JSON.stringify(nodeBinary)} ${JSON.stringify(pnpmCjs)} "$@"`,
    '',
  ].join('\n')
  for (const name of ['npm', 'npx', 'pnpm'] as const) {
    const target = join(binDir, name)
    await writeFile(target, body)
    await chmod(target, 0o755)
  }
}

/**
 * Write a checkout `.npmrc` that pins the npm registry for pnpm.
 *
 * Environment alone is not enough: pnpm still fetched `registry.npmjs.org`
 * tarballs during desktop updates when only `npm_config_registry` was set.
 * A project `.npmrc` plus CLI `--registry` forces the mirror.
 *
 * @param sourceRoot - extracted repository root.
 * @param registryUrl - selected mirror base URL.
 */
export async function writeCheckoutNpmrc(sourceRoot: string, registryUrl: string): Promise<void> {
  await writeFile(join(sourceRoot, '.npmrc'), [
    `registry=${registryUrl}`,
    'fetch-timeout=1800000',
    'network-concurrency=2',
    '',
  ].join('\n'))
}

/**
 * Build the pnpm argv fragment that forces a registry, a persistent store, and
 * a persistent metadata cache on every command that resolves packages.
 *
 * pnpm 11 reads these only as plain CLI flags — `.npmrc` lines and
 * `npm_config_*` env are ignored, without an explicit store dir pnpm derives
 * one from `PNPM_HOME` (under the wiped work directory), and the
 * `--config.<key>=<value>` spelling feeds numeric options to the fetch queue
 * as strings (PQueue rejects them). The slow-network tuning and both
 * persistent directories must ride along as flags.
 *
 * `--prefer-offline` is what turns a repeat update from a network wait into a
 * local one: resolution answers from the metadata cache and only fetches what
 * is genuinely missing. When something is missing it falls back to the
 * registry, so a lockfile for a newer commit still resolves.
 * @param registryUrl - npm registry base URL.
 * @param storeDir - content-addressable store kept outside the work directory.
 * @param cacheDir - metadata cache kept outside the work directory.
 * @returns the argv fragment appended to every pnpm install and deploy.
 */
export function pnpmRegistryArgs(registryUrl: string, storeDir: string, cacheDir: string): string[] {
  return [
    '--registry', registryUrl,
    `--store-dir=${storeDir}`,
    `--config.cache-dir=${cacheDir}`,
    '--prefer-offline',
    '--fetch-timeout=1800000',
    '--network-concurrency=2',
  ]
}

/**
 * Resolve the proxy update subprocesses should use, if any.
 *
 * Downloads run on Chromium's stack, which follows the host's proxy
 * configuration; pnpm, npm, and git read only the environment, which a GUI
 * launch leaves empty when the proxy lives in the desktop's network settings.
 * The two halves of one update then take different routes — the source archive
 * arriving through the proxy while every registry request goes direct — which
 * is how a working proxy still ends in fetch timeouts. A configured endpoint
 * that no longer accepts connections is not a route either, so a dead proxy
 * leaves the subprocesses direct rather than failing every request.
 * @param urls - endpoints the job will reach, most authoritative first.
 * @param onLog - detail sink naming the route the job took.
 * @returns the proxy to write into the child environment, or undefined to go direct.
 */
export async function resolveUpdateProxy(
  urls: readonly string[],
  onLog: (message: string) => void,
): Promise<ProxyEnv | undefined> {
  const resolved = await resolveSystemProxy(urls)
  if (resolved === undefined) {
    onLog('update: 系统未配置代理，更新子进程直连')
    return undefined
  }
  if (!(await isProxyReachable(resolved.http_proxy))) {
    onLog(`update: 系统代理 ${resolved.http_proxy} 未监听，更新子进程直连`)
    return undefined
  }
  onLog(`update: 更新子进程走系统代理 ${resolved.http_proxy}（按 ${resolved.forUrl} 解析）`)
  return resolved
}

/**
 * Rewrite lockfile tarball hosts from npmjs.org to the selected mirror.
 *
 * Official `pnpm-lock.yaml` entries often record absolute
 * `https://registry.npmjs.org/...` URLs; with those present, pnpm downloads
 * from npmjs even when `registry=` points at a mirror.
 *
 * @param sourceRoot - extracted repository root.
 * @param registryUrl - selected mirror base URL.
 * @returns how many npmjs.org host occurrences were rewritten (0 if none / official).
 */
export async function rewriteLockfileNpmjsHosts(sourceRoot: string, registryUrl: string): Promise<number> {
  const mirrorHost = new URL(registryUrl).host
  if (mirrorHost === 'registry.npmjs.org') return 0
  const lockPath = join(sourceRoot, 'pnpm-lock.yaml')
  if (!existsSync(lockPath)) return 0
  const before = readFileSync(lockPath, 'utf8')
  const matches = before.match(/registry\.npmjs\.org/g)
  const count = matches?.length ?? 0
  if (count === 0) return 0
  await writeFile(lockPath, before.replaceAll('registry.npmjs.org', mirrorHost))
  return count
}

/** Extract the pnpm version from a packageManager field like `pnpm@11.7.0`. */
export function parsePnpmVersion(packageManager: string | undefined): string {
  if (packageManager !== undefined && packageManager.startsWith('pnpm@')) {
    const version = packageManager.slice('pnpm@'.length)
    if (/^\d+\.\d+\.\d+/.test(version)) return version
  }
  return DEFAULT_PNPM_VERSION
}

/** Run one subprocess, forwarding output lines; failures include the command and tail. */
async function run(
  label: string,
  command: string,
  args: string[],
  cwd: string,
  onLine: (line: string) => void,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const printable = [command, ...args].map(part => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ')
  onLine(`${label}: ${printable}`)
  const tail: string[] = []
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env })
    const forward = (chunk: Buffer): void => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line === '') continue
        tail.push(line)
        if (tail.length > FAILED_COMMAND_TAIL_LINES) tail.shift()
        onLine(line)
      }
    }
    child.stdout.on('data', forward)
    child.stderr.on('data', forward)
    child.once('error', (error) => { reject(new Error(`update: ${label} failed to spawn: ${error.message} (${printable})`)) })
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise()
        return
      }
      const reason = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`
      const detail = tail.length > 0 ? `\n${tail.join('\n')}` : ''
      reject(new Error(`update: ${label} failed (${reason}): ${printable}${detail}`))
    })
  })
}

/**
 * Per-attempt download timeout.
 *
 * Covers the proxy-less case: the source archive is ~19 MB and a direct
 * connection to codeload measures ~31 KB/s on hosts where the same file arrives
 * at 3 MB/s through the system proxy, so a correct download can legitimately
 * take ten minutes. Aborting a transfer that is still progressing is worse than
 * waiting.
 */
const DOWNLOAD_TIMEOUT_MS = 1_800_000

/**
 * Fetch implementation for update downloads.
 *
 * Electron's `net.fetch` runs on Chromium's network stack, so it resolves the
 * system proxy the same way the app's own window does: proxy when the host
 * configures one, direct otherwise. Node's global `fetch` consults neither the
 * system proxy nor `http_proxy`, so every download went out direct — measured
 * at ~31 KB/s against codeload while the browser reached 3 MB/s through the
 * same proxy, which overran the per-attempt timeout on the ~19 MB archive and
 * failed the update outright.
 *
 * Imported on demand: this module is unit-tested outside the Electron runtime,
 * where a static `electron` import would fail to resolve.
 * @returns the fetch implementation to use for downloads in this process.
 */
async function downloadFetch(): Promise<typeof globalThis.fetch> {
  const { net } = await import('electron')
  return net.fetch as unknown as typeof globalThis.fetch
}

/** Download retry count on network failures. */
const DOWNLOAD_RETRIES = 3

/** Format a byte count for download progress lines. */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Fetch one URL to a Buffer, failing loud and retrying per attempt.
 *
 * The request runs on Chromium's network stack — see downloadFetch for why —
 * and that stack follows redirects itself. Manual redirect resolution is not
 * available there: Chromium reduces `redirect: 'manual'` to an unreadable
 * response, which Electron reports as "Redirect was cancelled", so a registry
 * that answers 302 could never be downloaded. registry.npmmirror.com — the
 * default mirror — redirects every tarball to cdn.npmmirror.com.
 * @param url - the download URL.
 * @param label - the human-readable download name for error messages.
 * @param onLog - optional detail sink for attempt / size lines.
 * @returns the response body.
 * @throws on HTTP or network failure, including after the retries.
 */
async function fetchBody(
  url: string,
  label: string,
  onLog?: (message: string) => void,
): Promise<Buffer> {
  const request = await downloadFetch()
  let lastError: unknown
  for (let attempt = 1; attempt <= DOWNLOAD_RETRIES; attempt += 1) {
    try {
      onLog?.(`download ${label}: GET ${url} (attempt ${attempt}/${DOWNLOAD_RETRIES})`)
      const response = await request(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`update: failed to download ${label} (HTTP ${response.status}): ${url}`)
      const totalHeader = response.headers.get('content-length')
      const total = totalHeader !== null ? Number(totalHeader) : undefined
      if (total !== undefined && Number.isFinite(total) && total > 0) {
        onLog?.(`download ${label}: receiving ${formatByteSize(total)}`)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      onLog?.(`download ${label}: saved ${formatByteSize(buffer.byteLength)}`)
      return buffer
    } catch (error) {
      lastError = error
      onLog?.(`download ${label}: attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`)
      if (attempt < DOWNLOAD_RETRIES) await new Promise(resolve => setTimeout(resolve, attempt * 1000))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`update: failed to download ${label}: ${String(lastError)}`)
}

/** Download a file to disk; fails loud with the URL in the message. */
async function download(
  url: string,
  destination: string,
  label: string,
  onLog?: (message: string) => void,
): Promise<void> {
  await writeFile(destination, await fetchBody(url, label, onLog))
  onLog?.(`download ${label}: wrote ${destination}`)
}

/** Extract a tar archive into a directory and return the single top-level dir. */
async function extractTarball(
  archive: string,
  extractDir: string,
  env: NodeJS.ProcessEnv,
  onLog: (message: string) => void,
): Promise<string> {
  await mkdir(extractDir, { recursive: true })
  await run('extract source', 'tar', ['-xf', archive, '-C', extractDir], extractDir, onLog, env)
  const entries = await readdir(extractDir)
  if (entries.length !== 1) {
    throw new Error(`update: source archive did not extract to a single directory (found ${entries.length} entries)`)
  }
  return join(extractDir, entries[0] as string)
}

/** Environment variable naming a local repository to build from instead of a GitHub tarball. */
export const SOURCE_REPO_DIR_ENV = 'DSH_DESKTOP_UPDATE_REPO_DIR'

/**
 * Run one subprocess, collecting stdout; failures reject with the captured output.
 * @param label - human-readable name for error messages.
 * @param command - executable to spawn.
 * @param args - command arguments.
 * @param cwd - working directory.
 * @param env - child environment.
 * @returns the captured stdout.
 */
function runOutput(
  label: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], env })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.once('error', (error) => { reject(new Error(`update: ${label} failed to spawn: ${error.message}`)) })
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise(stdout)
        return
      }
      const reason = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`
      reject(new Error(`update: ${label} failed (${reason})${stdout.trim() === '' ? '' : `: ${stdout.trim()}`}`))
    })
  })
}

/** Options for {@link tryLocalGitSource}. */
interface TryLocalGitSourceOptions {
  repo: string
  targetSha: string
  workDir: string
  repoDir: string
  env: NodeJS.ProcessEnv
  onLog: (message: string) => void
  onProgress: (stage: UpdateStage, detail: string) => void
}

/**
 * Obtain a checkout of `targetSha` from a local git repository.
 *
 * Runs only when a local repo is configured. Any failure (missing git, not a
 * repository, origin does not match the watched repo, fetch or worktree
 * errors) returns undefined so the caller falls back to the GitHub tarball.
 * The worktree is clean and never touches the developer's working tree.
 * @param options - watched repo, target SHA, scratch dir, and sinks.
 * @returns the checkout root, or undefined on any failure.
 */
export async function tryLocalGitSource(
  options: TryLocalGitSourceOptions,
): Promise<string | undefined> {
  const { repo, targetSha, workDir, repoDir, env, onLog, onProgress } = options
  const fallback = (reason: string): undefined => {
    onLog(`update: local git source unavailable, falling back to tarball: ${reason}`)
    return undefined
  }
  try {
    await run('check git', 'git', ['--version'], workDir, onLog, env)
    if (!existsSync(join(repoDir, '.git'))) return fallback(`${repoDir} is not a git repository`)
    // `git remote get-url` applies the `url.<base>.insteadOf` reverse rewrite
    // back to the base path; read the stored URL so matching sees the real host.
    const remote = (await runOutput('git config remote.origin.url', 'git', ['-C', repoDir, 'config', '--get', 'remote.origin.url'], repoDir, env)).trim()
    const parsed = parseGitRemoteRepo(remote)
    if (parsed === undefined || normalizeRepo(parsed) !== normalizeRepo(repo)) {
      return fallback(`origin ${remote} does not match ${repo}`)
    }
    onProgress('download-source', '本地仓库 git fetch origin(增量)')
    await run('git fetch', 'git', ['-C', repoDir, 'fetch', 'origin'], repoDir, onLog, env)
    await run('verify target commit', 'git', ['-C', repoDir, 'rev-parse', '--verify', `${targetSha}^{commit}`], repoDir, onLog, env)
    onProgress('extract', `git worktree 检出 ${targetSha.slice(0, 12)}`)
    const treeDir = join(workDir, 'tree')
    // An interrupted update leaves a stale worktree registration behind;
    // `git worktree prune` clears it so a re-run can add to the same path.
    await run('git worktree prune', 'git', ['-C', repoDir, 'worktree', 'prune'], repoDir, onLog, env)
    await run('git worktree add', 'git', ['-C', repoDir, 'worktree', 'add', '--detach', treeDir, targetSha], repoDir, onLog, env)
    return treeDir
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error))
  }
}

/** Result of {@link obtainSourceCheckout}. */
export interface ObtainSourceResult {
  /** Repository root ready for install/build. */
  srcRoot: string
  /** How the checkout was obtained. */
  via: 'local-git' | 'tarball'
  /** Local repository used, defined only when via === 'local-git'. */
  repoDir: string | undefined
}

/** Options for {@link obtainSourceCheckout}. */
interface ObtainSourceCheckoutOptions {
  repo: string
  targetSha: string
  workDir: string
  env: NodeJS.ProcessEnv
  /** Local git repository to build from; undefined disables the git path. */
  repoDir: string | undefined
  githubBase: string
  onLog: (message: string) => void
  onProgress: (stage: UpdateStage, detail: string) => void
  /** Test hook for the GitHub tarball download. */
  downloadImpl?: typeof download
}

/**
 * Download URLs for the source tarball, in the order they should be tried.
 *
 * `github.com/<repo>/archive/<sha>.tar.gz` answers 302 and lands on
 * `codeload.github.com/<repo>/tar.gz/<sha>`. Requesting the codeload URL
 * directly skips that redirect hop — the same bytes either way — which matters
 * behind a proxy that routes the two hosts differently and can reach one but
 * not the other. The archive URL stays as a fallback for proxies that are the
 * other way round. A non-default `githubBase` is an explicit override, so it is
 * used verbatim with no codeload guess.
 * @param repo - `owner/name` of the watched repository.
 * @param sha - 40-hex commit to download.
 * @param githubBase - GitHub web base; defaults to the public host.
 * @returns download URLs to try in order.
 */
export function sourceArchiveUrls(
  repo: string,
  sha: string,
  githubBase = 'https://github.com',
): string[] {
  const archiveUrl = `${githubBase}/${repo}/archive/${sha}.tar.gz`
  if (githubBase !== 'https://github.com') return [archiveUrl]
  return [`https://codeload.github.com/${repo}/tar.gz/${sha}`, archiveUrl]
}

/**
 * Obtain a checkout of the target source: prefer a local git repository,
 * falling back to the upstream GitHub tarball.
 * @param options - repo, target SHA, scratch dir, optional local repo, and sinks.
 * @returns the checkout root plus how it was obtained.
 */
export async function obtainSourceCheckout(options: ObtainSourceCheckoutOptions): Promise<ObtainSourceResult> {
  const { repo, targetSha, workDir, env, repoDir, githubBase, onLog, onProgress, downloadImpl } = options
  if (repoDir !== undefined) {
    const srcRoot = await tryLocalGitSource({ repo, targetSha, workDir, repoDir, env, onLog, onProgress })
    if (srcRoot !== undefined) return { srcRoot, via: 'local-git', repoDir }
  }
  const fetchArchive = downloadImpl ?? download
  onProgress('download-source', `下载 ${repo}@${targetSha.slice(0, 12)} 源码`)
  const archivePath = join(workDir, 'source.tar.gz')
  let lastError: unknown
  for (const url of sourceArchiveUrls(repo, targetSha, githubBase)) {
    try {
      await fetchArchive(url, archivePath, 'source archive', onLog)
      lastError = undefined
      break
    } catch (error) {
      lastError = error
      onLog(`update: source archive via ${url} failed (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  if (lastError !== undefined) throw lastError
  onProgress('extract', '解压源码')
  const srcRoot = await extractTarball(archivePath, join(workDir, 'extract'), env, onLog)
  return { srcRoot, via: 'tarball', repoDir: undefined }
}

/**
 * Run the full source update pipeline.
 * @param options - repo, target SHA, home, and sinks.
 * @returns the activated payload root.
 * @throws on any step failure; the work directory is kept for inspection.
 */
export async function runSourceUpdate(options: RunSourceUpdateOptions): Promise<RunSourceUpdateResult> {
  const {
    repo, targetSha, home, workDir, currentNodeBinary,
    githubBase = 'https://github.com',
    onProgress, onLog,
  } = options
  const registryUrl = resolveNpmRegistry(options.registryUrl)
  const log = onLog ?? ((message: string) => { console.log(message) })
  const progress = (stage: UpdateStage, detail: string): void => {
    onProgress?.({ stage, detail })
    log(`[${stage}] ${detail}`)
  }
  if (!/^[0-9a-f]{40}$/.test(targetSha)) {
    throw new Error(`update: invalid target ref ${JSON.stringify(targetSha)}; expected a 40-hex git SHA`)
  }

  // Persist the content store and the metadata cache outside update-work so
  // each rm(workDir) does not force a multi-GB re-download and a full metadata
  // re-resolution on the next update. Migrate a leftover store from a prior
  // update-work before wiping that directory.
  const storeDir = join(home, 'desktop', 'pnpm-store')
  const cacheDir = join(home, 'desktop', 'pnpm-cache')
  const legacyStore = join(workDir, 'pnpm-store')
  if (existsSync(legacyStore) && !existsSync(storeDir)) {
    await mkdir(join(home, 'desktop'), { recursive: true })
    await rename(legacyStore, storeDir)
  }
  await rm(workDir, { recursive: true, force: true })
  await mkdir(workDir, { recursive: true })
  await mkdir(storeDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  const proxy = await resolveUpdateProxy(
    [registryUrl, ...sourceArchiveUrls(repo, targetSha, githubBase)],
    log,
  )
  const env = buildUpdateChildEnv(workDir, process.env, currentNodeBinary, registryUrl, storeDir, proxy)
  log(`update: npm registry ${registryUrl}`)
  log(`update: pnpm store ${storeDir}`)
  log(`update: pnpm metadata cache ${cacheDir}`)
  try {
    const obtained = await obtainSourceCheckout({
      repo,
      targetSha,
      workDir,
      env,
      repoDir: options.repoDir ?? process.env[SOURCE_REPO_DIR_ENV],
      githubBase,
      onLog: log,
      onProgress: progress,
    })
    const srcRoot = obtained.srcRoot

    const manifest = JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf8')) as { packageManager?: unknown }
    const pnpmVersion = parsePnpmVersion(typeof manifest.packageManager === 'string' ? manifest.packageManager : undefined)

    progress('install', `准备 pnpm@${pnpmVersion} 并安装依赖（首次较慢）`)
    const pnpmArchive = join(workDir, 'pnpm.tgz')
    await download(`${registryUrl}/pnpm/-/pnpm-${pnpmVersion}.tgz`, pnpmArchive, 'pnpm', log)
    const pnpmExtractDir = join(workDir, 'pnpm-extract')
    await mkdir(pnpmExtractDir, { recursive: true })
    await run('extract pnpm', 'tar', ['-xf', pnpmArchive, '-C', pnpmExtractDir], workDir, log, env)
    const pnpmCjs = join(pnpmExtractDir, 'package', 'bin', 'pnpm.cjs')
    if (!existsSync(pnpmCjs)) throw new Error(`update: pnpm.cjs missing at ${pnpmCjs}`)
    // Upstream build:lib / build:web shell out to bare npm / pnpm; shim both.
    const shimBin = join(workDir, 'bin')
    await ensurePackageManagerShims(shimBin, currentNodeBinary, pnpmCjs)
    prependPathEntry(env, shimBin)
    log(`update: package-manager shims in ${shimBin} (npm/npx/pnpm → pnpm.cjs)`)
    await writeCheckoutNpmrc(srcRoot, registryUrl)
    log(`update: wrote ${join(srcRoot, '.npmrc')} → ${registryUrl}`)
    const rewritten = await rewriteLockfileNpmjsHosts(srcRoot, registryUrl)
    if (rewritten > 0) {
      log(`update: rewrote ${rewritten} lockfile host(s) registry.npmjs.org → ${new URL(registryUrl).host}`)
    }
    // GitHub source archives have no `.git`; official `pnpm run build` needs a
    // commit via DSH_CLIENT_COMMIT_HASH (see upstream client-build-environment).
    env.DSH_CLIENT_COMMIT_HASH = targetSha
    const registryArgs = pnpmRegistryArgs(registryUrl, storeDir, cacheDir)
    try {
      await run(
        'install dependencies',
        currentNodeBinary,
        [pnpmCjs, 'install', '--frozen-lockfile', ...registryArgs],
        srcRoot,
        log,
        env,
      )
    } catch (error) {
      log(`update: frozen install failed (${error instanceof Error ? error.message : String(error)}); retrying without frozen lockfile`)
      await run(
        'install dependencies',
        currentNodeBinary,
        [pnpmCjs, 'install', ...registryArgs],
        srcRoot,
        log,
        env,
      )
    }

    progress('build', '构建 lib 与 web 产物')
    // The official profile is what the shipped build uses: it embeds the product
    // title and lets `ui-brand-official` render the sidebar brand. A plain build
    // would silently fall back to the "DSH Local Build" local-build branding.
    await run('build', currentNodeBinary, [pnpmCjs, 'run', 'build:official'], srcRoot, log, env)

    progress('assemble', '准备桌面 deploy-root 并组装新载荷')
    if (await ensureDesktopDeployRoot(srcRoot)) {
      log('update: upstream has no desktop-linux/deploy-root; generated one from the workspace graph')
      // Link the new workspace member before pnpm deploy.
      await run(
        'link deploy-root',
        currentNodeBinary,
        [pnpmCjs, 'install', '--no-frozen-lockfile', ...registryArgs],
        srcRoot,
        log,
        env,
      )
    }
    await assemblePayload({
      sourceRoot: srcRoot,
      outDir: join(payloadsDir(home), targetSha),
      stageDir: join(workDir, 'stage'),
      pnpmArgs: [currentNodeBinary, pnpmCjs],
      pnpmFlags: registryArgs,
      sourceRef: targetSha,
      nodeBinarySource: currentNodeBinary,
      env,
      onLog: log,
    })

    progress('finalize', '切换为新版本')
    await mkdir(payloadsDir(home), { recursive: true })
    switchCurrentPointer(home, targetSha)

    if (obtained.via === 'local-git' && obtained.repoDir !== undefined) {
      try {
        await run('git worktree remove', 'git', ['-C', obtained.repoDir, 'worktree', 'remove', '--force', join(workDir, 'tree')], obtained.repoDir, log, env)
      } catch (error) {
        log(`update: warning: worktree cleanup failed (${error instanceof Error ? error.message : String(error)}); run \`git worktree prune\` in ${obtained.repoDir}`)
      }
    }
    await rm(workDir, { recursive: true, force: true })
    const payloadRoot = join(payloadsDir(home), targetSha)
    log(`update: activated ${repo}@${targetSha.slice(0, 12)} at ${payloadRoot}`)
    return { payloadRoot, sourceRef: targetSha }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}\nupdate: build tree kept at ${workDir} for inspection`)
  }
}
