import type { ChatInfo, EstadoChat, SessionAttention, SessionInfo } from '@estacion/protocol'
import { esRemoto } from '@estacion/protocol/proyectos'
import type { Lanzamiento } from './agentes.js'
import type { EstadoBloques } from './bloques-store.js'
import { shortenPath } from './display-name.js'
import { textoVisible } from './proyectos.js'

export interface SegmentoEstado {
  id: string
  texto: string
  titulo?: string
  /** Lo que resalta; el resto va en gris. */
  principal?: boolean
  onClick?: () => void
}

export interface ContextoEstado {
  conexion: 'connected' | 'disconnected'
  home: string
  /** La del panel con foco. */
  terminal: {
    session: SessionInfo
    lanzamiento: Lanzamiento | null
    bloques: EstadoBloques | null
    atencion?: SessionAttention | null
    soloLectura?: boolean
    /** Corre un bucle: no es un shell ni un agente. */
    bucle?: boolean
    /** Rama de Git de su carpeta, o el commit corto. */
    rama?: string | null
  } | null
  chat: { info: ChatInfo; runtimeName: string; uso: { totales: number; ventana: number } | null } | null
  onAbrirAgentes: () => void
  onCopiarRuta: (ruta: string) => void
  /** Las terminales que no están a la vista; ausente o `null` = el daemon no informa. */
  atencion?: OtrasTerminales | null
  onSiguienteAtencion?: () => void
  /** Lo que dejaron las rutinas sin ver. */
  pendientes?: number
  onAbrirBandeja?: () => void
  /** Lo que se descartó de `config.json`; se lee entero en el `title` o con un clic. */
  avisosConfig?: readonly string[]
  onVerAvisosConfig?: () => void
  /** fi se actualizó y el daemon de antes sigue; ausente o `null` = al día. */
  onTerminarActualizacion?: (() => void) | null
  /** El micrófono está abierto, aunque la terminal donde se escribirá no sea esta. */
  dictando?: boolean
}

interface OtrasTerminales {
  necesitan: number
  /** El de la que te necesita, si es una sola. */
  nombre?: string | null
}

/** Con «te necesita» detrás, lo que cabe en la ventana más estrecha. */
const MAX_NOMBRE = 28

export const ESTADO_CHAT_ACCESIBLE: Record<EstadoChat, string> = {
  working: 'trabajando',
  'needs-approval': 'necesita aprobación',
  waiting: 'en espera',
}

export function textoDeSalida(exitCode: number | null): string {
  return exitCode === null || exitCode === 0 ? 'cerró' : `cerró · código ${exitCode}`
}

/** La terminal que te necesita y no está a la vista. */
function segmentoOtras({ necesitan, nombre }: OtrasTerminales, onClick?: () => void): SegmentoEstado | null {
  if (necesitan === 0) return null
  return {
    id: 'atencion',
    texto:
      necesitan === 1 ? `${textoVisible(nombre ?? '', MAX_NOMBRE) || '1'} te necesita` : `${necesitan} te necesitan`,
    titulo: 'Ir a la siguiente (⌘U)',
    principal: true,
    ...(onClick && { onClick }),
  }
}

function segmentosDeTerminal(terminal: NonNullable<ContextoEstado['terminal']>, ctx: ContextoEstado): SegmentoEstado[] {
  const { session, bloques } = terminal
  // Única fuente del agente y del modelo: lo que fi lanzó. Ni el título ni el
  // comando de la sesión se interpretan aquí.
  const lanzamiento = session.alive ? terminal.lanzamiento : null
  // Un shell sin más no se nombra: la barra empieza por su carpeta.
  const quien = terminal.bucle ? 'bucle' : lanzamiento?.agente.nombre.toLowerCase()
  const segmentos: SegmentoEstado[] = []
  if (quien !== undefined) {
    segmentos.push({
      id: 'agente',
      texto: quien,
      titulo: 'Abrir agente… (⌘J)',
      principal: true,
      onClick: ctx.onAbrirAgentes,
    })
  }
  if (lanzamiento !== null && lanzamiento.modelo !== null) {
    segmentos.push({ id: 'modelo', texto: lanzamiento.modelo, titulo: 'Modelo pedido al abrir' })
  }
  if (lanzamiento !== null && esRemoto(lanzamiento.agente)) {
    const titulo = 'Se puede seguir desde claude.ai o el móvil; la conversación se guarda en Anthropic'
    segmentos.push({ id: 'remoto', texto: 'remoto', titulo })
  }
  if (session.liveCwd !== '') {
    segmentos.push({
      id: 'directorio',
      texto: shortenPath(session.liveCwd, ctx.home),
      titulo: `Copiar ruta: ${session.liveCwd}`,
      principal: quien === undefined,
      onClick: () => ctx.onCopiarRuta(session.liveCwd),
    })
  }
  if (session.alive && terminal.rama) {
    segmentos.push({ id: 'rama', texto: terminal.rama, titulo: `Rama de Git: ${terminal.rama}` })
  }
  // De la que se está viendo solo hace falta decir que trabaja, y solo si consta: un comando en curso no lo prueba.
  if (terminal.atencion?.state === 'busy' && terminal.atencion.source !== 'mark') {
    segmentos.push({ id: 'estado', texto: 'trabaja', titulo: 'Estado de la terminal' })
  }
  const codigo = bloques?.ultimo?.exit ?? 0
  if (!session.alive) {
    // Aquí manda su propio código.
    segmentos.push({ id: 'proceso', texto: textoDeSalida(session.exitCode), titulo: 'Proceso terminado' })
  } else if (codigo !== 0) {
    segmentos.push({ id: 'ultimo', texto: `código ${codigo}`, titulo: 'Último comando', principal: true })
  }
  if (terminal.soloLectura) {
    segmentos.push({ id: 'solo-lectura', texto: 'solo lectura', titulo: 'fi no envía teclas a esta terminal' })
  }
  return segmentos
}

function segmentosDeChat({ info, runtimeName, uso }: NonNullable<ContextoEstado['chat']>): SegmentoEstado[] {
  const segmentos: SegmentoEstado[] = [
    { id: 'agente', texto: runtimeName, principal: true },
    { id: 'perfil', texto: info.profile, titulo: 'Perfil de seguridad' },
    { id: 'estado', texto: ESTADO_CHAT_ACCESIBLE[info.estado], principal: info.estado === 'needs-approval' },
  ]
  if (info.worktree !== null) {
    segmentos.push({ id: 'rama', texto: info.worktree.branch, titulo: 'Rama del worktree' })
  }
  if (uso !== null && uso.ventana > 0) {
    segmentos.push({
      id: 'contexto',
      texto: `${Math.round((uso.totales / uso.ventana) * 100)} %`,
      titulo: 'Contexto usado',
    })
  }
  return segmentos
}

export function segmentosDeEstado(ctx: ContextoEstado): { izquierda: SegmentoEstado[]; derecha: SegmentoEstado[] } {
  const izquierda =
    ctx.terminal !== null ? segmentosDeTerminal(ctx.terminal, ctx) : ctx.chat !== null ? segmentosDeChat(ctx.chat) : []
  const derecha: SegmentoEstado[] = []
  if (ctx.dictando) derecha.push({ id: 'dictado', texto: 'dictando', titulo: 'Esc lo cancela', principal: true })
  const otras = ctx.atencion ? segmentoOtras(ctx.atencion, ctx.onSiguienteAtencion) : null
  if (otras !== null) derecha.push(otras)
  if (ctx.pendientes) {
    derecha.push({
      id: 'bandeja',
      texto: ctx.pendientes === 1 ? '1 pendiente' : `${ctx.pendientes} pendientes`,
      titulo: 'Abrir la bandeja',
      principal: true,
      ...(ctx.onAbrirBandeja && { onClick: ctx.onAbrirBandeja }),
    })
  }
  const avisos = ctx.avisosConfig ?? []
  if (avisos.length > 0) {
    derecha.push({
      id: 'avisos',
      texto: avisos.length === 1 ? '1 aviso' : `${avisos.length} avisos`,
      titulo: `config.json\n${avisos.join('\n')}`,
      ...(ctx.onVerAvisosConfig && { onClick: ctx.onVerAvisosConfig }),
    })
  }
  // Sin conexión no hay daemon que relevar, y en la ventana más estrecha no caben los dos.
  if (ctx.onTerminarActualizacion && ctx.conexion === 'connected') {
    derecha.push({
      id: 'actualizacion',
      texto: 'actualización pendiente',
      titulo: 'Terminar la actualización…',
      onClick: ctx.onTerminarActualizacion,
    })
  }
  // Conectado no hay nada que decir.
  if (ctx.conexion === 'disconnected') {
    derecha.push({
      id: 'daemon',
      texto: 'sin conexión · reintentando',
      titulo: 'Sin conexión con el daemon; reintentando',
      principal: true,
    })
  }
  return { izquierda, derecha }
}
