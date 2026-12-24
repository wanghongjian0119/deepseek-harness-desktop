/**
 * In-app Update Center for the desktop shell.
 *
 * Linux desktop notifications are unreliable for this product (often filtered,
 * click handlers never fire, or the toast is easy to miss). The Update Center
 * is a dedicated BrowserWindow owned by the shell: check, download, install,
 * and progress all live there. The remote Web GUI never sees these APIs.
 * @module @deepseek-ai/dsh-desktop-linux/update-center
 */

import { app, BrowserWindow, ipcMain } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PayloadManifest } from '../payload.ts'
import { dshHome } from '../payload.ts'
import { checkRegistryRelease, type RegistryReleaseResult } from './npm-release.ts'
import { chromiumFetch } from './electron-net.ts'
import {
  DEFAULT_NPM_MIRROR_ID,
  NPM_MIRRORS,
  registryPingUrl,
  resolveNpmRegistry,
  selectReachableRegistry,
  type NpmMirror,
} from './npm-mirrors.ts'
import { runRegistryUpdate } from './registry-update-job.ts'
import type { UpdateProgress } from './update-job.ts'

/** How long one registry health probe has to answer before the next candidate runs. */
const REGISTRY_PROBE_TIMEOUT_MS = 6_000

/**
 * Probe one registry over Chromium's network stack.
 *
 * Any HTTP reply — 200, 404, 403 — proves the host answers on this host's
 * route; only a network failure throws. The proxy the app's own window uses is
 * therefore applied to the probe too, so a mirror that is only reachable
 * through a configured proxy is not misread as down.
 * @param registryUrl - registry base URL to probe.
 * @returns whether the registry answered.
 */
async function probeRegistry(registryUrl: string): Promise<boolean> {
  const request = await chromiumFetch()
  await request(registryPingUrl(registryUrl), { signal: AbortSignal.timeout(REGISTRY_PROBE_TIMEOUT_MS) })
  return true
}

/** Phases shown by the Update Center UI. */
export type UpdateCenterPhase =
  | 'idle'
  | 'checking'
  | 'download-source'
  | 'extract'
  | 'install'
  | 'build'
  | 'assemble'
  | 'finalize'
  | 'done'
  | 'error'

/** Snapshot pushed to the Update Center renderer. */
export interface UpdateCenterState {
  repo: string
  currentSha: string | undefined
  latestSha: string | undefined
  available: boolean
  busy: boolean
  phase: UpdateCenterPhase
  message: string
  messageKind: 'busy' | 'ok' | 'warn' | 'err'
  /** Selected npm mirror id. */
  registryId: string
  /** Mirrors offered by the UI. */
  mirrors: readonly NpmMirror[]
}

/** Dependencies the Update Center needs from the main process. */
export interface UpdateCenterHost {
  /** Active payload, if the backend has started. */
  getPayload: () => { root: string; manifest: PayloadManifest } | undefined
  /** Stop the backend before swapping, then start it again. */
  restartBackend: () => Promise<void>
  /** Optional parent window for positioning / modality hints. */
  getParentWindow: () => BrowserWindow | undefined
}

/** Resolve a file under `desktop-linux/preload/` (dev checkout or packaged asar). */
function resolvePreloadAsset(name: string): string {
  const packaged = join(app.getAppPath(), 'preload', name)
  if (existsSync(packaged)) return packaged
  const fromSource = fileURLToPath(new URL(`../../preload/${name}`, import.meta.url))
  if (existsSync(fromSource)) return fromSource
  throw new Error(`update center asset missing: ${name} (looked for ${packaged})`)
}

/** Resolve the Update Center preload script. */
export function resolveUpdateCenterPreload(): string {
  return resolvePreloadAsset('update-center.cjs')
}

/** Resolve the Update Center HTML page. */
export function resolveUpdateCenterHtml(): string {
  return resolvePreloadAsset('update-center.html')
}

/** Shorten a git SHA for display; empty becomes undefined. */
export function shortRef(sha: string | undefined): string | undefined {
  if (sha === undefined || sha === '') return undefined
  return sha.length > 12 ? sha.slice(0, 12) : sha
}

/** Render a ref for copy, naming an unrecorded one instead of printing `undefined`. */
function refLabel(sha: string | undefined): string {
  return shortRef(sha) ?? '未记录'
}

/** Host label of the default registry, shown where the update source is named. */
function dshHomeRegistryLabel(): string {
  const mirror = NPM_MIRRORS.find(entry => entry.id === DEFAULT_NPM_MIRROR_ID) ?? NPM_MIRRORS[0]
  if (mirror === undefined) return 'npm registry'
  try {
    return new URL(mirror.url).host
  } catch {
    return mirror.url
  }
}

/**
 * Mark an unreachable relation branch.
 * @param relation - impossible value; an unhandled typed variant fails at the call site.
 * @returns never; a runtime value that escaped its type always throws.
 */
function assertNeverRelation(relation: never): never {
  throw new Error(`unreachable update relation: ${String(relation)}`)
}

/**
 * Update Center copy for one registry release check.
 *
 * Only a strictly newer published version is installable — the relation
 * `available` reports — so the other relations explain why nothing can be
 * installed rather than reporting the app as up to date.
 * @param result - the comparison produced by {@link checkRegistryRelease}.
 * @returns the message and the severity it renders with.
 */
export function describeReleaseCheck(
  result: RegistryReleaseResult,
): { message: string; messageKind: UpdateCenterState['messageKind'] } {
  if (result.latestVersion === undefined) {
    return { message: '未能读取发布版本，请稍后重试。', messageKind: 'err' }
  }
  switch (result.relation) {
    case 'ahead':
      return { message: `发现新版本 ${result.latestVersion}，可下载并安装。`, messageKind: 'warn' }
    case 'identical':
      return { message: `已是最新版本（${result.latestVersion}）。`, messageKind: 'ok' }
    case 'behind':
      return {
        message: `发布源最新版本（${result.latestVersion}）落后于当前载荷（${refLabel(result.currentVersion)}），不提供安装。`,
        messageKind: 'warn',
      }
    case 'unknown':
      return {
        message: `当前载荷未记录可比对的版本，无法确认发布源（${result.latestVersion}）更新，不提供安装。`,
        messageKind: 'warn',
      }
    default:
      return assertNeverRelation(result.relation)
  }
}

/** Build the initial UI state from the running payload. */
export function initialUpdateCenterState(currentSha: string | undefined): UpdateCenterState {
  return {
    repo: dshHomeRegistryLabel(),
    currentSha,
    latestSha: undefined,
    available: false,
    busy: false,
    phase: 'idle',
    message: currentSha === undefined
      ? '当前载荷未记录版本号，无法自动更新。'
      : '点击「检查更新」获取发布源的最新版本。',
    messageKind: currentSha === undefined ? 'warn' : 'busy',
    registryId: DEFAULT_NPM_MIRROR_ID,
    mirrors: NPM_MIRRORS,
  }
}

/**
 * Own one Update Center window and its IPC handlers.
 *
 * Call {@link UpdateCenter.installIpc} once at app ready, then
 * {@link UpdateCenter.open} from the menu or an automatic check.
 */
export class UpdateCenter {
  private readonly host: UpdateCenterHost
  private window: BrowserWindow | undefined
  private state: UpdateCenterState
  private ipcInstalled = false

  /**
   * @param host - payload / restart callbacks from the Electron main process.
   */
  constructor(host: UpdateCenterHost) {
    this.host = host
    this.state = initialUpdateCenterState(host.getPayload()?.manifest.sourceRef)
  }

  /** Register IPC handlers once for the app lifetime. */
  installIpc(): void {
    if (this.ipcInstalled) return
    this.ipcInstalled = true
    ipcMain.handle('update-center:get-state', () => this.snapshot())
    ipcMain.handle('update-center:check', async () => this.runCheck())
    ipcMain.handle('update-center:install', async (_event, options?: { registryId?: string }) => this.runInstall(options))
  }

  /** Current state copy for the renderer. */
  snapshot(): UpdateCenterState {
    return { ...this.state }
  }

  /**
   * Open (or focus) the Update Center.
   * @param openOptions.autoCheck - run a check immediately after the page loads.
   */
  open(openOptions: { autoCheck?: boolean } = {}): void {
    this.state = {
      ...this.state,
      repo: dshHomeRegistryLabel(),
      currentSha: this.host.getPayload()?.manifest.sourceRef ?? this.state.currentSha,
    }
    if (this.window !== undefined && !this.window.isDestroyed()) {
      this.window.focus()
      this.pushState()
      if (openOptions.autoCheck === true) void this.runCheck()
      return
    }
    const parent = this.host.getParentWindow()
    const windowOptions: Electron.BrowserWindowConstructorOptions = {
      width: 580,
      height: 620,
      minWidth: 480,
      minHeight: 480,
      show: false,
      autoHideMenuBar: true,
      title: '更新中心 — DeepSeek Harness',
      webPreferences: {
        preload: resolveUpdateCenterPreload(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    }
    if (parent !== undefined && !parent.isDestroyed()) windowOptions.parent = parent
    const win = new BrowserWindow(windowOptions)
    this.window = win
    win.once('ready-to-show', () => { win.show() })
    win.once('closed', () => { this.window = undefined })
    void win.loadFile(resolveUpdateCenterHtml()).then(() => {
      this.pushState()
      if (openOptions.autoCheck === true) void this.runCheck()
    })
  }

  /** Push the current state to the open window. */
  private pushState(): void {
    this.emit({ type: 'state', state: this.snapshot() })
  }

  /** Emit one renderer event. */
  private emit(payload: Record<string, unknown>): void {
    if (this.window === undefined || this.window.isDestroyed()) return
    this.window.webContents.send('update-center:event', payload)
  }

  /** Compare the payload version with the registry's newest release. */
  private async runCheck(): Promise<UpdateCenterState> {
    if (this.state.busy) return this.snapshot()
    const currentSha = this.host.getPayload()?.manifest.sourceRef
    this.state = {
      ...this.state,
      repo: dshHomeRegistryLabel(),
      currentSha,
      busy: true,
      phase: 'checking',
      message: '正在检查更新…',
      messageKind: 'busy',
    }
    this.pushState()
    try {
      // Chromium's stack resolves the system proxy; Node's global fetch does
      // not, so a check behind a proxy would time out against a reachable registry.
      const registryUrl = resolveNpmRegistry(this.state.registryId)
      const result = await checkRegistryRelease({
        registryUrl,
        ...(currentSha === undefined ? {} : { currentVersion: currentSha }),
        fetchImpl: await chromiumFetch(),
      })
      const available = result.available
      this.state = {
        ...this.state,
        repo: new URL(registryUrl).host,
        latestSha: result.latestVersion,
        available,
        busy: false,
        phase: 'idle',
        ...describeReleaseCheck(result),
      }
      this.pushState()
      return this.snapshot()
    } catch (error) {
      this.state = {
        ...this.state,
        busy: false,
        phase: 'error',
        available: false,
        message: error instanceof Error ? error.message : String(error),
        messageKind: 'err',
      }
      this.pushState()
      return this.snapshot()
    }
  }

  /** Install the selected release, activate it, and restart into it. */
  private async runInstall(options: { registryId?: string } = {}): Promise<UpdateCenterState> {
    if (this.state.busy) return this.snapshot()
    const payload = this.host.getPayload()
    const targetVersion = this.state.latestSha
    if (payload === undefined || targetVersion === undefined || !this.state.available) {
      this.state = {
        ...this.state,
        message: '没有可安装的更新，请先检查更新。',
        messageKind: 'warn',
      }
      this.pushState()
      return this.snapshot()
    }
    const registryId = options.registryId ?? this.state.registryId
    this.state = {
      ...this.state,
      registryId,
      busy: true,
      phase: 'install',
      message: '开始安装新版本…',
      messageKind: 'busy',
    }
    this.pushState()
    try {
      // Probe before the install: a mirror that does not answer costs
      // a few seconds here and a failed update later.
      const logLine = (line: string): void => { this.emit({ type: 'log', line }) }
      const registryUrl = await selectReachableRegistry(registryId, probeRegistry, logLine)
      this.emit({ type: 'log', line: `使用 npm 镜像：${registryUrl}` })
      await runRegistryUpdate({
        version: targetVersion,
        home: dshHome(),
        workDir: join(dshHome(), 'desktop', 'update-work'),
        currentNodeBinary: join(payload.root, payload.manifest.nodeBinary),
        currentPayloadRoot: payload.root,
        registryUrl,
        onProgress: (progress: UpdateProgress) => {
          this.state = {
            ...this.state,
            phase: progress.stage,
            message: progress.detail,
            messageKind: 'busy',
          }
          this.emit({ type: 'progress', stage: progress.stage, detail: progress.detail })
          this.pushState()
        },
        onLog: (line) => { this.emit({ type: 'log', line }) },
      })
      this.state = {
        ...this.state,
        currentSha: targetVersion,
        available: false,
        busy: true,
        phase: 'finalize',
        message: '更新完成，正在重启后端…',
        messageKind: 'ok',
      }
      this.pushState()
      await this.host.restartBackend()
      this.state = {
        ...this.state,
        currentSha: this.host.getPayload()?.manifest.sourceRef ?? targetVersion,
        busy: false,
        phase: 'done',
        message: `已切换到 ${targetVersion}。`,
        messageKind: 'ok',
      }
      this.pushState()
      return this.snapshot()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'log', line: message })
      this.state = {
        ...this.state,
        busy: false,
        phase: 'error',
        message: `更新失败，已保留当前版本。\n${message}`,
        messageKind: 'err',
      }
      this.pushState()
      return this.snapshot()
    }
  }
}
