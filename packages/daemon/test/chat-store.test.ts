import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  chmod,
  link,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { homedir } from 'node:os'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { MAX_INLINE_TOOL_PAYLOAD_LENGTH, unknownApprovalContext, type ChatInfo } from '@estacion/protocol'
import { ChatStore, raizDeChats } from '../src/chat-store.js'

async function tienda() {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-chats-'))
  return { dir, store: new ChatStore(dir) }
}

function info(over: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id: 'a1b2c3d4e5f60718',
    runtimeId: 'claude-agent-sdk',
    profile: 'native-compat',
    sourceCwd: '/p',
    cwd: '/p',
    worktree: null,
    titulo: 'prueba',
    name: null,
    ultimoMensaje: '',
    estado: 'waiting',
    createdAt: 1,
    ultimaActividad: 1,
    sessionId: null,
    ...over,
  }
}

function approvalRequest(id: string) {
  return {
    t: 'pide-aprobacion' as const,
    id,
    herramientaId: 'tool-test',
    titulo: 'ejecutar',
    descripcion: 'operación sensible',
    detalle: 'npm test',
    contexto: unknownApprovalContext('Bash'),
    alcance: 'once' as const,
  }
}

function resolvedApproval(id: string, resultado: 'aprobada' | 'denegada' | 'respondida' | 'cancelada') {
  return { t: 'solicitud-resuelta' as const, id, resultado }
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

async function makeFifo(path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile('mkfifo', [path], (error) => (error ? reject(error) : resolve()))
  })
}

async function listenUnix(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(path, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await stat(path)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 99) throw error
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 2))
    }
  }
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()))
  })
}

test('resuelve rutas privadas y rechaza límites/cursors inválidos antes de tocar SQLite', async () => {
  const previous = process.env.ESTACION_USER_DATA_DIR
  try {
    process.env.ESTACION_USER_DATA_DIR = '/tmp/estacion-user-data-test'
    expect(raizDeChats()).toBe('/tmp/estacion-user-data-test/chats')
    delete process.env.ESTACION_USER_DATA_DIR
    expect(raizDeChats()).toBe(join(homedir(), '.termd', 'chats'))
  } finally {
    if (previous === undefined) delete process.env.ESTACION_USER_DATA_DIR
    else process.env.ESTACION_USER_DATA_DIR = previous
  }

  const { dir, store } = await tienda()
  expect(() => new ChatStore(dir, 0)).toThrow(/purgeTimeoutMs/)
  expect(store.rutaDe('a1b2c3d4e5f60718')).toBe(join(dir, 'chat-a1b2c3d4e5f60718.jsonl'))
  expect(() => store.rutaDe('../escape')).toThrow(/id de chat inválido/)
  await expect(store.leerPagina('a1b2c3d4e5f60718', -1)).rejects.toThrow(/cursor de transcript inválido/)
  await expect(store.leerPaginaAnterior('a1b2c3d4e5f60718', 0)).rejects.toThrow(/cursor anterior/)
  // Las validaciones anteriores no deben abrir ni crear la base.
  await expect(stat(store.rutaBaseDatos())).rejects.toMatchObject({ code: 'ENOENT' })
})

test('la migración cross-root exige declarar juntas las dos rutas controladas', () => {
  const previousChatDir = process.env.ESTACION_LEGACY_CHAT_DIR
  const previousSocketPath = process.env.ESTACION_LEGACY_SOCKET_PATH
  try {
    process.env.ESTACION_LEGACY_CHAT_DIR = '/private/tmp/legacy/chats'
    delete process.env.ESTACION_LEGACY_SOCKET_PATH
    expect(() => new ChatStore('/private/tmp/current/chats')).toThrow(/chatDir y socketPath explícitos/)

    delete process.env.ESTACION_LEGACY_CHAT_DIR
    process.env.ESTACION_LEGACY_SOCKET_PATH = '/private/tmp/legacy/daemon.sock'
    expect(() => new ChatStore('/private/tmp/current/chats')).toThrow(/chatDir y socketPath explícitos/)
  } finally {
    if (previousChatDir === undefined) delete process.env.ESTACION_LEGACY_CHAT_DIR
    else process.env.ESTACION_LEGACY_CHAT_DIR = previousChatDir
    if (previousSocketPath === undefined) delete process.env.ESTACION_LEGACY_SOCKET_PATH
    else process.env.ESTACION_LEGACY_SOCKET_PATH = previousSocketPath
  }
})

test('anexa eventos y los relee en orden', async () => {
  const { store } = await tienda()
  await store.anexar('a1b2c3d4e5f60718', { t: 'turno-usuario', texto: 'hola' })
  await store.anexar('a1b2c3d4e5f60718', { t: 'texto-final', texto: 'qué tal' })
  expect(await store.leer('a1b2c3d4e5f60718')).toEqual([
    { t: 'turno-usuario', texto: 'hola' },
    { t: 'texto-final', texto: 'qué tal' },
  ])
})

test('un chat sin eventos devuelve transcript vacío', async () => {
  const { store } = await tienda()
  const id = '0000000000000000'
  expect(await store.leer(id)).toEqual([])
  await expect(store.leerPaginaAnterior(id, 17)).resolves.toEqual({
    eventos: [],
    secuencias: [],
    beforeSeq: 17,
    hasOlder: false,
  })
})

test('una fila corrupta hace fallar el replay en vez de crear un hueco de secuencia', async () => {
  const { store } = await tienda()
  await store.anexar('a1b2c3d4e5f60718', { t: 'turno-usuario', texto: 'buena' })
  await store.anexar('a1b2c3d4e5f60718', { t: 'texto-final', texto: 'sigue' })
  const db = new DatabaseSync(store.rutaBaseDatos())
  db.prepare('UPDATE chat_events SET payload = ? WHERE chat_id = ? AND seq = 1').run(
    '{esto no es json',
    'a1b2c3d4e5f60718',
  )
  db.close()
  await expect(store.leer('a1b2c3d4e5f60718')).rejects.toThrow()
})

test('migra SQLite v2: elimina deltas efímeros, renumera seq y purga su WAL', async () => {
  const { dir, store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  await store.guardarInfo(info({ id }))
  await store.anexar(id, { t: 'turno-usuario', texto: 'durable-uno' })
  await store.anexar(id, { t: 'texto-final', texto: 'durable-dos' })
  await store.close()

  const db = new DatabaseSync(store.rutaBaseDatos())
  db.exec('PRAGMA journal_mode = WAL')
  db.prepare('UPDATE chat_events SET seq = 4 WHERE chat_id = ? AND seq = 2').run(id)
  db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, 2, ?, 2)').run(
    id,
    JSON.stringify({ t: 'texto-parcial', delta: 'delta-secreto-v2' }),
  )
  db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, 3, ?, 3)').run(
    id,
    JSON.stringify({ t: 'pensamiento', texto: 'pensamiento-secreto-v2' }),
  )
  db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, 5, ?, 5)').run(id, '{json-roto-v2')
  db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, 6, ?, 6)').run(
    id,
    JSON.stringify({ t: 'evento-desconocido-v2' }),
  )
  db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, 7, ?, 7)').run(
    id,
    JSON.stringify({ t: 'texto-final', texto: 'x'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH + 1) }),
  )
  db.exec('PRAGMA user_version = 2')
  db.close()

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const migrated = new ChatStore(dir)
  await expect(migrated.leer(id)).resolves.toEqual([
    { t: 'turno-usuario', texto: 'durable-uno' },
    { t: 'texto-final', texto: 'durable-dos' },
  ])
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 delta(s) efímero(s)'))
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('3 evento(s) ilegible(s)'))

  const inspector = new DatabaseSync(migrated.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 7 })
  expect(inspector.prepare('SELECT seq FROM chat_events WHERE chat_id = ? ORDER BY seq').all(id)).toEqual([
    { seq: 1 },
    { seq: 2 },
  ])
  inspector.close()
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${migrated.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(Buffer.from('delta-secreto-v2'))).toBe(false)
    expect(bytes.includes(Buffer.from('pensamiento-secreto-v2'))).toBe(false)
  }
  warn.mockRestore()
  await migrated.close()
})

test('migra SQLite v3: materializa contexto explícito en aprobaciones legacy', async () => {
  const { dir, store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  const approvalId = 'legacy-approval'
  await store.guardarInfo(info({ id }))
  await store.anexar(id, approvalRequest(approvalId))
  await store.close()

  const db = new DatabaseSync(store.rutaBaseDatos())
  const legacy = approvalRequest(approvalId) as Record<string, unknown>
  delete legacy.contexto
  db.prepare('UPDATE chat_events SET payload = ? WHERE chat_id = ? AND seq = 1').run(JSON.stringify(legacy), id)
  db.exec('PRAGMA user_version = 3')
  db.close()

  const migrated = new ChatStore(dir)
  await expect(migrated.leer(id)).resolves.toEqual([
    {
      ...legacy,
      contexto: unknownApprovalContext(),
    },
  ])
  const inspector = new DatabaseSync(migrated.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 7 })
  expect(
    String(
      (inspector.prepare('SELECT payload FROM chat_events WHERE chat_id = ?').get(id) as { payload: string }).payload,
    ),
  ).toContain('"contexto"')
  inspector.close()
  await migrated.close()
})

test('listar devuelve solo chats visibles y el último upsert', async () => {
  const { store } = await tienda()
  await store.anexar('cccccccccccccccc', { t: 'texto-final', texto: 'huérfano invisible' })
  await store.guardarInfo(info({ titulo: 'viejo', ultimaActividad: 1 }))
  await store.guardarInfo(info({ titulo: 'nuevo', ultimaActividad: 2 }))
  await store.guardarInfo(info({ id: 'bbbbbbbbbbbbbbbb', titulo: 'dos' }))
  const listado = await store.listar()
  expect(listado.map((c) => c.titulo).sort()).toEqual(['dos', 'nuevo'])
})

test('anexar antes de guardarInfo conserva el transcript sin mostrar placeholder', async () => {
  const { store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  await store.anexar(id, { t: 'turno-usuario', texto: 'primero' })
  expect(await store.listar()).toEqual([])
  await store.guardarInfo(info({ id, createdAt: Date.now() }))
  await store.anexar(id, { t: 'texto-final', texto: 'segundo' })
  expect(await store.leer(id)).toEqual([
    { t: 'turno-usuario', texto: 'primero' },
    { t: 'texto-final', texto: 'segundo' },
  ])
})

test('borrar elimina metadata y eventos físicamente', async () => {
  const { store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  await store.guardarInfo(info({ id }))
  await store.anexar(id, { t: 'turno-usuario', texto: 'secreto' })
  await store.borrar(id)
  expect(await store.listar()).toEqual([])
  expect(await store.leer(id)).toEqual([])

  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT COUNT(*) AS total FROM chats WHERE id = ?').get(id)).toMatchObject({ total: 0 })
  expect(db.prepare('SELECT COUNT(*) AS total FROM chat_events WHERE chat_id = ?').get(id)).toMatchObject({ total: 0 })
  expect(db.prepare('SELECT COUNT(*) AS total FROM runtime_bindings WHERE chat_id = ?').get(id)).toMatchObject({
    total: 0,
  })
  expect(db.prepare('SELECT COUNT(*) AS total FROM workspaces WHERE chat_id = ?').get(id)).toMatchObject({ total: 0 })
  db.close()
  // `borrar` no resuelve mientras el secreto siga recuperable en DB/WAL/SHM.
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${store.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(Buffer.from('secreto'))).toBe(false)
  }
  await store.close()
})

test('una intención durable oculta el chat y el siguiente arranque termina el purge', async () => {
  const { dir, store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  await store.guardarInfo(info({ id }))
  await store.anexar(id, { t: 'turno-usuario', texto: 'secreto-antes-del-abort' })

  // Simula el punto de crash: la UI pidió borrar, pero el runtime todavía no
  // terminó y ChatStore.borrar() aún no llegó a ejecutarse.
  await store.marcarParaBorrar(id)
  await expect(store.listar()).resolves.toEqual([])
  const beforeRestart = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(beforeRestart.prepare('SELECT visible FROM chats WHERE id = ?').get(id)).toMatchObject({ visible: 0 })
  expect(beforeRestart.prepare('SELECT value FROM meta WHERE key = ?').get(`pending-chat-purge:${id}`)).toBeDefined()
  beforeRestart.close()
  await store.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.listar()).resolves.toEqual([])
  await expect(reopened.leer(id)).resolves.toEqual([])
  const afterRecovery = new DatabaseSync(reopened.rutaBaseDatos(), { readOnly: true })
  expect(afterRecovery.prepare('SELECT COUNT(*) AS total FROM chats WHERE id = ?').get(id)).toMatchObject({ total: 0 })
  expect(
    afterRecovery.prepare('SELECT COUNT(*) AS total FROM meta WHERE key = ?').get(`pending-chat-purge:${id}`),
  ).toMatchObject({
    total: 0,
  })
  afterRecovery.close()
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${reopened.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(Buffer.from('secreto-antes-del-abort'))).toBe(false)
  }
  await reopened.close()
})

test('borrar difiere la compactación y permite intercalar trabajo antes del mantenimiento acotado', async () => {
  const { store } = await tienda()
  const deleted = 'a1b2c3d4e5f60718'
  const survivor = 'bbbbbbbbbbbbbbbb'
  await store.guardarInfo(info({ id: deleted }))
  for (let index = 0; index < 200; index++) {
    await store.anexar(deleted, { t: 'texto-final', texto: `secreto-${index}` })
  }

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await store.borrar(deleted)
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    // La ruta crítica ya resolvió y la cola sigue disponible sin tener que
    // adelantar el timer que hace checkpoint/vacuum incremental.
    await store.guardarInfo(info({ id: survivor, titulo: 'intercalado' }))
    await store.anexar(survivor, { t: 'texto-final', texto: 'PTY sigue respondiendo' })
    await expect(store.leer(survivor)).resolves.toEqual([{ t: 'texto-final', texto: 'PTY sigue respondiendo' }])

    const maintenanceTimers = vi.getTimerCount()
    await store.borrar(survivor)
    // Dos purgas próximas coalescen el mantenimiento; no crean un timer por chat.
    expect(vi.getTimerCount()).toBe(maintenanceTimers)

    await vi.advanceTimersByTimeAsync(250)
    await store.drenar()
  } finally {
    vi.useRealTimers()
    await store.close()
  }
})

test('un lector que bloquea el checkpoint deja marker recuperable y nunca confirma el purge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-purge-busy-'))
  const store = new ChatStore(dir, 25)
  const id = 'a1b2c3d4e5f60718'
  await store.guardarInfo(info({ id }))
  await store.anexar(id, { t: 'turno-usuario', texto: 'secreto-busy' })

  const reader = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  reader.exec('BEGIN')
  reader.prepare('SELECT payload FROM chat_events WHERE chat_id = ?').all(id)
  await expect(store.borrar(id)).rejects.toMatchObject({ name: 'ChatPurgeIncompleteError', chatId: id })

  const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('SELECT value FROM meta WHERE key = ?').get(`pending-chat-purge:${id}`)).toBeDefined()
  inspector.close()
  reader.exec('ROLLBACK')
  reader.close()

  // Reintentar es idempotente: aunque la fila ya no exista, completa el purge
  // y elimina el marker sin revivir datos.
  await store.borrar(id)
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${store.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(Buffer.from('secreto-busy'))).toBe(false)
  }
  await store.close()
})

test('resume y purga idempotentemente solo la cuarentena legacy huérfana sin exponer raw', async () => {
  const { store } = await tienda()
  const linkedChatId = 'aaaaaaaaaaaaaaaa'
  await store.guardarInfo(info({ id: linkedChatId }))
  const orphanA = Buffer.from('secreto-huerfano-a')
  const orphanB = Buffer.from('secreto-huerfano-b')
  const linked = Buffer.from('conservar-ligado')
  const db = new DatabaseSync(store.rutaBaseDatos())
  const insert = db.prepare(
    'INSERT INTO legacy_quarantine (chat_id, source, line, reason, raw, sha256) VALUES (?, ?, ?, ?, ?, ?)',
  )
  insert.run(null, 'index.jsonl', 101, 'rota', orphanA, sha256(orphanA))
  insert.run(null, 'index.jsonl', 102, 'rota', orphanB, sha256(orphanB))
  insert.run(linkedChatId, `chat-${linkedChatId}.jsonl`, 1, 'rota', linked, sha256(linked))
  db.close()

  await expect(store.resumenCuarentenaLegacyHuerfana()).resolves.toEqual({
    orphanRecords: 2,
    orphanBytes: orphanA.length + orphanB.length,
  })
  await expect(store.purgarCuarentenaLegacyHuerfana()).resolves.toEqual({ orphanRecords: 0, orphanBytes: 0 })
  await expect(store.purgarCuarentenaLegacyHuerfana()).resolves.toEqual({ orphanRecords: 0, orphanBytes: 0 })

  const verified = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const survivors = verified.prepare('SELECT chat_id, raw FROM legacy_quarantine').all() as Array<{
    chat_id: string
    raw: Uint8Array
  }>
  expect(survivors.map((row) => ({ chatId: row.chat_id, raw: Buffer.from(row.raw) }))).toEqual([
    { chatId: linkedChatId, raw: linked },
  ])
  verified.close()
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${store.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(orphanA)).toBe(false)
    expect(bytes.includes(orphanB)).toBe(false)
  }
  await store.close()
})

test('un reader busy impide confirmar el purge huérfano y el retry completa el checkpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-orphan-quarantine-busy-'))
  const store = new ChatStore(dir, 25)
  await store.listar()
  const secret = Buffer.from('secreto-cuarentena-reader-busy')
  const writer = new DatabaseSync(store.rutaBaseDatos())
  writer
    .prepare('INSERT INTO legacy_quarantine (chat_id, source, line, reason, raw, sha256) VALUES (NULL, ?, ?, ?, ?, ?)')
    .run('index.jsonl', 99, 'rota', secret, sha256(secret))
  writer.close()

  const reader = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  reader.exec('BEGIN')
  reader.prepare('SELECT raw FROM legacy_quarantine WHERE chat_id IS NULL').all()
  await expect(store.purgarCuarentenaLegacyHuerfana()).rejects.toMatchObject({
    name: 'LegacyOrphanQuarantinePurgeIncompleteError',
  })
  await expect(store.resumenCuarentenaLegacyHuerfana()).rejects.toMatchObject({
    name: 'LegacyOrphanQuarantinePurgeIncompleteError',
  })
  const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(
    inspector.prepare('SELECT value FROM meta WHERE key = ?').get('pending-legacy-orphan-quarantine-purge'),
  ).toBeDefined()
  inspector.close()

  reader.exec('ROLLBACK')
  reader.close()
  await expect(store.purgarCuarentenaLegacyHuerfana()).resolves.toEqual({ orphanRecords: 0, orphanBytes: 0 })
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${store.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(secret)).toBe(false)
  }
  await store.close()
})

test('al reabrir cancela approvals pendientes, audita y emite resolución durable una sola vez', async () => {
  const { dir, store } = await tienda()
  const chatId = 'a1b2c3d4e5f60718'
  const approvalId = '1'.repeat(32)
  await store.guardarInfo(info({ id: chatId, estado: 'needs-approval' }))
  const request = {
    t: 'pide-aprobacion' as const,
    id: approvalId,
    herramientaId: 'tool-restart',
    titulo: 'ejecutar',
    descripcion: '',
    detalle: 'npm test',
    contexto: unknownApprovalContext('Bash'),
    alcance: 'once' as const,
  }
  await store.registrarAprobacion(approvalId, chatId, request)
  await store.anexar(chatId, request)
  await store.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.listar()).resolves.toEqual([expect.objectContaining({ id: chatId, estado: 'waiting' })])
  await expect(reopened.leer(chatId)).resolves.toEqual([
    request,
    { t: 'solicitud-resuelta', id: approvalId, resultado: 'cancelada' },
  ])
  await expect(
    reopened.resolverAprobacion(
      approvalId,
      chatId,
      'approved',
      {},
      {
        t: 'solicitud-resuelta',
        id: approvalId,
        resultado: 'aprobada',
      },
    ),
  ).resolves.toMatchObject({ accepted: false, eventSeq: null })
  await reopened.close()

  const db = new DatabaseSync(join(dir, 'chats.sqlite3'), { readOnly: true })
  expect(db.prepare('SELECT decision FROM approvals WHERE id = ?').get(approvalId)).toMatchObject({
    decision: 'cancelled',
  })
  expect(
    db.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-cancelled-on-restart'").get(),
  ).toMatchObject({ total: 1 })
  expect(
    db.prepare("SELECT COUNT(*) AS total FROM chat_events WHERE payload LIKE '%solicitud-resuelta%'").get(),
  ).toMatchObject({ total: 1 })
  db.close()

  // Segunda apertura: no vuelve a auditar ni duplica el evento de replay.
  const twice = new ChatStore(dir)
  await expect(twice.leer(chatId)).resolves.toHaveLength(2)
  await twice.close()
})

test('decidir una aprobación es transaccional, idempotente y rechaza una decisión contradictoria', async () => {
  const { store } = await tienda()
  const chatId = 'a1b2c3d4e5f60718'
  const approvalId = '2'.repeat(32)
  const request = approvalRequest(approvalId)
  await store.guardarInfo(info({ id: chatId, estado: 'needs-approval' }))
  await store.registrarAprobacion(approvalId, chatId, request)

  const approved = resolvedApproval(approvalId, 'aprobada')
  await expect(
    store.resolverAprobacion(approvalId, chatId, 'approved', { rule: 'user-once' }, approved),
  ).resolves.toEqual({ accepted: true, eventSeq: 1 })
  await expect(
    store.resolverAprobacion(approvalId, chatId, 'approved', { duplicate: true }, approved),
  ).resolves.toEqual({ accepted: true, eventSeq: 1 })
  await expect(
    store.resolverAprobacion(
      approvalId,
      chatId,
      'denied',
      { reason: 'contradictoria' },
      resolvedApproval(approvalId, 'denegada'),
    ),
  ).resolves.toEqual({ accepted: false, eventSeq: null })

  expect(await store.leer(chatId)).toEqual([approved])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT decision FROM approvals WHERE id = ?').get(approvalId)).toEqual({ decision: 'approved' })
  expect(db.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-decided'").get()).toEqual({ total: 1 })
  db.close()
  await store.close()
})

test('stop/delete revoca una aprobación antes del efecto una sola vez y deja auditoría durable', async () => {
  const { store } = await tienda()
  const chatId = 'a1b2c3d4e5f60718'
  const approvalId = '3'.repeat(32)
  await store.guardarInfo(info({ id: chatId, estado: 'needs-approval' }))
  await store.registrarAprobacion(approvalId, chatId, approvalRequest(approvalId))

  const cancellation = resolvedApproval(approvalId, 'cancelada')
  await expect(store.cancelarAprobacionAntesDelEfecto(approvalId, chatId, 'chat-deleted', cancellation)).resolves.toBe(
    1,
  )
  await expect(
    store.cancelarAprobacionAntesDelEfecto(approvalId, chatId, 'duplicate-stop', cancellation),
  ).resolves.toBe(1)
  await expect(
    store.cancelarAprobacionAntesDelEfecto(
      '4'.repeat(32),
      chatId,
      'unknown',
      resolvedApproval('4'.repeat(32), 'cancelada'),
    ),
  ).resolves.toBeNull()
  expect(await store.leer(chatId)).toEqual([cancellation])

  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT decision FROM approvals WHERE id = ?').get(approvalId)).toEqual({ decision: 'cancelled' })
  expect(
    db.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-cancelled-before-effect'").get(),
  ).toEqual({ total: 1 })
  db.close()
  await store.close()
})

test('fallos de validación y una colisión de approval no dejan auditoría parcial', async () => {
  const { store } = await tienda()
  const chatId = 'a1b2c3d4e5f60718'
  const approvalId = '5'.repeat(32)
  await store.guardarInfo(info({ id: chatId }))

  await expect(
    store.anexar(chatId, {
      t: 'resultado-herramienta',
      id: 'tool-large',
      estado: 'ok',
      razon: 'r'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH),
      resumen: 's'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH),
      detalle: 'd'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH),
    }),
  ).rejects.toThrow(/evento de chat excede/)
  await expect(
    store.anexarSesionAgente(info({ id: chatId }), { t: 'texto-final', texto: 'no es binding' } as never),
  ).rejects.toThrow(/evento de sesión nativa/)

  await expect(
    store.registrarAprobacion(approvalId, chatId, { t: 'texto-final', texto: 'no es solicitud' } as never),
  ).rejects.toThrow(/solicitud pendiente/)
  const hugeRequest = approvalRequest(approvalId)
  hugeRequest.titulo = 't'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH)
  hugeRequest.descripcion = 'd'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH)
  await expect(store.registrarAprobacion(approvalId, chatId, hugeRequest)).rejects.toThrow(
    /payload de aprobación excesivo/,
  )

  const request = approvalRequest(approvalId)
  await store.registrarAprobacion(approvalId, chatId, request)
  await expect(store.registrarAprobacion(approvalId, chatId, request)).rejects.toThrow(/UNIQUE constraint failed/)

  await expect(
    store.resolverAprobacion(approvalId, chatId, 'approved', {}, resolvedApproval(approvalId, 'denegada')),
  ).rejects.toThrow(/no coincide/)
  await expect(
    store.resolverAprobacion(
      approvalId,
      chatId,
      'approved',
      { detail: 'x'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH + 1) },
      resolvedApproval(approvalId, 'aprobada'),
    ),
  ).rejects.toThrow(/auditoría de aprobación excesiva/)
  await expect(
    store.cancelarAprobacionAntesDelEfecto(
      approvalId,
      chatId,
      'stop',
      resolvedApproval(approvalId, 'aprobada') as never,
    ),
  ).rejects.toThrow(/evento terminal cancelado/)

  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT COUNT(*) AS total FROM approvals').get()).toEqual({ total: 1 })
  expect(db.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-requested'").get()).toEqual({
    total: 1,
  })
  db.close()
  await store.close()
})

test('recupera eventos terminales ausentes al repetir una decisión y rechaza ids de approval inválidos', async () => {
  const { store } = await tienda()
  const chatId = 'a1b2c3d4e5f60718'
  const approvedId = '8'.repeat(32)
  const cancelledId = '9'.repeat(32)
  await store.guardarInfo(info({ id: chatId }))

  await expect(store.registrarAprobacion('id-no-hex', chatId, approvalRequest(approvedId))).rejects.toThrow(
    /id de aprobación inválido/,
  )
  await store.registrarAprobacion(approvedId, chatId, approvalRequest(approvedId))
  const approved = resolvedApproval(approvedId, 'aprobada')
  await store.resolverAprobacion(approvedId, chatId, 'approved', {}, approved)

  let db = new DatabaseSync(store.rutaBaseDatos())
  db.prepare('DELETE FROM chat_events WHERE chat_id = ? AND payload = ?').run(chatId, JSON.stringify(approved))
  db.close()
  await expect(store.resolverAprobacion(approvedId, chatId, 'approved', {}, approved)).resolves.toEqual({
    accepted: true,
    eventSeq: 1,
  })
  await expect(
    store.resolverAprobacion('a'.repeat(32), chatId, 'denied', {}, resolvedApproval('a'.repeat(32), 'denegada')),
  ).resolves.toEqual({ accepted: false, eventSeq: null })

  await store.registrarAprobacion(cancelledId, chatId, approvalRequest(cancelledId))
  const cancelled = resolvedApproval(cancelledId, 'cancelada')
  await store.cancelarAprobacionAntesDelEfecto(cancelledId, chatId, 'stop', cancelled)
  db = new DatabaseSync(store.rutaBaseDatos())
  db.prepare('DELETE FROM chat_events WHERE chat_id = ? AND payload = ?').run(chatId, JSON.stringify(cancelled))
  db.close()
  await expect(store.cancelarAprobacionAntesDelEfecto(cancelledId, chatId, 'stop-retry', cancelled)).resolves.toBe(2)
  expect(await store.leer(chatId)).toEqual([approved, cancelled])
  await store.close()
})

test('persiste y reconstruye un worktree gestionado sin perder el alcance de cambios tracked', async () => {
  const { store } = await tienda()
  const managed = info({
    id: 'bbbbbbbbbbbbbbbb',
    profile: 'managed-safe',
    sourceCwd: '/repo',
    cwd: '/data/worktrees/thread',
    worktree: {
      repositoryRoot: '/repo',
      path: '/data/worktrees/thread',
      branch: 'estacion/thread',
      baseCommit: 'a'.repeat(40),
      includedTrackedChanges: true,
    },
  })
  await store.guardarInfo(managed)
  await expect(store.listar()).resolves.toEqual([managed])
  await store.close()

  const unopened = new ChatStore(await mkdtemp(join(tmpdir(), 'estacion-close-unopened-')))
  await expect(unopened.close()).resolves.toBeUndefined()
})

test('anexa sesion-agente y el binding nativo atómicamente antes de un reinicio', async () => {
  const { dir, store } = await tienda()
  const initial = info({ sessionId: null, estado: 'working' })
  await store.guardarInfo(initial)
  await store.anexarSesionAgente(
    { ...initial, sessionId: 'provider-session-recovered' },
    { t: 'sesion-agente', sessionId: 'provider-session-recovered' },
  )
  // Este es el punto de crash: no se ejecuta ningún guardarInfo posterior.
  await store.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.listar()).resolves.toEqual([
    expect.objectContaining({ id: initial.id, sessionId: 'provider-session-recovered' }),
  ])
  await expect(reopened.leer(initial.id)).resolves.toEqual([
    { t: 'sesion-agente', sessionId: 'provider-session-recovered' },
  ])
  await reopened.close()
})

test('hidrata identidades runtime/provider/model/nativa sin placeholders vacíos', async () => {
  const { dir, store } = await tienda()
  const metadata = info({ sessionId: 'native-claude-session', ultimaActividad: 9 })
  await store.guardarInfo(metadata)
  await expect(store.leerAgentThread(metadata.id)).resolves.toEqual({
    id: metadata.id,
    selection: { runtimeId: 'claude-agent-sdk', providerId: 'anthropic', modelId: null },
    nativeThreadId: 'native-claude-session',
    status: 'active',
    createdAt: 1,
    updatedAt: 9,
  })
  await store.close()

  const db = new DatabaseSync(join(dir, 'chats.sqlite3'), { readOnly: true })
  expect(
    db
      .prepare('SELECT runtime_id, provider_id, model_id, native_session_id FROM runtime_bindings WHERE chat_id = ?')
      .get(metadata.id),
  ).toEqual({
    runtime_id: 'claude-agent-sdk',
    provider_id: 'anthropic',
    model_id: null,
    native_session_id: 'native-claude-session',
  })
  db.close()
})

test('runtime binding conserva modelId null y hace round-trip sin inventar un identificador', async () => {
  const { store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)
  await store.guardarAgentThread(metadata.id, {
    id: metadata.id,
    selection: { runtimeId: metadata.runtimeId, providerId: 'anthropic', modelId: null },
    nativeThreadId: null,
    status: 'active',
    createdAt: metadata.createdAt,
    updatedAt: metadata.ultimaActividad,
  })

  await expect(store.leerAgentThread(metadata.id)).resolves.toMatchObject({
    selection: { runtimeId: metadata.runtimeId, providerId: 'anthropic', modelId: null },
  })
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT model_id FROM runtime_bindings WHERE chat_id = ?').get(metadata.id)).toEqual({
    model_id: null,
  })
  db.close()
  await store.close()
})

test('bindNativeThread sincroniza tres proyecciones y guardarAgentThread preserva identidad e invariantes', async () => {
  const { store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)

  await expect(
    store.bindNativeThread(metadata.id, metadata.id, 'native-codex-thread', 'gpt-5.1-codex', 5),
  ).resolves.toMatchObject({
    id: metadata.id,
    selection: { modelId: 'gpt-5.1-codex' },
    nativeThreadId: 'native-codex-thread',
    updatedAt: 5,
  })
  await expect(
    store.bindNativeThread(metadata.id, metadata.id, 'native-codex-thread', 'gpt-5.1-codex', 6),
  ).resolves.toMatchObject({
    nativeThreadId: 'native-codex-thread',
    selection: { modelId: 'gpt-5.1-codex' },
    updatedAt: 6,
  })
  await expect(store.bindNativeThread(metadata.id, metadata.id, 'native-distinto', 'gpt-5.1-codex', 7)).rejects.toThrow(
    /divergentes/,
  )
  await expect(
    store.bindNativeThread(metadata.id, metadata.id, 'native-codex-thread', 'modelo-distinto', 7),
  ).rejects.toThrow(/modelId/)
  await store.guardarInfo({ ...metadata, sessionId: null, ultimaActividad: 2 })
  await expect(store.guardarInfo({ ...metadata, runtimeId: 'codex-app-server' })).rejects.toThrow(
    /runtime durable.+inmutable/,
  )

  const inspect = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(
    inspect
      .prepare(
        `SELECT c.session_id, r.native_session_id, t.native_thread_id,
                r.model_id AS binding_model_id, t.model_id AS thread_model_id
         FROM chats c
         JOIN runtime_bindings r ON r.chat_id = c.id
         JOIN agent_threads t ON t.chat_id = c.id
         WHERE c.id = ?`,
      )
      .get(metadata.id),
  ).toEqual({
    session_id: 'native-codex-thread',
    native_session_id: 'native-codex-thread',
    native_thread_id: 'native-codex-thread',
    binding_model_id: 'gpt-5.1-codex',
    thread_model_id: 'gpt-5.1-codex',
  })
  inspect.close()

  const current = (await store.leerAgentThread(metadata.id))!
  await expect(
    store.guardarAgentThread(metadata.id, {
      ...current,
      selection: { ...current.selection, modelId: 'modelo-mutable' },
      updatedAt: 7,
    }),
  ).rejects.toThrow(/modelId.+inmutable/)
  await expect(store.guardarAgentThread(metadata.id, { ...current, createdAt: 2, updatedAt: 7 })).rejects.toThrow(
    /createdAt/,
  )
  await expect(store.guardarAgentThread(metadata.id, { ...current, updatedAt: 4 })).rejects.toThrow(/updatedAt/)
  await store.guardarAgentThread(metadata.id, { ...current, status: 'archived', updatedAt: 7 })
  await store.guardarAgentThread(metadata.id, { ...current, status: 'active', updatedAt: 8 })
  await store.guardarAgentThread(metadata.id, { ...current, status: 'deleted', updatedAt: 9 })
  await expect(store.guardarAgentThread(metadata.id, { ...current, status: 'active', updatedAt: 10 })).rejects.toThrow(
    /deleted/,
  )
  await store.close()
})

test('migra v4 idempotentemente, normaliza selección vacía y conserva el binding nativo tras crash', async () => {
  const { dir, store } = await tienda()
  const metadata = info({ runtimeId: 'codex-app-server', sessionId: 'native-before-crash' })
  await store.guardarInfo(metadata)
  await store.close()

  const db = new DatabaseSync(join(dir, 'chats.sqlite3'))
  db.exec('PRAGMA ignore_check_constraints = ON')
  db.prepare(
    "UPDATE runtime_bindings SET provider_id = '', model_id = '', native_session_id = NULL WHERE chat_id = ?",
  ).run(metadata.id)
  db.prepare('DELETE FROM agent_threads WHERE chat_id = ?').run(metadata.id)
  db.exec('PRAGMA user_version = 4')
  db.close()

  const migrated = new ChatStore(dir)
  await expect(migrated.leerAgentThread(metadata.id)).resolves.toMatchObject({
    selection: { runtimeId: 'codex-app-server', providerId: 'openai', modelId: null },
    nativeThreadId: 'native-before-crash',
  })
  await migrated.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.leerAgentThread(metadata.id)).resolves.toMatchObject({
    selection: { runtimeId: 'codex-app-server', providerId: 'openai', modelId: null },
    nativeThreadId: 'native-before-crash',
  })
  await reopened.close()
})

test('migra v5 nullable sin conservar el sentinel unknown en bindings ni threads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-sqlite-v5-model-'))
  const metadata = info()
  const legacy = new DatabaseSync(join(dir, 'chats.sqlite3'), { enableForeignKeyConstraints: true })
  legacy.exec(`
    CREATE TABLE chats (
      id TEXT PRIMARY KEY, cwd TEXT NOT NULL, titulo TEXT NOT NULL, name TEXT,
      ultimo_mensaje TEXT NOT NULL, estado TEXT NOT NULL, created_at INTEGER NOT NULL,
      ultima_actividad INTEGER NOT NULL, session_id TEXT, visible INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    CREATE TABLE runtime_bindings (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      runtime_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      native_session_id TEXT
    ) STRICT;
    CREATE TABLE agent_threads (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL UNIQUE,
      runtime_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      native_thread_id TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE agent_turns (
      turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES agent_threads(thread_id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      UNIQUE(turn_id, thread_id)
    ) STRICT;
  `)
  legacy
    .prepare('INSERT INTO chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      metadata.id,
      metadata.cwd,
      metadata.titulo,
      metadata.name,
      metadata.ultimoMensaje,
      metadata.estado,
      metadata.createdAt,
      metadata.ultimaActividad,
      metadata.sessionId,
      1,
    )
  legacy
    .prepare('INSERT INTO runtime_bindings VALUES (?, ?, ?, ?, ?, ?)')
    .run(metadata.id, metadata.runtimeId, metadata.profile, 'anthropic', 'unknown', null)
  legacy
    .prepare('INSERT INTO agent_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      metadata.id,
      metadata.id,
      metadata.runtimeId,
      'anthropic',
      'unknown',
      null,
      'active',
      metadata.createdAt,
      metadata.ultimaActividad,
    )
  legacy
    .prepare('INSERT INTO agent_turns VALUES (?, ?, ?, ?, ?)')
    .run('turn-v5-preserved', metadata.id, 'completed', metadata.createdAt, metadata.ultimaActividad)
  legacy.exec('PRAGMA user_version = 5;')
  legacy.close()

  const migrated = new ChatStore(dir)
  await expect(migrated.leerAgentThread(metadata.id)).resolves.toMatchObject({
    selection: { runtimeId: 'claude-agent-sdk', providerId: 'anthropic', modelId: null },
  })
  await migrated.close()

  const db = new DatabaseSync(join(dir, 'chats.sqlite3'), { readOnly: true })
  expect(db.prepare('SELECT model_id FROM runtime_bindings WHERE chat_id = ?').get(metadata.id)).toEqual({
    model_id: null,
  })
  expect(db.prepare('SELECT model_id FROM agent_threads WHERE chat_id = ?').get(metadata.id)).toEqual({
    model_id: null,
  })
  expect(db.prepare('SELECT turn_id FROM agent_turns').get()).toEqual({ turn_id: 'turn-v5-preserved' })
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 7 })
  db.close()
})

test('migra dos chats legacy con la misma sesión nativa sin perder ninguno', async () => {
  const { dir, store } = await tienda()
  const firstId = '0000000000000001'
  const secondId = '0000000000000002'
  await store.guardarInfo(info({ id: secondId, createdAt: 7, ultimaActividad: 9 }))
  await store.guardarInfo(info({ id: firstId, createdAt: 7, ultimaActividad: 8 }))
  await store.close()

  const legacy = new DatabaseSync(join(dir, 'chats.sqlite3'))
  legacy.prepare('UPDATE chats SET session_id = ? WHERE id IN (?, ?)').run('native-shared', firstId, secondId)
  legacy
    .prepare('UPDATE runtime_bindings SET native_session_id = ? WHERE chat_id IN (?, ?)')
    .run('native-shared', firstId, secondId)
  legacy.prepare('DELETE FROM agent_threads WHERE chat_id IN (?, ?)').run(firstId, secondId)
  legacy.exec('PRAGMA user_version = 4')
  legacy.close()

  const migrated = new ChatStore(dir)
  await expect(migrated.leerAgentThread(firstId)).resolves.toMatchObject({
    id: firstId,
    nativeThreadId: 'native-shared',
  })
  await expect(migrated.leerAgentThread(secondId)).resolves.toMatchObject({
    id: secondId,
    nativeThreadId: null,
  })
  await migrated.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.leerAgentThread(firstId)).resolves.toMatchObject({ nativeThreadId: 'native-shared' })
  await expect(reopened.leerAgentThread(secondId)).resolves.toMatchObject({ nativeThreadId: null })
  await expect(reopened.listar()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: firstId, sessionId: 'native-shared' }),
      expect.objectContaining({ id: secondId, sessionId: null }),
    ]),
  )
  const inspector = new DatabaseSync(reopened.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('SELECT COUNT(*) AS count FROM agent_threads').get()).toEqual({ count: 2 })
  expect(inspector.prepare('SELECT chat_id, native_session_id FROM runtime_bindings ORDER BY chat_id').all()).toEqual([
    { chat_id: firstId, native_session_id: 'native-shared' },
    { chat_id: secondId, native_session_id: null },
  ])
  expect(inspector.prepare("SELECT value FROM meta WHERE key = 'agent-domain-v5-native-collisions'").get()).toEqual({
    value: '1',
  })
  inspector.close()
  await reopened.close()
})

test('impide regresiones y reescrituras de identidad en AgentTurn y AgentItem', async () => {
  const { store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)

  const pendingTurn = {
    id: 'turn-invariants',
    threadId: metadata.id,
    status: 'pending' as const,
    createdAt: 10,
    completedAt: null,
  }
  await store.guardarAgentTurn(pendingTurn)
  await store.guardarAgentTurn(pendingTurn)
  await expect(
    store.guardarAgentTurn({
      ...pendingTurn,
      id: 'turn-invariants-second-live',
      status: 'running',
    }),
  ).rejects.toThrow(/turn vivo/)
  await store.guardarAgentTurn({ ...pendingTurn, status: 'running' })
  await store.guardarAgentTurn({ ...pendingTurn, status: 'waiting-approval' })
  await store.guardarAgentTurn({ ...pendingTurn, status: 'running' })
  await expect(store.guardarAgentTurn(pendingTurn)).rejects.toThrow(/regresar a pending/)

  const streamingItem = {
    id: 'item-invariants',
    threadId: metadata.id,
    turnId: pendingTurn.id,
    kind: 'tool-call' as const,
    status: 'streaming' as const,
    createdAt: 11,
    completedAt: null,
    payload: { command: 'npm test' },
  }
  await store.guardarAgentItem(streamingItem)
  await store.guardarAgentItem({ ...streamingItem, status: 'waiting-approval' })
  await store.guardarAgentItem(streamingItem)
  const completedItem = {
    ...streamingItem,
    status: 'completed' as const,
    completedAt: 19,
    payload: { command: 'npm test', exitCode: 0 },
  }
  await store.guardarAgentItem(completedItem)
  await store.guardarAgentItem(completedItem)
  await expect(store.guardarAgentItem(streamingItem)).rejects.toThrow(/estado terminal/)
  await expect(store.guardarAgentItem({ ...completedItem, status: 'failed' })).rejects.toThrow(/estado terminal/)
  await expect(store.guardarAgentItem({ ...completedItem, completedAt: 22 })).rejects.toThrow(/completedAt/)
  await expect(store.guardarAgentItem({ ...completedItem, createdAt: 12 })).rejects.toThrow(/createdAt/)
  await expect(
    store.guardarAgentItem({ ...completedItem, payload: { command: 'npm test', exitCode: 1 } }),
  ).rejects.toThrow(/terminal no puede reescribir payload/)
  const completedTurn = { ...pendingTurn, status: 'completed' as const, completedAt: 20 }
  await store.guardarAgentTurn(completedTurn)
  await store.guardarAgentTurn(completedTurn)
  await expect(store.guardarAgentTurn({ ...pendingTurn, status: 'running', completedAt: null })).rejects.toThrow(
    /estado terminal/,
  )
  await expect(store.guardarAgentTurn({ ...completedTurn, status: 'failed' })).rejects.toThrow(/estado terminal/)
  await expect(store.guardarAgentTurn({ ...completedTurn, completedAt: 21 })).rejects.toThrow(/completedAt/)
  await expect(store.guardarAgentTurn({ ...completedTurn, createdAt: 11 })).rejects.toThrow(/createdAt/)
  await expect(store.leerAgentTurn(pendingTurn.id)).resolves.toEqual(completedTurn)
  await expect(store.leerAgentItem(streamingItem.id)).resolves.toEqual(completedItem)
  await store.close()
})

test('valida propietarios de AgentEvent y cierra cada turno con un solo terminal', async () => {
  const { store } = await tienda()
  const first = info({ id: '0000000000000001' })
  const second = info({ id: '0000000000000002' })
  await store.guardarInfo(first)
  await store.guardarInfo(second)
  await store.guardarAgentTurn({
    id: 'turn-first',
    threadId: first.id,
    status: 'running',
    createdAt: 2,
    completedAt: null,
  })
  await store.guardarAgentTurn({
    id: 'turn-second',
    threadId: second.id,
    status: 'running',
    createdAt: 2,
    completedAt: null,
  })
  await store.guardarAgentItem({
    id: 'item-second',
    threadId: second.id,
    turnId: 'turn-second',
    kind: 'agent-message',
    status: 'streaming',
    createdAt: 2,
    completedAt: null,
    payload: {},
  })

  const base = {
    schemaVersion: 1 as const,
    threadId: first.id,
    turnId: 'turn-first',
    seq: 1,
    timestamp: 2,
    type: 'turn.started' as const,
    durability: 'durable' as const,
    payload: {},
  }
  await expect(store.anexarAgentEvent({ ...base, turnId: 'missing-turn' })).rejects.toThrow(/inexistente/)
  await expect(store.anexarAgentEvent({ ...base, turnId: 'turn-second' })).rejects.toThrow(/no pertenece/)
  await expect(store.anexarAgentEvent({ ...base, itemId: 'missing-item', type: 'item.completed' })).rejects.toThrow(
    /AgentItem inexistente/,
  )
  await expect(store.anexarAgentEvent({ ...base, itemId: 'item-second', type: 'item.completed' })).rejects.toThrow(
    /no pertenece al thread y turno/,
  )

  await expect(store.anexarAgentEvent(base)).resolves.toBe(1)
  const terminal = { ...base, seq: 2, timestamp: 3, type: 'turn.completed' as const }
  await expect(store.anexarAgentEvent(terminal)).resolves.toBe(2)
  await expect(store.anexarAgentEvent(terminal)).resolves.toBe(2)
  await expect(store.anexarAgentEvent({ ...terminal, seq: 3, type: 'turn.failed' })).rejects.toThrow(/ya terminó/)
  await expect(store.anexarAgentEvent({ ...base, seq: 3, timestamp: 4 })).rejects.toThrow(/ya terminó/)

  await store.guardarAgentTurn({
    id: 'turn-first',
    threadId: first.id,
    status: 'completed',
    createdAt: 2,
    completedAt: 3,
  })
  await store.guardarAgentTurn({
    id: 'turn-first-next',
    threadId: first.id,
    status: 'running',
    createdAt: 4,
    completedAt: null,
  })
  const nextTurn = { ...base, turnId: 'turn-first-next', seq: 3, timestamp: 4 }
  await expect(store.anexarAgentEvent(nextTurn)).resolves.toBe(3)
  await expect(store.leerAgentEvents(first.id)).resolves.toEqual([base, terminal, nextTurn])
  await store.close()
})

test('persiste Thread→Turn→Item→Event y reintenta seq de crash solo si es idéntica', async () => {
  const { dir, store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)
  await store.guardarAgentThread(metadata.id, {
    id: metadata.id,
    selection: { runtimeId: metadata.runtimeId, providerId: 'anthropic', modelId: null },
    nativeThreadId: 'native-thread',
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
  })
  await store.guardarAgentTurn({
    id: 'turn-domain-1',
    threadId: metadata.id,
    status: 'running',
    createdAt: 2,
    completedAt: null,
  })
  await store.guardarAgentItem({
    id: 'item-domain-1',
    threadId: metadata.id,
    turnId: 'turn-domain-1',
    kind: 'agent-message',
    status: 'streaming',
    createdAt: 2,
    completedAt: null,
    payload: { text: '' },
  })
  await expect(
    store.guardarAgentThread(metadata.id, {
      id: 'thread-distinto',
      selection: { runtimeId: metadata.runtimeId, providerId: 'anthropic', modelId: null },
      nativeThreadId: 'native-thread',
      status: 'active',
      createdAt: 1,
      updatedAt: 2,
    }),
  ).rejects.toThrow(/ya pertenece/)
  await expect(
    store.guardarAgentTurn({
      id: 'turn-domain-1',
      threadId: 'thread-distinto',
      status: 'running',
      createdAt: 2,
      completedAt: null,
    }),
  ).rejects.toThrow(/otro thread/)
  await expect(
    store.guardarAgentItem({
      id: 'item-domain-1',
      threadId: metadata.id,
      turnId: 'turn-domain-1',
      kind: 'reasoning',
      status: 'streaming',
      createdAt: 2,
      completedAt: null,
      payload: {},
    }),
  ).rejects.toThrow(/identidad/)
  const started = {
    schemaVersion: 1 as const,
    threadId: metadata.id,
    turnId: 'turn-domain-1',
    seq: 1,
    timestamp: 2,
    type: 'turn.started' as const,
    durability: 'durable' as const,
    payload: {},
  }
  const ephemeralDelta = {
    schemaVersion: 1 as const,
    threadId: metadata.id,
    turnId: 'turn-domain-1',
    itemId: 'item-domain-1',
    seq: 2,
    timestamp: 3,
    type: 'item.delta' as const,
    durability: 'ephemeral' as const,
    payload: { delta: 'hola' },
  }
  const completed = {
    ...ephemeralDelta,
    type: 'item.completed' as const,
    durability: 'durable' as const,
    payload: { status: 'failed', payload: { error: 'provider-failed', retryable: false } },
  }
  await expect(store.anexarAgentEvent(started)).resolves.toBe(1)
  await expect(store.anexarAgentEvent(ephemeralDelta)).rejects.toThrow(/stream vivo/)
  await expect(store.anexarAgentEvent(completed)).resolves.toBe(2)
  await store.close()

  // Fixture v6: el evento ya estaba confirmado, pero el materializado quedó
  // vivo por el antiguo corte no atómico.
  const v6 = new DatabaseSync(join(dir, 'chats.sqlite3'))
  v6.exec('DROP TABLE agent_mutations; PRAGMA user_version = 6')
  v6.close()

  const recovered = new ChatStore(dir)
  await expect(recovered.anexarAgentEvent(completed)).resolves.toBe(2)
  await expect(recovered.anexarAgentEvent({ ...completed, payload: { text: 'distinto' } })).rejects.toThrow(
    /divergente/,
  )
  await expect(recovered.anexarAgentEvent({ ...completed, seq: 4 })).rejects.toThrow(/terminal|ya terminó/)
  await expect(recovered.leerAgentEvents(metadata.id)).resolves.toEqual([
    started,
    completed,
    expect.objectContaining({
      threadId: metadata.id,
      turnId: 'turn-domain-1',
      seq: 3,
      type: 'turn.interrupted',
      durability: 'durable',
      payload: { reason: 'daemon-restart', interruptedItems: 0 },
    }),
  ])
  await expect(recovered.leerAgentTurn('turn-domain-1')).resolves.toMatchObject({
    id: 'turn-domain-1',
    threadId: metadata.id,
    status: 'interrupted',
    completedAt: expect.any(Number),
  })
  await expect(recovered.leerAgentItem('item-domain-1')).resolves.toMatchObject({
    id: 'item-domain-1',
    turnId: 'turn-domain-1',
    kind: 'agent-message',
    status: 'failed',
    completedAt: completed.timestamp,
    payload: { error: 'provider-failed', retryable: false },
  })
  await expect(recovered.leerAgentThread(metadata.id)).resolves.toMatchObject({
    selection: { providerId: 'anthropic', modelId: null },
    nativeThreadId: 'native-thread',
  })
  const bindings = new DatabaseSync(recovered.rutaBaseDatos(), { readOnly: true })
  expect(
    bindings
      .prepare('SELECT provider_id, model_id, native_session_id FROM runtime_bindings WHERE chat_id = ?')
      .get(metadata.id),
  ).toEqual({ provider_id: 'anthropic', model_id: null, native_session_id: 'native-thread' })
  bindings.close()
  await recovered.close()
})

test('applyAgentMutation asigna reloj/seq, materializa y proyecta legacy en un solo commit idempotente', async () => {
  const { store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)

  const start = {
    mutationId: 'mutation-turn-start',
    threadId: metadata.id,
    turnId: 'turn-atomic',
    type: 'turn.started' as const,
    payload: { z: 1, nested: { b: 2, a: 1 } },
  }
  const started = await store.applyAgentMutation(start)
  expect(started).toMatchObject({
    replayed: false,
    legacyEventSeq: null,
    event: { seq: 1, type: 'turn.started', durability: 'durable' },
  })
  expect(started.event.timestamp).toEqual(expect.any(Number))

  await expect(
    store.applyAgentMutation({
      ...start,
      payload: { nested: { a: 1, b: 2 }, z: 1 },
    }),
  ).resolves.toEqual({ ...started, replayed: true })
  await expect(store.applyAgentMutation({ ...start, payload: { z: 2 } })).rejects.toThrow(/divergente/)

  const itemStarted = await store.applyAgentMutation({
    mutationId: 'mutation-item-start',
    threadId: metadata.id,
    turnId: 'turn-atomic',
    type: 'item.started',
    payload: { phase: 'started' },
    item: {
      id: 'item-atomic',
      kind: 'agent-message',
      status: 'streaming',
      payload: { text: '' },
    },
  })
  expect(itemStarted.event.seq).toBe(2)

  const itemCompletedMutation = {
    mutationId: 'mutation-item-complete',
    threadId: metadata.id,
    turnId: 'turn-atomic',
    type: 'item.completed' as const,
    payload: { status: 'completed', payload: { text: 'hola' } },
    item: {
      id: 'item-atomic',
      kind: 'agent-message' as const,
      status: 'completed' as const,
      payload: { text: 'hola' },
    },
    legacyEvent: { t: 'texto-final' as const, texto: 'hola' },
  }
  const itemCompleted = await store.applyAgentMutation(itemCompletedMutation)
  expect(itemCompleted).toMatchObject({
    replayed: false,
    legacyEventSeq: 1,
    event: { seq: 3, type: 'item.completed', timestamp: expect.any(Number) },
  })
  await expect(store.applyAgentMutation(itemCompletedMutation)).resolves.toEqual({
    ...itemCompleted,
    replayed: true,
  })
  await expect(store.leer(metadata.id)).resolves.toEqual([{ t: 'texto-final', texto: 'hola' }])
  await expect(store.leerAgentItem('item-atomic')).resolves.toEqual({
    id: 'item-atomic',
    threadId: metadata.id,
    turnId: 'turn-atomic',
    kind: 'agent-message',
    status: 'completed',
    createdAt: itemStarted.event.timestamp,
    completedAt: itemCompleted.event.timestamp,
    payload: { text: 'hola' },
  })

  await expect(
    store.applyAgentMutation({
      ...itemCompletedMutation,
      mutationId: 'mutation-item-complete-again',
      payload: { status: 'completed', payload: { text: 'reescrito' } },
      item: { ...itemCompletedMutation.item, payload: { text: 'reescrito' } },
      legacyEvent: undefined,
    }),
  ).rejects.toThrow(/terminal no puede mutarse/)

  const turnCompleted = await store.applyAgentMutation({
    mutationId: 'mutation-turn-complete',
    threadId: metadata.id,
    turnId: 'turn-atomic',
    type: 'turn.completed',
    payload: { outcome: 'ok' },
  })
  expect(turnCompleted.event.seq).toBe(4)
  await expect(store.leerAgentTurn('turn-atomic')).resolves.toEqual({
    id: 'turn-atomic',
    threadId: metadata.id,
    status: 'completed',
    createdAt: started.event.timestamp,
    completedAt: turnCompleted.event.timestamp,
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'mutation-post-terminal',
      threadId: metadata.id,
      turnId: 'turn-atomic',
      type: 'usage.updated',
      payload: { total: 1 },
    }),
  ).rejects.toThrow(/ya terminó/)

  const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('SELECT COUNT(*) AS total FROM agent_events').get()).toEqual({ total: 4 })
  expect(inspector.prepare('SELECT COUNT(*) AS total FROM agent_mutations').get()).toEqual({ total: 4 })
  expect(inspector.prepare('SELECT COUNT(*) AS total FROM chat_events').get()).toEqual({ total: 1 })
  inspector.close()
  await store.close()
})

test('applyAgentMutation materializa item.completed directo sin inventar item.started', async () => {
  const { store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)
  const started = await store.applyAgentMutation({
    mutationId: 'direct-turn-start',
    threadId: metadata.id,
    turnId: 'turn-direct-item',
    type: 'turn.started',
    payload: {},
  })
  const completed = await store.applyAgentMutation({
    mutationId: 'direct-item-complete',
    threadId: metadata.id,
    turnId: 'turn-direct-item',
    type: 'item.completed',
    payload: { status: 'completed', payload: { text: 'snapshot terminal' } },
    item: {
      id: 'item-direct-complete',
      kind: 'agent-message',
      status: 'completed',
      payload: { text: 'snapshot terminal' },
    },
    legacyEvent: { t: 'texto-final', texto: 'snapshot terminal' },
  })

  expect(completed.event).toMatchObject({ seq: 2, type: 'item.completed', itemId: 'item-direct-complete' })
  expect(await store.leerAgentItem('item-direct-complete')).toEqual({
    id: 'item-direct-complete',
    threadId: metadata.id,
    turnId: 'turn-direct-item',
    kind: 'agent-message',
    status: 'completed',
    createdAt: completed.event.timestamp,
    completedAt: completed.event.timestamp,
    payload: { text: 'snapshot terminal' },
  })
  expect(await store.leerAgentEvents(metadata.id)).toEqual([started.event, completed.event])
  await expect(
    store.applyAgentMutation({
      mutationId: 'direct-turn-complete',
      threadId: metadata.id,
      turnId: 'turn-direct-item',
      type: 'turn.completed',
      payload: {},
    }),
  ).resolves.toMatchObject({ event: { type: 'turn.completed' } })
  await store.close()
})

test('applyAgentMutation impide dos turns vivos y exige request antes de resolver approval', async () => {
  const { store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)
  await store.applyAgentMutation({
    mutationId: 'turn-one-start',
    threadId: metadata.id,
    turnId: 'turn-one',
    type: 'turn.started',
    payload: {},
  })

  await expect(
    store.applyAgentMutation({
      mutationId: 'turn-two-too-soon',
      threadId: metadata.id,
      turnId: 'turn-two',
      type: 'turn.started',
      payload: {},
    }),
  ).rejects.toThrow(/turn vivo/)
  await expect(store.leerAgentTurn('turn-two')).resolves.toBeNull()

  const resolvedBeforeRequest = {
    mutationId: 'approval-before-request',
    threadId: metadata.id,
    turnId: 'turn-one',
    type: 'approval.resolved' as const,
    payload: { decision: 'denied' },
    item: {
      id: 'approval-atomic',
      kind: 'approval' as const,
      status: 'denied' as const,
      payload: { decision: 'denied' },
    },
  }
  await expect(store.applyAgentMutation(resolvedBeforeRequest)).rejects.toThrow(/requiere approval\.requested previo/)

  const requested = await store.applyAgentMutation({
    mutationId: 'approval-request',
    threadId: metadata.id,
    turnId: 'turn-one',
    type: 'approval.requested',
    payload: { command: 'npm test' },
    item: {
      id: 'approval-atomic',
      kind: 'approval',
      status: 'waiting-approval',
      payload: { command: 'npm test' },
    },
  })
  expect(requested.event.seq).toBe(2)
  await expect(store.leerAgentTurn('turn-one')).resolves.toMatchObject({ status: 'waiting-approval' })

  const resolved = await store.applyAgentMutation({
    ...resolvedBeforeRequest,
    mutationId: 'approval-resolve',
  })
  expect(resolved.event.seq).toBe(3)
  await expect(store.leerAgentTurn('turn-one')).resolves.toMatchObject({ status: 'running' })
  await expect(store.leerAgentItem('approval-atomic')).resolves.toMatchObject({
    status: 'denied',
    completedAt: resolved.event.timestamp,
  })
  await store.applyAgentMutation({
    mutationId: 'turn-one-complete',
    threadId: metadata.id,
    turnId: 'turn-one',
    type: 'turn.completed',
    payload: {},
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'turn-one-terminal-again',
      threadId: metadata.id,
      turnId: 'turn-one',
      type: 'turn.failed',
      payload: {},
    }),
  ).rejects.toThrow(/ya terminó/)

  await expect(
    store.applyAgentMutation({
      mutationId: 'turn-two-start',
      threadId: metadata.id,
      turnId: 'turn-two',
      type: 'turn.started',
      payload: {},
    }),
  ).resolves.toMatchObject({ event: { seq: 5, type: 'turn.started' } })
  await expect(store.leerAgentEvents(metadata.id)).resolves.toHaveLength(5)
  await store.close()
})

test('applyAgentMutation confirma dos approvals, proyección y auditoría sin persistir respuestas secretas', async () => {
  const { store } = await tienda()
  const metadata = info()
  const firstId = 'a'.repeat(32)
  const secondId = 'b'.repeat(32)
  await store.guardarInfo(metadata)
  await store.applyAgentMutation({
    mutationId: 'parallel-turn-start',
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'turn.started',
    payload: {},
  })

  const firstRequestPayload = {
    approvalId: firstId,
    providerRequestId: 'provider-request-a',
    nativeTurnId: 'native-turn-a',
    nativeItemId: 'native-item-a',
    contexto: unknownApprovalContext('Bash'),
  }
  const secondRequestPayload = {
    approvalId: secondId,
    providerRequestId: 'provider-request-b',
    nativeTurnId: 'native-turn-a',
    nativeItemId: 'native-item-b',
    contexto: unknownApprovalContext('Read'),
  }
  for (const [mutationId, approvalId, payload] of [
    ['parallel-request-a', firstId, firstRequestPayload],
    ['parallel-request-b', secondId, secondRequestPayload],
  ] as const) {
    await store.applyAgentMutation({
      mutationId,
      threadId: metadata.id,
      turnId: 'parallel-turn',
      type: 'approval.requested',
      payload,
      item: { id: approvalId, kind: 'approval', status: 'waiting-approval', payload },
      legacyEvent: approvalRequest(approvalId),
      approval: { kind: 'request', approvalId },
    })
  }
  await expect(store.leerAgentTurn('parallel-turn')).resolves.toMatchObject({ status: 'waiting-approval' })

  // Actividad independiente sigue avanzando mientras quedan approvals vivas.
  await store.applyAgentMutation({
    mutationId: 'parallel-item-start',
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'item.started',
    payload: { providerItemId: 'output-1' },
    item: { id: 'parallel-output', kind: 'agent-message', status: 'streaming', payload: { text: '' } },
  })
  await store.applyAgentMutation({
    mutationId: 'parallel-usage',
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'usage.updated',
    payload: { total: 3 },
  })
  await store.applyAgentMutation({
    mutationId: 'parallel-item-complete',
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'item.completed',
    payload: { status: 'completed', payload: { text: 'continuó' } },
    item: { id: 'parallel-output', kind: 'agent-message', status: 'completed', payload: { text: 'continuó' } },
  })

  const approvedPayload = {
    approvalId: firstId,
    decision: 'approved',
    providerRequestId: 'provider-request-a',
    nativeTurnId: 'native-turn-a',
    nativeItemId: 'native-item-a',
  } as const
  await expect(
    store.applyAgentMutation({
      mutationId: 'parallel-unsafe-secret',
      threadId: metadata.id,
      turnId: 'parallel-turn',
      type: 'approval.resolved',
      payload: { ...approvedPayload, respuesta: 'respuesta-super-secreta' },
      item: {
        id: firstId,
        kind: 'approval',
        status: 'completed',
        payload: { ...approvedPayload, respuesta: 'respuesta-super-secreta' },
      },
      legacyEvent: resolvedApproval(firstId, 'aprobada'),
      approval: { kind: 'resolve', approvalId: firstId, decision: 'approved' },
    }),
  ).rejects.toThrow(/campo no durable o sensible/)

  const resolveFirst = {
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'approval.resolved' as const,
    payload: approvedPayload,
    item: { id: firstId, kind: 'approval' as const, status: 'completed' as const, payload: approvedPayload },
    legacyEvent: resolvedApproval(firstId, 'aprobada'),
    approval: { kind: 'resolve' as const, approvalId: firstId, decision: 'approved' as const },
  }
  const failpoint = new DatabaseSync(store.rutaBaseDatos())
  failpoint.exec(`
    CREATE TRIGGER fail_approval_resolution_projection
    BEFORE INSERT ON chat_events
    BEGIN SELECT RAISE(ABORT, 'resolve-failpoint'); END;
  `)
  failpoint.close()
  await expect(
    store.applyAgentMutation({ ...resolveFirst, mutationId: 'parallel-resolve-a-failpoint' }),
  ).rejects.toThrow(/resolve-failpoint/)
  const clearFailpoint = new DatabaseSync(store.rutaBaseDatos())
  clearFailpoint.exec('DROP TRIGGER fail_approval_resolution_projection')
  clearFailpoint.close()
  await expect(store.leerAgentItem(firstId)).resolves.toMatchObject({ status: 'waiting-approval' })
  const afterRollback = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(afterRollback.prepare('SELECT decision FROM approvals WHERE id = ?').get(firstId)).toEqual({ decision: null })
  expect(afterRollback.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-decided'").get()).toEqual({
    total: 0,
  })
  afterRollback.close()

  await store.applyAgentMutation({ ...resolveFirst, mutationId: 'parallel-resolve-a' })
  await expect(store.leerAgentTurn('parallel-turn')).resolves.toMatchObject({ status: 'waiting-approval' })

  const cancelledPayload = {
    approvalId: firstId,
    decision: 'cancelled',
    providerRequestId: 'provider-request-a',
    nativeTurnId: 'native-turn-a',
    nativeItemId: 'native-item-a',
  } as const
  const cancelled = await store.applyAgentMutation({
    mutationId: 'parallel-cancel-a-before-effect',
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'approval.resolved',
    payload: cancelledPayload,
    item: { id: firstId, kind: 'approval', status: 'interrupted', payload: cancelledPayload },
    legacyEvent: resolvedApproval(firstId, 'cancelada'),
    approval: { kind: 'cancel', approvalId: firstId, reason: 'razon-libre-secreta' },
  })
  await expect(
    store.applyAgentMutation({
      mutationId: 'parallel-cancel-a-before-effect',
      threadId: metadata.id,
      turnId: 'parallel-turn',
      type: 'approval.resolved',
      payload: cancelledPayload,
      item: { id: firstId, kind: 'approval', status: 'interrupted', payload: cancelledPayload },
      legacyEvent: resolvedApproval(firstId, 'cancelada'),
      approval: { kind: 'cancel', approvalId: firstId, reason: 'razon-libre-secreta' },
    }),
  ).resolves.toEqual({ ...cancelled, replayed: true })
  await expect(
    store.applyAgentMutation({
      mutationId: 'parallel-cancel-a-before-effect',
      threadId: metadata.id,
      turnId: 'parallel-turn',
      type: 'approval.resolved',
      payload: cancelledPayload,
      item: { id: firstId, kind: 'approval', status: 'interrupted', payload: cancelledPayload },
      legacyEvent: resolvedApproval(firstId, 'cancelada'),
      approval: { kind: 'cancel', approvalId: firstId, reason: 'otra-razón-no-persistida' },
    }),
  ).rejects.toThrow(/divergente/)
  await expect(store.leerAgentItem(firstId)).resolves.toMatchObject({
    status: 'interrupted',
    payload: cancelledPayload,
  })

  const deniedPayload = {
    approvalId: secondId,
    decision: 'denied',
    providerRequestId: 'provider-request-b',
    nativeTurnId: 'native-turn-a',
    nativeItemId: 'native-item-b',
  } as const
  await store.applyAgentMutation({
    mutationId: 'parallel-resolve-b',
    threadId: metadata.id,
    turnId: 'parallel-turn',
    type: 'approval.resolved',
    payload: deniedPayload,
    item: { id: secondId, kind: 'approval', status: 'denied', payload: deniedPayload },
    legacyEvent: resolvedApproval(secondId, 'denegada'),
    approval: { kind: 'resolve', approvalId: secondId, decision: 'denied' },
  })
  await expect(store.leerAgentTurn('parallel-turn')).resolves.toMatchObject({ status: 'running' })

  const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('SELECT id, decision FROM approvals ORDER BY id').all()).toEqual([
    { id: firstId, decision: 'cancelled' },
    { id: secondId, decision: 'denied' },
  ])
  expect(inspector.prepare('SELECT COUNT(*) AS total FROM chat_events').get()).toEqual({ total: 5 })
  const durableText = [
    ...inspector.prepare('SELECT payload FROM approvals').all(),
    ...inspector.prepare('SELECT payload FROM audit').all(),
    ...inspector.prepare('SELECT payload FROM agent_events').all(),
    ...inspector.prepare('SELECT payload FROM agent_items').all(),
    ...inspector.prepare('SELECT payload FROM chat_events').all(),
  ]
    .map((row) => String((row as { payload: string }).payload))
    .join('\n')
  expect(durableText).not.toContain('respuesta-super-secreta')
  expect(durableText).not.toContain('razon-libre-secreta')
  inspector.close()
  await store.close()
})

test('approval request revierte agregado, auditoría y legacy si falla dentro del commit', async () => {
  const { store } = await tienda()
  const metadata = info()
  const approvalId = 'c'.repeat(32)
  await store.guardarInfo(metadata)
  await store.registrarAprobacion(approvalId, metadata.id, approvalRequest(approvalId))
  await store.applyAgentMutation({
    mutationId: 'rollback-turn-start',
    threadId: metadata.id,
    turnId: 'rollback-turn',
    type: 'turn.started',
    payload: {},
  })
  const payload = { approvalId, providerRequestId: 'duplicate-row' }
  await expect(
    store.applyAgentMutation({
      mutationId: 'rollback-request',
      threadId: metadata.id,
      turnId: 'rollback-turn',
      type: 'approval.requested',
      payload,
      item: { id: approvalId, kind: 'approval', status: 'waiting-approval', payload },
      legacyEvent: approvalRequest(approvalId),
      approval: { kind: 'request', approvalId },
    }),
  ).rejects.toThrow(/UNIQUE constraint failed/)

  await expect(store.leerAgentItem(approvalId)).resolves.toBeNull()
  await expect(store.leerAgentEvents(metadata.id)).resolves.toHaveLength(1)
  await expect(store.leer(metadata.id)).resolves.toEqual([])
  const inspector = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(inspector.prepare('SELECT COUNT(*) AS total FROM agent_mutations').get()).toEqual({ total: 1 })
  expect(inspector.prepare("SELECT COUNT(*) AS total FROM audit WHERE kind = 'approval-requested'").get()).toEqual({
    total: 1,
  })
  inspector.close()
  await store.close()
})

test('applyAgentMutation nunca persiste deltas y startup interrumpe estado vivo una sola vez', async () => {
  const { dir, store } = await tienda()
  const metadata = info()
  await store.guardarInfo(metadata)
  await expect(
    store.applyAgentMutation({
      mutationId: 'forbidden-delta',
      threadId: metadata.id,
      turnId: 'turn-recovery',
      type: 'item.delta' as never,
      payload: { delta: 'secreto-efimero' },
    }),
  ).rejects.toThrow(/deltas efímeros nunca se persisten/)
  await store.applyAgentMutation({
    mutationId: 'recovery-turn-start',
    threadId: metadata.id,
    turnId: 'turn-recovery',
    type: 'turn.started',
    payload: {},
  })
  const reservedMutationId = `startup-recovery-v1-${createHash('sha256')
    .update('turn-recovery')
    .digest('hex')
    .slice(0, 32)}`
  await expect(
    store.applyAgentMutation({
      mutationId: reservedMutationId,
      threadId: metadata.id,
      turnId: 'turn-recovery',
      type: 'usage.updated',
      payload: { forged: true },
    }),
  ).rejects.toThrow(/namespace interno/)
  await store.applyAgentMutation({
    mutationId: 'recovery-item-start',
    threadId: metadata.id,
    turnId: 'turn-recovery',
    type: 'item.started',
    payload: {},
    item: {
      id: 'item-recovery',
      kind: 'tool-call',
      status: 'streaming',
      payload: { command: 'durable-command' },
    },
  })
  await store.close()

  const recovered = new ChatStore(dir)
  await expect(recovered.leerAgentTurn('turn-recovery')).resolves.toMatchObject({
    status: 'interrupted',
    completedAt: expect.any(Number),
  })
  await expect(recovered.leerAgentItem('item-recovery')).resolves.toMatchObject({
    status: 'interrupted',
    completedAt: expect.any(Number),
    payload: { command: 'durable-command' },
  })
  const events = await recovered.leerAgentEvents(metadata.id)
  expect(events).toHaveLength(3)
  expect(events.at(-1)).toMatchObject({
    seq: 3,
    type: 'turn.interrupted',
    payload: { reason: 'daemon-restart', interruptedItems: 1 },
  })
  await recovered.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.leerAgentEvents(metadata.id)).resolves.toEqual(events)
  const bytes = await readFile(reopened.rutaBaseDatos())
  expect(bytes.includes(Buffer.from('secreto-efimero'))).toBe(false)
  await reopened.close()
})

test('pagina transcripts con cursor monotónico y límite de 200', async () => {
  const { store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  for (let n = 1; n <= 205; n++) await store.anexar(id, { t: 'texto-final', texto: `e-${n}` })
  const first = await store.leerPagina(id)
  expect(first.eventos).toHaveLength(200)
  expect(first.nextSeq).toBe(200)
  expect(first.hasMore).toBe(true)
  const second = await store.leerPagina(id, first.nextSeq)
  expect(second.eventos).toHaveLength(5)
  expect(second.secuencias).toEqual([201, 202, 203, 204, 205])
  expect(second.hasMore).toBe(false)
})

test('pagina por presupuesto de bytes y falla cerrado ante payloads SQLite sobredimensionados', async () => {
  const { store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  const largeText = 'x'.repeat(220 * 1024)
  for (let index = 0; index < 3; index++) {
    await store.anexar(id, { t: 'texto-final', texto: `${index}-${largeText}` })
  }

  const forward = await store.leerPagina(id, 0, 200)
  expect(forward.secuencias).toEqual([1, 2])
  expect(forward.hasMore).toBe(true)
  const backward = await store.leerPaginaAnterior(id, 4, 200)
  expect(backward.secuencias).toEqual([2, 3])
  expect(backward.hasOlder).toBe(true)

  const oversized = JSON.stringify({ t: 'texto-final', texto: 'z'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH + 1) })
  const db = new DatabaseSync(store.rutaBaseDatos())
  db.prepare('UPDATE chat_events SET payload = ? WHERE chat_id = ? AND seq = 2').run(oversized, id)
  db.close()
  await expect(store.leerPagina(id, 1)).rejects.toThrow(/evento excesivo/)
  await expect(store.leerPaginaAnterior(id, 3)).rejects.toThrow(/evento excesivo/)
  await store.close()
})

test('sirve primero un tail acotado y pagina hacia atrás sin releer desde cero', async () => {
  const { store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  for (let n = 1; n <= 205; n++) await store.anexar(id, { t: 'texto-final', texto: `e-${n}` })

  const tail = await store.leerTail(id)
  expect(tail.throughSeq).toBe(205)
  expect(tail.secuencias).toHaveLength(200)
  expect(tail.secuencias[0]).toBe(6)
  expect(tail.secuencias.at(-1)).toBe(205)
  expect(tail.beforeSeq).toBe(6)
  expect(tail.hasOlder).toBe(true)

  const older = await store.leerPaginaAnterior(id, tail.beforeSeq)
  expect(older.secuencias).toEqual([1, 2, 3, 4, 5])
  expect(older.eventos).toEqual(
    Array.from({ length: 5 }, (_, index) => ({ t: 'texto-final', texto: `e-${index + 1}` })),
  )
  expect(older.beforeSeq).toBe(1)
  expect(older.hasOlder).toBe(false)
})

test('el tail de un chat vacío tiene high-watermark cero', async () => {
  const { store } = await tienda()
  await expect(store.leerTail('a1b2c3d4e5f60718')).resolves.toEqual({
    eventos: [],
    secuencias: [],
    beforeSeq: 1,
    hasOlder: false,
    throughSeq: 0,
  })
})

test('un high-watermark SQLite fuera del rango seguro falla cerrado antes de paginar', async () => {
  const { store } = await tienda()
  const id = 'a1b2c3d4e5f60718'
  await store.guardarInfo(info({ id }))
  const db = new DatabaseSync(store.rutaBaseDatos())
  db.prepare('INSERT INTO chat_events (chat_id, seq, payload, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    9_007_199_254_740_992n,
    JSON.stringify({ t: 'texto-final', texto: 'fuera de rango' }),
    1,
  )
  db.close()
  await expect(store.leerTail(id)).rejects.toThrow(/too large|high-watermark de transcript inválido/)
  await store.close()
})

test('un transcript válido escrito antes del index se conserva íntegro en cuarentena recuperable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-orphan-'))
  const id = '9191919191919191'
  const lines = [
    Buffer.from(JSON.stringify({ t: 'turno-usuario', texto: 'append antes del crash' })),
    Buffer.from(JSON.stringify({ t: 'texto-final', texto: 'respuesta durable' })),
  ]
  const transcript = Buffer.concat([lines[0]!, Buffer.from('\n'), lines[1]!, Buffer.from('\n')])
  const transcriptPath = join(dir, `chat-${id}.jsonl`)
  await writeFile(transcriptPath, transcript, { mode: 0o600 })

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([])
  await expect(store.leer(id)).resolves.toEqual([])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const rows = db
    .prepare('SELECT source, line, reason, raw, sha256 FROM legacy_quarantine ORDER BY line')
    .all() as Array<{ source: string; line: number; reason: string; raw: Uint8Array; sha256: string }>
  expect(
    rows.map((row) => ({
      source: row.source,
      line: row.line,
      reason: row.reason,
      raw: Buffer.from(row.raw),
      hashValid: row.sha256 === sha256(Buffer.from(row.raw)),
    })),
  ).toEqual([
    {
      source: `chat-${id}.jsonl`,
      line: 1,
      reason: 'evento válido sin metadata de chat recuperable',
      raw: lines[0],
      hashValid: true,
    },
    {
      source: `chat-${id}.jsonl`,
      line: 2,
      reason: 'evento válido sin metadata de chat recuperable',
      raw: lines[1],
      hashValid: true,
    },
  ])
  db.close()
  await expect(stat(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await store.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.listar()).resolves.toEqual([])
  const verified = new DatabaseSync(reopened.rutaBaseDatos(), { readOnly: true })
  expect(verified.prepare('SELECT COUNT(*) AS total FROM legacy_quarantine').get()).toEqual({ total: 2 })
  verified.close()
  await reopened.close()
  warn.mockRestore()
})

test('un index corrupto no permite descartar el transcript válido del chat insinuado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-corrupt-index-orphan-'))
  const id = '9292929292929292'
  const corruptMetadata = Buffer.from(JSON.stringify({ ...info({ id }), cwd: 42 }))
  const validEvent = Buffer.from(JSON.stringify({ t: 'texto-final', texto: 'no perder' }))
  await writeFile(join(dir, 'index.jsonl'), Buffer.concat([corruptMetadata, Buffer.from('\n')]), { mode: 0o600 })
  await writeFile(join(dir, `chat-${id}.jsonl`), Buffer.concat([validEvent, Buffer.from('\n')]), { mode: 0o600 })

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const rows = db.prepare('SELECT source, raw FROM legacy_quarantine ORDER BY source').all() as Array<{
    source: string
    raw: Uint8Array
  }>
  expect(rows.map((row) => [row.source, Buffer.from(row.raw)])).toEqual([
    [`chat-${id}.jsonl`, validEvent],
    ['index.jsonl', corruptMetadata],
  ])
  db.close()
  await store.close()
  warn.mockRestore()
})

test('UTF-8 inválido jamás se normaliza a U+FFFD y conserva bytes/hash exactos', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-invalid-utf8-'))
  const metadata = info({ id: '9393939393939393' })
  const raw = Buffer.concat([Buffer.from('{"t":"texto-final","texto":"'), Buffer.from([0xff]), Buffer.from('"}')])
  await writeFile(join(dir, 'index.jsonl'), `${JSON.stringify(metadata)}\n`, { mode: 0o600 })
  await writeFile(join(dir, `chat-${metadata.id}.jsonl`), Buffer.concat([raw, Buffer.from('\n')]), { mode: 0o600 })

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([metadata])
  await expect(store.leer(metadata.id)).resolves.toEqual([])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const row = db.prepare('SELECT reason, raw, sha256 FROM legacy_quarantine').get() as {
    reason: string
    raw: Uint8Array
    sha256: string
  }
  expect(row.reason).toBe('UTF-8 inválido en transcript legacy')
  expect(Buffer.from(row.raw)).toEqual(raw)
  expect(row.sha256).toBe(sha256(raw))
  db.close()
  await store.close()
  warn.mockRestore()
})

test('UTF-8 inválido en el índice también conserva los bytes sin fabricar metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-invalid-index-utf8-'))
  const raw = Buffer.concat([Buffer.from('{"id":"'), Buffer.from([0xff]), Buffer.from('"}')])
  await writeFile(join(dir, 'index.jsonl'), Buffer.concat([raw, Buffer.from('\n')]), { mode: 0o600 })

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const row = db.prepare('SELECT reason, raw, sha256 FROM legacy_quarantine').get() as {
    reason: string
    raw: Uint8Array
    sha256: string
  }
  expect(row.reason).toBe('UTF-8 inválido en índice legacy')
  expect(Buffer.from(row.raw)).toEqual(raw)
  expect(row.sha256).toBe(sha256(raw))
  db.close()
  await store.close()
  warn.mockRestore()
})

test('un evento JSON válido pero mayor al payload durable se conserva en cuarentena', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-oversized-event-'))
  const metadata = info({ id: '9494949494949494' })
  const raw = Buffer.from(JSON.stringify({ t: 'texto-final', texto: 'x'.repeat(MAX_INLINE_TOOL_PAYLOAD_LENGTH) }))
  await writeFile(join(dir, 'index.jsonl'), `${JSON.stringify(metadata)}\n`, { mode: 0o600 })
  await writeFile(join(dir, `chat-${metadata.id}.jsonl`), Buffer.concat([raw, Buffer.from('\n')]), { mode: 0o600 })

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  await expect(store.leer(metadata.id)).resolves.toEqual([])
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const row = db.prepare('SELECT reason, raw FROM legacy_quarantine').get() as {
    reason: string
    raw: Uint8Array
  }
  expect(row.reason).toBe('evento de transcript inválido')
  expect(Buffer.from(row.raw)).toEqual(raw)
  db.close()
  await store.close()
  warn.mockRestore()
})

test('migra cross-root bajo guard, no sobrescribe chats actuales y el segundo arranque es idempotente', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-root-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })

  const current = info({ id: '1010101010101010', titulo: 'actual', ultimaActividad: 20 })
  const legacy = info({ id: '2020202020202020', titulo: 'histórico', ultimaActividad: 10 })
  const existing = new ChatStore(currentRoot, 5_000, null)
  await existing.guardarInfo(current)
  await existing.anexar(current.id, { t: 'texto-final', texto: 'no sobrescribir' })
  await existing.close()

  const legacyIndex = Buffer.from(`\n${JSON.stringify(legacy)}\n`)
  const legacyTranscript = Buffer.from(`${JSON.stringify({ t: 'texto-final', texto: 'recuperado' })}\n`)
  const indexPath = join(legacyRoot, 'index.jsonl')
  const transcriptPath = join(legacyRoot, `chat-${legacy.id}.jsonl`)
  await writeFile(indexPath, legacyIndex, { mode: 0o600 })
  await writeFile(transcriptPath, legacyTranscript, { mode: 0o600 })

  const source = { chatDir: legacyRoot, socketPath }
  const migrated = new ChatStore(currentRoot, 5_000, source)
  await expect(migrated.listar()).resolves.toEqual(expect.arrayContaining([current, legacy]))
  await expect(migrated.leer(current.id)).resolves.toEqual([{ t: 'texto-final', texto: 'no sobrescribir' }])
  await expect(migrated.leer(legacy.id)).resolves.toEqual([{ t: 'texto-final', texto: 'recuperado' }])
  await migrated.close()

  await expect(stat(indexPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(transcriptPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' })
  const committed = new DatabaseSync(join(currentRoot, 'chats.sqlite3'), { readOnly: true })
  expect(committed.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-cross-root-jsonl-v1')).toEqual({
    value: 'done',
  })
  committed.close()

  const reopened = new ChatStore(currentRoot, 5_000, source)
  await expect(reopened.listar()).resolves.toEqual(expect.arrayContaining([current, legacy]))
  await expect(reopened.leer(legacy.id)).resolves.toEqual([{ t: 'texto-final', texto: 'recuperado' }])
  await reopened.close()
  await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('rechaza rutas cross-root ambiguas antes de leer o crear el legado', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-invalid-paths-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyRoot = join(parent, 'legacy', 'chats')
  await mkdir(legacyRoot, { recursive: true })
  const rootFile = join(parent, 'legacy-file', 'chats')
  await mkdir(join(parent, 'legacy-file'), { recursive: true })
  await writeFile(rootFile, 'no es directorio', { mode: 0o600 })

  const invalidSources = [
    {
      source: { chatDir: 'legacy/chats', socketPath: 'legacy/daemon.sock' },
      expected: /absolutas y normalizadas/,
    },
    {
      source: { chatDir: currentRoot, socketPath: join(dirname(currentRoot), 'daemon.sock') },
      expected: /coincide con la raíz actual/,
    },
    {
      source: { chatDir: legacyRoot, socketPath: join(parent, 'socket-equivocado.sock') },
      expected: /no corresponde a la raíz histórica/,
    },
    {
      source: { chatDir: rootFile, socketPath: join(dirname(rootFile), 'daemon.sock') },
      expected: /no es un directorio privado real y canónico/,
    },
  ]
  for (const { source, expected } of invalidSources) {
    await expect(new ChatStore(currentRoot, 5_000, source).listar()).rejects.toThrow(expected)
  }
  expect(await readFile(rootFile, 'utf8')).toBe('no es directorio')
})

test('una raíz cross-root ausente es un upgrade sin legado y no se crea por inferencia', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-missing-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyRoot = join(parent, 'legacy', 'chats')
  const socketPath = join(parent, 'legacy', 'daemon.sock')
  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  await expect(store.listar()).resolves.toEqual([])
  await store.close()
  await expect(stat(legacyRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('el segundo probe detecta un writer que arranca entre el plan y la adquisición del guard', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-second-probe-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const sourcePath = join(legacyRoot, 'index.jsonl')
  const sourceBytes = Buffer.from(`${JSON.stringify(info({ id: '2121212121212121' }))}\n`)
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 })
  let probes = 0
  const probe = vi.fn(async () => ++probes === 2)

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath, probe })
  await expect(store.listar()).rejects.toThrow(/daemon legacy sigue activo/)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(await readFile(sourcePath)).toEqual(sourceBytes)
})

test('un archivo ordinario en el pathname del socket nunca se elimina como stale', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-invalid-socket-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const sourcePath = join(legacyRoot, 'index.jsonl')
  const sourceBytes = Buffer.from(`${JSON.stringify(info({ id: '2222222222222222' }))}\n`)
  const socketBytes = Buffer.from('archivo ajeno al guard')
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 })
  await writeFile(socketPath, socketBytes, { mode: 0o600 })

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  await expect(store.listar()).rejects.toThrow(/no es un socket privado real/)
  expect(await readFile(sourcePath)).toEqual(sourceBytes)
  expect(await readFile(socketPath)).toEqual(socketBytes)
})

test('si cambia el inode de la raíz después del plan, el guard aborta y preserva la fuente original', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-root-race-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const movedRoot = join(legacyData, 'chats-original')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const sourcePath = join(legacyRoot, 'index.jsonl')
  const sourceBytes = Buffer.from(`${JSON.stringify(info({ id: '2323232323232323' }))}\n`)
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 })
  let probes = 0
  const probe = vi.fn(async () => {
    probes++
    if (probes === 2) {
      await rename(legacyRoot, movedRoot)
      await mkdir(legacyRoot)
    }
    return false
  })

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath, probe })
  await expect(store.listar()).rejects.toThrow(/raíz legacy cross-root cambió/)
  expect(await readFile(join(movedRoot, 'index.jsonl'))).toEqual(sourceBytes)
  await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('si el directorio padre del socket se vuelve symlink, no se adquiere el guard', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-parent-race-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const movedData = join(parent, 'legacy-original')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const sourceBytes = Buffer.from(`${JSON.stringify(info({ id: '2626262626262626' }))}\n`)
  await writeFile(join(legacyRoot, 'index.jsonl'), sourceBytes, { mode: 0o600 })
  let probes = 0
  const probe = vi.fn(async () => {
    probes++
    if (probes === 2) {
      await rename(legacyData, movedData)
      await symlink(movedData, legacyData)
    }
    return false
  })

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath, probe })
  await expect(store.listar()).rejects.toThrow(/directorio del socket legacy no es privado/)
  expect(await readFile(join(movedData, 'chats', 'index.jsonl'))).toEqual(sourceBytes)
})

test('el release del guard no elimina un pathname reemplazado durante la migración', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-guard-replaced-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const metadata = info({ id: '2424242424242424' })
  const indexPath = join(legacyRoot, 'index.jsonl')
  const transcriptPath = join(legacyRoot, `chat-${metadata.id}.jsonl`)
  const eventLine = `${JSON.stringify({ t: 'texto-final', texto: 'mantener guard durante lectura' })}\n`
  await writeFile(indexPath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 })
  await writeFile(transcriptPath, eventLine.repeat(20_000), { mode: 0o600 })
  const replacement = Buffer.from('reemplazo que no pertenece al guard')

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  const opening = store.listar()
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      const socket = await stat(socketPath)
      if (!socket.isSocket()) throw new Error('el pathname esperado dejó de ser socket antes del sabotaje')
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 10))
      // Simula un actor del mismo usuario que vuelve a habilitar escrituras;
      // release debe volver a sellar el directorio antes de cerrar libuv.
      await chmod(legacyData, 0o700)
      await unlink(socketPath)
      await writeFile(socketPath, replacement, { mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 499) throw error
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1))
    }
  }
  await expect(opening).rejects.toThrow(/socket legacy cambió|se perdió el guard exclusivo/)
  expect(await readFile(socketPath)).toEqual(replacement)
  await expect(stat(indexPath)).resolves.toBeDefined()
  await expect(stat(transcriptPath)).resolves.toBeDefined()
  await unlink(socketPath)
})

test('perder el pathname del guard aborta el commit y el cierre tolera ENOENT sin perder JSONL', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-guard-missing-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const metadata = info({ id: '2727272727272727' })
  const indexPath = join(legacyRoot, 'index.jsonl')
  const transcriptPath = join(legacyRoot, `chat-${metadata.id}.jsonl`)
  const eventLine = `${JSON.stringify({ t: 'texto-final', texto: 'guard perdido' })}\n`
  await writeFile(indexPath, `${JSON.stringify(metadata)}\n`, { mode: 0o600 })
  await writeFile(transcriptPath, eventLine.repeat(20_000), { mode: 0o600 })

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  const opening = store.listar()
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      const socket = await stat(socketPath)
      if (!socket.isSocket()) throw new Error('el guard esperado no es socket')
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 10))
      await chmod(legacyData, 0o700)
      await unlink(socketPath)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 499) throw error
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1))
    }
  }
  await expect(opening).rejects.toThrow(/se perdió el guard exclusivo/)
  await expect(stat(indexPath)).resolves.toBeDefined()
  await expect(stat(transcriptPath)).resolves.toBeDefined()
  await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('un pathname Unix demasiado largo falla cerrado sin retirar JSONL', async () => {
  const longPrefix = `/tmp/${'estacion-socket-largo-'.padEnd(150, 'x')}`
  const parent = await realpath(await mkdtemp(longPrefix))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const sourcePath = join(legacyRoot, 'index.jsonl')
  const sourceBytes = Buffer.from(`${JSON.stringify(info({ id: '2525252525252525' }))}\n`)
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 })

  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  await expect(store.listar()).rejects.toThrow()
  expect(await readFile(sourcePath)).toEqual(sourceBytes)
})

test('un componente legacy que excede NAME_MAX se rechaza como error, no como raíz ausente', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-name-too-long-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyRoot = join(parent, 'x'.repeat(256))
  const socketPath = join(parent, 'daemon.sock')
  const store = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  await expect(store.listar()).rejects.toThrow(/ENAMETOOLONG|name too long/i)
  await expect(stat(legacyRoot)).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
})

test('separa fuentes y cuarentenas homónimas de raíces local y cross-root', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-namespaces-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(currentRoot, { recursive: true })
  await mkdir(legacyRoot, { recursive: true })

  const local = info({ id: '3030303030303030', titulo: 'local' })
  const cross = info({ id: '4040404040404040', titulo: 'cross' })
  const localBad = Buffer.from('{indice-local-roto')
  const crossBad = Buffer.from('{indice-cross-roto')
  await writeFile(
    join(currentRoot, 'index.jsonl'),
    Buffer.concat([Buffer.from(`${JSON.stringify(local)}\n`), localBad, Buffer.from('\n')]),
    { mode: 0o600 },
  )
  await writeFile(
    join(currentRoot, `chat-${local.id}.jsonl`),
    `${JSON.stringify({ t: 'texto-final', texto: 'evento local' })}\n`,
    { mode: 0o600 },
  )
  await writeFile(
    join(legacyRoot, 'index.jsonl'),
    Buffer.concat([Buffer.from(`${JSON.stringify(cross)}\n`), crossBad, Buffer.from('\n')]),
    { mode: 0o600 },
  )
  await writeFile(
    join(legacyRoot, `chat-${cross.id}.jsonl`),
    `${JSON.stringify({ t: 'texto-final', texto: 'evento cross' })}\n`,
    { mode: 0o600 },
  )

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const source = { chatDir: legacyRoot, socketPath }
  const migrated = new ChatStore(currentRoot, 5_000, source)
  await expect(migrated.leer(local.id)).resolves.toEqual([{ t: 'texto-final', texto: 'evento local' }])
  await expect(migrated.leer(cross.id)).resolves.toEqual([{ t: 'texto-final', texto: 'evento cross' }])
  await migrated.close()

  const db = new DatabaseSync(join(currentRoot, 'chats.sqlite3'), { readOnly: true })
  const rows = db.prepare('SELECT source, raw FROM legacy_quarantine ORDER BY source').all() as Array<{
    source: string
    raw: Uint8Array
  }>
  expect(rows.map((row) => [row.source, Buffer.from(row.raw)])).toEqual([
    ['cross-root/index.jsonl', crossBad],
    ['index.jsonl', localBad],
  ])
  db.close()
  await expect(stat(join(currentRoot, 'legacy-jsonl-v1-quarantine.json'))).resolves.toBeDefined()
  await expect(stat(join(currentRoot, 'legacy-cross-root-jsonl-v1-quarantine.json'))).resolves.toBeDefined()
  await expect(stat(join(legacyRoot, 'index.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })

  const reopened = new ChatStore(currentRoot, 5_000, source)
  await expect(reopened.leer(local.id)).resolves.toHaveLength(1)
  await expect(reopened.leer(cross.id)).resolves.toHaveLength(1)
  await reopened.close()
  warn.mockRestore()
})

test('un writer legacy vivo bloquea la migración cross-root sin mutar ni retirar sus fuentes', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-live-writer-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const legacy = info({ id: '5050505050505050', titulo: 'writer vivo' })
  const sourceBytes = Buffer.from(`${JSON.stringify(legacy)}\n`)
  const sourcePath = join(legacyRoot, 'index.jsonl')
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 })

  const writer = createServer((socket) => socket.destroy())
  await listenUnix(writer, socketPath)
  const attempted = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  try {
    await expect(attempted.listar()).rejects.toThrow(/daemon legacy sigue activo/)
  } finally {
    await closeServer(writer)
  }
  expect(await readFile(sourcePath)).toEqual(sourceBytes)
  const db = new DatabaseSync(join(currentRoot, 'chats.sqlite3'), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-cross-root-jsonl-v1')).toBeUndefined()
  expect(db.prepare('SELECT COUNT(*) AS total FROM chats').get()).toEqual({ total: 0 })
  db.close()
})

test('si otro daemon gana el bind del guard, la migración falla cerrada y conserva la fuente', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-bind-race-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const legacy = info({ id: '6060606060606060', titulo: 'carrera' })
  const sourceBytes = Buffer.from(`${JSON.stringify(legacy)}\n`)
  const sourcePath = join(legacyRoot, 'index.jsonl')
  await writeFile(sourcePath, sourceBytes, { mode: 0o600 })

  const competitor = createServer((socket) => socket.destroy())
  let probes = 0
  const probe = vi.fn(async (path: string) => {
    probes++
    if (probes === 2) {
      await listenUnix(competitor, path)
      return false
    }
    return probes >= 3
  })
  const attempted = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath, probe })
  try {
    await expect(attempted.listar()).rejects.toThrow(/ganó la carrera/)
  } finally {
    await closeServer(competitor)
  }
  expect(probe).toHaveBeenCalledTimes(3)
  expect(await readFile(sourcePath)).toEqual(sourceBytes)
  const db = new DatabaseSync(join(currentRoot, 'chats.sqlite3'), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-cross-root-jsonl-v1')).toBeUndefined()
  expect(db.prepare('SELECT COUNT(*) AS total FROM chats').get()).toEqual({ total: 0 })
  db.close()
})

test('un tombstone cross-root que colisiona con un chat actual no puede borrarlo', async () => {
  const parent = await realpath(await mkdtemp('/tmp/estacion-cross-tombstone-'))
  const currentRoot = join(parent, 'current', 'chats')
  const legacyData = join(parent, 'legacy')
  const legacyRoot = join(legacyData, 'chats')
  const socketPath = join(legacyData, 'daemon.sock')
  await mkdir(legacyRoot, { recursive: true })
  const current = info({ id: '7070707070707070', titulo: 'actual protegido' })
  const existing = new ChatStore(currentRoot, 5_000, null)
  await existing.guardarInfo(current)
  await existing.anexar(current.id, { t: 'texto-final', texto: 'dato actual' })
  await existing.close()

  const tombstone = Buffer.from(`${JSON.stringify({ id: current.id, borrado: true })}\n`)
  const sourcePath = join(legacyRoot, 'index.jsonl')
  await writeFile(sourcePath, tombstone, { mode: 0o600 })
  const attempted = new ChatStore(currentRoot, 5_000, { chatDir: legacyRoot, socketPath })
  await expect(attempted.listar()).rejects.toThrow(/colisiona con datos actuales/)
  expect(await readFile(sourcePath)).toEqual(tombstone)

  const verified = new ChatStore(currentRoot, 5_000, null)
  await expect(verified.listar()).resolves.toEqual([current])
  await expect(verified.leer(current.id)).resolves.toEqual([{ t: 'texto-final', texto: 'dato actual' }])
  await verified.close()
  const db = new DatabaseSync(join(currentRoot, 'chats.sqlite3'), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-cross-root-jsonl-v1')).toBeUndefined()
  db.close()
})

test('migra JSONL una sola vez, retira fuentes con secretos y conserva un reporte verificable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-'))
  await mkdir(dir, { recursive: true })
  const visible = info({ id: 'aaaaaaaaaaaaaaaa', titulo: 'migrado' })
  const deleted = info({ id: 'bbbbbbbbbbbbbbbb', titulo: 'borrado' })
  const legacy = ({
    runtimeId: _runtime,
    profile: _profile,
    sourceCwd: _source,
    worktree: _worktree,
    ...old
  }: ChatInfo) => old
  await writeFile(
    join(dir, 'index.jsonl'),
    [
      JSON.stringify(legacy(visible)),
      '{linea rota',
      JSON.stringify(legacy(deleted)),
      JSON.stringify({ id: deleted.id, borrado: true }),
      '',
    ].join('\n'),
    { mode: 0o666 },
  )
  await writeFile(
    join(dir, `chat-${visible.id}.jsonl`),
    [
      JSON.stringify({ t: 'turno-usuario', texto: 'hola viejo' }),
      '{evento roto',
      JSON.stringify({ t: 'texto-final', texto: 'hola nuevo' }),
      '',
    ].join('\n'),
    { mode: 0o666 },
  )
  await writeFile(
    join(dir, `chat-${deleted.id}.jsonl`),
    [`${JSON.stringify({ t: 'texto-final', texto: 'secreto' })}`, '{evento borrado roto', ''].join('\n'),
  )
  await chmod(dir, 0o777)

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  expect(await store.listar()).toEqual([visible])
  expect(await store.leer(visible.id)).toEqual([
    { t: 'turno-usuario', texto: 'hola viejo' },
    { t: 'texto-final', texto: 'hola nuevo' },
  ])
  expect(await store.leer(deleted.id)).toEqual([])
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('omitió 3'))
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('contenido recuperable en cuarentena privada'))

  for (const path of [
    join(dir, 'index.jsonl'),
    join(dir, `chat-${visible.id}.jsonl`),
    join(dir, `chat-${deleted.id}.jsonl`),
  ]) {
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  expect((await stat(store.rutaReporteMigracionLegacy())).mode & 0o777).toBe(0o600)
  const reportBytes = await readFile(store.rutaReporteMigracionLegacy())
  const report = JSON.parse(reportBytes.toString('utf8')) as {
    schemaVersion: number
    corruptLines: Array<{ file: string; line: number }>
    sources: Array<{ file: string; sha256: string }>
    quarantinedRecords: number
    quarantinedBytes: number
  }
  expect(report.corruptLines).toEqual([
    { file: 'index.jsonl', line: 2, reason: 'entrada de índice inválida' },
    { file: `chat-${visible.id}.jsonl`, line: 2, reason: 'evento de transcript inválido' },
    { file: `chat-${deleted.id}.jsonl`, line: 2, reason: 'evento de transcript inválido' },
  ])
  expect(report.schemaVersion).toBe(2)
  expect(report.quarantinedRecords).toBe(2)
  expect(report.quarantinedBytes).toBe(Buffer.byteLength('{linea rota') + Buffer.byteLength('{evento roto'))
  expect(report.sources).toHaveLength(3)
  expect(report.sources.every((source) => /^[0-9a-f]{64}$/.test(source.sha256))).toBe(true)

  const quarantined = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const quarantineRows = quarantined
    .prepare('SELECT chat_id, source, line, raw FROM legacy_quarantine ORDER BY source, line')
    .all() as Array<{ chat_id: string | null; source: string; line: number; raw: Uint8Array }>
  expect(
    quarantineRows.map((row) => ({
      chatId: row.chat_id,
      source: row.source,
      line: row.line,
      raw: Buffer.from(row.raw).toString('utf8'),
    })),
  ).toEqual([
    { chatId: visible.id, source: `chat-${visible.id}.jsonl`, line: 2, raw: '{evento roto' },
    { chatId: null, source: 'index.jsonl', line: 2, raw: '{linea rota' },
  ])
  expect(
    quarantined
      .prepare('SELECT COUNT(*) AS total FROM legacy_quarantine WHERE source = ?')
      .get(`chat-${deleted.id}.jsonl`),
  ).toEqual({ total: 0 })
  quarantined.close()

  // Un evento posterior a la migración desaparecería si el siguiente arranque
  // volviese a ejecutar el import y reemplazase el transcript por el JSONL.
  await store.anexar(visible.id, { t: 'texto-final', texto: 'solo sqlite' })
  await store.close()

  const reopened = new ChatStore(dir)
  expect(await reopened.leer(visible.id)).toHaveLength(3)
  expect(await reopened.listar()).toEqual([visible])
  expect(await readFile(reopened.rutaReporteMigracionLegacy())).toEqual(reportBytes)
  await reopened.borrar(visible.id)
  const afterDelete = new DatabaseSync(reopened.rutaBaseDatos(), { readOnly: true })
  expect(
    afterDelete.prepare('SELECT COUNT(*) AS total FROM legacy_quarantine WHERE chat_id = ?').get(visible.id),
  ).toEqual({
    total: 0,
  })
  afterDelete.close()
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await readFile(`${reopened.rutaBaseDatos()}${suffix}`).catch(() => Buffer.alloc(0))
    expect(bytes.includes(Buffer.from('{evento roto'))).toBe(false)
  }
  await reopened.close()

  await writeFile(store.rutaReporteMigracionLegacy(), Buffer.concat([reportBytes, Buffer.from(' ')]), { mode: 0o600 })
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/no coincide con su hash/)
  warn.mockRestore()
})

test('una migración JSONL íntegra elimina originales solo después del commit verificado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-clean-'))
  const legacyInfo = info({ id: 'cccccccccccccccc', titulo: 'íntegro' })
  // Incluye línea vacía inicial, CRLF y un transcript sin newline terminal:
  // las tres variantes aparecen en archivos producidos por herramientas reales.
  await writeFile(join(dir, 'index.jsonl'), `\r\n${JSON.stringify(legacyInfo)}\r\n`, { mode: 0o600 })
  await writeFile(
    join(dir, `chat-${legacyInfo.id}.jsonl`),
    [
      '',
      JSON.stringify({ t: 'texto-parcial', delta: 'efímero-no-importar' }),
      JSON.stringify({ t: 'pensamiento', texto: 'efímero-tampoco-importar' }),
      JSON.stringify({ t: 'texto-final', texto: 'durable' }),
    ].join('\r\n'),
    { mode: 0o600 },
  )

  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([legacyInfo])
  await expect(store.leer(legacyInfo.id)).resolves.toEqual([{ t: 'texto-final', texto: 'durable' }])
  await expect(stat(join(dir, 'index.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(join(dir, `chat-${legacyInfo.id}.jsonl`))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(store.rutaReporteMigracionLegacy())).rejects.toMatchObject({ code: 'ENOENT' })
  await store.close()
})

test('clasifica entradas JSONL estructuradas pero inválidas sin importar metadata parcial', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-invalid-metadata-'))
  const valid = info({ id: 'edededededededed', titulo: 'válido posterior' })
  const numericId = JSON.stringify({ id: 42 })
  const malformedId = JSON.stringify({ id: '../escape' })
  const invalidPreview = JSON.stringify({ ...valid, ultimoMensaje: 42 })
  await writeFile(
    join(dir, 'index.jsonl'),
    [numericId, malformedId, invalidPreview, JSON.stringify(valid), ''].join('\n'),
    { mode: 0o600 },
  )

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([valid])
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('omitió 3'))

  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  const rows = db.prepare('SELECT chat_id, line, raw FROM legacy_quarantine ORDER BY line').all() as Array<{
    chat_id: string | null
    line: number
    raw: Uint8Array
  }>
  expect(
    rows.map((row) => ({ chatId: row.chat_id, line: row.line, raw: Buffer.from(row.raw).toString('utf8') })),
  ).toEqual([
    { chatId: null, line: 1, raw: numericId },
    { chatId: null, line: 2, raw: malformedId },
    { chatId: valid.id, line: 3, raw: invalidPreview },
  ])
  db.close()
  warn.mockRestore()
  await store.close()
})

test('la cuarentena legacy autentica marker, formato y cada fuente antes de confiar en el reporte', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-report-validation-'))
  await writeFile(join(dir, 'index.jsonl'), '{entrada rota\n', { mode: 0o600 })
  const first = new ChatStore(dir)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await expect(first.listar()).resolves.toEqual([])
  await first.close()
  warn.mockRestore()

  const reportPath = first.rutaReporteMigracionLegacy()
  const databasePath = first.rutaBaseDatos()
  const setMarker = (value: string): void => {
    const db = new DatabaseSync(databasePath)
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(value, 'legacy-jsonl-v1')
    db.close()
  }
  const setReport = async (report: unknown): Promise<void> => {
    const bytes = Buffer.from(`${JSON.stringify(report)}\n`, 'utf8')
    await writeFile(reportPath, bytes, { mode: 0o600 })
    setMarker(`quarantined:sha256:${sha256(bytes)}`)
  }

  setMarker('quarantined:sha256:no-es-un-hash')
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/hash de cuarentena legacy inválido/)

  await setReport({ schemaVersion: 1, migration: 'legacy-jsonl-v1', corruptLines: [], sources: [] })
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/formato válido/)

  await setReport({
    schemaVersion: 2,
    migration: 'legacy-jsonl-v1',
    corruptLines: [{ file: 'index.jsonl', line: 1, reason: 'rota' }],
    sources: [{ file: '../escape', bytes: 1, sha256: 'a'.repeat(64) }],
    quarantinedRecords: 1,
    quarantinedBytes: Buffer.byteLength('{entrada rota'),
  })
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/fuente inválida/)

  await setReport({
    schemaVersion: 2,
    migration: 'legacy-jsonl-v1',
    corruptLines: [{ file: 'index.jsonl', line: 1, reason: 'rota' }],
    sources: [{ file: 'index.jsonl', bytes: -1, sha256: 'hash-inválido' }],
    quarantinedRecords: 1,
    quarantinedBytes: Buffer.byteLength('{entrada rota'),
  })
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/hash inválido/)

  await setReport({
    schemaVersion: 2,
    migration: 'legacy-jsonl-v1',
    corruptLines: [{ file: 'index.jsonl', line: 1, reason: 'rota' }],
    sources: [],
    quarantinedRecords: -1,
    quarantinedBytes: 0,
  })
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/presupuesto inválido/)

  const expectedBytes = Buffer.byteLength('{entrada rota')
  await setReport({
    schemaVersion: 2,
    migration: 'legacy-jsonl-v1',
    corruptLines: [{ file: 'index.jsonl', line: 1, reason: 'rota' }],
    sources: [],
    quarantinedRecords: 1,
    quarantinedBytes: expectedBytes,
  })
  const tampered = new DatabaseSync(databasePath)
  tampered.prepare('UPDATE legacy_quarantine SET sha256 = ?').run('0'.repeat(64))
  tampered.close()
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/registro inválido/)

  const restored = new DatabaseSync(databasePath)
  const row = restored.prepare('SELECT raw FROM legacy_quarantine LIMIT 1').get() as { raw: Uint8Array }
  restored.prepare('UPDATE legacy_quarantine SET sha256 = ?').run(sha256(Buffer.from(row.raw)))
  restored.close()
  await setReport({
    schemaVersion: 2,
    migration: 'legacy-jsonl-v1',
    corruptLines: [{ file: 'index.jsonl', line: 1, reason: 'rota' }],
    sources: [],
    quarantinedRecords: 0,
    quarantinedBytes: 0,
  })
  await expect(new ChatStore(dir).listar()).rejects.toThrow(/no coinciden con el reporte/)

  await setReport({
    schemaVersion: 1,
    migration: 'legacy-jsonl-v1',
    corruptLines: [{ file: 'index.jsonl', line: 1, reason: 'compatibilidad' }],
    sources: [],
  })
  const compatibleV1 = new ChatStore(dir)
  await expect(compatibleV1.listar()).resolves.toEqual([])
  await compatibleV1.close()
})

test('un marker de migración desconocido bloquea la apertura en vez de reimportar JSONL', async () => {
  const { dir, store } = await tienda()
  await expect(store.listar()).resolves.toEqual([])
  await store.close()
  const db = new DatabaseSync(store.rutaBaseDatos())
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('estado-futuro', 'legacy-jsonl-v1')
  db.close()

  const reopened = new ChatStore(dir)
  await expect(reopened.listar()).rejects.toThrow(/estado de migración JSONL no soportado/)
})

test('una línea JSONL excesiva falla antes del commit y conserva los originales para recuperación', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-oversized-'))
  const legacyInfo = info({ id: 'dddddddddddddddd', titulo: 'demasiado grande' })
  const indexPath = join(dir, 'index.jsonl')
  const transcriptPath = join(dir, `chat-${legacyInfo.id}.jsonl`)
  await writeFile(indexPath, `${JSON.stringify(legacyInfo)}\n`, { mode: 0o600 })
  await writeFile(transcriptPath, 'x'.repeat(512 * 1024 + 1), { mode: 0o600 })

  const store = new ChatStore(dir)
  await expect(store.listar()).rejects.toThrow(/excede el límite de línea legacy/)
  await expect(stat(indexPath)).resolves.toMatchObject({ size: expect.any(Number) })
  await expect(stat(transcriptPath)).resolves.toMatchObject({ size: 512 * 1024 + 1 })

  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-jsonl-v1')).toBeUndefined()
  expect(db.prepare('SELECT COUNT(*) AS total FROM chats').get()).toMatchObject({ total: 0 })
  db.close()
})

test('el límite de tombstones falla antes del commit y conserva el índice completo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-many-tombstones-'))
  const indexPath = join(dir, 'index.jsonl')
  const lines = Array.from({ length: 10_001 }, (_, index) =>
    JSON.stringify({ id: index.toString(16).padStart(16, '0'), borrado: true }),
  )
  const raw = Buffer.from(`${lines.join('\n')}\n`)
  await writeFile(indexPath, raw, { mode: 0o600 })

  const store = new ChatStore(dir)
  await expect(store.listar()).rejects.toThrow(/límite de tombstones/)
  expect(await readFile(indexPath)).toEqual(raw)
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-jsonl-v1')).toBeUndefined()
  expect(db.prepare('SELECT COUNT(*) AS total FROM chats').get()).toEqual({ total: 0 })
  db.close()
})

test('el límite de chats legacy falla cerrado sin reemplazar el índice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-many-chats-'))
  const indexPath = join(dir, 'index.jsonl')
  const lines = Array.from({ length: 10_001 }, (_, index) =>
    JSON.stringify(info({ id: index.toString(16).padStart(16, '0'), titulo: `legacy-${index}` })),
  )
  const raw = Buffer.from(`${lines.join('\n')}\n`)
  await writeFile(indexPath, raw, { mode: 0o600 })

  const store = new ChatStore(dir)
  await expect(store.listar()).rejects.toThrow(/límite de chats/)
  expect(await readFile(indexPath)).toEqual(raw)
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-jsonl-v1')).toBeUndefined()
  expect(db.prepare('SELECT COUNT(*) AS total FROM chats').get()).toEqual({ total: 0 })
  db.close()
})

test('el límite de registros corruptos preserva el JSONL íntegro para recuperación', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-legacy-many-corruptions-'))
  const indexPath = join(dir, 'index.jsonl')
  const raw = Buffer.from(`${Array.from({ length: 10_001 }, (_, index) => `{corrupto-${index}`).join('\n')}\n`)
  await writeFile(indexPath, raw, { mode: 0o600 })

  const store = new ChatStore(dir)
  await expect(store.listar()).rejects.toThrow(/límite de líneas corruptas/)
  expect(await readFile(indexPath)).toEqual(raw)
  const db = new DatabaseSync(store.rutaBaseDatos(), { readOnly: true })
  expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('legacy-jsonl-v1')).toBeUndefined()
  expect(db.prepare('SELECT COUNT(*) AS total FROM legacy_quarantine').get()).toEqual({ total: 0 })
  db.close()
})

test('migra SQLite v1 y marca chats históricos como native-compat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-sqlite-v1-'))
  const path = join(dir, 'chats.sqlite3')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE chats (
      id TEXT PRIMARY KEY, cwd TEXT NOT NULL, titulo TEXT NOT NULL, name TEXT,
      ultimo_mensaje TEXT NOT NULL, estado TEXT NOT NULL, created_at INTEGER NOT NULL,
      ultima_actividad INTEGER NOT NULL, session_id TEXT, visible INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE runtime_bindings (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      runtime_id TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT, native_session_id TEXT
    );
    CREATE TABLE workspaces (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      root TEXT NOT NULL, worktree TEXT, branch TEXT
    );
    INSERT INTO chats VALUES (
      '1111111111111111', '/checkout-antiguo', 'histórico', NULL, '', 'waiting', 1, 2, NULL, 1
    );
    PRAGMA user_version = 1;
  `)
  db.close()

  const store = new ChatStore(dir)
  await expect(store.listar()).resolves.toEqual([
    info({
      id: '1111111111111111',
      cwd: '/checkout-antiguo',
      sourceCwd: '/checkout-antiguo',
      titulo: 'histórico',
      ultimaActividad: 2,
    }),
  ])
  await store.close()
})

test('rechaza una base de una versión futura sin degradarla', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-sqlite-future-'))
  const path = join(dir, 'chats.sqlite3')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA user_version = 999')
  db.close()

  const store = new ChatStore(dir)
  await expect(store.listar()).rejects.toThrow(/versión de base de datos no soportada: 999/)
  const untouched = new DatabaseSync(path, { readOnly: true })
  expect(untouched.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 999 })
  untouched.close()
})

test('corrige permisos de directorio, base, WAL y SHM', async () => {
  const { dir, store } = await tienda()
  await chmod(dir, 0o777)
  await store.guardarInfo(info())
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
  expect((await stat(store.rutaBaseDatos())).mode & 0o777).toBe(0o600)
  for (const suffix of ['-wal', '-shm']) {
    expect((await stat(`${store.rutaBaseDatos()}${suffix}`)).mode & 0o777).toBe(0o600)
  }
})

test('una raíz inválida falla cerrada en todas las operaciones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'estacion-chats-'))
  const file = join(dir, 'no-es-carpeta')
  await writeFile(file, '')
  const store = new ChatStore(join(file, 'chats'))
  await expect(store.guardarInfo(info())).rejects.toThrow()
  await expect(store.listar()).rejects.toThrow()
})

test('rechaza raíces y artefactos SQLite que sean symlinks', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'estacion-chats-symlink-'))
  const realRoot = join(parent, 'real')
  await mkdir(realRoot)
  const linkedRoot = join(parent, 'linked')
  await symlink(realRoot, linkedRoot)
  await expect(new ChatStore(linkedRoot).listar()).rejects.toThrow(/raíz de chats/)

  const target = join(parent, 'target')
  await writeFile(target, 'no tocar')
  await symlink(target, join(realRoot, 'chats.sqlite3'))
  await expect(new ChatStore(realRoot).listar()).rejects.toThrow(/artefacto SQLite/)

  const legacyRoot = join(parent, 'legacy')
  await mkdir(legacyRoot)
  await symlink(target, join(legacyRoot, 'index.jsonl'))
  await expect(new ChatStore(legacyRoot).listar()).rejects.toThrow(/dato legacy index\.jsonl/)
})

test('rechaza symlink, hardlink y FIFO legacy antes de chmod, lectura o import parcial', async () => {
  for (const kind of ['symlink', 'hardlink', 'fifo'] as const) {
    const parent = await mkdtemp(join(tmpdir(), `estacion-legacy-${kind}-`))
    const root = join(parent, 'chats')
    await mkdir(root)
    const target = join(parent, 'outside.jsonl')
    const original = Buffer.from(`${JSON.stringify(info({ id: 'eeeeeeeeeeeeeeee' }))}\n`, 'utf8')
    await writeFile(target, original, { mode: 0o600 })
    await chmod(target, 0o640)
    const legacyPath = join(root, 'index.jsonl')
    if (kind === 'symlink') await symlink(target, legacyPath)
    else if (kind === 'hardlink') await link(target, legacyPath)
    else await makeFifo(legacyPath)

    const store = new ChatStore(root)
    await expect(store.listar()).rejects.toThrow(/dato legacy index\.jsonl/)
    // La validación ocurre antes de abrir SQLite y, para links, antes de tocar
    // permisos o contenido del inode externo.
    await expect(stat(store.rutaBaseDatos())).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(target)).toEqual(original)
    expect((await stat(target)).mode & 0o777).toBe(0o640)
  }
})
