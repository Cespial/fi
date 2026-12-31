import { defineConfig } from '@playwright/test'

/** Mediciones, no pruebas: fuera de `test:e2e:electron` y del CI obligatorio. Ver `benchmarks/README.md`. */
export default defineConfig({
  testDir: '.',
  globalSetup: '../helpers/preparar-electron.ts',
  testMatch: '**/*.medida.ts',
  workers: 1,
  timeout: 15 * 60_000,
  reporter: 'line',
  outputDir: '../../../../dist/e2e-artifacts',
})
