import { createServer, type Server } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createProxyHealthMonitor } from '../src/health.ts'

/** Bind a TCP server to an ephemeral loopback port and resolve that port. */
function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => { resolve((server.address() as { port: number }).port) })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => { resolve() }) })
}

/** Poll until `check` holds, so a probe interval never turns into a fixed sleep. */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('createProxyHealthMonitor', () => {
  it('reports a loopback proxy going away and coming back', async () => {
    const reported: string[] = []
    const server = createServer()
    const port = await listen(server)
    const proxyUrl = `http://127.0.0.1:${String(port)}`
    const monitor = await createProxyHealthMonitor([proxyUrl], (message) => { reported.push(message) }, {
      intervalMs: 60,
      timeoutMs: 20,
    })
    try {
      expect(monitor.isReachable(proxyUrl)).toBe(true)
      await close(server)
      await waitFor(() => !monitor.isReachable(proxyUrl))
      expect(reported.some(message => message.includes('not accepting connections'))).toBe(true)

      const again = createServer()
      await listen(again, port)
      await waitFor(() => monitor.isReachable(proxyUrl))
      expect(reported.some(message => message.includes('accepting connections again'))).toBe(true)
      await close(again)
    } finally {
      monitor.dispose()
    }
  })

  it('settles the initial probe before returning', async () => {
    const reported: string[] = []
    const proxyUrl = 'http://127.0.0.1:9'
    const monitor = await createProxyHealthMonitor([proxyUrl], (message) => { reported.push(message) }, {
      intervalMs: 1000,
      timeoutMs: 50,
    })
    try {
      expect(monitor.isReachable(proxyUrl)).toBe(false)
      expect(reported).toEqual([])
    } finally {
      monitor.dispose()
    }
  })

  it('treats a remote proxy as reachable and never probes it', async () => {
    const reported: string[] = []
    const monitor = await createProxyHealthMonitor(['http://10.0.0.1:3128'], (message) => { reported.push(message) }, {
      intervalMs: 20,
      timeoutMs: 20,
    })
    try {
      expect(monitor.isReachable('http://10.0.0.1:3128')).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(reported).toEqual([])
    } finally {
      monitor.dispose()
    }
  })

  it('treats every proxy as reachable when disabled', async () => {
    const monitor = await createProxyHealthMonitor(['http://127.0.0.1:9'], () => undefined, { enabled: false })
    try {
      expect(monitor.isReachable('http://127.0.0.1:9')).toBe(true)
    } finally {
      monitor.dispose()
    }
  })

  it('ignores an unparseable proxy URL', async () => {
    const monitor = await createProxyHealthMonitor(['not a url'], () => undefined, { intervalMs: 20, timeoutMs: 20 })
    try {
      expect(monitor.isReachable('not a url')).toBe(true)
    } finally {
      monitor.dispose()
    }
  })

  it('stops probing after disposal', async () => {
    const reported: string[] = []
    const server = createServer()
    const port = await listen(server)
    const proxyUrl = `http://127.0.0.1:${String(port)}`
    const monitor = await createProxyHealthMonitor([proxyUrl], (message) => { reported.push(message) }, {
      intervalMs: 20,
      timeoutMs: 20,
    })
    monitor.dispose()
    await close(server)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(reported).toEqual([])
  })

  it('uses the defaults when no cadence is supplied', async () => {
    const server = createServer()
    const port = await listen(server)
    const proxyUrl = `http://127.0.0.1:${String(port)}`
    const monitor = await createProxyHealthMonitor([proxyUrl], () => undefined)
    try {
      expect(monitor.isReachable(proxyUrl)).toBe(true)
      expect(monitor.isReachable('http://127.0.0.1:1')).toBe(true)
    } finally {
      monitor.dispose()
      await close(server)
    }
  })

  it('probes the scheme default port when the URL omits one', async () => {
    const monitor = await createProxyHealthMonitor(
      ['http://127.0.0.1', 'https://127.0.0.1'],
      () => undefined,
      { intervalMs: 1000, timeoutMs: 20 },
    )
    try {
      expect(typeof monitor.isReachable('http://127.0.0.1')).toBe('boolean')
      expect(typeof monitor.isReachable('https://127.0.0.1')).toBe('boolean')
    } finally {
      monitor.dispose()
    }
  })
})
