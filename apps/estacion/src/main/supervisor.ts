export interface OpcionesSupervisor {
  /** Relanza el demonio. Debe resolver cuando el socket ya responde. */
  relanzar: () => Promise<unknown>
  /** Inyectable para que las pruebas no duerman de verdad. */
  esperar?: (ms: number) => Promise<void>
  maxIntentos?: number
}

export interface Supervisor {
  /** El visor perdió la conexión. */
  caido(): void
  /** Volvió a haber conexión: se recupera el presupuesto de intentos. */
  recuperado(): void
  dispose(): void
}

const ESPERA_INICIAL_MS = 500
const MAX_INTENTOS = 6

/**
 * Relanza el demonio cuando el visor se queda sin conexión. El cliente ya
 * reintenta conectar, pero si el PROCESO murió no hay socket al que volver: sin
 * esto, el visor enseña «reintentando» hasta que alguien cierra la app.
 */
export function crearSupervisor(opciones: OpcionesSupervisor): Supervisor {
  // Igual que el temporizador de reconexión de DaemonClient: unref() para que
  // una espera pendiente no mantenga vivo el proceso por sí sola.
  const esperar =
    opciones.esperar ??
    ((ms: number) =>
      new Promise<void>((r) => {
        const temporizador = setTimeout(r, ms)
        temporizador.unref?.()
      }))
  const maxIntentos = opciones.maxIntentos ?? MAX_INTENTOS
  let corriendo = false
  let vivo = true
  let agotado = false

  async function intentar(): Promise<void> {
    corriendo = true
    try {
      for (let intento = 0; intento < maxIntentos; intento++) {
        if (!vivo) return
        // La espera va ANTES del reintento, no del primer intento: una caída
        // se atiende de inmediato.
        if (intento > 0) await esperar(ESPERA_INICIAL_MS * 2 ** (intento - 1))
        if (!vivo) return
        try {
          await opciones.relanzar()
          return
        } catch (error) {
          console.warn(`estación: no se pudo relanzar termd (intento ${intento + 1}): ${(error as Error).message}`)
        }
      }
      // Rendirse es una decisión, no un olvido: sin esta marca, cada evento de
      // desconexión volvería a lanzar la tanda entera contra un demonio que no
      // arranca.
      agotado = true
      console.warn('estación: termd no arranca; se deja de intentar hasta la próxima conexión')
    } finally {
      corriendo = false
    }
  }

  return {
    caido(): void {
      if (corriendo || agotado || !vivo) return
      void intentar()
    },
    recuperado(): void {
      agotado = false
    },
    dispose(): void {
      vivo = false
    },
  }
}
