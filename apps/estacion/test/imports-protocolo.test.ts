import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// El renderer y el preload corren dentro de Chromium y se empaquetan con Vite:
// importar VALORES desde la raíz de `@estacion/protocol` arrastra
// `socket-path.js`, que importa `node:path` y `node:os`, y rompe el bundle. El
// subcamino `@estacion/protocol/terminal` es seguro porque no toca Node. Esta
// rama ya sufrió esa regresión una vez y hubo que encontrarla por bisección:
// ni las pruebas ni el typecheck la ven, porque en Node todo resuelve bien.
const POR_QUE = [
  'La raíz de @estacion/protocol arrastra node:path y node:os (socket-path.ts) y rompe el',
  'bundle del renderer, que corre en Chromium. Para valores usa el subcamino seguro',
  "(`import { LINEAS_DE_SCROLLBACK } from '@estacion/protocol/terminal'`); si solo necesitas",
  'tipos, `import type` sirve tal cual —TypeScript los borra y no queda importación—.',
].join(' ')

const CARPETAS = ['renderer', 'preload'] as const

/**
 * Devuelve las importaciones de VALOR desde la raíz de `@estacion/protocol`
 * que haya en un archivo fuente. Las de tipo puro no cuentan: TypeScript las
 * borra y nunca llegan al bundle.
 */
export function importesDeValorDeLaRaiz(fuente: string): string[] {
  const ofensas: string[] = []
  // `import <cláusula> from '@estacion/protocol'` y su gemela `export ... from`.
  // La cláusula no puede contener comillas: así una importación previa de otro
  // módulo no se traga el `from` de esta y el emparejamiento no se desborda.
  const estaticas = /^[ \t]*(import|export)\b([^'"]*?)from\s*['"]@estacion\/protocol['"]/gm
  for (const coincidencia of fuente.matchAll(estaticas)) {
    const clausula = (coincidencia[2] ?? '').trim()
    if (!esSoloTipos(clausula)) ofensas.push(`${coincidencia[1]} ${clausula} from '@estacion/protocol'`)
  }
  // Efecto secundario, dinámica y require: no hay tipos que borrar, siempre
  // acaban trayendo el módulo entero al bundle.
  if (/^[ \t]*import\s*['"]@estacion\/protocol['"]/m.test(fuente)) ofensas.push("import '@estacion/protocol'")
  if (/\bimport\s*\(\s*['"]@estacion\/protocol['"]\s*\)/.test(fuente)) ofensas.push("import('@estacion/protocol')")
  if (/\brequire\s*\(\s*['"]@estacion\/protocol['"]\s*\)/.test(fuente)) ofensas.push("require('@estacion/protocol')")
  return ofensas
}

function esSoloTipos(clausula: string): boolean {
  // `import type { A } from …` / `import type A from …`
  if (/^type\b/.test(clausula)) return true
  // `import { type A, type B } from …`: cada especificador marcado.
  const llaves = /^\{([^}]*)\}$/.exec(clausula)
  if (!llaves) return false
  const especificadores = (llaves[1] ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '')
  return especificadores.length > 0 && especificadores.every((e) => /^type\b/.test(e))
}

async function archivosFuente(carpeta: string): Promise<string[]> {
  const raiz = fileURLToPath(new URL(`../src/${carpeta}/`, import.meta.url))
  const entradas = await readdir(raiz, { recursive: true })
  return entradas.filter((entrada) => /\.tsx?$/.test(entrada)).map((entrada) => join(raiz, entrada))
}

// La prueba de arriba es tan buena como su detector: si el detector no
// reconociera una importación de valor, el barrido pasaría siempre en verde.
describe('importesDeValorDeLaRaiz', () => {
  it('marca las importaciones de valor desde la raíz', () => {
    expect(importesDeValorDeLaRaiz("import { LINEAS_DE_SCROLLBACK } from '@estacion/protocol'")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("import protocolo from '@estacion/protocol'")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("import * as p from '@estacion/protocol'")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("import { type A, B } from '@estacion/protocol'")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("import '@estacion/protocol'")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("const p = await import('@estacion/protocol')")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("const p = require('@estacion/protocol')")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("export { PROTOCOL_VERSION } from '@estacion/protocol'")).toHaveLength(1)
  })

  it('no marca las importaciones de solo tipos', () => {
    expect(importesDeValorDeLaRaiz("import type { SessionInfo } from '@estacion/protocol'")).toEqual([])
    expect(importesDeValorDeLaRaiz("import type SessionInfo from '@estacion/protocol'")).toEqual([])
    expect(
      importesDeValorDeLaRaiz("import { type SessionInfo, type SessionAttention } from '@estacion/protocol'"),
    ).toEqual([])
    expect(importesDeValorDeLaRaiz("export type { SessionInfo } from '@estacion/protocol'")).toEqual([])
  })

  it('no marca el subcamino seguro', () => {
    expect(importesDeValorDeLaRaiz("import { LINEAS_DE_SCROLLBACK } from '@estacion/protocol/terminal'")).toEqual([])
  })

  it('no confunde una importación vecina con esta', () => {
    const fuente = [
      "import { concatenar } from './cola-salida.js'",
      "import type { SessionInfo } from '@estacion/protocol'",
      "import { LINEAS_DE_SCROLLBACK } from '@estacion/protocol/terminal'",
    ].join('\n')
    expect(importesDeValorDeLaRaiz(fuente)).toEqual([])
  })

  it('reconoce una cláusula repartida en varias líneas', () => {
    expect(importesDeValorDeLaRaiz("import {\n  LINEAS_DE_SCROLLBACK,\n} from '@estacion/protocol'")).toHaveLength(1)
    expect(importesDeValorDeLaRaiz("import type {\n  SessionInfo,\n} from '@estacion/protocol'")).toEqual([])
  })
})

describe('el renderer y el preload no importan valores de la raíz de @estacion/protocol', () => {
  for (const carpeta of CARPETAS) {
    it(`src/${carpeta} está limpio`, async () => {
      const archivos = await archivosFuente(carpeta)
      // Si esto se queda en cero, el barrido no está mirando nada.
      expect(archivos.length).toBeGreaterThan(0)

      const ofensas: string[] = []
      for (const archivo of archivos) {
        for (const linea of importesDeValorDeLaRaiz(await readFile(archivo, 'utf8'))) {
          ofensas.push(`${archivo}: ${linea}`)
        }
      }
      expect(ofensas, `${ofensas.join('\n')}\n\n${POR_QUE}`).toEqual([])
    })
  }
})
