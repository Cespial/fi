// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorktreeDiffReview } from '@estacion/protocol'
import { WorktreeDiffDialog } from '../src/renderer/WorktreeDiffDialog.js'

const revision = (overrides: Partial<WorktreeDiffReview> = {}): WorktreeDiffReview => ({
  type: 'worktree-diff',
  id: '0123456789abcdef',
  branch: 'estacion/chat-1',
  baseCommit: '0'.repeat(40),
  headCommit: '1'.repeat(40),
  patch: 'diff --git a/a.ts b/a.ts\n+const seguro = true',
  truncated: false,
  generatedAt: Date.UTC(2026, 7, 24, 15, 30, 0),
  ...overrides,
})

afterEach(cleanup)

describe('WorktreeDiffDialog: procedencia y frescura', () => {
  it('muestra generatedAt como instantánea autoritativa y permite solicitar otra', () => {
    const onRetry = vi.fn()
    render(
      <WorktreeDiffDialog
        state={{ chatId: 'chat', estado: 'ready', revision: revision() }}
        onClose={vi.fn()}
        onRetry={onRetry}
      />,
    )
    const time = screen.getByText((_content, element) => element?.tagName === 'TIME')
    expect(time).toHaveAttribute('dateTime', '2026-08-24T15:30:00.000Z')
    expect(time.closest('[data-freshness="snapshot"]')).toHaveTextContent('Instantánea generada')
    expect(time.closest('[data-freshness="snapshot"]')).toHaveTextContent('hasta que la actualices')
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar diff' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('no inventa vigencia y conserva advertencias de truncación y controles bidi', () => {
    render(
      <WorktreeDiffDialog
        state={{
          chatId: 'chat',
          estado: 'ready',
          revision: revision({ patch: '+seguro\u202Egnp.exe', truncated: true }),
        }}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    )
    expect(screen.queryByText(/vigente|actualizado|sin cambios desde/i)).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Patch del worktree' })).toHaveTextContent('[U+202E]')
    expect(screen.getByText(/truncado al presupuesto de seguridad/)).toBeInTheDocument()
  })
})
