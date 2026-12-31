// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/TerminalView.js', () => ({
  TerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} className="terminal-host" />,
}))

import type { EncargoVista } from '@estacion/protocol'
import { App } from '../src/renderer/App.js'
import { publicarAtencion } from '../src/renderer/atencion-store.js'
import { duracionCorta, esDeIntento, filasDeMesa, lineasDeComparacion } from '../src/renderer/filas-intentos.js'
import { escribirDictado } from '../src/renderer/insertar-dictado.js'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import { createStation, session, SESSION_A, SESSION_C } from './helpers/estacion-falsa.js'
import { COMMIT, encargoVista, intentoVista, planDeIntentos } from './helpers/intentos.js'

let station: ReturnType<typeof createStation>

const emitir = (canal: string, ...args: unknown[]) => act(() => station.emit(canal, ...args))
const llegan = (encargos: EncargoVista[]) => emitir('intentos', encargos)
const campo = () => screen.getByRole<HTMLInputElement>('combobox')
const tecla = (key: string, resto: object = {}) => fireEvent.keyDown(campo(), { key, ...resto })
const opciones = () => screen.queryAllByRole('option').map((opcion) => opcion.getAttribute('aria-label'))
const elegir = (nombre: RegExp) => fireEvent.click(screen.getByRole('option', { name: nombre }))
const barra = () => screen.getByRole('status', { name: 'Barra de estado' })
const datos = () => [...document.querySelectorAll('.paleta-datos > div')].map((fila) => fila.textContent)
const pistas = () =>
  [...document.querySelectorAll('.paleta:not(.mesa) .franja-pie button')].map((boton) => boton.textContent)
const resolver = () => act(async () => {})

const PROYECTO = {
  id: 'web',
  nombre: 'Sitio web',
  carpeta: '~/web',
  procesos: [{ id: 'claude', nombre: 'Claude', agente: 'claude', comando: null, soloLectura: false }],
  bucles: [],
}

/** ⌘P → Sitio web → Encargar… */
async function encargar(): Promise<void> {
  emitir('menu', 'proyectos')
  elegir(/^Sitio web/)
  elegir(/^Encargar/)
  await resolver()
}
/** En la mesa, un clic mira la fila; ↵ la abre. */
const enMesa = (nombre: RegExp) => {
  elegir(nombre)
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Mesa' }), { key: 'Enter' })
}
const comparar = () => {
  fireEvent.click(screen.getByRole('button', { name: /pendiente/ }))
  enMesa(/intentos? listos?/)
}

beforeEach(() => {
  localStorage.clear()
  publicarAtencion(null)
  station = createStation()
  Object.defineProperty(window, 'estacion', { configurable: true, value: station.api })
  Element.prototype.scrollIntoView = vi.fn()
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
  render(<App />)
  emitir('sessions', [session(SESSION_A)])
  emitir('config', { ...CONFIG_POR_DEFECTO, proyectos: [PROYECTO] })
  llegan([])
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Encargar…', () => {
  it('lo que se dicta se va viendo en su campo, y a medias no se confirma', async () => {
    cleanup()
    station.api.dictadoDisponible.mockResolvedValue(true)
    await act(async () => void render(<App />))
    emitir('sessions', [session(SESSION_A)])
    emitir('config', { ...CONFIG_POR_DEFECTO, proyectos: [PROYECTO] })
    llegan([])
    await encargar()
    fireEvent.change(campo(), { target: { value: 'por favor' } })
    for (let i = 0; i < 2; i++) {
      fireEvent.keyDown(campo(), { key: 'Meta', code: 'MetaRight', metaKey: true })
      fireEvent.keyUp(campo(), { key: 'Meta', code: 'MetaRight' })
    }
    emitir('dictado', { id: 1, t: 'escuchando' })
    emitir('dictado', { id: 1, t: 'parcial', firme: 'arregla', provisional: 'la su' })
    expect(campo()).toHaveValue('por favor arregla la su')
    tecla('Enter')
    expect(campo()).toHaveValue('por favor arregla la su')
    emitir('dictado', { id: 1, t: 'final', texto: 'arregla la suma' })
    expect(campo()).toHaveValue('por favor arregla la suma ')
  })

  it('se escribe, se lee lo que hará y ↵ empieza justo eso', async () => {
    station.api.planDeIntentos.mockResolvedValue(planDeIntentos({ sinGuardar: true, preparar: 'npm ci' }))
    await encargar()
    expect(campo()).toHaveValue('')
    expect(screen.getByText(/Escribe qué hay que hacer/)).toBeInTheDocument()
    // Sin nada escrito no hay a dónde seguir.
    tecla('Enter')
    expect(datos()).toEqual([])
    expect(pistas()).toEqual(['← volver'])
    fireEvent.change(campo(), { target: { value: 'Arregla\u200b la suma\u{e0061} ' } })
    expect(pistas()).toEqual(['↵ seguir', '← volver'])
    tecla('Enter')
    await resolver()
    expect(opciones()).toEqual(['Empezar 2 intentos, Claude y Codex', 'Solo Claude', 'Solo Codex'])
    expect(datos()).toEqual([
      'Desdemain · c0ffee0 · tus cambios sin commit no entran',
      'Claudeclaude -p · tus permisos',
      'Codexcodex exec - · tus permisos',
      'Prepararnpm ci',
      'Verificarnpm test · ejecuta lo que escriban',
      'Límitemáx. 5 vueltas · 45 min cada una',
      'EncargoArregla la suma',
    ])
    expect(pistas()).toEqual(['↵ empezar', '← volver'])
    // El Enter mantenido no confirma.
    tecla('Enter', { repeat: true })
    expect(station.api.empezarIntentos).not.toHaveBeenCalled()
    tecla('Enter')
    expect(station.api.empezarIntentos).toHaveBeenCalledExactlyOnceWith(
      'web',
      'f'.repeat(64),
      ['claude', 'codex'],
      'Arregla la suma',
    )
    await waitFor(() => expect(barra()).toHaveTextContent('2 intentos en marcha'))
    // Lo ya encargado no vuelve a salir escrito.
    await encargar()
    expect(campo()).toHaveValue('')
  })

  it('un rechazo no pierde lo escrito, ni cerrar la franja a medias', async () => {
    station.api.empezarIntentos.mockRejectedValueOnce(new Error('algo cambió desde que lo leíste'))
    await encargar()
    fireEvent.change(campo(), { target: { value: 'Arregla la suma' } })
    tecla('Enter')
    await resolver()
    elegir(/^Solo Codex/)
    expect(station.api.empezarIntentos).toHaveBeenCalledWith('web', expect.anything(), ['codex'], 'Arregla la suma')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Encargar: algo cambió'))
    await encargar()
    expect(campo()).toHaveValue('Arregla la suma')
  })

  it('si no se puede, lo dice al entrar y ↵ vuelve a mirar', async () => {
    station.api.planDeIntentos.mockRejectedValueOnce(new Error('el repositorio no tiene ningún commit'))
    await encargar()
    expect(screen.getByText('No se puede: el repositorio no tiene ningún commit')).toBeInTheDocument()
    fireEvent.change(campo(), { target: { value: 'x' } })
    expect(pistas()).toContain('↵ mirar otra vez')
    tecla('Enter')
    await resolver()
    expect(screen.getByText(/Escribe qué hay que hacer/)).toBeInTheDocument()
    expect(opciones()).toEqual([])
  })

  it('← y esc vuelven paso a paso, con el texto intacto; un pegado de varias líneas no junta palabras', async () => {
    await encargar()
    fireEvent.paste(campo(), { clipboardData: { getData: () => 'uno\ndos\n\ttres' } })
    expect(campo()).toHaveValue('uno dos tres')
    tecla('Enter')
    await resolver()
    expect(opciones()).toHaveLength(3)
    tecla('Escape')
    expect(campo()).toHaveValue('uno dos tres')
    tecla('Escape')
    expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName(/^Encargar/)
  })

  it('lo dictado entra en el campo, detrás de lo escrito', async () => {
    await encargar()
    fireEvent.change(campo(), { target: { value: 'Arregla' } })
    const marca = campo().dataset.dictado!
    act(() => expect(escribirDictado(marca, 'la suma ')).toBe(true))
    expect(campo()).toHaveValue('Arregla la suma ')
    tecla('Enter')
    await resolver()
    // Ya confirmando, lo que llegue tarde no cambia lo que se está leyendo.
    expect(escribirDictado(marca, 'y más')).toBe(false)
  })

  it('un solo agente, o sin sitio para todos', async () => {
    const [claude, codex] = planDeIntentos().agentes
    station.api.planDeIntentos.mockResolvedValue(planDeIntentos({ agentes: [claude!], verificar: null, vueltas: 1 }))
    await encargar()
    fireEvent.change(campo(), { target: { value: 'x' } })
    tecla('Enter')
    await resolver()
    expect(opciones()).toEqual(['Empezar, Claude'])
    expect(datos()).toContain('Verificarnada: se comparan sin veredicto')
    station.api.planDeIntentos.mockResolvedValue(planDeIntentos({ agentes: [claude!, codex!], libres: 1 }))
    tecla('Escape')
    tecla('Enter')
    await resolver()
    expect(opciones()[0]).toBe('Empezar 2 intentos, ahora solo cabe 1 más')
    expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName(/^Solo Claude/)
  })

  it('con un daemon anterior no se ofrece', () => {
    emitir('intentos', null)
    emitir('menu', 'proyectos')
    elegir(/^Sitio web/)
    expect(opciones().join()).not.toContain('Encargar')
  })
})

describe('la comparación', () => {
  it('una fila por intento con sus columnas alineadas; ↵ enseña los cambios en la carpeta del proyecto', async () => {
    llegan([encargoVista()])
    expect(barra()).toHaveTextContent('1 pendiente')
    comparar()
    expect(station.api.intentosVistos).toHaveBeenCalledExactlyOnceWith('eeeeeeeeeeeeeeee')
    const detalles = [...document.querySelectorAll('.paleta:not(.mesa) .paleta-item-detalle')].map(
      (nodo) => nodo.textContent,
    )
    expect(detalles).toEqual([
      'pruebas ✓   4 archivos   +120 −31   3 vueltas    6 min',
      'pruebas ✗   9 archivos   +410 −88   5 vueltas   11 min   tocó pruebas',
    ])
    expect(pistas()).toEqual(['↵ ver cambios', '⌘↵ quedarme con este', '⌫ descartar'])
    expect(datos()).toEqual(['EncargoArregla la suma', 'Ramafi/2026-12-30-arregla-la-suma-claude'])
    tecla('ArrowDown')
    expect(datos()).toContain('Ramafi/2026-12-30-arregla-la-suma-codex')
    tecla('Enter')
    expect(station.api.revisarIntento).toHaveBeenCalledExactlyOnceWith('bbbbbbbbbbbbbbbb')
    await waitFor(() =>
      expect(station.api.create).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: '/Users/test/web',
          command:
            'git --git-dir ~/.fi/intentos/medidas/bbbbbbbbbbbbbbbb.git diff --no-ext-diff --no-textconv --stat --patch ba5e00000000 fi/2026-12-30-arregla-la-suma-codex',
        }),
      ),
    )
  })

  it('«midiendo la copia…» se va en cuanto acaba', async () => {
    let acabar = (_intento: ReturnType<typeof intentoVista>) => {}
    station.api.revisarIntento.mockReturnValueOnce(new Promise((resolve) => (acabar = resolve)))
    llegan([encargoVista()])
    comparar()
    tecla('Enter')
    await waitFor(() => expect(barra()).toHaveTextContent('midiendo la copia…'))
    await act(async () => acabar(intentoVista()))
    await waitFor(() => expect(barra()).not.toHaveTextContent('midiendo'))
  })

  it('⌘↵ deja la orden de unir escrita, sin enviar', async () => {
    llegan([encargoVista()])
    comparar()
    tecla('Enter', { metaKey: true })
    await waitFor(() =>
      expect(station.api.create).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: '/Users/test/web',
          command: null,
          prefill:
            "git fetch -q ~/.fi/intentos/medidas/aaaaaaaaaaaaaaaa.git fi/2026-12-30-arregla-la-suma-claude && git merge --no-ff -m 'Merge fi/2026-12-30-arregla-la-suma-claude' c0ffee0000000000000000000000000000000000",
        }),
      ),
    )
    expect(station.api.input).not.toHaveBeenCalled()
  })

  it('si su copia cambió desde que se miró, no escribe nada y vuelve a la comparación', async () => {
    station.api.revisarIntento.mockResolvedValueOnce(intentoVista({ marca: 'e'.repeat(64) }))
    llegan([encargoVista()])
    comparar()
    tecla('Enter', { metaKey: true })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Intentos: cambió desde que lo miraste'))
    expect(opciones()).toHaveLength(2)
    expect(station.api.create).not.toHaveBeenCalledWith(expect.objectContaining({ cwd: '/Users/test/web' }))
  })

  it('si no se puede guardar lo último, no se abre nada y se dice', async () => {
    station.api.revisarIntento.mockRejectedValueOnce(new Error('dejó más de 10000 archivos'))
    llegan([encargoVista()])
    comparar()
    tecla('Enter')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Intentos: dejó más de 10000 archivos'))
    expect(station.api.create).not.toHaveBeenCalledWith(expect.objectContaining({ cwd: '/Users/test/web' }))
  })

  it('⌫ enseña qué se pierde con las cuentas de ahora, y solo ↵ lo borra', async () => {
    const encargo = encargoVista()
    llegan([encargo])
    comparar()
    tecla('Backspace')
    expect(station.api.revisarIntento).toHaveBeenCalledExactlyOnceWith('aaaaaaaaaaaaaaaa')
    expect(datos()[0]).toBe('Se pierde4 archivos · +120 −31')
    expect(datos()[1]).toContain('con los commits y ramas que hiciera')
    const marca = 'd'.repeat(64)
    const [claude, codex] = encargo.intentos
    llegan([
      { ...encargo, visto: true, intentos: [{ ...claude!, archivos: 5, binarios: 1, ignorados: 2, marca }, codex!] },
    ])
    expect(datos()[0]).toBe('Se pierde5 archivos · +120 −31 y 1 binario y 2 archivos que Git ignora')
    expect(station.api.descartarIntento).not.toHaveBeenCalled()
    tecla('Enter')
    expect(station.api.descartarIntento).toHaveBeenCalledExactlyOnceWith('aaaaaaaaaaaaaaaa', marca)
    // Sigue en la comparación, con el que queda.
    llegan([{ ...encargo, visto: true, intentos: [codex!] }])
    expect(opciones()).toEqual([expect.stringMatching(/^Codex/)])
    llegan([])
    expect(screen.getByText(/Ya no queda ningún intento/)).toBeInTheDocument()
  })

  it('dice cuándo descartar no pierde nada', () => {
    const pierde = (cambios: Parameters<typeof intentoVista>[0]) => {
      cleanup()
      render(<App />)
      emitir('sessions', [session(SESSION_A)])
      llegan([encargoVista({ intentos: [intentoVista(cambios)] })])
      comparar()
      tecla('Backspace')
      return datos()[0]
    }
    expect(pierde({ unido: true })).toBe('Se pierdenada: ya lo uniste')
    expect(pierde({ archivos: 0 })).toBe('Se pierdenada: no cambió ningún archivo')
    expect(pierde({ archivos: 0, commit: null, marca: null, nota: 'roto' })).toBe(
      'Se pierdelo que haya en su copia; no se pudo medir',
    )
    expect(pierde({ unido: true, ignorados: 1 })).toBe('Se pierde1 archivo que Git ignora')
    expect(pierde({ archivos: 0, aparte: 2 })).toBe('Se pierde2 ramas o stash con trabajo sin comparar')
    expect(pierde({ archivos: 0, aparte: null })).toBe('Se pierdequizá más: no se pudo comprobar')
    expect(pierde({ fin: 'no-creado', rama: null, marca: null })).toBe('Se pierdenada: no llegó a empezar')
  })

  it('el que no cambió nada explica por qué y lleva a su terminal', () => {
    const nota = 'pidió permisos que no tiene: Edit(suma.js)'
    llegan([encargoVista({ intentos: [intentoVista({ archivos: 0, mas: 0, menos: 0, nota })] })])
    emitir('sessions', [
      session(SESSION_A),
      session('4444444444444444', { command: 'fi-bucle --intento aaaaaaaaaaaaaaaa' }),
    ])
    comparar()
    expect(opciones()).toEqual(['Claude, sin cambios   3 vueltas   6 min'])
    expect(datos()).toContain(`Claude${nota}`)
    expect(pistas()).toEqual(['↵ su terminal', '⌫ descartar'])
    tecla('Enter', { metaKey: true })
    expect(station.api.create).not.toHaveBeenCalled()
    tecla('Enter')
    expect(screen.getByTestId('4444444444444444')).toBeInTheDocument()
  })

  it('se vuelve a ella desde ⌘P mientras quede algo sin descartar', () => {
    llegan([encargoVista({ visto: true })])
    expect(barra()).not.toHaveTextContent('pendiente')
    emitir('menu', 'proyectos')
    elegir(/^Sitio web/)
    expect(opciones()).toContain('Intentos: Arregla la suma, 2 listos')
    elegir(/^Intentos:/)
    expect(opciones()).toHaveLength(2)
  })
})

describe('mientras corren', () => {
  it('su terminal no toma el foco ni ocupa panel, y su fila de la mesa lleva a ella', () => {
    const suya = session(SESSION_C, {
      command: 'fi-bucle --intento aaaaaaaaaaaaaaaa',
      name: 'Sitio web · intento Claude',
    })
    emitir('sessions', [session(SESSION_A), suya])
    expect(screen.getByTestId(SESSION_A)).toBeInTheDocument()
    expect(screen.queryByTestId(SESSION_C)).not.toBeInTheDocument()
    const corre = intentoVista({ estado: 'corriendo', fin: null, vuelta: 2, sesion: SESSION_C, commit: null })
    llegan([encargoVista({ listo: null, intentos: [corre] })])
    // Trabajando no pide nada: la barra calla.
    expect(barra()).not.toHaveTextContent('pendiente')
    emitir('menu', 'abrir-mesa')
    expect(opciones()).toEqual([expect.stringMatching(/^Sitio web · intento Claude, vuelta 2\/5/)])
    enMesa(/intento Claude/)
    expect(screen.getByTestId(SESSION_C)).toBeInTheDocument()
  })

  it('si al abrir fi solo hay terminales de intentos, abre la suya', () => {
    cleanup()
    render(<App />)
    emitir('sessions', [session(SESSION_C, { command: 'fi-bucle --intento aaaaaaaaaaaaaaaa' })])
    expect(station.api.create).toHaveBeenCalledWith(expect.objectContaining({ command: null, encabezado: true }))
  })
})

describe('piezas', () => {
  it('las filas de la mesa: una por intento mientras alguno corre; al acabar, una por encargo hasta verlo', () => {
    const hacer = { onComparar: vi.fn(), onIrATerminal: vi.fn(), onVisto: vi.fn() }
    const [claude, codex] = encargoVista().intentos
    const preparando = { ...codex!, estado: 'preparando' as const, sesion: null }
    const enMarcha = filasDeMesa([encargoVista({ listo: null, intentos: [claude!, preparando] })], hacer)
    expect(enMarcha).toMatchObject([
      { id: 'intento-aaaaaaaaaaaaaaaa', titulo: 'Sitio web · intento Claude', detalle: 'pruebas ✓', cuando: 1 },
      { titulo: 'Sitio web · intento Codex', detalle: 'preparando', vistazo: ['Arregla la suma'] },
    ])
    expect(enMarcha[0]).not.toHaveProperty('descartar')
    enMarcha[0]!.abrir('')
    expect(hacer.onIrATerminal).toHaveBeenCalledWith('4444444444444444')
    // Aún sin terminal, lleva a la comparación.
    enMarcha[1]!.abrir('')
    expect(hacer.onComparar).toHaveBeenCalledWith('eeeeeeeeeeeeeeee')

    const [lista] = filasDeMesa([encargoVista()], hacer)
    expect(lista).toMatchObject({
      titulo: 'Sitio web',
      detalle: '2 intentos listos · Arregla la suma',
      cuando: 2,
      vistazo: [expect.stringMatching(/^Claude {3}pruebas ✓/), expect.stringMatching(/^Codex {4}pruebas ✗/)],
    })
    lista!.descartar!()
    expect(hacer.onVisto).toHaveBeenCalledWith('eeeeeeeeeeeeeeee')
    expect(filasDeMesa([encargoVista({ visto: true })], hacer)).toEqual([])
  })

  it('el ✓ es solo de lo que se verificó, y un binario no se cuenta por líneas', () => {
    const linea = (cambios: Parameters<typeof intentoVista>[0]) =>
      lineasDeComparacion(encargoVista({ intentos: [intentoVista(cambios)] }))[0]
    expect(linea({ verificado: false })).toMatch(/^sin comprobar {3}4 archivos/)
    expect(linea({ verificado: false, commit: null, archivos: 0 })).toMatch(/^sin medir/)
    expect(linea({ archivos: 1, binarios: 1, mas: 0, menos: 0 })).toContain('1 archivo   1 binario')
    expect(linea({ tocoDependencias: true })).toMatch(/^pruebas ✓.*tocó dependencias$/)
    expect(linea({ tocoPruebas: true, tocoDependencias: true })).toMatch(/tocó pruebas y dependencias$/)
    expect(linea({ archivos: 2, binarios: 1 })).toContain('+120 −31 y 1 binario')
  })

  it('las columnas que nadie usa no dejan hueco', () => {
    const linea = (cambios: Parameters<typeof intentoVista>[0]) =>
      lineasDeComparacion(encargoVista({ intentos: [intentoVista(cambios)] }))
    expect(linea({ fin: 'no-creado', archivos: 0, vuelta: 0, ms: 0 })).toEqual(['no se creó'])
    expect(linea({ fin: 'verde', archivos: 1, unido: true, vuelta: 1, ms: 45_000 })).toEqual([
      'pruebas ✓   1 archivo   +120 −31   1 vuelta   45 s   ya unido',
    ])
    expect(linea({ estado: 'descartando' })).toEqual(['descartando'])
    expect(linea({ estado: 'midiendo' })).toEqual(['midiendo'])
    expect(duracionCorta(80 * 60_000)).toBe('1 h 20 min')
  })

  it('reconoce su terminal por la línea exacta', () => {
    expect(esDeIntento({ command: `fi-bucle --intento ${COMMIT.slice(0, 16)}` })).toBe(true)
    expect(esDeIntento({ command: 'fi-bucle web/verde' })).toBe(false)
    expect(esDeIntento({ command: null })).toBe(false)
  })
})
