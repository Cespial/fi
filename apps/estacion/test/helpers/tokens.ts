import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Sin `new URL(…)`: con jsdom ese constructor no es el de Node y `fileURLToPath` lo rechaza.
export const CARPETA_RENDERER = join(import.meta.dirname, '../../src/renderer/')
export const CARPETA_ESTILOS = join(CARPETA_RENDERER, 'estilos/')

export function sinComentarios(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ')
}

function variables(bloque: string): Record<string, string> {
  const pares = [...bloque.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)]
  return Object.fromEntries(pares.map(([, nombre, valor]) => [nombre!, valor!.replace(/\s+/g, ' ').trim()]))
}

/** Variables de `tokens.css` por tema. `propiasDelClaro` son solo las que el tema claro redefine. */
export function leerTokens() {
  const css = sinComentarios(readFileSync(`${CARPETA_ESTILOS}tokens.css`, 'utf8'))
  const bloque = (selector: string) => {
    const inicio = css.indexOf(selector)
    if (inicio < 0) throw new Error(`tokens.css no define ${selector}`)
    return variables(css.slice(css.indexOf('{', inicio) + 1, css.indexOf('}', inicio)))
  }
  const oscuro = bloque(':root')
  const propiasDelClaro = bloque("[data-tema='claro']")
  /** Los colores con nombre cuando la terminal va en grises. */
  const grises = {
    oscuro: bloque(":root:not([data-color='true'])"),
    claro: bloque("[data-tema='claro']:not([data-color='true'])"),
  }
  return { oscuro, claro: { ...oscuro, ...propiasDelClaro }, propiasDelClaro, grises }
}
