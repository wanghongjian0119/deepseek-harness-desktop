/**
 * Version update for the desktop shell: install one published `@deepseek-ai/dsh`
 * release instead of building a source checkout.
 *
 * The payload is an ordinary npm closure — `runtime/package.json` names the
 * release, `runtime/node_modules` holds it, and the shell's bundled Node runs
 * `runtime/node_modules/@deepseek-ai/dsh/lib/bin.js`. Assembling an update is
 * therefore one `npm install` into a staging directory, a copy of the running
 * Node runtime, a boot smoke, and an atomic flip of the `current` pointer. No
 * source archive, no workspace install, and no monorepo build take part, so a
 * machine that cannot build the harness can still update it.
 *
 * The staging tree lives under the work directory; the finished payload is
 * moved into `payloads/<version>` only after its boot smoke passes. A failed
 * run removes the half-built target and keeps the work tree for inspection.
 * @module @deepseek-ai/dsh-desktop-linux/registry-update-job
 */

import { spawn } from 'node:child_process'
import { chmod, cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PAYLOAD_FORMAT, payloadsDir, switchCurrentPointer } from '../payload.ts'
import { smokePayloadBoot } from '../payload-builder.ts'
import { DSH_PACKAGE_NAME, parseVersion } from './npm-release.ts'
import { resolveNpmRegistry } from './npm-mirrors.ts'
import { buildUpdateChildEnv, resolveUpdateProxy, type UpdateProgress } from './update-job.ts'
import type { ProxyEnv } from './electron-net.ts'

/** Layout constants of a payload, shared with the assembly path. */
const CLI_ENTRY = 'runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'
const NODE_BINARY = 'node/bin/node'

/** How long one `npm install` may run before the update is declared failed. */
const INSTALL_TIMEOUT_MS = 30 * 60_000

/** Trailing subprocess lines kept for the thrown error. */
const FAILURE_TAIL_LINES = 40

/** Options for {@link runRegistryUpdate}. */
export interface RunRegistryUpdateOptions {
  /** The published version to install, e.g. `0.3.0-rc.4`. */
  version: string
  /** Harness home; the new payload lands in `home/desktop/payloads/<version>`. */
  home: string
  /** Scratch directory, cleared at the start of the run. */
  workDir: string
  /** Node executable of the running payload; also the one copied forward. */
  currentNodeBinary: string
  /** Root of the running payload; its `node/` tree is copied into the new one. */
  currentPayloadRoot: string
  /** npm registry to install from; defaults to the npmmirror entry. */
  registryUrl?: string
  /** Progress sink. */
  onProgress?: (progress: UpdateProgress) => void
  /** Log sink for every subprocess line and download detail. */
  onLog?: (message: string) => void
}

/** The outcome of a successful version update. */
export interface RunRegistryUpdateResult {
  /** The new payload root (smoke-tested and already active). */
  payloadRoot: string
  /** The activated release version. */
  sourceRef: string
}

/** One finished subprocess worth naming in an error. */
interface CommandFailure {
  command: string
  code: number | null
  tail: string[]
}

/**
 * Run one subprocess and forward its output to the log.
 * @param label - stage label used in progress and error text.
 * @param command - executable to spawn.
 * @param args - its arguments.
 * @param cwd - working directory.
 * @param log - log sink.
 * @param env - closed child environment.
 * @param timeoutMs - kill the child after this long.
 * @returns nothing; resolves when the child exits 0.
 * @throws when the child exits non-zero or is killed.
 */
async function run(
  label: string,
  command: string,
  args: string[],
  cwd: string,
  log: (message: string) => void,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const tail: string[] = []
    let settled = false
    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        const failure: CommandFailure = { command: label, code: null, tail }
        reject(new Error(describeFailure(failure, `timed out after ${Math.round(timeoutMs / 1000)}s`)))
      }, timeoutMs)
    const consume = (chunk: string): void => {
      for (const line of chunk.split('\n')) {
        if (line.trim() === '') continue
        log(`  [${label}] ${line}`)
        tail.push(line)
        if (tail.length > FAILURE_TAIL_LINES) tail.shift()
      }
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)
    child.once('error', (error) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(describeFailure({ command: label, code, tail }, 'exited non-zero')))
    })
  })
}

/**
 * Render a failed command with the output it produced.
 * @param failure - command, exit code, and trailing output.
 * @param reason - why the command is considered failed.
 * @returns the message thrown to the caller.
 */
function describeFailure(failure: CommandFailure, reason: string): string {
  const tail = failure.tail.length === 0 ? '' : `\n${failure.tail.join('\n')}`
  return `${failure.command} ${reason} (exit ${failure.code ?? 'signal'})${tail}`
}

/**
 * Locate the npm CLI that ships with the payload's Node runtime.
 * @param payloadRoot - running payload root.
 * @param nodeBinary - the payload's Node executable.
 * @returns absolute path of `npm-cli.js`.
 * @throws when the runtime carries no npm.
 */
function resolveNpmCli(payloadRoot: string, nodeBinary: string): string {
  const candidates = [
    join(payloadRoot, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(nodeBinary), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  throw new Error(`update: the bundled Node runtime carries no npm (looked for ${candidates.join(', ')})`)
}

/**
 * Restore the executable bit the npm tarball's install script would set.
 *
 * `@deepseek-ai/dsh-subprocess-local`'s postinstall exists only to chmod
 * node-pty's prebuilt `spawn-helper`; npm does not run install scripts unless
 * they are approved, so the same chmod is applied here after the install.
 * @param runtimeDir - the installed runtime root.
 */
async function makeSpawnHelperExecutable(runtimeDir: string): Promise<void> {
  const helper = join(runtimeDir, 'node_modules', 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')
  if (!existsSync(helper)) return
  await chmod(helper, 0o755)
}

/**
 * Install one published release as a new payload and activate it.
 * @param options - version, home, work directory, and sinks.
 * @returns the activated payload root and its version.
 * @throws on any step failure; the work directory is kept for inspection.
 */
export async function runRegistryUpdate(options: RunRegistryUpdateOptions): Promise<RunRegistryUpdateResult> {
  const { version, home, workDir, currentNodeBinary, currentPayloadRoot, onProgress, onLog } = options
  const log = onLog ?? ((message: string): void => { console.log(message) })
  const progress = (stage: UpdateProgress['stage'], detail: string): void => {
    onProgress?.({ stage, detail })
    log(`[${stage}] ${detail}`)
  }
  if (parseVersion(version) === undefined) {
    throw new Error(`update: invalid release version ${JSON.stringify(version)}`)
  }
  const registryUrl = resolveNpmRegistry(options.registryUrl)
  const npmCli = resolveNpmCli(currentPayloadRoot, currentNodeBinary)
  const target = join(payloadsDir(home), version)
  const runtimeDir = join(workDir, 'runtime')

  await rm(workDir, { recursive: true, force: true })
  await mkdir(runtimeDir, { recursive: true })
  const storeDir = join(home, 'desktop', 'npm-store')
  await mkdir(storeDir, { recursive: true })
  // Proxy discovery reads Chromium's session; a host without one (tests, a
  // stripped runtime) keeps the direct route instead of failing the update.
  let proxy: ProxyEnv | undefined
  try {
    proxy = await resolveUpdateProxy([registryUrl], log)
  } catch (error) {
    log(`update: proxy discovery unavailable (${error instanceof Error ? error.message : String(error)}); going direct`)
  }
  const env = buildUpdateChildEnv(workDir, process.env, currentNodeBinary, registryUrl, storeDir, proxy)
  // The shared child environment carries pnpm's store and concurrency knobs;
  // npm warns about both as unknown configuration on every run.
  delete env.npm_config_store_dir
  delete env.npm_config_network_concurrency

  try {
    progress('install', `从 ${new URL(registryUrl).host} 安装 ${DSH_PACKAGE_NAME}@${version}`)
    await writeFile(join(runtimeDir, 'package.json'), `${JSON.stringify({
      name: 'dsh-desktop-web-runtime-pkg',
      version,
      private: true,
      type: 'module',
      dependencies: { [DSH_PACKAGE_NAME]: version },
    }, null, 2)}\n`)
    await run(
      'install',
      currentNodeBinary,
      [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--registry', registryUrl],
      runtimeDir,
      log,
      env,
      INSTALL_TIMEOUT_MS,
    )
    const installed = JSON.parse(
      await readFile(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'),
    ) as { version?: unknown }
    if (installed.version !== version) {
      throw new Error(`update: installed ${String(installed.version)} instead of ${version}`)
    }
    await makeSpawnHelperExecutable(runtimeDir)

    progress('assemble', '组装新载荷')
    await rm(target, { recursive: true, force: true })
    await mkdir(target, { recursive: true })
    await rename(runtimeDir, join(target, 'runtime'))
    await cp(join(currentPayloadRoot, 'node'), join(target, 'node'), { recursive: true })
    await writeFile(join(target, 'payload.json'), `${JSON.stringify({
      format: PAYLOAD_FORMAT,
      cliEntry: CLI_ENTRY,
      nodeBinary: NODE_BINARY,
      sourceRef: version,
    }, null, 2)}\n`)

    progress('finalize', '冒烟并切换为新版本')
    await smokePayloadBoot(target, join(workDir, 'smoke-home'), log)
    switchCurrentPointer(home, version)
    await rm(workDir, { recursive: true, force: true })
    log(`update: activated ${DSH_PACKAGE_NAME}@${version} at ${target}`)
    return { payloadRoot: target, sourceRef: version }
  } catch (error) {
    // A half-built payload must not shadow a retry of the same version.
    await rm(target, { recursive: true, force: true })
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}\nupdate: work tree kept at ${workDir} for inspection`)
  }
}
