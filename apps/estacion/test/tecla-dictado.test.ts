// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emitirAccion } from '../src/renderer/acciones.js'
import { empezoAqui, vigilarTeclas } from '../src/renderer/guardia-teclas.js'
import { escucharTeclaDictado, type ControlDictado } from '../src/renderer/tecla-dictado.js'

let modo: ReturnType<ControlDictado['modo']>
let puede: boolean
let hechos: string[]
let terminal: HTMLTextAreaElement
const sueltas: Array<() => void> = []

const tecla = (tipo: 'keydown' | 'keyup', key: string, mas: KeyboardEventInit = {}) => {
  const evento = new KeyboardEvent(tipo, { key, code: key, bubbles: true, cancelable: true, ...mas })
  terminal.dispatchEvent(evento)
  return evento
}
const bajar = (mas: KeyboardEventInit = {}) => tecla('keydown', 'Meta', { code: 'MetaRight', metaKey: true, ...mas })
const subir = () => tecla('keyup', 'Meta', { code: 'MetaRight' })
const pasar = (ms: number) => void vi.advanceTimersByTime(ms)
const tocar = () => {
  bajar()
  pasar(80)
  subir()
  pasar(80)
}

beforeEach(() => {
  vi.useFakeTimers()
  modo = null
  puede = true
  hechos = []
  document.body.innerHTML = '<div class="terminal-host"><textarea></textarea></div>'
  terminal = document.querySelector('textarea')!
  Object.defineProperty(window, 'estacion', { configurable: true, value: { onMenu: () => () => undefined } })
  sueltas.push(
    vigilarTeclas(),
    escucharTeclaDictado({
      modo: () => modo,
      puede: () => puede,
      empezar: (libre) => {
        modo = libre ? 'libre' : 'mantenido'
        hechos.push(modo)
      },
      terminar: () => {
        modo = 'terminando'
        hechos.push('terminar')
      },
      dejar: () => {
        modo = 'terminando'
        hechos.push('dejar')
      },
      cancelar: () => {
        modo = null
        hechos.push('cancelar')
      },
    }),
  )
})
afterEach(() => {
  for (const soltar of sueltas.splice(0)) soltar()
  vi.useRealTimers()
})

describe('mantener', () => {
  it('250 ms sola empieza; soltarla termina', () => {
    bajar()
    pasar(249)
    expect(hechos).toEqual([])
    pasar(1)
    bajar({ repeat: true })
    pasar(5_000)
    subir()
    expect(hechos).toEqual(['mantenido', 'terminar'])
  })

  it.each<[string, () => void]>([
    ['otra tecla', () => void tecla('keydown', 'k', { metaKey: true })],
    ['un clic', () => void terminal.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))],
    ['una acción del menú, cuya tecla puede no llegar', () => emitirAccion('paleta')],
    ['otro modificador', () => void tecla('keydown', 'Shift', { metaKey: true })],
  ])('con %s antes es un atajo; después, cancela', (_que, hacer) => {
    bajar()
    pasar(100)
    hacer()
    pasar(1_000)
    subir()
    expect(hechos).toEqual([])
    bajar()
    pasar(300)
    hacer()
    subir()
    expect(hechos).toEqual(['mantenido', 'cancelar'])
  })

  it('el atajo sigue su camino', () => {
    bajar()
    pasar(300)
    expect(tecla('keydown', 'k', { metaKey: true }).defaultPrevented).toBe(false)
  })

  it('no empieza con otro modificador ya abajo, ni con la izquierda', () => {
    bajar({ shiftKey: true })
    pasar(300)
    subir()
    tecla('keydown', 'Meta', { code: 'MetaLeft', metaKey: true })
    bajar()
    pasar(300)
    subir()
    tecla('keyup', 'Meta', { code: 'MetaLeft' })
    expect(hechos).toEqual([])
    bajar()
    pasar(300)
    expect(hechos).toEqual(['mantenido'])
  })

  it('no empieza si no hay a quién hablarle', () => {
    puede = false
    bajar()
    pasar(300)
    subir()
    tocar()
    tocar()
    expect(hechos).toEqual([])
  })

  it('si la ventana pierde el teclado con ⌘ abajo (⌘Tab, ⌘espacio) lo deja, no lo termina', () => {
    bajar()
    pasar(100)
    window.dispatchEvent(new Event('blur'))
    pasar(300)
    expect(hechos).toEqual([])
    bajar()
    pasar(300)
    window.dispatchEvent(new Event('blur'))
    subir()
    expect(hechos).toEqual(['mantenido', 'dejar'])
  })

  it('si el anterior aún termina, empieza en cuanto queda libre y sigue abajo', () => {
    modo = 'terminando'
    bajar()
    pasar(600)
    expect(hechos).toEqual([])
    modo = null
    pasar(50)
    expect(hechos).toEqual(['mantenido'])
    subir()

    bajar()
    pasar(300)
    subir()
    modo = null
    pasar(500)
    expect(hechos).toEqual(['mantenido', 'terminar'])
  })
})

describe('doble toque', () => {
  it('empieza en manos libres, y otro toque termina', () => {
    tocar()
    tocar()
    expect(hechos).toEqual(['libre'])
    // Con las manos libres se puede teclear y cambiar de terminal.
    tecla('keydown', 'a')
    emitirAccion('sesion-2')
    tocar()
    expect(hechos).toEqual(['libre', 'terminar'])
  })

  it('un toque largo también termina', () => {
    modo = 'libre'
    bajar()
    pasar(600)
    subir()
    expect(hechos).toEqual(['terminar'])
  })

  it('dos toques separados, o con una tecla en medio, no son un doble toque', () => {
    tocar()
    pasar(500)
    tocar()
    tecla('keydown', 'a')
    tocar()
    expect(hechos).toEqual([])
  })
})

describe('Esc', () => {
  it.each(['mantenido', 'libre', 'terminando'] as const)(
    'cancela (%s) y no llega a la terminal ni repetido',
    (cual) => {
      modo = cual
      const alProceso = vi.fn()
      terminal.addEventListener('keydown', alProceso)
      expect(tecla('keydown', 'Escape').defaultPrevented).toBe(true)
      expect(hechos).toEqual(['cancelar'])
      expect(alProceso).not.toHaveBeenCalled()
      expect(empezoAqui(tecla('keydown', 'Escape', { repeat: true }))).toBe(false)
      tecla('keyup', 'Escape')
      pasar(100)
      expect(empezoAqui(tecla('keydown', 'Escape'))).toBe(false)
      tecla('keyup', 'Escape')
      pasar(400)
      expect(empezoAqui(tecla('keydown', 'Escape'))).toBe(true)
    },
  )

  it.each(['libre', 'terminando'] as const)('con un diálogo o un campo de fi delante es suyo (%s)', (cual) => {
    modo = cual
    puede = false
    expect(tecla('keydown', 'Escape').defaultPrevented).toBe(false)
    expect(hechos).toEqual([])
  })

  it('sin dictado es de la terminal', () => {
    expect(tecla('keydown', 'Escape').defaultPrevented).toBe(false)
  })
})
