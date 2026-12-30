// @vitest-environment jsdom

import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_BLOQUES } from '../src/renderer/bloques-terminal.js'
import { instalarBloques, type PintorBloques } from '../src/renderer/pintor-bloques.js'

const A = '\x1b]133;A\x07'
const C = '\x1b]133;C\x07'
const D = (codigo: number | string) => `\x1b]133;D;${codigo}\x07`
const FILAS = 10
const ALTO_FILA = 20

// xterm real, sin abrir: el parser y los marcadores no necesitan DOM.
describe('instalarBloques', () => {
  let term: Terminal
  let host: HTMLElement
  let bloques: PintorBloques
  const publicar = vi.fn()

  const escribir = (texto: string) => new Promise<void>((resolve) => term.write(texto, resolve))
  const barras = () => [...host.querySelectorAll<HTMLElement>('.bloque-barra-fallo')]

  beforeEach(() => {
    term = new Terminal({ cols: 40, rows: FILAS, scrollback: 50, allowProposedApi: true })
    host = document.createElement('div')
    const pantalla = document.createElement('div')
    pantalla.className = 'xterm-screen'
    Object.defineProperty(pantalla, 'clientHeight', { value: FILAS * ALTO_FILA })
    host.append(pantalla)
    publicar.mockClear()
    bloques = instalarBloques(term, host, publicar)
  })

  afterEach(() => {
    bloques.dispose()
    term.dispose()
    vi.restoreAllMocks()
  })

  it('un comando correcto no deja nada a la vista', async () => {
    await escribir(`${A}$ ls\r\n${C}a.txt\r\n${D(0)}${A}$ `)
    expect(barras()).toHaveLength(0)
    expect(host.children).toHaveLength(1)
    expect(publicar).toHaveBeenLastCalledWith({
      hayMarcas: true,
      enPrompt: true,
      ultimo: { exit: 0 },
      cerrados: 1,
    })
  })

  it('un fallo lleva solo su barra, desde su prompt hasta antes del siguiente', async () => {
    const decorar = vi.spyOn(term, 'registerDecoration')
    await escribir(`hola\r\n${A}$ npm test\r\n${C}mal\r\n${D(1)}${A}$ `)
    const [barra] = barras()
    expect(barra!.style.top).toBe(`${ALTO_FILA}px`)
    expect(barra!.style.height).toBe(`${2 * ALTO_FILA}px`)
    expect(barra!.textContent).toBe('')
    expect(decorar).not.toHaveBeenCalled()
    barra!.dispatchEvent(new Event('animationend'))
    expect(barra!.classList.contains('bloque-nuevo')).toBe(false)
  })

  it('la barra se recorta a la vista cuando el comando no cabe en ella', async () => {
    await escribir(`${A}$ x\r\n${C}${'l\r\n'.repeat(15)}${D(2)}${A}$ `)
    // 17 líneas en 10 filas: la del prompt siguiente es la última.
    expect(barras()[0]!.style.top).toBe('0px')
    expect(barras()[0]!.style.height).toBe(`${9 * ALTO_FILA}px`)
    expect(barras()[0]!.hidden).toBe(false)
  })

  it('no marca nada cuando el comando borró la pantalla', async () => {
    await escribir(`${A}$ clear\r\n${C}\x1b[H\x1b[2J${D(1)}${A}$ `)
    expect(barras()).toHaveLength(0)
  })

  it('si se borró el inicio, la barra arranca en lo alto de la pantalla', async () => {
    await escribir(`${'v\r\n'.repeat(14)}${A}$ x\r\n${C}\x1b[H\x1b[2Jmal\r\n${D(1)}${A}$ `)
    expect(barras()[0]!.style.top).toBe('0px')
    expect(barras()[0]!.style.height).toBe(`${ALTO_FILA}px`)
  })

  it('en la pantalla alterna no dibuja, pero el estado sigue y al salir cierra normal', async () => {
    await escribir(`${A}$ vim\r\n${C}\x1b[?1049h${A}${C}${D(1)}`)
    expect(barras()).toHaveLength(0)
    await escribir(`\x1b[?1049l${A}$ vim\r\n${C}\x1b[?1049h~\x1b[?1049l${D(1)}${A}$ `)
    expect(barras()).toHaveLength(1)
  })

  it('limpiar quita todo y el bloque en curso sigue contando', async () => {
    await escribir(`${A}$ x\r\n${C}mal\r\n${D(1)}${A}$ y\r\n${C}`)
    expect(barras()).toHaveLength(1)
    term.clear()
    bloques.limpiar()
    expect(barras()).toHaveLength(0)
    await escribir(`mal\r\n${D(1)}${A}$ `)
    expect(barras()).toHaveLength(1)
    expect(barras()[0]!.style.top).toBe('0px')
  })

  describe('saltar', () => {
    const vista = () => term.buffer.active.viewportY
    const fila = () => term.buffer.active.getLine(vista())!.translateToString(true)
    const comando = (nombre: string, lineas: number, codigo = 0) =>
      `${A}$ ${nombre}\r\n${C}${`${nombre}\r\n`.repeat(lineas)}${D(codigo)}`

    it('sube de comando en comando, y el último ⌘↓ vuelve al final', async () => {
      await escribir(`${comando('uno', 12)}${comando('dos', 12, 1)}${comando('tres', 12)}${A}$ `)
      const vistas: string[] = []
      for (const hacia of ['anterior', 'anterior', 'anterior', 'anterior'] as const) {
        bloques.saltar(hacia)
        vistas.push(fila())
      }
      // Por encima del primero no hay ninguno: se queda.
      expect(vistas).toEqual(['$ tres', '$ dos', '$ uno', '$ uno'])
      bloques.saltar('siguiente')
      expect(fila()).toBe('$ dos')
      // Desde donde haya quedado la vista, no desde el último salto.
      term.scrollLines(3)
      bloques.saltar('anterior')
      expect(fila()).toBe('$ dos')
      bloques.saltar('siguiente')
      bloques.saltar('siguiente')
      expect(vista()).toBe(term.buffer.active.baseY)
      expect(term.getSelection()).toBe('')
    })

    it('llega al principio del que sigue corriendo y al que asoma cortado en lo más alto', async () => {
      await escribir(`${comando('uno', 40)}${A}$ dos\r\n${C}${'dos\r\n'.repeat(35)}`)
      bloques.saltar('anterior')
      expect(fila()).toBe('$ dos')
      bloques.saltar('anterior')
      expect(vista()).toBe(0)
      expect(fila()).toBe('uno')
    })

    it('tras ⌃L llega al prompt que zsh volvió a pintar arriba', async () => {
      await escribir(`${'v\r\n'.repeat(20)}${A}$ \x1b[H\x1b[2J$ x\r\n${C}${'x\r\n'.repeat(20)}`)
      bloques.saltar('anterior')
      expect(fila()).toBe('$ x')
    })

    it('si no vio pintar el prompt, llega a la línea del comando, aunque ocupe varias filas', async () => {
      await escribir(`encabezado\r\n$ ${'x'.repeat(50)}\r\n${C}${'l\r\n'.repeat(20)}`)
      bloques.saltar('anterior')
      expect(fila()).toBe(`$ ${'x'.repeat(38)}`)
    })

    it('no se mueve sin comandos, ni en la pantalla alterna', async () => {
      await escribir('l\r\n'.repeat(30))
      bloques.saltar('anterior')
      expect(vista()).toBe(term.buffer.active.baseY)
      await escribir(`${comando('uno', 12)}\x1b[?1049h`)
      const irA = vi.spyOn(term, 'scrollToLine')
      bloques.saltar('anterior')
      expect(irA).not.toHaveBeenCalled()
    })

    it('un comando que borró la pantalla no manda a lo más alto', async () => {
      await escribir(`${'v\r\n'.repeat(20)}${A}$ x\r\n${C}\x1b[H\x1b[2J${'x\r\n'.repeat(4)}`)
      bloques.saltar('anterior')
      expect(vista()).toBe(term.buffer.active.baseY)
    })

    it('salta sin animación y la deja como estaba', async () => {
      await escribir(`${comando('uno', 12)}${A}$ `)
      term.options.smoothScrollDuration = 120
      let durante: number | undefined
      vi.spyOn(term, 'scrollToLine').mockImplementation(() => {
        durante = term.options.smoothScrollDuration
      })
      bloques.saltar('anterior')
      expect(durante).toBe(0)
      expect(term.options.smoothScrollDuration).toBe(120)
    })
  })

  describe('salida', () => {
    const texto = () => {
      const salida = bloques.salida()
      return typeof salida === 'string' || salida === null ? salida : salida.texto
    }

    it('es la del último que terminó: sin prompt ni comando, sin colores y con las líneas partidas unidas', async () => {
      const larga = `${'x'.repeat(39)}一二 y ${'z'.repeat(50)}`
      await escribir(
        `${A}$ uno\r\n${C}uno\r\n${D(0)}${A}~\r\n$ dos\r\n${C}\x1b[31mrojo\x1b[0m  \r\n\r\n${larga}\r\n${D(1)}${A}~\r\n$ `,
      )
      expect(bloques.salida()).toEqual({ texto: `rojo  \n\n${larga}`, lineas: 3, recortada: false })
      // Al estrechar la terminal las filas cambian; el texto, no.
      term.resize(25, FILAS)
      expect(texto()).toBe(`rojo  \n\n${larga}`)
    })

    it('sin salto de línea final: hasta donde llega, y sin el % que añade zsh', async () => {
      await escribir(`${A}$ x\r\n${C}uno\r\ndos${D(0)}${A}$ `)
      expect(texto()).toBe('uno\ndos')
      const promptSp = `\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m${' '.repeat(39)}\r \r`
      for (const [impreso, copiado] of [
        ['100 ', '100 '],
        ['100%', '100%'],
        ['x'.repeat(40), 'x'.repeat(40)],
        ['x'.repeat(39), 'x'.repeat(39)],
        ['50%\r\n', '50%'],
      ]) {
        await escribir(`x\r\n${C}${impreso}${promptSp}${D(0)}${A}\r\x1b[0m\x1b[J$ `)
        expect(texto()).toBe(copiado)
      }
    })

    it('la del elegido con un salto mientras siga a la vista', async () => {
      const comando = (nombre: string) => `${A}$ ${nombre}\r\n${C}${`${nombre}\r\n`.repeat(12)}${D(0)}`
      await escribir(`${comando('uno')}${comando('dos')}${comando('tres')}${A}$ cuatro\r\n${C}${'4\r\n'.repeat(12)}`)
      const primera = () => texto()?.split('\n')[0]
      // Con uno en marcha y ninguno elegido, la del anterior ya es vieja.
      expect(bloques.salida()).toBe('en-curso')
      bloques.saltar('anterior')
      expect(bloques.salida()).toBe('en-curso')
      bloques.saltar('anterior')
      bloques.saltar('anterior')
      expect(primera()).toBe('dos')
      term.scrollLines(5)
      expect(primera()).toBe('dos')
      term.scrollToTop()
      expect(bloques.salida()).toBe('en-curso')
      bloques.saltar('siguiente')
      expect(primera()).toBe('dos')
      term.scrollToBottom()
      expect(bloques.salida()).toBe('en-curso')
      await escribir(D(0))
      expect(primera()).toBe('4')
    })

    it('dice si perdió el principio, y tras un borrado solo cuenta lo que queda', async () => {
      await escribir(`${A}$ x\r\n${C}${'l\r\n'.repeat(90)}${D(0)}${A}$ `)
      expect(bloques.salida()).toEqual({ texto: Array(59).fill('l').join('\n'), lineas: 59, recortada: true })
      await escribir(`y\r\n${C}\x1b[H\x1b[2Jqueda\r\n${D(0)}${A}$ `)
      expect(bloques.salida()).toEqual({ texto: 'queda', lineas: 1, recortada: false })
      // `clear; npm test`: la salida nueva no cabe en la pantalla, y está entera.
      await escribir(`z\r\n${C}\x1b[3J\x1b[H\x1b[2J${'n\r\n'.repeat(30)}${D(0)}${A}$ `)
      expect(bloques.salida()).toEqual({ texto: Array(30).fill('n').join('\n'), lineas: 30, recortada: false })
      bloques.saltar('anterior')
      expect(term.buffer.active.viewportY).toBe(0)
    })

    it('sin comandos terminados no hay ninguna; limpiar deja contar al que está en marcha', async () => {
      await escribir('hola\r\n')
      expect(bloques.salida()).toBeNull()
      await escribir(`${A}$ x\r\n${C}antes\r\n`)
      expect(bloques.salida()).toBe('en-curso')
      term.clear()
      bloques.limpiar()
      await escribir(`después\r\n${D(0)}${A}$ `)
      expect(texto()).toBe('después')
      bloques.reiniciar()
      expect(bloques.salida()).toBeNull()
    })
  })

  it('reiniciar quita lo dibujado y conserva lo que se sabe', async () => {
    await escribir(`${A}$ x\r\n${C}mal\r\n${D(1)}${A}$ `)
    bloques.reiniciar()
    await Promise.resolve()
    expect(barras()).toHaveLength(0)
    expect(publicar).toHaveBeenLastCalledWith({
      hayMarcas: true,
      enPrompt: true,
      ultimo: { exit: 1 },
      cerrados: 1,
    })
  })

  it('no afirma que sigue en el prompt si se envió una línea y aún no llega su C', async () => {
    await escribir(`${A}$ `)
    bloques.reiniciar()
    await Promise.resolve()
    expect(publicar).toHaveBeenLastCalledWith(expect.objectContaining({ enPrompt: true }))
    bloques.lineaEnviada()
    bloques.reiniciar()
    await Promise.resolve()
    expect(publicar).toHaveBeenLastCalledWith(expect.objectContaining({ enPrompt: false }))
    await escribir(`${D(0)}${A}$ `)
    expect(publicar).toHaveBeenLastCalledWith(expect.objectContaining({ enPrompt: true, cerrados: 1 }))
  })

  it('el comando que empezó en otra vista cuenta al terminar, sin dibujar nada', async () => {
    bloques.dispose()
    bloques = instalarBloques(term, host, publicar, { hayMarcas: true, enPrompt: false, ultimo: null, cerrados: 4 })
    await escribir(`salida\r\n${D(127)}${A}$ `)
    expect(publicar).toHaveBeenLastCalledWith({
      hayMarcas: true,
      enPrompt: true,
      ultimo: { exit: 127 },
      cerrados: 5,
    })
    expect(barras()).toHaveLength(0)
  })

  it('retira lo dibujado cuando su línea sale del scrollback', async () => {
    await escribir(`${A}$ x\r\n${C}mal\r\n${D(1)}${A}$ `)
    await escribir('l\r\n'.repeat(80))
    expect(barras()).toHaveLength(0)
  })

  it('una ráfaga de marcas publica una vez y no pasa de MAX_BLOQUES', async () => {
    term.options.scrollback = 5_000
    await escribir(`${A}$ x\r\n${C}mal\r\n${D(1)}`.repeat(MAX_BLOQUES + 10))
    expect(barras()).toHaveLength(MAX_BLOQUES)
    // Con el scrollback lleno, cada línea nueva recorre todos los marcadores.
    expect(term.markers.length).toBeLessThanOrEqual(300)
    expect(publicar).toHaveBeenCalledOnce()
  })

  it('nada de lo que traiga la marca llega a la pantalla', async () => {
    await escribir(`${A}$ x\r\n${C}mal\r\n\x1b]133;D;<img src=x>\x07${A}$ `)
    expect(host.querySelector('img')).toBeNull()
    expect(barras()).toHaveLength(0)
  })

  it('tras dispose no publica ni deja elementos', async () => {
    await escribir(`${A}$ x\r\n${C}mal\r\n${D(1)}${A}$ `)
    publicar.mockClear()
    const pendiente = escribir(`${C}${D(1)}`)
    bloques.dispose()
    // Al irse deja lo último que supo, y nada más.
    expect(publicar).toHaveBeenCalledOnce()
    await pendiente
    expect(publicar).toHaveBeenCalledOnce()
    expect(barras()).toHaveLength(0)
  })
})
