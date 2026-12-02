/* Copyright 2013 - 2026 Waiterio LLC */
import { beforeEach, describe, expect, it, vi } from 'vitest'

// `appskyline login --with-key` stores the secret and then calls the `verify`
// callback the CLI hands to @monorepool/agentfirst's login command: a resolved
// string is printed, a rejection drops the key again. The callback is
// AppSkyline's own, so it is captured from the real command factory and called
// with the API transport mocked.
const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  login: {},
}))

vi.mock('../request.js', () => ({ default: mocks.api }))
vi.mock('@monorepool/agentfirst/loginCommand.js', async importOriginal => {
  const { default: loginCommand } = await importOriginal()

  return {
    default: options => {
      mocks.login.options = options

      return loginCommand(options)
    },
  }
})

const { default: program } = await import('../index.js')

describe('login with an API key', () => {
  beforeEach(() => {
    mocks.api.get.mockReset()
  })

  it('is the AppSkyline login, named after its binary and its key variable', () => {
    expect(program.commands.map(command => command.name())).toContain('login')
    expect(mocks.login.options).toMatchObject({
      appUrl: 'https://app.appskyline.com',
      binaryName: 'appskyline',
      envKeyName: 'APPSKYLINE_API_KEY',
    })
  })

  it('proves the key with one authenticated read and says what it can see', async () => {
    mocks.api.get.mockResolvedValue([{ _id: 'app-1' }, { _id: 'app-2' }])

    await expect(mocks.login.options.verify()).resolves.toBe(
      'Logged in with an API key — 2 app(s) visible.',
    )
    expect(mocks.api.get).toHaveBeenCalledOnce()
    expect(mocks.api.get).toHaveBeenCalledWith('/api/apps')
  })

  it('rejects with the API failure, so login drops the key', async () => {
    const refused = Object.assign(new Error('Invalid API key'), {
      status: 401,
    })
    mocks.api.get.mockRejectedValue(refused)

    await expect(mocks.login.options.verify()).rejects.toBe(refused)
  })
})
