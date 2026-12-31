import type { Page } from '@playwright/test'
import type { Terminal } from '@xterm/xterm'

declare global {
  interface Window {
    /** El xterm de cada panel visible, de izquierda a derecha; o el de esa caja. Solo en las pruebas. */
    visorFi: (caja?: string) => Terminal
  }
}

/**
 * fi no expone su xterm, y no lo hará por una prueba. React sí deja llegar a
 * los refs de `TerminalView` desde su nodo del DOM.
 */
export async function prepararVisor(page: Page): Promise<void> {
  await page.locator('.xterm-helper-textarea').first().waitFor({ state: 'attached' })
  await page.evaluate(() => {
    interface Fibra {
      return: Fibra | null
      memoizedState: { memoizedState: unknown; next: unknown } | null
    }
    const esTerminal = (valor: unknown): valor is Terminal =>
      typeof valor === 'object' && valor !== null && 'buffer' in valor && 'onRender' in valor
    window.visorFi = (caja = '.panel-caja:not(.panel-sin-foco)') => {
      const nodo = document.querySelector(`${caja} .terminal-wrap:not([hidden])`)
      const clave = Object.keys(nodo ?? {}).find((nombre) => nombre.startsWith('__reactFiber$'))
      let fibra = clave === undefined ? null : (nodo as unknown as Record<string, Fibra>)[clave]!
      for (; fibra !== null; fibra = fibra.return) {
        let gancho = fibra.memoizedState as { memoizedState: unknown; next: unknown } | null
        while (gancho !== null && typeof gancho === 'object' && 'next' in gancho) {
          const ref = gancho.memoizedState as { current?: unknown } | null
          if (typeof ref === 'object' && ref !== null && esTerminal(ref.current)) return ref.current
          gancho = gancho.next as typeof gancho
        }
      }
      throw new Error('no se encontró la terminal visible')
    }
  })
}

/** Espera a que el shell del panel con foco haya dibujado su prompt, y dice cuándo se vio (ms de época). */
export async function esperarPrompt(page: Page): Promise<number> {
  const visto = await page.waitForFunction(() => {
    const { active } = window.visorFi().buffer
    const fila = active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? ''
    return fila.includes('%') && performance.timeOrigin + performance.now()
  })
  return (await visto.jsonValue()) as number
}

/** Todo lo que un xterm guarda de su pantalla y su historial, celda por celda. */
export interface Volcado {
  pantalla: string
  cursor: [number, number]
  filas: string[]
  enlaces: string[]
}

export async function volcar(page: Page): Promise<Volcado> {
  return await page.evaluate(() => {
    const term = window.visorFi()
    const { active } = term.buffer
    const servicio = (
      term as unknown as { _core: { _oscLinkService: { getLinkData: (id: number) => { uri: string } | undefined } } }
    )._core._oscLinkService
    const enlaces = new Set<string>()
    const filas = Array.from({ length: active.length }, (_, y) => {
      const linea = active.getLine(y)!
      const celdas = Array.from({ length: linea.length }, (_, x) => {
        const celda = linea.getCell(x)!
        const { urlId = 0 } = (celda as unknown as { extended?: { urlId?: number } }).extended ?? {}
        const uri = urlId === 0 ? undefined : servicio.getLinkData(urlId)?.uri
        if (uri !== undefined) enlaces.add(`${y}:${uri}`)
        const estilo = [
          celda.getFgColorMode() && `t${celda.getFgColorMode()}:${celda.getFgColor()}`,
          celda.getBgColorMode() && `f${celda.getBgColorMode()}:${celda.getBgColor()}`,
          celda.isBold() && 'negrita',
          celda.isDim() && 'tenue',
          celda.isItalic() && 'cursiva',
          celda.isUnderline() && 'subrayado',
          celda.isInverse() && 'inverso',
          celda.isStrikethrough() && 'tachado',
        ].filter(Boolean)
        return `${celda.getChars()}${celda.getWidth() === 1 ? '' : `⟨${celda.getWidth()}⟩`}${estilo.length > 0 ? `{${estilo.join(',')}}` : ''}`
      })
      return `${linea.isWrapped ? '↪' : ''}${celdas.join('·').replace(/·+$/, '')}`
    })
    return {
      pantalla: active.type,
      cursor: [active.cursorX, active.baseY + active.cursorY],
      filas,
      enlaces: [...enlaces],
    }
  })
}
