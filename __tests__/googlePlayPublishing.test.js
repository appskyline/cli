/* Copyright 2013 - 2026 Waiterio LLC */
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expectConsoleError } from '@monorepool/root/vitest.strict.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { formatInspect } from '../formatOutput.js'
import googlePlayCommand from '../googlePlayCommand.js'
import { captureOutput, readJson, run } from './testHarness.js'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  upload: vi.fn(),
}))
vi.mock('../request.js', () => ({ default: mocks.api }))
vi.mock('../uploadGooglePlayBundle.js', () => ({ default: mocks.upload }))
let output
let directory
beforeEach(async () => {
  vi.resetAllMocks()
  output = captureOutput()
  process.exitCode = 0
  directory = await mkdtemp(path.join(os.tmpdir(), 'play-cli-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  process.exitCode = 0
  await rm(directory, { recursive: true, force: true })
})
it('plans without submitting and retains all explicit version codes', async () => {
  mocks.api.post.mockResolvedValue({ replacesTrackReleases: true })
  await run(googlePlayCommand(), [
    'release',
    'plan',
    'app',
    '--version-code',
    '2',
    '3',
    '--track',
    'internal',
    '--json',
  ])
  expect(mocks.api.post).toHaveBeenCalledWith(
    '/api/apps/app/google-play/release/plan?track=internal',
    { versionCodes: ['2', '3'], status: 'completed' },
  )
  expect(readJson(output)).toEqual({ replacesTrackReleases: true })
  expect(mocks.api.put).not.toHaveBeenCalled()
})
it('submits only after staging succeeds and preserves Google error details', async () => {
  mocks.api.put.mockRejectedValue(
    Object.assign(new Error('Already in review'), {
      status: 400,
      body: { details: { upstreamStatus: 409 } },
    }),
  )
  await run(googlePlayCommand(), [
    'release',
    'submit',
    'app',
    '--edit',
    'e',
    '--version-code',
    '3',
    '--json',
  ])
  expect(mocks.api.post).not.toHaveBeenCalled()
  expect(JSON.parse(output.stderr.join(''))).toMatchObject({
    editId: 'e',
    error: { details: { upstreamStatus: 409 } },
  })
  expect(process.exitCode).toBe(1)
})
it('commits with explicit defer-review only when requested', async () => {
  mocks.api.put.mockResolvedValue({ committed: false })
  mocks.api.post.mockResolvedValue({
    committed: true,
    reviewAction: 'console-required',
  })
  await run(googlePlayCommand(), [
    'release',
    'submit',
    'app',
    '--edit',
    'e',
    '--version-code',
    '3',
    '--defer-review',
    '--json',
  ])
  expect(mocks.api.post).toHaveBeenCalledWith(
    '/api/apps/app/google-play/edits/e/commit',
    { deferReview: true },
  )
  expect(readJson(output).reviewAction).toBe('console-required')
})
it('watch ignores an old published version and returns rejection for the requested version', async () => {
  vi.useFakeTimers()
  const old = {
    activeArtifacts: [{ versionCode: 2 }],
    releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_PUBLISHED',
  }
  mocks.api.get
    .mockResolvedValueOnce({ releases: [old] })
    .mockResolvedValueOnce({
      releases: [
        old,
        {
          activeArtifacts: [{ versionCode: 3 }],
          releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_NOT_APPROVED',
        },
      ],
    })
  const pending = run(googlePlayCommand(), [
    'releases',
    'watch',
    'app',
    '--version-code',
    '3',
    '--interval',
    '1',
    '--json',
  ])
  await vi.advanceTimersByTimeAsync(1000)
  await pending
  expect(readJson(output).outcome).toBe('rejected')
  expect(mocks.api.get).toHaveBeenCalledTimes(2)
  expect(process.exitCode).toBe(1)
})
it.each([
  ['PUBLISHED', 'published', 0],
  ['APPROVED_NOT_PUBLISHED', 'console-required', 1],
  ['NOT_SENT_FOR_REVIEW', 'console-required', 1],
])('reports %s correctly', async (state, outcome, code) => {
  mocks.api.get.mockResolvedValue({
    releases: [
      {
        activeArtifacts: [{ versionCode: 3 }],
        releaseLifecycleState: `RELEASE_LIFECYCLE_STATE_${state}`,
      },
    ],
  })
  await run(googlePlayCommand(), [
    'releases',
    'watch',
    'app',
    '--version-code',
    '3',
    '--json',
  ])
  expect(readJson(output).outcome).toBe(outcome)
  expect(process.exitCode).toBe(code)
})
it('times out for a missing version with a nonzero exit', async () => {
  vi.useFakeTimers()
  mocks.api.get.mockResolvedValue({ releases: [] })
  const pending = run(googlePlayCommand(), [
    'releases',
    'watch',
    'app',
    '--version-code',
    '3',
    '--timeout',
    '1',
    '--json',
  ])
  await vi.advanceTimersByTimeAsync(1000)
  await pending
  expect(readJson(output).outcome).toBe('timeout')
  expect(process.exitCode).toBe(1)
})
it('uploads the file directly to Google and prints no session capability', async () => {
  const file = path.join(directory, 'signed.aab')
  await writeFile(file, 'bundle')
  mocks.api.post.mockResolvedValue({
    uploadUrl: 'secret-session',
    packageName: 'com.example.app',
  })
  mocks.upload.mockResolvedValue({ versionCode: 3 })
  await run(googlePlayCommand(), [
    'release',
    'upload',
    'app',
    '--edit',
    'e',
    '--aab',
    file,
    '--json',
  ])
  expect(readJson(output)).toEqual({
    appId: 'app',
    editId: 'e',
    bundle: { versionCode: 3 },
    committed: false,
  })
  expect(mocks.api.post).toHaveBeenCalledWith(
    '/api/apps/app/google-play/edits/e/bundle-upload',
    { size: 6 },
  )
  expect(output.stdout.join('')).not.toContain('secret-session')
})
it('uploads parsed listing JSON and unmodified safety CSV', async () => {
  const file = path.join(directory, 'listing.json')
  await writeFile(
    file,
    JSON.stringify({ locales: [{ language: 'en-US', title: 'App' }] }),
  )
  mocks.api.put.mockResolvedValue({ committed: false })
  await run(googlePlayCommand(), [
    'metadata',
    'upload',
    'app',
    '--edit',
    'e',
    '--file',
    file,
    '--json',
  ])
  expect(mocks.api.put).toHaveBeenCalledWith(
    '/api/apps/app/google-play/edits/e/listings',
    { locales: [{ language: 'en-US', title: 'App' }] },
  )
  await writeFile(file, 'a,b\n1,2')
  mocks.api.post.mockResolvedValue({ uploaded: true })
  await run(googlePlayCommand(), [
    'data-safety',
    'upload',
    'app',
    '--file',
    file,
    '--json',
  ])
  expect(mocks.api.post).toHaveBeenCalledWith(
    '/api/apps/app/google-play/data-safety',
    { safetyLabels: 'a,b\n1,2' },
  )
})
it.each([
  [[], '/api/apps/app/google-play/credentials/check?track=production'],
  [
    ['--track', 'internal'],
    '/api/apps/app/google-play/credentials/check?track=internal',
  ],
])(
  'checks saved credentials with a read and no edit (%j)',
  async (track, path_) => {
    mocks.api.get.mockResolvedValue({ ok: true, track: 'internal' })
    await run(googlePlayCommand(), [
      'credentials',
      'check',
      'app',
      ...track,
      '--json',
    ])
    expect(mocks.api.get).toHaveBeenCalledWith(path_)
    expect(mocks.api.post).not.toHaveBeenCalled()
    expect(readJson(output)).toEqual({ ok: true, track: 'internal' })
  },
)
it('lists the releases of a track', async () => {
  mocks.api.get.mockResolvedValue({ releases: [] })
  await run(googlePlayCommand(), [
    'releases',
    'list',
    'app',
    '--track',
    'beta',
    '--json',
  ])
  expect(mocks.api.get).toHaveBeenCalledWith(
    '/api/apps/app/google-play/releases?track=beta',
  )
  expect(readJson(output)).toEqual({ releases: [] })
})
it('opens an edit with an empty body', async () => {
  mocks.api.post.mockResolvedValue({ editId: 'edit-1' })
  await run(googlePlayCommand(), ['edits', 'create', 'app', '--json'])
  expect(mocks.api.post).toHaveBeenCalledWith(
    '/api/apps/app/google-play/edits',
    {},
  )
  expect(readJson(output)).toEqual({ editId: 'edit-1' })
})
it.each([
  ['get', 'get', ''],
  ['discard', 'del', ''],
  ['validate', 'post', '/validate'],
  ['bundles', 'get', '/bundles'],
])(
  'edits %s calls %s on the encoded edit path',
  async (name, method, suffix) => {
    // Both ids are path segments, so neither may smuggle in another route.
    mocks.api[method].mockResolvedValue({ id: 'edit/1' })
    await run(googlePlayCommand(), [
      'edits',
      name,
      'my app',
      '--edit',
      'edit/1',
      '--json',
    ])
    expect(mocks.api[method]).toHaveBeenCalledWith(
      `/api/apps/my%20app/google-play/edits/edit%2F1${suffix}`,
    )
    expect(readJson(output)).toEqual({ id: 'edit/1' })
  },
)
it.each([
  [[], false],
  [['--defer-review'], true],
])(
  'commits an edit %j, sending it for review unless deferred',
  async (flags, deferReview) => {
    mocks.api.post.mockResolvedValue({ committed: true })
    await run(googlePlayCommand(), [
      'edits',
      'commit',
      'app',
      '--edit',
      'e',
      ...flags,
      '--json',
    ])
    expect(mocks.api.post).toHaveBeenCalledWith(
      '/api/apps/app/google-play/edits/e/commit',
      { deferReview },
    )
  },
)
it('stages a full release definition without committing it', async () => {
  const notes = path.join(directory, 'notes.json')
  await writeFile(
    notes,
    JSON.stringify([{ language: 'en-US', text: 'Faster search' }]),
  )
  mocks.api.put.mockResolvedValue({ staged: true, committed: false })
  await run(googlePlayCommand(), [
    'release',
    'stage',
    'app',
    '--edit',
    'e',
    '--track',
    'beta',
    '--version-code',
    '3',
    '4',
    '--status',
    'inProgress',
    '--fraction',
    '0.1',
    '--name',
    '3.0 (4)',
    '--notes',
    notes,
    '--json',
  ])
  expect(mocks.api.put).toHaveBeenCalledWith(
    '/api/apps/app/google-play/edits/e/tracks/beta',
    {
      versionCodes: ['3', '4'],
      status: 'inProgress',
      userFraction: 0.1,
      name: '3.0 (4)',
      releaseNotes: [{ language: 'en-US', text: 'Faster search' }],
    },
  )
  expect(mocks.api.post).not.toHaveBeenCalled()
  expect(readJson(output)).toEqual({ staged: true, committed: false })
})
it('sets a rollout fraction and halts one without a fraction', async () => {
  mocks.api.post.mockResolvedValue({ committed: true })
  await run(googlePlayCommand(), [
    'rollout',
    'set',
    'app',
    '--version-code',
    '3',
    '--fraction',
    '0.25',
    '--json',
  ])
  await run(googlePlayCommand(), [
    'rollout',
    'halt',
    'app',
    '--version-code',
    '3',
    '--track',
    'beta',
    '--json',
  ])
  expect(mocks.api.post.mock.calls).toEqual([
    [
      '/api/apps/app/google-play/rollout/production',
      { action: 'set', versionCode: '3', fraction: 0.25 },
    ],
    [
      '/api/apps/app/google-play/rollout/beta',
      { action: 'halt', versionCode: '3' },
    ],
  ])
})
it('reads the listings of an existing edit', async () => {
  mocks.api.get.mockResolvedValue({ listings: [{ language: 'en-US' }] })
  await run(googlePlayCommand(), [
    'metadata',
    'list',
    'app',
    '--edit',
    'e',
    '--json',
  ])
  expect(mocks.api.get).toHaveBeenCalledWith(
    '/api/apps/app/google-play/edits/e/listings',
  )
  expect(readJson(output)).toEqual({ listings: [{ language: 'en-US' }] })
})
it('prints a readable document without --json', async () => {
  mocks.api.get.mockResolvedValue({ releases: [{ name: '3.0' }] })
  await run(googlePlayCommand(), ['releases', 'list', 'app'])
  expect(output.logs).toEqual([formatInspect({ releases: [{ name: '3.0' }] })])
  expect(output.stdout).toEqual([])
})
it('reports a failure in words and exits nonzero without --json', async () => {
  expectConsoleError('error Google Play credentials missing')
  mocks.api.get.mockRejectedValue(new Error('Google Play credentials missing'))
  await run(googlePlayCommand(), ['credentials', 'check', 'app'])
  expect(output.errors).toEqual(['error Google Play credentials missing'])
  expect(output.stdout).toEqual([])
  expect(process.exitCode).toBe(1)
})
it('prefers the API message and its edit id when the command named none', async () => {
  mocks.api.post.mockRejectedValue(
    Object.assign(new Error('Request failed with status code 409'), {
      status: 409,
      body: {
        message: 'Another edit is open',
        details: { editId: 'open-edit' },
      },
    }),
  )
  await run(googlePlayCommand(), ['edits', 'create', 'app', '--json'])
  expect(JSON.parse(output.stderr.join(''))).toEqual({
    error: {
      message: 'Another edit is open',
      status: 409,
      details: { editId: 'open-edit' },
    },
    editId: 'open-edit',
  })
  expect(output.stdout).toEqual([])
  expect(process.exitCode).toBe(1)
})
it.each([
  ['--interval', 'soon'],
  ['--interval', '0.5'],
  ['--timeout', 'forever'],
  ['--timeout', '0'],
])('refuses to watch with %s %s', async (flag, value) => {
  await run(googlePlayCommand(), [
    'releases',
    'watch',
    'app',
    '--version-code',
    '3',
    flag,
    value,
    '--json',
  ])
  expect(JSON.parse(output.stderr.join('')).error.message).toBe(
    'interval must be at least 1 second and timeout must be positive',
  )
  expect(mocks.api.get).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(1)
})
it.each(['0', '03', '3.1', 'latest'])(
  'refuses to watch version code %s',
  async versionCode => {
    await run(googlePlayCommand(), [
      'releases',
      'watch',
      'app',
      '--version-code',
      versionCode,
      '--json',
    ])
    expect(JSON.parse(output.stderr.join('')).error.message).toBe(
      'version-code must be a positive integer',
    )
    expect(mocks.api.get).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  },
)
it.each([
  ['a file without the .aab extension', 'signed.apk', 'bundle'],
  ['an empty bundle', 'empty.aab', ''],
  ['a directory', 'folder.aab', null],
])('refuses to upload %s', async (_case, name, contents) => {
  const file = path.join(directory, name)
  if (contents === null) await mkdir(file)
  else await writeFile(file, contents)
  await run(googlePlayCommand(), [
    'release',
    'upload',
    'app',
    '--edit',
    'e',
    '--aab',
    file,
    '--json',
  ])
  expect(JSON.parse(output.stderr.join('')).error.message).toBe(
    'aab must be a nonempty .aab file',
  )
  expect(mocks.api.post).not.toHaveBeenCalled()
  expect(mocks.upload).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(1)
})
