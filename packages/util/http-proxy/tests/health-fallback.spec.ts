import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { installProxyFromEnvironment, proxyEnvironmentForChild, proxyRouteFor } from '../src/index.ts'

/** Absolute-form request targets the fake proxy received. */
let proxied: string[] = []
let proxy: Server | undefined

/** The target every tunnelled-hop assertion uses; its host never resolves. */
const proxyTarget = 'http://origin.test/probe'

function listen(server: Server, port = 0): Promise<AddressInfo> {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => { resolve() }) })
}

async function startProxy(port = 0): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer((request, response) => {
    proxied.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('VIA-PROXY')
  })
  const address = await listen(server, port)
  return { server, url: `http://127.0.0.1:${String(address.port)}`, port: address.port }
}

function env(values: Record<string, string>): { get(name: string): { value: string } | undefined } {
  return { get: name => (name in values ? { value: values[name] as string } : undefined) }
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  proxied = []
  if (proxy !== undefined) {
    const running = proxy
    proxy = undefined
    await close(running)
  }
})

describe('loopback proxy health fallback', () => {
  it('routes directly while the proxy is down and back through it after recovery', async () => {
    const started = await startProxy()
    proxy = started.server
    const reported: string[] = []
    const dispose = await installProxyFromEnvironment(
      env({ HTTP_PROXY: started.url, HTTPS_PROXY: started.url }),
      (message) => { reported.push(message) },
      { health: { intervalMs: 60, timeoutMs: 20 } },
    )
    try {
      expect(proxyRouteFor(new URL(proxyTarget)).proxied).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(reported).toEqual([])
      await close(started.server)
      proxy = undefined
      await waitFor(() => !proxyRouteFor(new URL(proxyTarget)).proxied)
      expect(reported.some(message => message.includes('not accepting connections'))).toBe(true)
      await expect(fetch(proxyTarget, { signal: AbortSignal.timeout(500) })).rejects.toThrow()

      const again = await startProxy(started.port)
      proxy = again.server
      await waitFor(() => proxyRouteFor(new URL(proxyTarget)).proxied)
      await expect((await fetch(proxyTarget)).text()).resolves.toBe('VIA-PROXY')
      expect(proxied).toEqual([`GET ${proxyTarget}`])
    } finally {
      await dispose()
    }
  })

  it('leaves a remote proxy routed when it is unreachable', async () => {
    const dispose = await installProxyFromEnvironment(
      env({ HTTP_PROXY: 'http://10.0.0.1:3128' }),
      () => undefined,
      { health: { intervalMs: 60, timeoutMs: 20 } },
    )
    try {
      expect(proxyRouteFor(new URL(proxyTarget)).proxied).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('reproduces the pre-change route when health probing is disabled', async () => {
    const dispose = await installProxyFromEnvironment(
      env({ HTTP_PROXY: 'http://127.0.0.1:9' }),
      () => undefined,
      { health: { enabled: false } },
    )
    try {
      expect(proxyRouteFor(new URL(proxyTarget)).proxied).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('removes an unreachable loopback proxy from a child environment', async () => {
    const dispose = await installProxyFromEnvironment(
      env({ HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' }),
      () => undefined,
      { health: { intervalMs: 1000, timeoutMs: 20 } },
    )
    try {
      const child = proxyEnvironmentForChild()
      expect(child.HTTP_PROXY).toBeUndefined()
      expect(child.HTTPS_PROXY).toBeUndefined()
      expect(child.http_proxy).toBeUndefined()
      expect(child.https_proxy).toBeUndefined()
      expect(child).not.toHaveProperty('NODE_USE_ENV_PROXY')
    } finally {
      await dispose()
    }
  })
})
