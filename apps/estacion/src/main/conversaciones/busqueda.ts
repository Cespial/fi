import { realpath } from 'node:fs/promises'
import { basename } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { MAX_TROZO } from '../../shared/conversaciones.js'
import type { Dicho, Indice } from './indice.js'
import { estaComprimido, type Conversacion } from './lector.js'
import { palabrasDe, plegar, posicionDe, trozoDe } from './texto.js'

/** Con el índice a medio hacer se busca en lo que haya, y otra vez al rato en lo que se añadió. */
const ESPERA_INDICE_MS = 250

export interface Hallazgo {
  conversacion: Conversacion
  trozo: string | null
}

export interface OpcionesBusqueda {
  consulta: string
  /** Solo las de esa carpeta o de dentro de ella; `null` = todas. */
  carpeta: string | null
  /** `false`: ya se busca otra cosa. */
  vigente: () => boolean
  alHallar: (hallazgo: Hallazgo) => void
  maximo: number
  plazoMs: number
}

/** Una carpeta que se movió suele dejar un enlace en su sitio: se comparan las de verdad. */
function pertenencia(carpeta: string): (otra: string) => Promise<boolean> {
  const reales = new Map<string, Promise<string>>()
  const real = (ruta: string) => {
    const suya = reales.get(ruta) ?? realpath(ruta).catch(() => ruta)
    reales.set(ruta, suya)
    return suya
  }
  return async (otra) => `${await real(otra)}/`.startsWith(`${await real(carpeta)}/`)
}

const contiene = (plegado: string) => (palabra: string) => posicionDe(palabra, plegado) >= 0

/** El trozo que mejor lo cuenta, si entre todos los textos está cada palabra que falta. */
function buscarEn(dichos: readonly Dicho[], palabras: readonly string[], faltan: readonly string[]): string | null {
  let pendientes = faltan
  let mejor = { texto: '', cuantas: 0 }
  for (const { texto, plegado } of dichos) {
    const enEste = contiene(plegado)
    const cuantas = palabras.filter(enEste).length
    if (cuantas === 0) continue
    if (cuantas > mejor.cuantas) mejor = { texto, cuantas }
    pendientes = pendientes.filter((palabra) => !enEste(palabra))
    if (pendientes.length === 0) return trozoDe(mejor.texto, palabras, MAX_TROZO)
  }
  return null
}

/**
 * Primero las que lo dicen en su título, su primer encargo o el nombre de su
 * carpeta, que salen del índice; luego las demás, leyendo sus archivos. Cada
 * grupo, de la más reciente a la más antigua: nada cambia de sitio al llegar
 * otra. Las comprimidas por Codex van al final, porque hay que recorrerlas enteras.
 */
export async function buscarConversaciones(
  indice: Indice,
  { consulta, carpeta, vigente, alHallar, maximo, plazoMs }: OpcionesBusqueda,
): Promise<'completa' | 'parcial'> {
  const palabras = palabrasDe(consulta)
  if (palabras.join('').length < 2) return 'completa'
  const limite = performance.now() + plazoMs
  const sigue = () => vigente() && performance.now() < limite
  let halladas = 0
  const hallar = (conversacion: Conversacion, trozo: string | null) => {
    halladas++
    alHallar({ conversacion, trozo })
  }

  const esSuya = carpeta === null ? null : pertenencia(carpeta)
  const miradas = new Set<string>()
  const buscarEnLasNuevas = async (): Promise<void> => {
    const nuevas = indice.conocidas().filter(({ id }) => !miradas.has(id))
    const porLeer: Array<{ conversacion: Conversacion; faltan: string[] }> = []
    for (const conversacion of nuevas) {
      miradas.add(conversacion.id)
      const donde = conversacion.carpeta
      if (esSuya !== null && !(await esSuya(donde))) continue
      const { titulo, encargo } = conversacion
      const alaVista = contiene(plegar(`${encargo ?? titulo} ${basename(donde)}`))
      const enTitulo = contiene(plegar(titulo ?? ''))
      const faltan = palabras.filter((palabra) => !alaVista(palabra) && !enTitulo(palabra))
      if (faltan.length > 0) porLeer.push({ conversacion, faltan })
      else if (halladas < maximo) hallar(conversacion, palabras.every(alaVista) ? null : titulo)
    }
    porLeer.sort((a, b) => +estaComprimido(a.conversacion.ruta) - +estaComprimido(b.conversacion.ruta))
    for (const { conversacion, faltan } of porLeer) {
      // Aquí se oye que ya se busca otra cosa.
      await setImmediate()
      if (halladas >= maximo || !sigue()) return
      // Un archivo que desapareció o no se deja leer no detiene la búsqueda.
      const dichos = await indice.dichos(conversacion, sigue).catch(() => null)
      const trozo = buscarEn(dichos ?? [], palabras, faltan)
      if (trozo !== null && vigente()) hallar(conversacion, trozo)
    }
  }

  let alDia = false
  const refresco = indice.alDia().then(() => {
    alDia = true
  })
  while (sigue() && halladas < maximo) {
    const ultima = alDia
    await buscarEnLasNuevas()
    if (ultima) break
    let espera: ReturnType<typeof setTimeout> | undefined
    await Promise.race([refresco, new Promise((seguir) => (espera = setTimeout(seguir, ESPERA_INDICE_MS)))])
    clearTimeout(espera)
  }
  return sigue() && halladas < maximo ? 'completa' : 'parcial'
}
