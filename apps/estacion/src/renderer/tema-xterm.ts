import type { ITheme } from '@xterm/xterm'

type Estilos = Pick<CSSStyleDeclaration, 'getPropertyValue'>

const VARIABLES = {
  background: '--term-fondo',
  foreground: '--term-texto',
  cursor: '--term-cursor',
  cursorAccent: '--term-cursor-texto',
  selectionBackground: '--term-seleccion-fondo',
  selectionForeground: '--term-seleccion-texto',
  black: '--ansi-negro',
  red: '--ansi-rojo',
  green: '--ansi-verde',
  yellow: '--ansi-amarillo',
  blue: '--ansi-azul',
  magenta: '--ansi-magenta',
  cyan: '--ansi-cian',
  white: '--ansi-blanco',
  brightBlack: '--ansi-negro-brillante',
  brightRed: '--ansi-rojo-brillante',
  brightGreen: '--ansi-verde-brillante',
  brightYellow: '--ansi-amarillo-brillante',
  brightBlue: '--ansi-azul-brillante',
  brightMagenta: '--ansi-magenta-brillante',
  brightCyan: '--ansi-cian-brillante',
  brightWhite: '--ansi-blanco-brillante',
  // xterm 6 pinta su propia barra y toma los colores del tema, no del CSS.
  scrollbarSliderBackground: '--barra-scroll',
  scrollbarSliderHoverBackground: '--barra-scroll-hover',
  scrollbarSliderActiveBackground: '--barra-scroll-hover',
} satisfies Partial<Record<keyof ITheme, string>>

function leer(estilos: Estilos, variable: string): string {
  return estilos.getPropertyValue(variable).trim()
}

/** Tema de xterm tomado de los tokens. Una variable ausente se omite y xterm usa su color. */
export function leerTemaXterm(estilos: Estilos): ITheme {
  return Object.fromEntries(
    Object.entries(VARIABLES)
      .map(([campo, variable]) => [campo, leer(estilos, variable)])
      .filter(([, valor]) => valor !== ''),
  )
}

/**
 * Mezcla un `rgba()` sobre un fondo `#rrggbb`. xterm descarta el alfa del fondo
 * de las decoraciones (`rgba >> 8`), así que un color translúcido se pintaría
 * pleno y taparía el texto. Lo que no sepa mezclar lo devuelve igual.
 */
function mezclar(color: string, fondo: string): string {
  const capa = /^rgba\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)[\s,/]+([\d.]+)\s*\)$/.exec(color)
  const base = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(fondo)
  if (capa === null || base === null) return color
  const alfa = Number(capa[4])
  const canales = [1, 2, 3].map((i) => Math.round(Number(capa[i]) * alfa + parseInt(base[i]!, 16) * (1 - alfa)))
  return `#${canales.map((canal) => canal.toString(16).padStart(2, '0')).join('')}`
}

/** Colores de búsqueda para `ISearchOptions.decorations` de `@xterm/addon-search`. */
export function leerDecoracionesBusqueda(estilos: Estilos): {
  matchBackground: string
  matchBorder: string
  matchOverviewRuler: string
  activeMatchBackground: string
  activeMatchBorder: string
  activeMatchColorOverviewRuler: string
} {
  const fondo = leer(estilos, '--term-fondo')
  const borde = leer(estilos, '--busqueda-coincidencia-borde')
  const bordeActivo = leer(estilos, '--busqueda-activa-borde')
  return {
    matchBackground: mezclar(leer(estilos, '--busqueda-coincidencia'), fondo),
    matchBorder: borde,
    matchOverviewRuler: borde,
    activeMatchBackground: mezclar(leer(estilos, '--busqueda-activa'), fondo),
    activeMatchBorder: bordeActivo,
    activeMatchColorOverviewRuler: bordeActivo,
  }
}

/** Avisa cuando cambian en `<html>` `data-tema` o `data-color`, que eligen la paleta. Devuelve cómo dejar de observar. */
export function observarTema(alCambiar: () => void): () => void {
  const observador = new MutationObserver(alCambiar)
  observador.observe(document.documentElement, { attributes: true, attributeFilter: ['data-tema', 'data-color'] })
  return () => observador.disconnect()
}
