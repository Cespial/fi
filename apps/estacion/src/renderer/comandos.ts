import type { ComandoPaleta } from './PaletaComandos.js'

export interface ContextoComandos {
  conectado: boolean
  chatPropio: boolean
  seleccion: { tipo: 'chat' | 'terminal'; id: string } | null
  /** En `ordenVisual`: la posición es el número de ⌘1…⌘9. */
  sesiones: Array<{ tipo: 'chat' | 'terminal'; id: string; titulo: string; detalle: string; estado: string | null }>
  /** Paneles, se vean o no: con uno no hay panel que cerrar ni que ampliar. */
  paneles: number
  puedeDividir: boolean
  ampliado: boolean
  /** Hay alguna terminal a la que ir con ⌘U. */
  hayAtencion: boolean
  /** Lo que espera una decisión en la bandeja. */
  pendientes: number
  /** Rutinas definidas; 0 también con un daemon que no las tiene. */
  rutinas: number
  /** Terminales reabiertas con su agente escrito e intacto; `abrirReanudar` lleva a la confirmación. */
  reanudables: number
  /** Vuelve a escribir, sin Enter, el agente guardado en la terminal con foco; `null` = nada que reanudar. */
  reanudarAgente: (() => void) | null
  /** Lleva a la confirmación; `null` = no hay ninguna actualización a medias. */
  terminarActualizacion: (() => void) | null
  /** Empieza a dictar con las manos libres; `null` = aquí no se puede. */
  dictar: (() => void) | null
  ordenChats: 'recencia' | 'proyecto'
  hayChats: boolean
  puedeRevisarDiff: boolean
  emitir: (accion: string) => void
  abrirSelectorAgentes: () => void
  abrirSelectorProyectos: () => void
  abrirReanudar: () => void
  abrirBandeja: () => void
  abrirRutinas: () => void
  revisarDiff: () => void
  cambiarOrdenChats: () => void
}

/**
 * Lo que ofrece ⌘K, en el orden en que se ve: solo lo que ahora mismo se puede
 * hacer. El resto (copiar, la fuente, moverse entre paneles…) tiene su atajo y
 * su sitio en el menú de macOS.
 */
export function construirComandos(ctx: ContextoComandos): ComandoPaleta[] {
  const { conectado, emitir } = ctx
  const enTerminal = ctx.seleccion?.tipo === 'terminal'
  const conPaneles = enTerminal && ctx.paneles > 1
  const puedeDividir = enTerminal && conectado && ctx.puedeDividir
  const comandos: ComandoPaleta[] = []
  const ofrecer = (aplica: boolean, id: string, titulo: string, resto: Partial<ComandoPaleta> = {}) => {
    if (aplica) comandos.push({ id, titulo, ejecutar: () => emitir(id), ...resto })
  }

  ofrecer(conectado, 'agentes', 'Abrir agente…', {
    atajo: '⌘J',
    palabras: ['modelo'],
    ejecutar: ctx.abrirSelectorAgentes,
  })
  ofrecer(conectado, 'proyectos', 'Proyectos…', {
    atajo: '⌘P',
    palabras: ['procesos', 'bucles'],
    ejecutar: ctx.abrirSelectorProyectos,
  })
  ofrecer(ctx.pendientes > 0, 'bandeja', `Bandeja (${ctx.pendientes})…`, {
    palabras: ['pendientes'],
    ejecutar: ctx.abrirBandeja,
  })
  ofrecer(conectado && ctx.rutinas > 0, 'rutinas', 'Rutinas…', { ejecutar: ctx.abrirRutinas })
  ofrecer(conectado, 'nueva-terminal', 'Nueva terminal', { atajo: '⌘T' })
  ofrecer(puedeDividir, 'dividir-derecha', 'Dividir a la derecha', { atajo: '⌘D', palabras: ['panel'] })
  ofrecer(puedeDividir, 'dividir-abajo', 'Dividir abajo', { atajo: '⇧⌘D', palabras: ['panel'] })
  ofrecer(conPaneles, 'ampliar-panel', ctx.ampliado ? 'Restaurar paneles' : 'Ampliar panel', {
    atajo: '⇧⌘↵',
    palabras: ['maximizar', 'zoom'],
  })
  ofrecer(conPaneles, 'cerrar-panel', 'Cerrar panel', { atajo: '⌥⌘W' })
  ofrecer(ctx.hayAtencion, 'siguiente-atencion', 'Siguiente que te necesita', { atajo: '⌘U', palabras: ['atención'] })
  ofrecer(enTerminal, 'buscar', 'Buscar…', { atajo: '⌘F' })
  if (ctx.dictar !== null) {
    ofrecer(enTerminal && conectado, 'dictar', 'Dictar', {
      atajo: '⌘ derecha',
      palabras: ['voz', 'micrófono'],
      ejecutar: ctx.dictar,
    })
  }
  ofrecer(enTerminal, 'limpiar', 'Limpiar pantalla', { atajo: '⌘L', palabras: ['clear', 'borrar'] })
  ofrecer(true, 'alternar-sidebar', 'Barra lateral', { atajo: '⌘B', palabras: ['sidebar', 'mostrar', 'ocultar'] })
  ofrecer(enTerminal, 'matar', 'Terminar proceso', { atajo: '⌘W', palabras: ['matar', 'cerrar'] })
  ofrecer(conectado && ctx.reanudables > 0, 'reanudar-agentes', `Reanudar agentes (${ctx.reanudables})…`, {
    ejecutar: ctx.abrirReanudar,
  })
  if (ctx.terminarActualizacion !== null) {
    ofrecer(conectado, 'terminar-actualizacion', 'Terminar la actualización…', {
      palabras: ['reiniciar', 'daemon'],
      ejecutar: ctx.terminarActualizacion,
    })
  }
  // Con su atajo y en el menú de macOS: aquí, solo al escribirlos.
  const alBuscar = { soloAlBuscar: true }
  ofrecer(enTerminal, 'comando-anterior', 'Ir al comando anterior', { atajo: '⌘↑', palabras: ['saltar'], ...alBuscar })
  ofrecer(enTerminal, 'comando-siguiente', 'Ir al comando siguiente', {
    atajo: '⌘↓',
    palabras: ['saltar'],
    ...alBuscar,
  })
  ofrecer(enTerminal, 'copiar-salida', 'Copiar la salida del último comando', { atajo: '⇧⌘C', ...alBuscar })
  ofrecer(enTerminal && conectado, 'repetir-al-lado', 'Repetir al lado', {
    atajo: '⌥⌘R',
    palabras: ['último comando'],
    ...alBuscar,
  })
  if (ctx.reanudarAgente !== null) {
    // No tiene atajo ni menú: sale al escribirlo.
    ofrecer(enTerminal, 'reanudar-agente', 'Reanudar agente', { soloAlBuscar: true, ejecutar: ctx.reanudarAgente })
  }
  for (const [indice, { tipo, id, titulo, detalle, estado }] of ctx.sesiones.entries()) {
    if (tipo === 'chat' && !ctx.chatPropio) continue
    comandos.push({
      id: `sesion-${tipo}-${id}`,
      titulo,
      detalle,
      estado: estado ?? undefined,
      palabras: [detalle, ...(estado === null ? [] : [estado])],
      atajo: indice < 9 ? `⌘${indice + 1}` : undefined,
      soloAlBuscar: true,
      ejecutar: () => emitir(`sesion-${indice + 1}`),
    })
  }
  if (!ctx.chatPropio) return comandos

  const chat = ctx.seleccion?.tipo === 'chat' ? ctx.seleccion.id : null
  ofrecer(chat !== null, `chat-renombrar:${chat}`, 'Renombrar chat')
  ofrecer(chat !== null, `chat-borrar:${chat}`, 'Borrar chat')
  ofrecer(ctx.puedeRevisarDiff, 'revisar-diff', 'Revisar cambios del worktree', { ejecutar: ctx.revisarDiff })
  ofrecer(
    ctx.hayChats,
    'ordenar-chats',
    ctx.ordenChats === 'recencia' ? 'Ordenar chats por proyecto' : 'Ordenar chats por recientes',
    { ejecutar: ctx.cambiarOrdenChats },
  )
  return comandos
}
