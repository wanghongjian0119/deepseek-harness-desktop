import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runRegistryUpdate } from '../src/updater/registry-update-job.ts'

let home: string
let payloadRoot: string
let workDir: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-desktop-registry-'))
  payloadRoot = join(home, 'payloads', '0.3.0-rc.2')
  workDir = join(home, 'desktop', 'update-work')
  await mkdir(join(payloadRoot, 'node', 'bin'), { recursive: true })
  await writeFile(join(payloadRoot, 'node', 'bin', 'node'), '#! /bin/sh\nexit 0\n', { mode: 0o755 })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('runRegistryUpdate', () => {
  it('refuses a target that is not a release version', async () => {
    await expect(runRegistryUpdate({
      version: 'latest',
      home,
      workDir,
      currentNodeBinary: join(payloadRoot, 'node', 'bin', 'node'),
      currentPayloadRoot: payloadRoot,
    })).rejects.toThrow(/invalid release version/)
  })

  it('refuses a runtime that carries no npm', async () => {
    await expect(runRegistryUpdate({
      version: '0.3.0-rc.4',
      home,
      workDir,
      currentNodeBinary: join(payloadRoot, 'node', 'bin', 'node'),
      currentPayloadRoot: payloadRoot,
    })).rejects.toThrow(/carries no npm/)
  })

  it('drops a half-built payload and keeps the work tree when the install produces nothing', async () => {
    await mkdir(join(payloadRoot, 'node', 'lib', 'node_modules', 'npm', 'bin'), { recursive: true })
    await writeFile(join(payloadRoot, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '')
    // `/bin/true` exits 0 without installing, so the run fails on the missing package.
    await expect(runRegistryUpdate({
      version: '0.3.0-rc.4',
      home,
      workDir,
      currentNodeBinary: '/bin/true',
      currentPayloadRoot: payloadRoot,
    })).rejects.toThrow(/work tree kept/)

    expect(existsSync(join(home, 'payloads', '0.3.0-rc.4'))).toBe(false)
    expect(existsSync(workDir)).toBe(true)
    const staged = JSON.parse(await readFile(join(workDir, 'runtime', 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(staged.dependencies['@deepseek-ai/dsh']).toBe('0.3.0-rc.4')
  })
})
