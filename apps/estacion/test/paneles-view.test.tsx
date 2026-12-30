// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const montajes = vi.hoisted(() => ({ altas: [] as string[], bajas: [] as string[] }))

vi.mock('../src/renderer/TerminalView.js', async () => {
  const { useEffect } = await import('react')
  return {
    TerminalView: (props: {
      sessionId: string
      visible: boolean
      conFoco: boolean
      soloLectura: boolean
      medida?: string
    }) => {
      useEffect(() => {
        montajes.altas.push(props.sessionId)
        return () => void montajes.bajas.push(props.sessionId)
      }, [props.sessionId])
      return (
        <div
          data-testid={props.sessionId}
          data-visible={props.visible}
          data-foco={props.conFoco}
          data-lectura={props.soloLectura}
          data-medida={props.medida}
        >
          <textarea className="xterm" aria-label={`entrada ${props.sessionId}`} />
        </div>
      )
    },
  }
})

import { cajas, cerrarHoja, dividir, divisores, ponerSesion, type Disposicion } from '../src/renderer/paneles.js'
import { PanelesView } from '../src/renderer/PanelesView.js'

const una = ponerSesion({ raiz: null, foco: null }, 'B')
/** B | A: el orden de los ids es el contrario al de pantalla. */
const dos = dividir(una, una.foco!, 'fila', 'A')
const tres = dividir(dos, dos.foco!, 'columna', 'C')

const FIJAS = { soloLectura: new Set(['A']), fontSize: 13, fontFamily: 'Menlo', copiarAlSeleccionar: true }

let fijar: (d: Disposicion) => void
let actual: Disposicion
const alCambiar = vi.fn()

function Banco({ inicial, montadas, oculto = false }: { inicial: Disposicion; montadas: string[]; oculto?: boolean }) {
  const [disposicion, setDisposicion] = useState(inicial)
  fijar = setDisposicion
  actual = disposicion
  return (
    <PanelesView
      {...FIJAS}
      disposicion={disposicion}
      montadas={montadas}
      oculto={oculto}
      onCambiar={(d) => {
        alCambiar(d)
        setDisposicion(d)
      }}
    />
  )
}

const caja = (sesion: string) => screen.getByTestId(sesion).parentElement!
const proporcion = () => divisores(actual)[0]!.proporcion

beforeEach(() => {
  montajes.altas.length = 0
  montajes.bajas.length = 0
  alCambiar.mockClear()
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1000, height: 500 } as DOMRect)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const cambiarA = (d: Disposicion) => act(() => fijar(d))

describe('PanelesView', () => {
  it('dividir, reemplazar, cerrar y mover el foco nunca remontan ni mueven otra vista', () => {
    render(<Banco inicial={una} montadas={['B', 'A', 'C']} />)
    const nodos = [...document.querySelectorAll('.panel-caja')]
    const quitados: Node[] = []
    const observador = new MutationObserver((cambios) => cambios.forEach((c) => quitados.push(...c.removedNodes)))
    observador.observe(document.querySelector('.paneles')!, { childList: true })

    cambiarA(dos)
    cambiarA(tres)
    cambiarA({ ...tres, foco: una.foco })
    cambiarA(ponerSesion(dos, 'C'))
    cambiarA(cerrarHoja(tres, cajas(tres)[0]!.hoja))
    quitados.push(...observador.takeRecords().flatMap((c) => [...c.removedNodes]))

    expect([...document.querySelectorAll('.panel-caja')]).toEqual(nodos)
    expect(quitados.filter((nodo) => (nodo as Element).matches('.panel-caja'))).toEqual([])
    expect(montajes).toEqual({ altas: ['A', 'B', 'C'], bajas: [] })
  })

  it('atenúa los que no tienen el foco', () => {
    render(<Banco inicial={una} montadas={['B', 'A', 'C']} />)
    expect(caja('B').className).toBe('panel-caja')
    cambiarA(dos)
    expect(caja('A').className).toBe('panel-caja')
    expect(caja('B').className).toBe('panel-caja panel-sin-foco')
  })

  it('el orden de uso no mueve nodos', () => {
    const vista = render(<Banco inicial={dos} montadas={['A', 'B', 'C']} />)
    const nodos = [...document.querySelectorAll('.panel-caja')]
    vista.rerender(<Banco inicial={dos} montadas={['C', 'B', 'A']} />)
    expect([...document.querySelectorAll('.panel-caja')]).toEqual(nodos)
  })

  it('coloca cada caja y reparte visibilidad, foco y solo lectura', () => {
    render(<Banco inicial={dos} montadas={['A', 'B', 'C']} />)
    expect(caja('A')).toHaveStyle({ left: '50%', top: '0%', width: '50%', height: '100%' })
    expect(caja('C').hidden).toBe(true)
    expect(screen.getByTestId('A').dataset).toMatchObject({ visible: 'true', foco: 'true', lectura: 'true' })
    expect(screen.getByTestId('B').dataset).toMatchObject({ visible: 'true', foco: 'false', lectura: 'false' })
    expect(screen.getByTestId('C').dataset).toMatchObject({ visible: 'false', foco: 'false' })
    expect(caja('A')).not.toHaveClass('panel-sin-foco')
    expect(caja('B')).toHaveClass('panel-sin-foco')
  })

  it('con un chat delante conserva el árbol sin nada visible ni con foco', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} oculto />)
    expect(document.querySelector<HTMLElement>('.paneles')!.hidden).toBe(true)
    expect(document.querySelectorAll('[data-visible="true"], [data-foco="true"]')).toHaveLength(0)
    expect(montajes.bajas).toEqual([])
  })

  it('sin hojas no tapa el lienzo', () => {
    render(<Banco inicial={{ raiz: null, foco: null }} montadas={['A']} />)
    expect(document.querySelector<HTMLElement>('.paneles')!.hidden).toBe(true)
  })

  it('un clic o el foco del teclado enfocan su panel, una sola vez', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} />)
    fireEvent.mouseDown(screen.getByLabelText('entrada B'), { button: 2 })
    expect(screen.getByTestId('B').dataset.foco).toBe('true')
    fireEvent.focus(screen.getByLabelText('entrada B'))
    expect(alCambiar).toHaveBeenCalledOnce()
    fireEvent.focus(screen.getByLabelText('entrada A'))
    expect(screen.getByTestId('A').dataset.foco).toBe('true')
  })

  it('un clic en el margen no deja el teclado sin dueño', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} />)
    const margen = createEvent.mouseDown(screen.getByTestId('B'))
    fireEvent(screen.getByTestId('B'), margen)
    expect(margen.defaultPrevented).toBe(true)
    const texto = createEvent.mouseDown(screen.getByLabelText('entrada B'))
    fireEvent(screen.getByLabelText('entrada B'), texto)
    expect(texto.defaultPrevented).toBe(false)
  })

  it('la medida cambia solo en las cajas que cambian de tamaño', () => {
    render(<Banco inicial={dos} montadas={['A', 'B', 'C']} />)
    const medidas = () => ['A', 'B', 'C'].map((sesion) => screen.getByTestId(sesion).dataset.medida)
    const [a, b, c] = medidas()
    expect(c).toBeUndefined()
    cambiarA({ ...dos, foco: una.foco })
    expect(medidas()).toEqual([a, b, c])
    // `tres` parte en dos la caja de A.
    cambiarA(tres)
    expect(medidas()[0]).not.toBe(a)
    expect(medidas()[1]).toBe(b)
  })
})

describe('divisor', () => {
  const divisor = () => screen.getAllByRole('separator')[0]!

  it('arrastrar sigue al ratón dentro de los topes y sin seleccionar texto', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} />)
    const abajo = createEvent.mouseDown(divisor(), { clientX: 500, button: 0 })
    fireEvent(divisor(), abajo)
    expect(abajo.defaultPrevented).toBe(true)
    expect(divisor()).toHaveClass('arrastrando')
    fireEvent.mouseMove(window, { clientX: 600, buttons: 1 })
    expect(proporcion()).toBe(0.6)
    // Relativo al inicio del arrastre, no acumulado.
    fireEvent.mouseMove(window, { clientX: 650, buttons: 1 })
    expect(proporcion()).toBe(0.65)
    fireEvent.mouseMove(window, { clientX: 5000, buttons: 1 })
    expect(proporcion()).toBe(0.85)
    fireEvent.mouseUp(window)
    expect(divisor()).not.toHaveClass('arrastrando')
    fireEvent.mouseMove(window, { clientX: 300, buttons: 1 })
    expect(proporcion()).toBe(0.85)
  })

  it('mide sobre la región que reparte, no sobre el lienzo', () => {
    render(<Banco inicial={dividir(dos, dos.foco!, 'fila', 'C')} montadas={['A', 'B', 'C']} />)
    const interior = screen.getAllByRole('separator')[1]!
    fireEvent.mouseDown(interior, { clientX: 750, button: 0 })
    fireEvent.mouseMove(window, { clientX: 800, buttons: 1 })
    expect(divisores(actual)[1]!.proporcion).toBe(0.6)
  })

  it('en columna mide en vertical', () => {
    render(<Banco inicial={dividir(una, una.foco!, 'columna', 'A')} montadas={['A', 'B']} />)
    expect(divisor()).toHaveAttribute('aria-orientation', 'horizontal')
    fireEvent.mouseDown(divisor(), { clientY: 250, button: 0 })
    fireEvent.mouseMove(window, { clientY: 200, buttons: 1 })
    expect(proporcion()).toBe(0.4)
    fireEvent.mouseUp(window)
    fireEvent.keyDown(divisor(), { key: 'ArrowDown' })
    expect(proporcion()).toBe(0.45)
  })

  it('termina si el botón se soltó fuera, y el derecho no arrastra', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} />)
    fireEvent.mouseDown(divisor(), { clientX: 500, button: 2 })
    fireEvent.mouseMove(window, { clientX: 600, buttons: 2 })
    fireEvent.mouseDown(divisor(), { clientX: 500, button: 0 })
    fireEvent.mouseMove(window, { clientX: 600, buttons: 0 })
    fireEvent.mouseMove(window, { clientX: 700, buttons: 1 })
    expect(proporcion()).toBe(0.5)
  })

  it('si el panel se cierra a mitad del arrastre, no revive', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} />)
    fireEvent.mouseDown(divisor(), { clientX: 500, button: 0 })
    cambiarA(una)
    alCambiar.mockClear()
    fireEvent.mouseMove(window, { clientX: 600, buttons: 1 })
    expect(alCambiar).not.toHaveBeenCalled()
  })

  it('se maneja con el teclado y el doble clic vuelve a la mitad', () => {
    render(<Banco inicial={dos} montadas={['A', 'B']} />)
    expect(divisor()).toHaveAttribute('tabindex', '0')
    expect(divisor()).toHaveAttribute('aria-orientation', 'vertical')
    fireEvent.keyDown(divisor(), { key: 'ArrowRight' })
    expect(divisor()).toHaveAttribute('aria-valuenow', '55')
    fireEvent.keyDown(divisor(), { key: 'ArrowRight', metaKey: true })
    fireEvent.keyDown(divisor(), { key: 'ArrowDown' })
    expect(proporcion()).toBe(0.55)
    fireEvent.keyDown(divisor(), { key: 'Enter' })
    expect(proporcion()).toBe(0.5)
    fireEvent.keyDown(divisor(), { key: 'ArrowLeft' })
    expect(proporcion()).toBe(0.45)
    fireEvent.doubleClick(divisor())
    expect(proporcion()).toBe(0.5)
  })
})
