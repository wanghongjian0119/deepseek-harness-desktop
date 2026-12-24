import { describe, expect, it, vi } from 'vitest'

const sockets = vi.hoisted(() => [] as {
  handlers: Map<string, (...args: unknown[]) => void>
  timeoutHandler: (() => void) | undefined
}[])

vi.mock('node:net', () => ({
  connect: () => {
    const socket = {
      handlers: new Map<string, (...args: unknown[]) => void>(),
      timeoutHandler: undefined as (() => void) | undefined,
      once(event: string, handler: (...args: unknown[]) => void) { socket.handlers.set(event, handler); return socket },
      setTimeout(_ms: number, handler: () => void) { socket.timeoutHandler = handler; return socket },
      destroy() { return socket },
    }
    sockets.push(socket)
    return socket
  },
}))

import { createProxyHealthMonitor } from '../src/health.ts'

describe('silent loopback endpoint', () => {
  it('counts it unreachable after the timeout and ignores a second settle', async () => {
    const pending = createProxyHealthMonitor(['http://127.0.0.1:7890'], () => undefined, {
      intervalMs: 1000,
      timeoutMs: 20,
    })
    const socket = sockets[0]
    expect(socket).toBeDefined()
    socket?.timeoutHandler?.()
    socket?.handlers.get('error')?.(new Error('late'))
    const monitor = await pending
    try {
      expect(monitor.isReachable('http://127.0.0.1:7890')).toBe(false)
    } finally {
      monitor.dispose()
    }
  })
})
