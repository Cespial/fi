import { describe, expect, it } from 'vitest'
import { patchVisible } from '../src/renderer/patch-visible.js'

describe('patchVisible', () => {
  it('hace visibles los controles bidi sin alterar el resto del patch', () => {
    expect(patchVisible('diff --git a/a b/a\n+seguro\u202Egnp.exe\u2066fin')).toBe(
      'diff --git a/a b/a\n+seguro[U+202E]gnp.exe[U+2066]fin',
    )
  })
})
