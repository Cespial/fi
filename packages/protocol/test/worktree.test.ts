import { expect, test } from 'vitest'
import {
  MAX_WORKTREE_PATCH_PREVIEW_BYTES,
  parseClientMessage,
  parseServerMessage,
  requestMessage,
  trackedChangesConsentSchema,
  worktreeDiffReviewSchema,
  worktreeSourceInspectionSchema,
} from '../src/index.js'

const CHAT_ID = '0123456789abcdef'
const COMMIT = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const REVISION = 'c'.repeat(64)

test('el consentimiento identifica un commit y el SHA-256 exacto del patch', () => {
  expect(trackedChangesConsentSchema.parse({ baseCommit: COMMIT, revision: REVISION })).toEqual({
    baseCommit: COMMIT,
    revision: REVISION,
  })
  expect(() => trackedChangesConsentSchema.parse({ baseCommit: 'HEAD', revision: REVISION })).toThrow()
  expect(() => trackedChangesConsentSchema.parse({ baseCommit: COMMIT, revision: 'c'.repeat(63) })).toThrow()
  expect(() =>
    trackedChangesConsentSchema.parse({ baseCommit: COMMIT, revision: REVISION, includeAll: true }),
  ).toThrow()
})

test('la inspección correlaciona presencia, revisión y preview bajo un límite en bytes', () => {
  expect(
    worktreeSourceInspectionSchema.parse({
      type: 'worktree-source-inspection',
      repositoryRoot: '/repo',
      baseCommit: COMMIT,
      trackedChanges: true,
      trackedRevision: REVISION,
      trackedPatchPreview: 'diff --git a/a b/a\n',
      trackedPatchTruncated: false,
      untrackedChanges: true,
    }),
  ).toMatchObject({ trackedChanges: true, untrackedChanges: true })
  expect(() =>
    worktreeSourceInspectionSchema.parse({
      type: 'worktree-source-inspection',
      repositoryRoot: '/repo',
      baseCommit: COMMIT,
      trackedChanges: false,
      trackedRevision: REVISION,
      trackedPatchPreview: '',
      trackedPatchTruncated: false,
      untrackedChanges: false,
    }),
  ).toThrow()
  expect(() =>
    worktreeSourceInspectionSchema.parse({
      type: 'worktree-source-inspection',
      repositoryRoot: '/repo',
      baseCommit: COMMIT,
      trackedChanges: true,
      trackedRevision: REVISION,
      trackedPatchPreview: 'á'.repeat(MAX_WORKTREE_PATCH_PREVIEW_BYTES / 2 + 1),
      trackedPatchTruncated: true,
      untrackedChanges: false,
    }),
  ).toThrow()
})

test('chat-create solo acepta el objeto de consentimiento en managed-safe', () => {
  const base = {
    t: 'chat-create' as const,
    cwd: '/repo',
    prompt: 'revisar',
    runtimeId: 'claude-agent-sdk',
    profile: 'managed-safe' as const,
  }
  expect(
    parseClientMessage(
      requestMessage('create-consented', {
        ...base,
        trackedChangesConsent: { baseCommit: COMMIT, revision: REVISION },
      }),
    ),
  ).toMatchObject({ command: { trackedChangesConsent: { baseCommit: COMMIT, revision: REVISION } } })
  expect(() =>
    parseClientMessage({
      t: 'request',
      id: 'create-boolean',
      command: { ...base, includeTrackedChanges: true },
    }),
  ).toThrow()
  expect(() =>
    parseClientMessage(
      requestMessage('create-native', {
        ...base,
        profile: 'native-compat',
        trackedChangesConsent: { baseCommit: COMMIT, revision: REVISION },
      }),
    ),
  ).toThrow()
})

test('los comandos y resultados de init/inspección/diff son request-response estrictos', () => {
  expect(parseClientMessage(requestMessage('init', { t: 'worktree-source-init', cwd: '/repo' }))).toMatchObject({
    command: { t: 'worktree-source-init', cwd: '/repo' },
  })
  expect(parseClientMessage(requestMessage('inspect', { t: 'worktree-source-inspect', cwd: '/repo' }))).toMatchObject({
    command: { t: 'worktree-source-inspect', cwd: '/repo' },
  })
  expect(parseClientMessage(requestMessage('diff', { t: 'worktree-diff', id: CHAT_ID }))).toMatchObject({
    command: { t: 'worktree-diff', id: CHAT_ID },
  })
  expect(
    parseServerMessage({
      t: 'response',
      id: 'diff',
      ok: true,
      result: {
        type: 'worktree-diff',
        id: CHAT_ID,
        branch: `estacion/${CHAT_ID}-review`,
        baseCommit: COMMIT,
        headCommit: HEAD,
        patch: 'diff',
        truncated: false,
        generatedAt: 1,
      },
    }),
  ).toMatchObject({ result: { type: 'worktree-diff', id: CHAT_ID } })
  expect(() =>
    worktreeDiffReviewSchema.parse({
      type: 'worktree-diff',
      id: '../escape',
      branch: 'main',
      baseCommit: COMMIT,
      headCommit: HEAD,
      patch: '',
      truncated: false,
      generatedAt: 1,
    }),
  ).toThrow()
})

test('WORKTREE_SOURCE_CHANGED es un error portable y reintentable', () => {
  expect(
    parseServerMessage({
      t: 'response',
      id: 'stale',
      ok: false,
      error: {
        code: 'WORKTREE_SOURCE_CHANGED',
        message: 'el patch cambió',
        retryable: true,
      },
    }),
  ).toMatchObject({ error: { code: 'WORKTREE_SOURCE_CHANGED', retryable: true } })
})

test('WORKTREE_EMPTY_REPOSITORY exige una acción explícita del usuario antes de reintentar', () => {
  expect(
    parseServerMessage({
      t: 'response',
      id: 'empty-repository',
      ok: false,
      error: {
        code: 'WORKTREE_EMPTY_REPOSITORY',
        message: 'Git fue inicializado; crea el primer commit y vuelve a inspeccionar',
        retryable: false,
      },
    }),
  ).toMatchObject({ error: { code: 'WORKTREE_EMPTY_REPOSITORY', retryable: false } })
})
