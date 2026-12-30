import { z } from 'zod'

export const MAX_WORKTREE_PATCH_PREVIEW_BYTES = 96 * 1024

const pathSchema = z.string().min(1).max(32_768)
const commitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const revisionSchema = z.string().regex(/^[0-9a-f]{64}$/)
const boundedPatchSchema = z
  .string()
  .max(MAX_WORKTREE_PATCH_PREVIEW_BYTES)
  .refine((value) => new TextEncoder().encode(value).byteLength <= MAX_WORKTREE_PATCH_PREVIEW_BYTES, {
    message: `el preview del patch excede ${MAX_WORKTREE_PATCH_PREVIEW_BYTES} bytes UTF-8`,
  })

/**
 * Consentimiento para una captura concreta, no para "los cambios actuales".
 * El daemon vuelve a comprobar tanto HEAD como el SHA-256 del patch exacto.
 */
export const trackedChangesConsentSchema = z
  .object({
    baseCommit: commitSchema,
    revision: revisionSchema,
  })
  .strict()
export type TrackedChangesConsent = z.infer<typeof trackedChangesConsentSchema>

export const worktreeSourceInspectionSchema = z
  .object({
    type: z.literal('worktree-source-inspection'),
    repositoryRoot: pathSchema,
    baseCommit: commitSchema,
    trackedChanges: z.boolean(),
    trackedRevision: revisionSchema.nullable(),
    trackedPatchPreview: boundedPatchSchema,
    trackedPatchTruncated: z.boolean(),
    /** Incluye archivos untracked o ignored; ninguno se copia automáticamente. */
    untrackedChanges: z.boolean(),
  })
  .strict()
  .superRefine((inspection, context) => {
    if (inspection.trackedChanges !== (inspection.trackedRevision !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['trackedRevision'],
        message: 'trackedRevision debe existir exactamente cuando hay cambios tracked',
      })
    }
    if (!inspection.trackedChanges && (inspection.trackedPatchPreview !== '' || inspection.trackedPatchTruncated)) {
      context.addIssue({
        code: 'custom',
        path: ['trackedPatchPreview'],
        message: 'un checkout sin cambios tracked no puede contener preview',
      })
    }
  })
export type WorktreeSourceInspection = z.infer<typeof worktreeSourceInspectionSchema>

export const worktreeDiffReviewSchema = z
  .object({
    type: z.literal('worktree-diff'),
    id: z
      .string()
      .length(16)
      .regex(/^[0-9a-f]+$/),
    branch: z.string().min(1).max(4_096),
    baseCommit: commitSchema,
    headCommit: commitSchema,
    patch: boundedPatchSchema,
    truncated: z.boolean(),
    generatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type WorktreeDiffReview = z.infer<typeof worktreeDiffReviewSchema>
