type Receptor = (accion: string) => void

const receptores = new Set<Receptor>()

/** Dispara una acción desde la interfaz (paleta, botones) como si viniera del menú nativo. */
export function emitirAccion(accion: string): void {
  // Copia: un receptor puede soltarse al recibir la acción.
  for (const receptor of [...receptores]) receptor(accion)
}

/** Recibe las acciones del menú nativo y las de `emitirAccion`. Devuelve cómo soltarlo. */
export function alRecibirAccion(cb: (accion: string) => void): () => void {
  const receptor: Receptor = (accion) => cb(accion)
  receptores.add(receptor)
  const soltarMenu = window.estacion.onMenu(receptor)
  return () => {
    receptores.delete(receptor)
    soltarMenu()
  }
}
