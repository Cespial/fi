import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { expandirCarpeta, modoRutina, type ConfigEjecutable, type RutinaConfig } from '@estacion/protocol/proyectos'

/** Una rutina con todo lo que decide qué se ejecuta, ya resuelto. */
export interface Definicion {
  /** `gobia/runner` */
  clave: string
  proyecto: { id: string; nombre: string }
  rutina: RutinaConfig
  agente: string
  /** `true`: su salida es el `stream-json` de Claude. */
  estructurado: boolean
  /** `false`: no se sabe dónde está su CLI, y sin confirmar ese archivo no corre. */
  ubicada: boolean
  argv: string[]
  permite: string
  carpeta: string
  huella: string
}

/** El encargo que recibe el agente. Que no pueda cambiar nada lo asegura `argv`, no este texto. */
export function encargoDeRutina(proyecto: string, encargo: string): string {
  return `Eres una rutina de fi para el proyecto ${proyecto}. Solo lee e informa: no modifiques archivos, no hagas
commit ni push, no envíes mensajes ni ejecutes nada con efectos fuera de leer.

${encargo}

Si algo no lo puedes comprobar con lo que tienes permitido, dilo como atención.
Termina con una sola línea, exactamente en uno de estos formatos:
FI: nada
FI: atención — <una frase>
`
}

function rutaReal(ruta: string): string {
  try {
    return realpathSync(ruta)
  } catch {
    return ruta
  }
}

/** `binarios`: dónde está cada CLI, por nombre. */
export function definiciones(
  { agentes, proyectos }: ConfigEjecutable,
  home: string,
  binarios: Readonly<Record<string, string>>,
): Definicion[] {
  return proyectos.flatMap((proyecto) =>
    (proyecto.rutinas ?? []).flatMap((rutina): Definicion[] => {
      const agente = agentes.find(({ id }) => id === rutina.agente)!
      const modo = modoRutina(agente)
      // La configuración ya descartó, con su aviso, las que no se pueden limitar.
      if ('motivo' in modo) return []
      // La ruta por la que se invoca y no a dónde lleva su enlace: esa cambia con cada actualización de la CLI.
      const binario = binarios[agente.comando]
      const argv = [binario ?? agente.comando, ...agente.argumentos, ...modo.argumentos]
      // Con la ruta real: si la carpeta es un enlace y pasa a apuntar a otra parte, ya no es la misma rutina.
      const carpeta = rutaReal(expandirCarpeta(proyecto.carpeta, home))
      const encargo = encargoDeRutina(proyecto.nombre, rutina.encargo)
      const huella = createHash('sha256')
        .update(JSON.stringify([proyecto.id, proyecto.nombre, rutina, agente.nombre, argv, carpeta, encargo]))
        .digest('hex')
      return [
        {
          clave: `${proyecto.id}/${rutina.id}`,
          proyecto: { id: proyecto.id, nombre: proyecto.nombre },
          rutina,
          agente: agente.nombre,
          estructurado: agente.integracion === 'claude',
          ubicada: binario !== undefined,
          argv,
          permite: modo.permite,
          carpeta,
          huella,
        },
      ]
    }),
  )
}
