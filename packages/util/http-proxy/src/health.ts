/**
 * Loopback proxy health: a proxy on this machine that stops accepting connections must not take the
 * harness offline. The monitor follows proxy URLs the environment named and never invents one.
 * @module @deepseek-ai/dsh-http-proxy/health
 */

import { connect } from 'node:net'
import { isLoopbackHost } from './policy.ts'

/** Probe cadence for loopback proxies. */
export interface ProxyHealthOptions {
  /** Re-probe interval in milliseconds. Defaults to 10 000. */
  readonly intervalMs?: number
  /** Per-probe TCP connect timeout in milliseconds. Defaults to 500. */
  readonly timeoutMs?: number
  /** `false` leaves every proxy treated as reachable without probing. Defaults to true. */
  readonly enabled?: boolean
}

/** Loopback reachability for the proxy URLs an installed policy names. */
export interface ProxyHealthMonitor {
  /**
   * Whether one proxy URL is currently accepting connections.
   * @param proxyUrl - the proxy URL a policy resolved.
   * @returns true when probing is disabled, the proxy is not loopback, or its last probe connected.
   */
  isReachable(proxyUrl: string): boolean
  /** Stop the interval timer; no probe outlives it. */
  dispose(): void
}

const DEFAULT_INTERVAL_MS = 10_000
const DEFAULT_TIMEOUT_MS = 500

/** A monitor that probes nothing, used when probing is disabled or no loopback proxy exists. */
function staticMonitor(): ProxyHealthMonitor {
  return { isReachable: () => true, dispose: () => {} }
}

/**
 * Resolve a proxy URL's host and port for a TCP probe.
 * @param proxyUrl - a proxy URL from the resolved policy.
 * @returns the loopback host and port to connect to, or undefined when the URL is not a loopback proxy.
 */
function probeTarget(proxyUrl: string): { host: string; port: number } | undefined {
  const parsed = URL.parse(proxyUrl)
  if (parsed === null) return undefined
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!isLoopbackHost(host)) return undefined
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
  return { host, port }
}

/**
 * Probe one TCP endpoint.
 * @param host - the proxy host.
 * @param port - the proxy port.
 * @param timeoutMs - how long a silent endpoint stays unsettled before it counts as unreachable.
 * @returns true when a connection was accepted.
 */
function probe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    let settled = false
    const finish = (reachable: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    socket.setTimeout(timeoutMs, () => { finish(false) })
    socket.once('connect', () => { finish(true) })
    socket.once('error', () => { finish(false) })
  })
}

/**
 * Start reachability tracking for the loopback proxies a policy names.
 *
 * The initial probe settles before this returns, so the first route decision already reads a
 * verdict. A change in verdict is reported once through `report`.
 *
 * @param proxies - the active policy's proxy URLs, in any order.
 * @param report - receives one message per reachability change.
 * @param options - probe cadence and timeout.
 * @returns the monitor; its disposer stops probing.
 */
export async function createProxyHealthMonitor(
  proxies: readonly string[],
  report: (message: string) => void,
  options: ProxyHealthOptions = {},
): Promise<ProxyHealthMonitor> {
  if (options.enabled === false) return staticMonitor()
  const targets = new Map<string, { host: string; port: number }>()
  for (const proxy of proxies) {
    const target = probeTarget(proxy)
    if (target !== undefined) targets.set(proxy, target)
  }
  if (targets.size === 0) return staticMonitor()
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const reachable = new Map<string, boolean>()
  const probeAll = async (): Promise<void> => {
    await Promise.all([...targets].map(async ([proxy, target]) => {
      const next = await probe(target.host, target.port, timeoutMs)
      const previous = reachable.get(proxy)
      reachable.set(proxy, next)
      if (previous === undefined || previous === next) return
      report(next
        ? `proxy ${target.host}:${String(target.port)} is accepting connections again; routing through it`
        : `proxy ${target.host}:${String(target.port)} is not accepting connections; connecting directly until it accepts traffic again`)
    }))
  }
  await probeAll()
  const timer = setInterval(() => { void probeAll() }, intervalMs)
  timer.unref()
  return {
    isReachable(proxyUrl: string): boolean {
      return reachable.get(proxyUrl) ?? true
    },
    dispose(): void {
      clearInterval(timer)
    },
  }
}
