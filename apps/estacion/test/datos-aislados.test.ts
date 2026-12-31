import { expect, test } from 'vitest'
import { exigirDatosAislados } from '../e2e/helpers/datos-aislados.mjs'

const AISLADO = {
  ESTACION_USER_DATA_DIR: '/private/tmp/estacion-e2e-1/user-data',
  ESTACION_LEGACY_CHAT_DIR: '/private/tmp/estacion-e2e-1/project/.termd/chats',
  ESTACION_LEGACY_SOCKET_PATH: '/private/tmp/estacion-e2e-1/project/.termd/daemon.sock',
}

test('el daemon de los E2E solo arranca con todo dentro de su carpeta temporal', () => {
  expect(() => exigirDatosAislados(AISLADO)).not.toThrow()
  expect(() => exigirDatosAislados({ ...AISLADO, ESTACION_LEGACY_CHAT_DIR: '/Users/ana/.termd/chats' })).toThrow(
    /LEGACY_CHAT_DIR/,
  )
  expect(() =>
    exigirDatosAislados({ ...AISLADO, ESTACION_LEGACY_SOCKET_PATH: '/private/tmp/estacion-e2e-12/daemon.sock' }),
  ).toThrow(/LEGACY_SOCKET_PATH/)
  expect(() => exigirDatosAislados({ ESTACION_USER_DATA_DIR: '/Users/ana/Library/fi' })).toThrow(/sin aislar/)
  expect(() => exigirDatosAislados({})).toThrow(/sin aislar/)
})
