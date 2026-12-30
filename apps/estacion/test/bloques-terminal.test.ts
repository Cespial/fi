import { describe, expect, it } from 'vitest'
import {
  aplicarMarca,
  continuar,
  estadoPublico,
  leerMarca,
  MAX_BLOQUES,
  SIN_MARCAS,
  type EventoMarca,
} from '../src/renderer/bloques-terminal.js'

const correr = (...eventos: Array<[EventoMarca['marca'], number, (number | null)?]>) =>
  eventos.reduce((estado, [marca, linea, exit = null]) => aplicarMarca(estado, { marca, linea, exit }), SIN_MARCAS)

describe('leerMarca', () => {
  it.each([
    ['A', { marca: 'A', exit: null }],
    ['A;cl=m;aid=12', { marca: 'A', exit: null }],
    ['C', { marca: 'C', exit: null }],
    ['C;', { marca: 'C', exit: null }],
    ['D;0', { marca: 'D', exit: 0 }],
    ['D;255', { marca: 'D', exit: 255 }],
    ['D;127;aid=3', { marca: 'D', exit: 127 }],
    ['D', { marca: 'D', exit: null }],
    ['D;', { marca: 'D', exit: null }],
    ['D;256', { marca: 'D', exit: null }],
    ['D;1270', { marca: 'D', exit: null }],
    ['D;-1', { marca: 'D', exit: null }],
    ['D;<b>1</b>', { marca: 'D', exit: null }],
  ])('%s', (datos, marca) => {
    expect(leerMarca(datos)).toEqual(marca)
  })

  it('ignora lo que no conoce', () => {
    for (const datos of ['', 'B', 'P;k=i', 'AB', 'D0', 'a', ' A']) expect(leerMarca(datos)).toBeNull()
  })
})

describe('aplicarMarca', () => {
  it('un comando completo es un bloque desde su prompt hasta el siguiente', () => {
    const estado = correr(['A', 3], ['C', 4], ['D', 9, 1])
    expect(estado.bloques).toEqual([{ lineaInicio: 3, lineaFin: 9, exit: 1 }])
    expect(estadoPublico(estado)).toEqual({
      hayMarcas: true,
      enPrompt: true,
      ultimo: { exit: 1 },
      cerrados: 1,
    })
  })

  it('mientras corre no está en el prompt y conserva el último cerrado', () => {
    const estado = correr(['A', 0], ['C', 1], ['D', 2, 0], ['A', 2], ['C', 3])
    expect(estado.bloques.at(-1)).toMatchObject({ lineaFin: null, exit: null })
    expect(estadoPublico(estado)).toEqual({
      hayMarcas: true,
      enPrompt: false,
      ultimo: { exit: 0 },
      cerrados: 1,
    })
  })

  it('un D sin C previo no cierra nada, pero cuenta como marca', () => {
    const estado = correr(['A', 0], ['D', 0, 1])
    expect(estado.bloques).toEqual([])
    expect(estadoPublico(estado)).toEqual({ hayMarcas: true, enPrompt: true, ultimo: null, cerrados: 0 })
    expect(estadoPublico(correr(['D', 0, 1])).enPrompt).toBe(false)
  })

  it('un A tras un C sin D cierra el bloque sin código', () => {
    const estado = correr(['A', 0], ['C', 1], ['A', 5])
    expect(estado.bloques).toEqual([{ lineaInicio: 0, lineaFin: 5, exit: null }])
    expect(estadoPublico(estado).enPrompt).toBe(true)
  })

  it('tolera marcas duplicadas de un shell que ya emite las suyas', () => {
    const estado = correr(['A', 0], ['A', 0], ['C', 1], ['C', 1], ['D', 4, 2], ['D', 4, 2], ['A', 4], ['A', 4])
    expect(estado.bloques).toEqual([{ lineaInicio: 0, lineaFin: 4, exit: 2 }])
    expect(estado.cerrados).toBe(1)
  })

  it('sin A previo, el bloque empieza donde el C', () => {
    expect(correr(['C', 7]).bloques[0]?.lineaInicio).toBe(7)
  })

  it('no acumula más de MAX_BLOQUES y el contador sigue', () => {
    let estado = SIN_MARCAS
    for (let i = 0; i < MAX_BLOQUES + 20; i++) {
      estado = aplicarMarca(estado, { marca: 'C', exit: null, linea: i })
      estado = aplicarMarca(estado, { marca: 'D', exit: 0, linea: i })
    }
    expect(estado.bloques).toHaveLength(MAX_BLOQUES)
    expect(estado.bloques[0]?.lineaInicio).toBe(20)
    expect(estado.cerrados).toBe(MAX_BLOQUES + 20)
  })
})

describe('continuar', () => {
  const previo = { hayMarcas: true, enPrompt: true, ultimo: { exit: 1 }, cerrados: 3 }
  const marcar = (estado: typeof SIN_MARCAS, marca: EventoMarca['marca'], exit: number | null = null) =>
    aplicarMarca(estado, { marca, exit, linea: 0 })

  it('sin nada previo no se sabe nada', () => {
    expect(continuar(null)).toBe(SIN_MARCAS)
    expect(continuar({ ...previo, hayMarcas: false })).toBe(SIN_MARCAS)
  })

  it('en el prompt conserva todo, y otro prompt no cierra nada', () => {
    expect(estadoPublico(continuar(previo))).toEqual(previo)
    expect(marcar(continuar(previo), 'A').cerrados).toBe(3)
    expect(marcar(continuar(previo), 'D', 0).cerrados).toBe(3)
  })

  it('con un comando en curso, cualquier vuelta al prompt lo da por terminado una vez', () => {
    const enCurso = continuar({ ...previo, enPrompt: false })
    expect(estadoPublico(marcar(enCurso, 'A'))).toMatchObject({ cerrados: 4, ultimo: { exit: null } })
    expect(marcar(marcar(enCurso, 'D', 2), 'A').cerrados).toBe(4)
    expect(marcar(marcar(enCurso, 'C'), 'A').cerrados).toBe(4)
  })

  it('al abrir una terminal ajena, un D con código sí es el fin de un comando', () => {
    expect(estadoPublico(marcar(SIN_MARCAS, 'D', 127))).toMatchObject({ cerrados: 1, ultimo: { exit: 127 } })
    expect(marcar(SIN_MARCAS, 'D').cerrados).toBe(0)
    expect(marcar(SIN_MARCAS, 'A').cerrados).toBe(0)
  })
})
