import type { ChatEvent } from '@estacion/protocol'

/**
 * Guiones deterministas de `capturas.e2e.ts`. El spec los pide por su prompt y
 * el daemon falso los emite; ningún otro test usa estos textos.
 */
export const PROMPT_MARKDOWN = 'Explica cómo ajusto la fuente de la terminal'
export const PROMPT_HERRAMIENTAS = 'Corre las pruebas y corrige lo que falle'
export const PROMPT_PREGUNTA = 'Prepara la nota de la versión'
export const PROMPT_ERROR = 'Revisa el estado del despliegue'
export const PROMPT_TRABAJANDO = 'Resume los cambios de esta semana'

const MARKDOWN = `## Ajustar la fuente

La terminal lee \`~/.fi/config.json\` y **recarga en vivo** cuando guardas el archivo. El tamaño también cambia con el teclado, *solo para la ventana actual*.

1. Crea el archivo si todavía no existe.
2. Define \`fontFamily\` y \`fontSize\`.
3. Guarda: no hace falta reiniciar.

\`\`\`ts
import { readFile } from 'node:fs/promises'

// Lee la configuración y aplica un tamaño por defecto.
export async function leerFuente(ruta: string): Promise<number> {
  const config = JSON.parse(await readFile(ruta, 'utf8'))
  return typeof config.fontSize === 'number' ? config.fontSize : 13
}
\`\`\`

### Atajos

| Atajo | Acción |
| --- | --- |
| ⌘ + | Aumentar la fuente |
| ⌘ − | Reducir la fuente |
| ⌘ 0 | Volver al tamaño original |

- Los cambios del teclado no se guardan.
- Más detalles en la [documentación de xterm.js](https://xtermjs.org/docs/).`

const SALIDA_FALLIDA = `RUN  v4.1.11

 ✓ test/fuente.test.ts (6 tests) 12ms
 ❯ test/busqueda.test.ts (4 tests | 1 failed) 18ms
   ✓ cuenta los resultados
   ✓ vuelve al primero al llegar al final
   × muestra cero resultados sin texto
     AssertionError: expected '0 de 0' to be ''

 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 9 passed (10)`

/** Eventos anteriores a la aprobación en la escena de herramientas. */
export const EVENTOS_HERRAMIENTAS: ChatEvent[] = [
  { t: 'texto-final', texto: 'Corro la suite para ver qué falla.' },
  {
    t: 'uso-herramienta',
    id: 'captura-bash-1',
    nombre: 'Bash',
    resumen: 'npx vitest run',
    detalle: 'npx vitest run',
  },
  {
    t: 'resultado-herramienta',
    id: 'captura-bash-1',
    estado: 'fallo',
    razon: 'El comando terminó con código 1.',
    resumen: 'npx vitest run',
    detalle: SALIDA_FALLIDA,
  },
  {
    t: 'uso-herramienta',
    id: 'captura-read-1',
    nombre: 'Read',
    resumen: 'src/busqueda.ts',
    detalle: 'src/busqueda.ts',
  },
  {
    t: 'resultado-herramienta',
    id: 'captura-read-1',
    estado: 'ok',
    razon: null,
    resumen: 'src/busqueda.ts · 10 líneas',
    detalle: '',
  },
  {
    t: 'uso-herramienta',
    id: 'captura-edit-1',
    nombre: 'Edit',
    resumen: 'src/busqueda.ts',
    detalle: "- return `${indice} de ${total}`\n+ return texto === '' ? '' : `${indice} de ${total}`",
  },
  {
    t: 'resultado-herramienta',
    id: 'captura-edit-1',
    estado: 'ok',
    razon: null,
    resumen: 'src/busqueda.ts · 1 línea cambiada',
    detalle: "- return `${indice} de ${total}`\n+ return texto === '' ? '' : `${indice} de ${total}`",
  },
]

/** Escenas que no necesitan ninguna decisión del usuario. */
export const ESCENAS_DIRECTAS: Record<string, ChatEvent[]> = {
  [PROMPT_MARKDOWN]: [
    { t: 'texto-final', texto: MARKDOWN },
    { t: 'turno-completo', costoUsd: 0.0123 },
  ],
  [PROMPT_ERROR]: [
    { t: 'texto-final', texto: 'Consulto el estado del último despliegue.' },
    // En un adapter, `error` ya cierra el turno: no lleva `turno-completo` detrás.
    { t: 'error', mensaje: 'El provider cerró la conexión antes de terminar el turno.' },
  ],
}
