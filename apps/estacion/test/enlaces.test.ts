import { expect, it } from 'vitest'
import { destinoQueNoDice } from '../src/shared/enlaces.js'

it.each([
  ['https://example.com/a', 'https://example.com/a'],
  ['https://example.com/', 'example.com'],
  ['https://example.com/a/', ' example.com/a '],
])('%s se lee como «%s»: no hay nada que añadir', (uri, texto) => expect(destinoQueNoDice(uri, texto)).toBeNull())

it.each([
  ['https://malo.io/x', 'https://banco.com', 'https://malo.io/x'],
  ['https://banco.com.malo.io/', 'https://banco.com', 'https://banco.com.malo.io/'],
  ['https://example.com/a', 'PR 12', 'https://example.com/a'],
  ['https://example.com/a', '', 'https://example.com/a'],
  // Una «а» cirílica, y un texto al revés.
  ['https://b\u0430nco.com/', 'https://b\u0430nco.com/', 'https://xn--bnco-53d.com/'],
  ['https://malo.io/\u202emoc', 'x', 'https://malo.io/%E2%80%AEmoc'],
])('%s bajo «%s» enseña %s', (uri, texto, destino) => expect(destinoQueNoDice(uri, texto)).toBe(destino))
