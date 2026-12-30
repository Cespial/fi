import { describe, expect, it } from 'vitest'
import {
  alternarAmpliado,
  cajas,
  cerrarHoja,
  colocarEsperada,
  dividir,
  divisores,
  enfocar,
  enLienzo,
  fijarProporcion,
  moverFoco,
  ponerSesion,
  puedeDividir,
  quitarSesion,
  reasignarSesiones,
  redimensionar,
  sanear,
  type DireccionPanel,
  type Disposicion,
  type EjePanel,
} from '../src/renderer/paneles.js'

const VACIA: Disposicion = { raiz: null, foco: null }

const hojaDe = (d: Disposicion, sesion: string) => cajas(d).find((una) => una.sesion === sesion)!.hoja
const sesiones = (d: Disposicion) => cajas(d).map(({ sesion }) => sesion)
const conFoco = (d: Disposicion) => cajas(d).find(({ hoja }) => hoja === d.foco)?.sesion ?? null
const enfocada = (d: Disposicion, sesion: string) => enfocar(d, hojaDe(d, sesion))
const partir = (d: Disposicion, sesion: string, eje: EjePanel, nueva: string) =>
  dividir(d, hojaDe(d, sesion), eje, nueva)

const una = ponerSesion(VACIA, 'A')
/** A | B */
const dos = partir(una, 'A', 'fila', 'B')
/** A | (B / C) */
const enT = partir(dos, 'B', 'columna', 'C')
/** (A / D) | (B / C) */
const cuatro = partir(enT, 'A', 'columna', 'D')
/** A | (B | C) */
const tresEnFila = partir(dos, 'B', 'fila', 'C')

describe('dividir y puedeDividir', () => {
  it('la nueva ocupa la segunda mitad y se lleva el foco', () => {
    expect(cajas(dos)).toMatchObject([
      { sesion: 'A', caja: { x: 0, y: 0, ancho: 0.5, alto: 1 } },
      { sesion: 'B', caja: { x: 0.5, y: 0, ancho: 0.5, alto: 1 } },
    ])
    expect(cajas(enT)[2]).toMatchObject({ sesion: 'C', caja: { x: 0.5, y: 0.5, ancho: 0.5, alto: 0.5 } })
    expect(conFoco(enT)).toBe('C')
  })

  it('no repite ids, tampoco tras cerrar y volver a dividir', () => {
    const otra = partir(cerrarHoja(cuatro, hojaDe(cuatro, 'B')), 'A', 'fila', 'E')
    const ids = [...cajas(otra).map(({ hoja }) => hoja), ...divisores(otra).map(({ division }) => division)]
    expect(new Set(ids).size).toBe(7)
  })

  it('con cuatro hojas o una hoja que ya no existe devuelve la misma', () => {
    expect(partir(cuatro, 'A', 'fila', 'E')).toBe(cuatro)
    expect(dividir(dos, 'no-existe', 'fila', 'E')).toBe(dos)
    expect(dividir(VACIA, 'p1', 'fila', 'E')).toBe(VACIA)
  })

  it('una sesión ya visible se enfoca, no se duplica', () => {
    const d = partir(dos, 'B', 'columna', 'A')
    expect(sesiones(d)).toEqual(['A', 'B'])
    expect(conFoco(d)).toBe('A')
  })

  it('respeta el tamaño mínimo de las dos mitades en los dos ejes', () => {
    const a = hojaDe(una, 'A')
    expect(puedeDividir(una, a, 'fila', { ancho: 480, alto: 120 })).toBe(true)
    expect(puedeDividir(una, a, 'fila', { ancho: 479, alto: 120 })).toBe(false)
    expect(puedeDividir(una, a, 'fila', { ancho: 480, alto: 119 })).toBe(false)
    expect(puedeDividir(una, a, 'columna', { ancho: 240, alto: 240 })).toBe(true)
    expect(puedeDividir(una, a, 'columna', { ancho: 240, alto: 239 })).toBe(false)
    // Cuenta la caja de la hoja, no el lienzo entero.
    expect(puedeDividir(dos, hojaDe(dos, 'B'), 'fila', { ancho: 900, alto: 900 })).toBe(false)
  })

  it('no divide con cuatro hojas, sin hojas ni sobre una hoja que no existe', () => {
    const grande = { ancho: 9000, alto: 9000 }
    expect(puedeDividir(cuatro, hojaDe(cuatro, 'A'), 'fila', grande)).toBe(false)
    expect(puedeDividir(VACIA, 'p1', 'fila', grande)).toBe(false)
    expect(puedeDividir(dos, 'no-existe', 'fila', grande)).toBe(false)
  })
})

describe('cerrar, poner y quitar', () => {
  it('el hermano ocupa el hueco y recibe el foco en su hoja contigua', () => {
    const sinC = cerrarHoja(enT, hojaDe(enT, 'C'))
    expect(cajas(sinC)).toMatchObject([{ sesion: 'A' }, { sesion: 'B', caja: { x: 0.5, y: 0, ancho: 0.5, alto: 1 } }])
    expect(conFoco(sinC)).toBe('B')

    // (A | B) | C: al cerrar C, el foco va a B, que era su vecina.
    const izquierda = partir(dos, 'A', 'fila', 'M')
    expect(conFoco(cerrarHoja(enfocada(izquierda, 'B'), hojaDe(izquierda, 'B')))).toBe('M')
    expect(conFoco(cerrarHoja(enfocada(enT, 'A'), hojaDe(enT, 'A')))).toBe('B')
  })

  it('cerrar una hoja sin foco no se lo quita a quien se está usando', () => {
    const d = quitarSesion(enfocada(enT, 'A'), 'C')
    expect(sesiones(d)).toEqual(['A', 'B'])
    expect(conFoco(d)).toBe('A')
  })

  it('la única hoja no se cierra, pero sí se va con su sesión', () => {
    expect(cerrarHoja(una, hojaDe(una, 'A'))).toBe(una)
    expect(quitarSesion(una, 'A')).toEqual(VACIA)
    expect(cerrarHoja(dos, 'no-existe')).toBe(dos)
    expect(quitarSesion(dos, 'Z')).toBe(dos)
    expect(quitarSesion(VACIA, 'Z')).toBe(VACIA)
  })

  it('ponerSesion enfoca la visible y reemplaza la del foco sin tocar la forma', () => {
    expect(conFoco(ponerSesion(dos, 'A'))).toBe('A')
    expect(ponerSesion(dos, 'B')).toBe(dos)
    const d = ponerSesion(enfocada(enT, 'A'), 'Z')
    expect(sesiones(d)).toEqual(['Z', 'B', 'C'])
    expect(d.foco).toBe(hojaDe(enT, 'A'))
    expect(conFoco(ponerSesion({ ...dos, foco: null }, 'Z'))).toBe('Z')
  })
})

describe('moverFoco', () => {
  const ir = (d: Disposicion, desde: string, ...pasos: DireccionPanel[]) =>
    conFoco(pasos.reduce(moverFoco, enfocada(d, desde)))

  it('recorre un 2×2 y se detiene en los bordes', () => {
    expect(ir(cuatro, 'A', 'derecha')).toBe('B')
    expect(ir(cuatro, 'A', 'abajo')).toBe('D')
    expect(ir(cuatro, 'D', 'derecha')).toBe('C')
    expect(ir(cuatro, 'C', 'arriba')).toBe('B')
    expect(ir(cuatro, 'C', 'izquierda')).toBe('D')
    expect(ir(cuatro, 'A', 'izquierda')).toBe('A')
    expect(ir(cuatro, 'A', 'arriba')).toBe('A')
  })

  it('en T elige la de mayor solape', () => {
    const division = divisores(enT)[1]!.division
    expect(ir(fijarProporcion(enT, division, 0.7), 'A', 'derecha')).toBe('B')
    expect(ir(fijarProporcion(enT, division, 0.3), 'A', 'derecha')).toBe('C')
    expect(ir(enT, 'C', 'izquierda')).toBe('A')
  })

  it('no salta por encima de una hoja ni se confunde con decimales', () => {
    const torcida = divisores(tresEnFila).reduce((d, { division }) => fijarProporcion(d, division, 0.35), tresEnFila)
    expect(ir(torcida, 'A', 'derecha')).toBe('B')
    expect(ir(torcida, 'C', 'izquierda', 'izquierda')).toBe('A')
  })

  it('sin hojas no hace nada', () => {
    expect(moverFoco(VACIA, 'derecha')).toBe(VACIA)
  })
})

describe('redimensionar', () => {
  const proporciones = (d: Disposicion) => divisores(d).map(({ proporcion }) => proporcion)

  it('mueve la frontera hacia donde se pide, con topes en 15 y 85 %', () => {
    expect(proporciones(redimensionar(dos, hojaDe(dos, 'A'), 'derecha'))).toEqual([0.55])
    expect(proporciones(redimensionar(dos, hojaDe(dos, 'B'), 'derecha', 0.1))).toEqual([0.6])
    expect(proporciones(redimensionar(dos, hojaDe(dos, 'B'), 'izquierda'))).toEqual([0.45])
    const repetir = (hacia: DireccionPanel) =>
      Array.from({ length: 30 }).reduce<Disposicion>((d) => redimensionar(d, hojaDe(dos, 'A'), hacia), dos)
    expect(proporciones(repetir('derecha'))).toEqual([0.85])
    expect(proporciones(repetir('izquierda'))).toEqual([0.15])
    expect(redimensionar(repetir('derecha'), hojaDe(dos, 'A'), 'derecha')).toStrictEqual(repetir('derecha'))
  })

  it('con una frontera a cada lado, la hoja crece hacia el lado pedido', () => {
    const b = hojaDe(tresEnFila, 'B')
    expect(proporciones(redimensionar(tresEnFila, b, 'izquierda'))).toEqual([0.45, 0.5])
    expect(proporciones(redimensionar(tresEnFila, b, 'derecha'))).toEqual([0.5, 0.55])
  })

  it('sin divisiones en ese eje devuelve la misma', () => {
    expect(redimensionar(dos, hojaDe(dos, 'A'), 'abajo')).toBe(dos)
    expect(redimensionar(una, hojaDe(una, 'A'), 'derecha')).toBe(una)
    expect(redimensionar(dos, 'no-existe', 'derecha')).toBe(dos)
    expect(redimensionar(VACIA, 'p1', 'derecha')).toBe(VACIA)
  })
})

it('los divisores caen en la frontera y dicen qué región reparten', () => {
  expect(divisores(fijarProporcion(enT, divisores(enT)[0]!.division, 0.25))).toMatchObject([
    { eje: 'fila', caja: { x: 0.25, y: 0, ancho: 0, alto: 1 }, region: { x: 0, ancho: 1 } },
    {
      eje: 'columna',
      caja: { x: 0.25, y: 0.5, ancho: 0.75, alto: 0 },
      region: { x: 0.25, y: 0, ancho: 0.75, alto: 1 },
    },
  ])
  expect(fijarProporcion(VACIA, 'p1', 0.3)).toBe(VACIA)
})

describe('sanear y reasignarSesiones', () => {
  const guardada = (d: Disposicion): unknown => JSON.parse(JSON.stringify(d))

  it('devuelve lo guardado tal cual y poda las que ya no viven', () => {
    expect(sanear(guardada(cuatro), new Set('ABCD'))).toEqual(cuatro)
    const d = sanear(guardada(enT), new Set('AB'))
    expect(sesiones(d)).toEqual(['A', 'B'])
    // C tenía el foco: pasa a la primera que queda.
    expect(conFoco(d)).toBe('A')
    expect(sanear(guardada(enT), new Set())).toEqual(VACIA)
  })

  it('acota proporciones imposibles y no deja una sesión en dos hojas', () => {
    const { raiz } = guardada(dos) as { raiz: { proporcion: number; b: { sesion: string } } }
    raiz.proporcion = 40
    expect(divisores(sanear({ raiz, foco: 7 }, new Set('AB')))[0]!.proporcion).toBe(0.85)
    raiz.b.sesion = 'A'
    expect(sesiones(sanear({ raiz }, new Set('AB')))).toEqual(['A'])
  })

  it('con basura, vacía', () => {
    const hoja = (id: string, sesion: unknown = 'A') => ({ tipo: 'hoja', id, sesion })
    const division = (resto: object) => ({
      tipo: 'division',
      id: 'd',
      eje: 'fila',
      proporcion: 0.5,
      a: hoja('1'),
      b: hoja('2', 'B'),
      ...resto,
    })
    const ciclo = division({})
    ciclo.a = ciclo as never
    const cinco = division({
      a: division({ id: 'e', a: hoja('3', 'C'), b: hoja('4', 'D') }),
      b: division({ id: 'f', b: division({ id: 'g', a: hoja('5', 'E') }) }),
    })
    for (const raiz of [
      undefined,
      null,
      'texto',
      [],
      hoja(''),
      hoja('1', 3),
      { tipo: 'otro', id: 'x' },
      division({ eje: 'diagonal' }),
      division({ proporcion: null }),
      division({ b: undefined }),
      division({ b: hoja('1', 'B') }),
      ciclo,
      cinco,
    ]) {
      expect(sanear({ raiz, foco: '1' }, new Set('ABCDE'))).toEqual(VACIA)
    }
    for (const d of [null, undefined, 3, 'x', []]) expect(sanear(d, new Set('A'))).toEqual(VACIA)
  })

  it('reasigna sin tocar la forma y poda las que no tienen pareja', () => {
    const mapa = new Map([
      ['A', 'a2'],
      ['B', 'b2'],
      ['C', 'c2'],
    ])
    const d = reasignarSesiones(enT, mapa)
    expect(sesiones(d)).toEqual(['a2', 'b2', 'c2'])
    expect(d.foco).toBe(enT.foco)
    expect(cajas(d).map(({ caja }) => caja)).toEqual(cajas(enT).map(({ caja }) => caja))
    mapa.delete('B')
    expect(sesiones(reasignarSesiones(enT, mapa))).toEqual(['a2', 'c2'])
    expect(reasignarSesiones(VACIA, mapa)).toEqual(VACIA)
  })
})

describe('ampliar', () => {
  const ampliada = alternarAmpliado(enfocada(enT, 'B'))
  const seVe = (d: Disposicion) => sesiones(enLienzo(d))

  it('la del foco ocupa el lienzo, el árbol se conserva y volver lo deja igual', () => {
    expect(cajas(enLienzo(ampliada))).toMatchObject([{ sesion: 'B', caja: { x: 0, y: 0, ancho: 1, alto: 1 } }])
    expect(divisores(enLienzo(ampliada))).toEqual([])
    expect(ampliada.raiz).toBe(enT.raiz)
    expect(alternarAmpliado(ampliada)).toEqual(enfocada(enT, 'B'))
  })

  it('con un solo panel, o sin ninguno, no hace nada', () => {
    expect(alternarAmpliado(una)).toBe(una)
    expect(alternarAmpliado(VACIA)).toBe(VACIA)
  })

  it.each<[string, (d: Disposicion) => Disposicion, string[]]>([
    ['dividir', (d) => partir(d, 'B', 'fila', 'D'), ['A', 'B', 'D', 'C']],
    ['mover el foco', (d) => moverFoco(d, 'izquierda'), ['A', 'B', 'C']],
    ['ir a otra que ya estaba en un panel', (d) => ponerSesion(d, 'C'), ['A', 'B', 'C']],
    ['cambiar el tamaño', (d) => redimensionar(d, d.foco!, 'izquierda'), ['A', 'B', 'C']],
    ['cerrar su panel', (d) => cerrarHoja(d, d.foco!), ['A', 'C']],
  ])('%s la deshace', (_caso, hacer, visibles) => {
    expect(seVe(hacer(ampliada))).toEqual(visibles)
  })

  it('sigue ampliada al poner otra terminal en ella o al acabar una de las tapadas', () => {
    expect(seVe(ponerSesion(ampliada, 'D'))).toEqual(['D'])
    expect(seVe(quitarSesion(ampliada, 'A'))).toEqual(['B'])
    // Sin más paneles ya no hay nada ampliado.
    expect(quitarSesion(quitarSesion(ampliada, 'A'), 'C').ampliado).toBeUndefined()
  })

  it('no sobrevive a guardarla y leerla', () => {
    expect(sanear(JSON.parse(JSON.stringify(ampliada)), new Set(['A', 'B', 'C']))).toEqual(enfocada(enT, 'B'))
  })
})

describe('colocarEsperada', () => {
  it('va a donde se pidió, aunque el foco esté ya en otro panel', () => {
    const d = enfocada(dos, 'A')
    expect(sesiones(colocarEsperada(d, { junto: 'B', eje: 'fila' }, 'C'))).toEqual(['A', 'B', 'C'])
    const enSuPanel = colocarEsperada(d, { junto: 'B', eje: null }, 'C')
    expect(sesiones(enSuPanel)).toEqual(['A', 'C'])
    expect(conFoco(enSuPanel)).toBe('C')
  })

  it('si aquel panel ya no está, divide el del foco en vez de quitarle el sitio', () => {
    expect(sesiones(colocarEsperada(dos, { junto: 'X', eje: 'columna' }, 'C'))).toEqual(['A', 'B', 'C'])
    expect(sesiones(colocarEsperada(dos, { junto: 'X', eje: null }, 'C'))).toEqual(['A', 'C'])
    expect(sesiones(colocarEsperada(VACIA, { junto: 'X', eje: 'fila' }, 'C'))).toEqual(['C'])
  })
})
