import { describe, expect, it } from 'vitest'
import { filtrarComandos } from '../src/renderer/paleta-filtro.js'

const comando = (titulo: string, palabras?: string[]) => ({ titulo, palabras })
const titulos = (lista: Array<{ titulo: string }>) => lista.map(({ titulo }) => titulo)

describe('filtrarComandos', () => {
  const lista = [comando('Limpiar pantalla'), comando('Aumentar fuente'), comando('Abrir Claude', ['agente'])]

  it('sin consulta, o solo con espacios, devuelve todo en su orden', () => {
    expect(filtrarComandos(lista, '')).toEqual(lista)
    expect(filtrarComandos(lista, '   ')).toEqual(lista)
  })

  it('ignora acentos y mayúsculas en los dos lados', () => {
    const acentos = [comando('Tamaño ORIGINAL'), comando('Edición')]
    expect(titulos(filtrarComandos(acentos, 'tamano'))).toEqual(['Tamaño ORIGINAL'])
    expect(titulos(filtrarComandos(acentos, 'EDICIÓN'))).toEqual(['Edición'])
  })

  it('busca también en las palabras asociadas', () => {
    expect(titulos(filtrarComandos(lista, 'agente'))).toEqual(['Abrir Claude'])
  })

  it('ordena prefijo de palabra, subcadena y subsecuencia', () => {
    const mezcla = [comando('t-e-r'), comando('Abarcaterra'), comando('Nueva terminal'), comando('~/x/tercero')]
    expect(titulos(filtrarComandos(mezcla, 'ter'))).toEqual(['Nueva terminal', '~/x/tercero', 'Abarcaterra', 't-e-r'])
  })

  it('encuentra el prefijo aunque antes aparezca como subcadena', () => {
    const mezcla = [comando('Mostrar'), comando('Contar tareas')]
    expect(titulos(filtrarComandos(mezcla, 'ta'))).toEqual(['Contar tareas', 'Mostrar'])
  })

  it('en empate conserva el orden original', () => {
    expect(titulos(filtrarComandos([comando('Abrir B'), comando('Abrir A')], 'abrir'))).toEqual(['Abrir B', 'Abrir A'])
  })

  it('sin coincidencias devuelve una lista vacía', () => {
    expect(filtrarComandos(lista, 'xyz')).toEqual([])
  })
})
