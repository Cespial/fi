import { expect, test } from 'vitest'
import {
  chatEventSchema,
  chatHistoryPageSchema,
  chatInfoSchema,
  durableChatEventSchema,
  ephemeralChatEventSchema,
  esEventoDeTexto,
  truncateChatPreview,
  unknownApprovalContext,
  type ChatEvent,
  type ChatInfo,
} from '../src/chat.js'

test('esEventoDeTexto distingue los eventos que llevan texto del agente', () => {
  expect(esEventoDeTexto({ t: 'texto-final', texto: 'hola' })).toBe(true)
  expect(esEventoDeTexto({ t: 'texto-parcial', delta: 'ho' })).toBe(true)
  expect(esEventoDeTexto({ t: 'turno-completo', costoUsd: null })).toBe(false)
})

test('ChatInfo describe una fila de la sidebar', () => {
  const info: ChatInfo = {
    id: 'a1b2c3d4e5f60718',
    runtimeId: 'claude-agent-sdk',
    profile: 'native-compat',
    sourceCwd: '/Users/x/proyecto',
    cwd: '/Users/x/proyecto',
    worktree: null,
    titulo: 'arreglar el login',
    name: null,
    ultimoMensaje: 'Listo, quedó arreglado',
    estado: 'waiting',
    createdAt: 1,
    ultimaActividad: 2,
    sessionId: 'uuid-del-sdk',
  }
  expect(info.estado).toBe('waiting')
})

test('el evento de sesión del agente transporta el id que encadena turnos', () => {
  const evento: ChatEvent = { t: 'sesion-agente', sessionId: 'uuid-del-sdk' }
  expect(evento.sessionId).toBe('uuid-del-sdk')
})

test('trunca previews sin cortar pares surrogate y valida su límite', () => {
  expect(truncateChatPreview('corto', 5)).toBe('corto')
  expect(truncateChatPreview('abcdef', 5)).toBe('abcd…')
  expect(truncateChatPreview('abc🚀z', 5)).toBe('abc…')
  expect(() => truncateChatPreview('x', 0)).toThrow('límite de vista previa inválido')
  expect(() => truncateChatPreview('x', 1.5)).toThrow('límite de vista previa inválido')
})

test('separa estrictamente eventos efímeros y durables', () => {
  expect(ephemeralChatEventSchema.parse({ t: 'pensamiento', texto: 'analizando' })).toEqual({
    t: 'pensamiento',
    texto: 'analizando',
  })
  expect(durableChatEventSchema.safeParse({ t: 'texto-parcial', delta: 'x' }).success).toBe(false)
  expect(chatEventSchema.safeParse({ t: 'desconocido' }).success).toBe(false)
  expect(
    durableChatEventSchema.safeParse({
      t: 'pide-aprobacion',
      id: 'approval',
      herramientaId: 'tool',
      titulo: 'Ejecutar',
      descripcion: '',
      detalle: '{}',
    }).success,
  ).toBe(false)
  expect(
    durableChatEventSchema.parse({
      t: 'pide-aprobacion',
      id: 'approval',
      herramientaId: 'tool',
      titulo: 'Ejecutar',
      descripcion: '',
      detalle: '{}',
      contexto: unknownApprovalContext(),
    }),
  ).toMatchObject({ alcance: 'once', contexto: unknownApprovalContext() })
})

test('el contexto de aprobación es estricto, explícito y acotado a 256 KiB', () => {
  const evento = durableChatEventSchema.parse({
    t: 'pide-aprobacion',
    id: 'approval',
    herramientaId: 'tool',
    titulo: 'Ejecutar',
    descripcion: 'operación sensible',
    detalle: '{}',
    alcance: 'turn',
    contexto: {
      clasificacion: 'command-execution',
      herramienta: 'Bash',
      cwd: '/workspace',
      comando: 'npm test',
      diff: null,
      rutas: [],
      dominios: null,
      cambiosEntorno: [
        { nombre: 'NODE_ENV', accion: 'set' },
        { nombre: 'LEGACY_TOKEN', accion: 'unset' },
      ],
      reglaAplicada: 'managed-safe',
    },
  })
  expect(evento).toMatchObject({
    contexto: {
      clasificacion: 'command-execution',
      cambiosEntorno: [
        { nombre: 'NODE_ENV', accion: 'set' },
        { nombre: 'LEGACY_TOKEN', accion: 'unset' },
      ],
    },
  })
  if (evento.t !== 'pide-aprobacion') throw new Error('evento de aprobación inesperado')
  expect(
    durableChatEventSchema.safeParse({
      ...evento,
      contexto: {
        ...evento.contexto,
        cambiosEntorno: [{ nombre: 'TOKEN', accion: 'set', valor: 'nunca permitido' }],
      },
    }).success,
  ).toBe(false)
  expect(
    durableChatEventSchema.safeParse({
      ...evento,
      contexto: { ...evento.contexto, diff: 'x'.repeat(256 * 1024) },
    }).success,
  ).toBe(false)
})

test('rechaza historial desalineado y ChatInfo que rompe la frontera portable', () => {
  expect(
    chatHistoryPageSchema.safeParse({
      type: 'chat-history-page',
      id: 'a1b2c3d4e5f60718',
      beforeSeq: 3,
      eventos: [{ t: 'texto-final', texto: 'uno' }],
      secuencias: [],
      hasOlder: false,
    }).success,
  ).toBe(false)
  expect(
    chatInfoSchema.safeParse({
      id: 'no-es-id',
      runtimeId: 'Claude',
      profile: 'unsafe',
      sourceCwd: '',
      cwd: '',
      worktree: null,
      titulo: '',
      name: null,
      ultimoMensaje: 'x'.repeat(513),
      estado: 'waiting',
      createdAt: -1,
      ultimaActividad: -1,
      sessionId: null,
      extra: true,
    }).success,
  ).toBe(false)
})
