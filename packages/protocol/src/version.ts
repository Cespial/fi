/**
 * La versión mayor cambia cuando cliente y daemon ya no pueden hablar entre
 * sí. La menor solo añade capacidades opcionales y se negocia hacia abajo.
 */
export const PROTOCOL_MAJOR = 3
/** 3.8 añade el estado de atención de las terminales y el texto sin enviar al crearlas (`session-attention`). 3.9, el encargo inicial de un agente (`create.arranque`). 3.10, cuál empieza con el encabezado de fi (`create.encabezado`). 3.11, la última línea que ejecutó una terminal (`last-command`). 3.12, el motivo `auth` en el estado de atención. 3.13, las rutinas y su bandeja (`routines`). 3.14 retira el chat propio: solo queda lo justo para que un cliente anterior conecte. 3.15, los intentos de un encargo en paralelo (`attempts`). 3.16, el vistazo a una terminal y la respuesta a su agente sin engancharse a ella (`desk`). 3.17, los intentos dicen además si se están midiendo y lo que su copia guarda aparte: con uno anterior, `attempts` no se negocia. */
export const PROTOCOL_MINOR = 17
/** La menor desde la que `attempts` tiene su forma de ahora. */
export const MINOR_INTENTOS = 17
/** La menor desde la que existe `desk`. */
export const MINOR_MESA = 16

/** Alias numérico conservado para consumidores anteriores del paquete. */
export const PROTOCOL_VERSION = PROTOCOL_MAJOR

export const SESSION_ID_LENGTH = 16
export const MAX_SESSION_METADATA_LENGTH = 4_096
export const MAX_CONTROL_BODY_LENGTH = 1024 * 1024
export const MAX_DATA_BODY_LENGTH = 16 * 1024 * 1024
export const MAX_CLIENT_QUEUE_BYTES = 8 * 1024 * 1024
export const MAX_SESSION_LIST_PAGE_ITEMS = 200
export const MAX_SESSION_LIST_PAGE_BYTES = 512 * 1024
export const MAX_SESSION_LIST_TOTAL_ITEMS = 10_000
export const MAX_SESSION_LIST_TOTAL_BYTES = 8 * 1024 * 1024
export const MAX_RETAINED_EXITED_SESSIONS = 256
/** Límites de geometría aplicados antes de construir/redimensionar xterm. */
export const MAX_PTY_COLUMNS = 500
export const MAX_PTY_ROWS = 300
export const MAX_PTY_CELLS_PER_SESSION = MAX_PTY_COLUMNS * MAX_PTY_ROWS
export const MAX_PTY_SCROLLBACK_LINES = 10_000
/**
 * Presupuesto agregado del viewport + scrollback potencial de xterm-headless.
 * Permite 32 sesiones típicas de 80 columnas, pero no 64 buffers máximos.
 */
export const MAX_LIVE_PTY_CELLS = 32_000_000

/**
 * Un snapshot PTY puede superar holgadamente el límite de una trama de
 * control. El transporte lo divide en frames binarios pequeños, pero también
 * necesita un límite total para que una terminal hostil no fuerce una copia
 * de memoria sin cota durante attach/reconnect.
 */
export const MAX_PTY_SNAPSHOT_BYTES = 32 * 1024 * 1024

/**
 * Longitud máxima del payload de un chunk para que el frame completo
 * (cabecera de 5 bytes + id de sesión) nunca exceda 1 MiB.
 */
export const MAX_PTY_SNAPSHOT_CHUNK_BYTES = MAX_CONTROL_BODY_LENGTH - (5 + 16)
export const MAX_PTY_SNAPSHOT_CHUNKS = Math.ceil(MAX_PTY_SNAPSHOT_BYTES / MAX_PTY_SNAPSHOT_CHUNK_BYTES)
