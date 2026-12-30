import { expect, it } from 'vitest'
import { esRespuestaDelEmulador } from '../src/renderer/solo-lectura.js'

it.each([
  ['CPR', '\x1b[24;80R'],
  ['DECXCPR', '\x1b[?24;80R'],
  ['DSR', '\x1b[0n'],
  ['DA1', '\x1b[?1;2c'],
  ['DA2', '\x1b[>0;276;0c'],
  ['DECRPM', '\x1b[?2004;1$y'],
  ['DECRPM ANSI', '\x1b[4;2$y'],
  ['color de la paleta', '\x1b]4;1;rgb:ecec/6a6a/7070\x1b\\'],
  ['color del fondo', '\x1b]11;rgb:0f0f/0f0f/1111\x1b\\'],
])('deja pasar %s', (_nombre, datos) => {
  expect(esRespuestaDelEmulador(datos)).toBe(true)
})

it.each([
  ['texto', 'ls\r'],
  ['⌃C', '\x03'],
  ['una flecha', '\x1b[A'],
  ['⇧ y una flecha', '\x1b[1;2A'],
  ['F5', '\x1b[15~'],
  ['el foco', '\x1b[I'],
  ['perder el foco', '\x1b[O'],
  ['el ratón', '\x1b[<0;10;5M'],
  ['soltar el ratón', '\x1b[<0;10;5m'],
  ['pegado', '\x1b[200~x\x1b[201~'],
  ['texto detrás de una respuesta', '\x1b[0nrm -rf\r'],
  ['texto dentro de un color', '\x1b]11;rm\r\x1b\\'],
])('no deja pasar %s', (_nombre, datos) => {
  expect(esRespuestaDelEmulador(datos)).toBe(false)
})
