// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  leerAtencion,
  publicarAtencion,
  resumenAtencion,
  siguienteQueNecesita,
  textoDeAtencion,
  useAtencion,
  useEstadosAtencion,
} from '../src/renderer/atencion-store.js'
import { atencion } from './helpers/atencion.js'

afterEach(() => {
  cleanup()
  publicarAtencion(null)
})

describe('almacén de atención', () => {
  it('distingue «el daemon no informa» de «ninguna terminal tiene estado»', () => {
    const { result } = renderHook(() => useEstadosAtencion())
    expect(result.current).toBeNull()
    act(() => publicarAtencion([]))
    expect(result.current).toEqual([])
    act(() => publicarAtencion(null))
    expect(result.current).toBeNull()
  })

  it('cada publicación sustituye la lista entera', () => {
    const { result } = renderHook(() => useAtencion('a'))
    act(() => publicarAtencion([atencion({ id: 'a' }), atencion({ id: 'b' })]))
    expect(result.current?.id).toBe('a')
    act(() => publicarAtencion([atencion({ id: 'b' })]))
    expect(result.current).toBeNull()
    expect(leerAtencion('b')?.id).toBe('b')
    expect(renderHook(() => useAtencion(null)).result.current).toBeNull()
  })

  it('no repinta con una lista repetida ni por el cambio de otra terminal', () => {
    publicarAtencion([atencion({ id: 'a' }), atencion({ id: 'b' })])
    let deUna = 0
    let deTodas = 0
    renderHook(() => (deUna++, useAtencion('a')))
    renderHook(() => (deTodas++, useEstadosAtencion()))
    act(() => publicarAtencion([atencion({ id: 'a' }), atencion({ id: 'b' })]))
    expect([deUna, deTodas]).toEqual([1, 1])
    act(() => publicarAtencion([atencion({ id: 'a' }), atencion({ id: 'b', seen: true })]))
    expect([deUna, deTodas]).toEqual([1, 2])
  })
})

describe('siguienteQueNecesita', () => {
  const cola = [
    atencion({ id: 'c', since: 3 }),
    atencion({ id: 'a', since: 1, seen: true }),
    atencion({ id: 'b', since: 2 }),
    atencion({ id: 'lista', state: 'done', since: 0 }),
  ]

  it('elige la más antigua que te necesita antes que una terminada', () => {
    expect(siguienteQueNecesita(cola, null)).toBe('a')
    expect(siguienteQueNecesita(cola, 'lista')).toBe('a')
  })

  it('repetirla recorre la cola entera y da la vuelta', () => {
    expect(['a', 'b', 'c'].map((foco) => siguienteQueNecesita(cola, foco))).toEqual(['b', 'c', 'a'])
  })

  it('sin otra que te necesite va a la terminada sin ver más antigua', () => {
    const lista = [
      atencion({ id: 'a' }),
      atencion({ id: 'nueva', state: 'done', since: 9 }),
      atencion({ id: 'vieja', state: 'done', since: 5 }),
      atencion({ id: 'vista', state: 'done', since: 1, seen: true }),
    ]
    expect(siguienteQueNecesita(lista, 'a')).toBe('vieja')
  })

  it('no va a ninguna parte si no hay a dónde', () => {
    expect(siguienteQueNecesita([], null)).toBeNull()
    expect(siguienteQueNecesita([atencion({ id: 'a' }), atencion({ id: 'b', state: 'busy' })], 'a')).toBeNull()
  })
})

it('el resumen cuenta solo las que no están a la vista', () => {
  const lista = [
    atencion({ id: 'a' }),
    atencion({ id: 'b', seen: true }),
    atencion({ id: 'c', state: 'done' }),
    atencion({ id: 'd', state: 'done', seen: true }),
    atencion({ id: 'e', state: 'busy' }),
  ]
  expect(resumenAtencion(lista, new Set())).toEqual({ necesitan: 2, quien: null })
  expect(resumenAtencion(lista, new Set(['a']))).toEqual({ necesitan: 1, quien: 'b' })
  expect(resumenAtencion(lista, new Set(['a', 'b', 'c']))).toEqual({ necesitan: 0, quien: null })
})

it.each([
  ['trabaja', { state: 'busy', source: 'hook' }],
  ['trabaja', { state: 'busy', source: 'sequence' }],
  ['en curso', { state: 'busy', source: 'mark' }],
  ['te necesita', { state: 'needs-you', seen: true }],
  ['terminó', { state: 'done' }],
  [null, { state: 'done', seen: true }],
  [null, { state: 'idle' }],
  [null, { state: 'unknown' }],
] as const)('texto «%s»', (texto, cambios) => {
  expect(textoDeAtencion(atencion(cambios))).toBe(texto)
  expect(textoDeAtencion(null)).toBeNull()
})
