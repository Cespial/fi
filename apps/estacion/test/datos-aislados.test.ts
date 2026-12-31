import { expect, test } from 'vitest'
import { exigirDatosAislados } from '../e2e/helpers/datos-aislados.mjs'

const AISLADO = {
  ESTACION_USER_DATA_DIR: '/private/tmp/estacion-e2e-1/user-data',
  HOME: '/tmp/estacion-e2e-1/project',
}

test('el daemon de los E2E solo arranca con todo dentro de su carpeta temporal', () => {
  expect(() => exigirDatosAislados(AISLADO)).not.toThrow()
  expect(() => exigirDatosAislados({ ...AISLADO, HOME: '/Users/ana' })).toThrow(/HOME sale/)
  expect(() => exigirDatosAislados({ ...AISLADO, HOME: '/tmp/estacion-e2e-12/project' })).toThrow(/HOME sale/)
  expect(() => exigirDatosAislados({ ...AISLADO, HOME: undefined })).toThrow(/HOME sale/)
  expect(() => exigirDatosAislados({ ...AISLADO, ESTACION_USER_DATA_DIR: '/Users/ana/Library/fi' })).toThrow(
    /sin aislar/,
  )
  expect(() => exigirDatosAislados({})).toThrow(/sin aislar/)
})
