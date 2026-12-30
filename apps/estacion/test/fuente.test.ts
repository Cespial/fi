import { describe, expect, it } from 'vitest'
import { fusionar } from '../src/main/config.js'
import { esAccionDeFuente, tamanoTrasAccion } from '../src/renderer/fuente.js'
import { acotarFuente, CONFIG_POR_DEFECTO, FUENTE_MAX, FUENTE_MIN } from '../src/shared/config-tipos.js'

describe('esAccionDeFuente', () => {
  it('reconoce las tres acciones del menú Vista', () => {
    expect(esAccionDeFuente('fuente-mas')).toBe(true)
    expect(esAccionDeFuente('fuente-menos')).toBe(true)
    expect(esAccionDeFuente('fuente-normal')).toBe(true)
  })

  it('no se traga otras acciones del menú', () => {
    for (const accion of ['nueva', 'nueva-terminal', 'limpiar', 'buscar', 'sesion-1', 'fuente']) {
      expect(esAccionDeFuente(accion)).toBe(false)
    }
  })
})

describe('tamanoTrasAccion', () => {
  it('aumenta y reduce de uno en uno', () => {
    expect(tamanoTrasAccion('fuente-mas', 13, 13)).toBe(14)
    expect(tamanoTrasAccion('fuente-menos', 13, 13)).toBe(12)
  })

  it('no se pasa de los topes compartidos con el archivo', () => {
    expect(tamanoTrasAccion('fuente-mas', FUENTE_MAX, 13)).toBe(FUENTE_MAX)
    expect(tamanoTrasAccion('fuente-menos', FUENTE_MIN, 13)).toBe(FUENTE_MIN)
  })

  // El defecto que esta prueba cierra: con `{"fontSize": 18}` en el archivo,
  // Cmd+0 saltaba a 13 —la constante copiada a mano en App.tsx— y el tamaño
  // configurado quedaba inalcanzable sin volver a editar el archivo.
  it('«Tamaño original» vuelve al tamaño configurado, no al del código', () => {
    expect(tamanoTrasAccion('fuente-normal', 24, 18)).toBe(18)
    expect(18).not.toBe(CONFIG_POR_DEFECTO.fontSize)
  })

  it('«Tamaño original» vuelve al default cuando el archivo no dice nada', () => {
    expect(tamanoTrasAccion('fuente-normal', 20, CONFIG_POR_DEFECTO.fontSize)).toBe(CONFIG_POR_DEFECTO.fontSize)
  })

  it('acota también el tamaño configurado', () => {
    expect(tamanoTrasAccion('fuente-normal', 13, 999)).toBe(FUENTE_MAX)
    expect(tamanoTrasAccion('fuente-normal', 13, 1)).toBe(FUENTE_MIN)
  })
})

// Las dos mitades tienen que hablar del mismo número: el archivo lo acota al
// leerlo y el menú lo devuelve al pulsar Cmd+0. Si alguien vuelve a copiar el
// default o los topes a mano en un lado, estas pruebas se separan.
describe('el archivo y el menú comparten la fuente de verdad', () => {
  it('lo que el archivo acepta es exactamente lo que devuelve «Tamaño original»', () => {
    for (const escrito of [9, 13, 18, 24, 200, 2, 13.7]) {
      const configurado = fusionar({ fontSize: escrito }).fontSize
      expect(tamanoTrasAccion('fuente-normal', 13, configurado)).toBe(configurado)
      expect(configurado).toBe(acotarFuente(escrito))
    }
  })

  it('los topes del archivo son los del menú', () => {
    expect(fusionar({ fontSize: 1000 }).fontSize).toBe(FUENTE_MAX)
    expect(fusionar({ fontSize: 0 }).fontSize).toBe(FUENTE_MIN)
  })

  it('un archivo vacío deja el default de config-tipos', () => {
    expect(fusionar({}).fontSize).toBe(CONFIG_POR_DEFECTO.fontSize)
  })
})
