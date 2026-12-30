import { expect, test } from 'vitest'
import { configDeHerramienta, recortar } from '../src/renderer/tool-render.js'

test('las herramientas de lectura se resumen en una línea', () => {
  expect(configDeHerramienta('Read').presentacion).toBe('una-linea')
  expect(configDeHerramienta('Glob').presentacion).toBe('una-linea')
})

test('las que producen salida larga son colapsables', () => {
  expect(configDeHerramienta('Bash').presentacion).toBe('colapsable')
  expect(configDeHerramienta('Edit').presentacion).toBe('colapsable')
})

test('una herramienta desconocida cae en colapsable, nunca oculta', () => {
  expect(configDeHerramienta('HerramientaQueNoExiste').presentacion).toBe('colapsable')
})

test('el ruido interno se oculta', () => {
  expect(configDeHerramienta('TodoWrite').presentacion).toBe('oculta')
})

test('recortar deja las primeras líneas y cuenta las restantes', () => {
  const texto = ['a', 'b', 'c', 'd', 'e'].join('\n')
  expect(recortar(texto, 3)).toEqual({ visible: 'a\nb\nc', restantes: 2 })
})

test('recortar no inventa restantes cuando cabe entero', () => {
  expect(recortar('a\nb', 5)).toEqual({ visible: 'a\nb', restantes: 0 })
})

test('recortar no cuenta una línea fantasma por el salto final', () => {
  expect(recortar('a\nb\n', 5)).toEqual({ visible: 'a\nb\n', restantes: 0 })
})

test('recortar sigue contando bien cuando sí sobran líneas', () => {
  expect(recortar('a\nb\nc\nd\n', 2)).toEqual({ visible: 'a\nb', restantes: 2 })
})

test('cada herramienta conocida tiene un icono de la librería, no un emoji', () => {
  const iconos = {
    Read: 'archivo',
    Glob: 'buscar',
    Grep: 'buscar',
    WebFetch: 'globo',
    WebSearch: 'globo',
    Bash: 'terminal',
    Edit: 'lapiz',
    Write: 'lapiz',
    NotebookEdit: 'lapiz',
    Task: 'agente',
    TodoWrite: null,
    HerramientaQueNoExiste: null,
  }
  for (const [nombre, icono] of Object.entries(iconos)) expect(configDeHerramienta(nombre).icono).toBe(icono)
})
