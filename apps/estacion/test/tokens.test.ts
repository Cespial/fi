import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CARPETA_ESTILOS, CARPETA_RENDERER, leerTokens, sinComentarios } from './helpers/tokens.js'

const HOJAS = readdirSync(CARPETA_ESTILOS)
  .filter((archivo) => archivo.endsWith('.css') && archivo !== 'tokens.css')
  .map((archivo) => ({ archivo, css: sinComentarios(readFileSync(CARPETA_ESTILOS + archivo, 'utf8')) }))
const RETIRADAS = [
  '--panel',
  '--superficie-sutil',
  '--superficie-activa',
  '--control-compacto',
  '--radio-control',
  // La ronda de sencillez: un fondo, dos tonos de texto, sin radios ni sombras.
  '--superficie',
  '--superficie-2',
  '--fondo-lateral',
  '--sutil',
  '--acento',
  '--peligro',
  '--radio-1',
  '--sombra-1',
] as const
// Las ponen en línea App.tsx, sobre `.layout`, y Mesa.tsx y PaletaComandos.tsx, sobre su lista: no son tokens.
const DE_TSX = ['--ancho-sidebar', '--ancho-titulo', '--ancho-detalle', '--ancho-estado']

const COLOR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|\b(?:white|black|red|green|blue|gr[ae]y|orange|yellow|purple)\b/i

/** Declaraciones `propiedad: valor` escritas a mano que deberían salir de un token. */
export function valoresAMano(css: string): string[] {
  const ofensas: string[] = []
  // Se quitan las referencias a variables: `var(--ansi-azul)` no es un color escrito a mano.
  for (const [, propiedad, crudo] of css.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)) {
    const valor = crudo!.replace(/var\(--[\w-]+\)/g, 'var()').trim()
    const mal =
      COLOR.test(valor) ||
      (/^font(-size)?$/.test(propiedad!) && /\d(?:px|r?em|pt|%|vw)/.test(valor)) ||
      (/radius$/.test(propiedad!) && !/^(?:var\(\)|0|50%|inherit)$/.test(valor)) ||
      // 1ms es el valor con el que se anula el movimiento reducido.
      (/^(?:transition|animation)/.test(propiedad!) &&
        [...valor.matchAll(/(?<![\w.])[\d.]+m?s\b/g)].some(([duracion]) => duracion !== '1ms'))
    if (mal) ofensas.push(`${propiedad}: ${crudo!.trim()}`)
  }
  return ofensas
}

describe('valoresAMano', () => {
  it('detecta color, tamaño de letra, radio y duración escritos a mano', () => {
    for (const declaracion of [
      'color: #fff',
      'border: 1px solid rgba(0, 0, 0, 0.1)',
      'background: white',
      'font-size: 12px',
      'font: 13px/1.4 serif',
      'border-radius: 7px',
      'transition: opacity 160ms ease',
      'animation: latido 1.4s infinite',
    ]) {
      expect(valoresAMano(`.a { ${declaracion}; }`), declaracion).toHaveLength(1)
    }
  })

  it('acepta tokens y valores neutros', () => {
    const css = `.a { color: var(--ansi-rojo); background: transparent; border-radius: 50%; font: inherit;
      font-size: var(--t-13); transition: opacity var(--dur-1) var(--curva-estandar);
      animation-duration: 1ms !important; box-shadow: 0 0 0 2px var(--fondo); white-space: nowrap }`
    expect(valoresAMano(css)).toEqual([])
  })
})

describe('hojas de estilo', () => {
  const tokens = leerTokens()

  it('están las seis hojas del reparto', () => {
    expect(HOJAS.map(({ archivo }) => archivo).sort()).toEqual([
      'base.css',
      'estado.css',
      'paneles.css',
      'sidebar.css',
      'superposiciones.css',
      'terminal.css',
    ])
  })

  for (const { archivo, css } of HOJAS) {
    it(`${archivo} no escribe valores a mano`, () => {
      expect(valoresAMano(css)).toEqual([])
    })

    it(`${archivo} solo usa variables que existen`, () => {
      const locales = [...css.matchAll(/(--[\w-]+)\s*:/g)].map(([, nombre]) => nombre!)
      const conocidas = new Set([...Object.keys(tokens.oscuro), ...locales, ...DE_TSX])
      const usadas = [...css.matchAll(/var\(\s*(--[\w-]+)/g)].map(([, nombre]) => nombre!)
      expect(usadas.filter((nombre) => !conocidas.has(nombre))).toEqual([])
    })
  }

  it('las variables retiradas no quedan en ningún sitio', () => {
    for (const retirada of RETIRADAS) expect(tokens.oscuro).not.toHaveProperty([retirada])
    const fuentes = readdirSync(CARPETA_RENDERER, { recursive: true, encoding: 'utf8' }).filter((f) =>
      /\.(css|tsx?)$/.test(f),
    )
    for (const fuente of fuentes) {
      const texto = readFileSync(CARPETA_RENDERER + fuente, 'utf8')
      for (const retirada of RETIRADAS) expect(texto, fuente).not.toMatch(new RegExp(`${retirada}(?![\\w-])`))
    }
  })
})

describe('temas', () => {
  const { oscuro, claro, propiasDelClaro, grises } = leerTokens()

  it('los dos definen las mismas variables de terminal', () => {
    const deTerminal = (vars: Record<string, string>) =>
      Object.keys(vars)
        .filter((nombre) => /^--(?:ansi|term)-/.test(nombre))
        .sort()
    expect(deTerminal(oscuro)).toHaveLength(22)
    expect(deTerminal(propiasDelClaro)).toEqual(deTerminal(oscuro))
  })

  it('la interfaz es en blanco y negro: solo los programas traen color', () => {
    for (const [nombre, valor] of [...Object.entries(oscuro), ...Object.entries(propiasDelClaro)]) {
      if (nombre.startsWith('--ansi-')) continue
      const hex = /^#(..)(..)(..)$/.exec(valor)?.slice(1)
      const rgba = /^rgba\((\d+), (\d+), (\d+)/.exec(valor)?.slice(1)
      const canales = hex ?? rgba
      if (canales !== undefined) expect(new Set(canales).size, nombre).toBe(1)
    }
  })

  it('el claro no inventa variables y redefine todos los colores', () => {
    const colores = Object.keys(oscuro).filter((nombre) => COLOR.test(oscuro[nombre]!))
    expect(Object.keys(propiasDelClaro).filter((nombre) => !(nombre in oscuro))).toEqual([])
    expect(colores.filter((nombre) => !(nombre in propiasDelClaro))).toEqual([])
  })

  const luminancia = (hex: string) => {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  const contraste = (a: string, b: string) => {
    const [mayor, menor] = [luminancia(a), luminancia(b)].sort((x, y) => y - x)
    return (mayor! + 0.05) / (menor! + 0.05)
  }

  it('en un panel sin foco, el texto principal cumple AA', () => {
    for (const tema of [oscuro, claro]) {
      const opacidad = Number(tema['--opacidad-sin-foco'])
      const canal = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16)
      const atenuado = [1, 3, 5].map((i) =>
        Math.round(canal(tema['--term-texto']!, i) * opacidad + canal(tema['--term-fondo']!, i) * (1 - opacidad))
          .toString(16)
          .padStart(2, '0'),
      )
      expect(contraste(`#${atenuado.join('')}`, tema['--term-fondo']!)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it.each(['oscuro', 'claro'] as const)('la paleta en grises del tema %s se lee, y un diff se distingue', (tema) => {
    const paleta = grises[tema]
    const conTinte = Object.keys(oscuro).filter(
      (nombre) => nombre.startsWith('--ansi-') && !/^#(..)\1\1$/.test(oscuro[nombre]!),
    )
    expect(Object.keys(paleta).sort()).toEqual(conTinte.sort())
    const fondo = { oscuro, claro }[tema]['--term-fondo']!
    for (const [nombre, valor] of Object.entries(paleta)) {
      expect(valor, nombre).toMatch(/^#(..)\1\1$/)
      expect(contraste(valor, fondo), nombre).toBeGreaterThanOrEqual(4.5)
    }
    for (const [quitado, puesto] of [
      ['--ansi-rojo', '--ansi-verde'],
      ['--ansi-rojo-brillante', '--ansi-verde-brillante'],
    ]) {
      expect(contraste(paleta[puesto!]!, paleta[quitado!]!)).toBeGreaterThanOrEqual(2)
      expect(contraste(paleta[puesto!]!, fondo)).toBeGreaterThan(contraste(paleta[quitado!]!, fondo))
    }
  })

  it('los grises no llevan tinte', () => {
    for (const tema of [oscuro, claro]) {
      for (const nombre of ['--fondo', '--borde', '--borde-fuerte', '--texto', '--tenue']) {
        expect(tema[nombre], nombre).toMatch(/^#(..)\1\1$/)
      }
    }
  })

  it.each(['--texto', '--tenue'])('%s sobre el fondo cumple AA en ambos temas', (tono) => {
    for (const tema of [oscuro, claro]) expect(contraste(tema[tono]!, tema['--fondo']!)).toBeGreaterThanOrEqual(4.5)
  })

  it('ninguna hoja pinta cajas: sin radios de esquina ni sombras que floten', () => {
    for (const { archivo, css } of HOJAS) {
      const radios = [...css.matchAll(/border-radius:\s*([^;]+);/g)].map(([, valor]) => valor)
      expect(
        radios.filter((valor) => valor !== '50%' && valor !== '0' && valor !== 'inherit'),
        archivo,
      ).toEqual([])
      expect(css, archivo).not.toMatch(/box-shadow:\s*0 /)
    }
  })
})
