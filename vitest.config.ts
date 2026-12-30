import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

// Muchas pruebas abren un zsh de verdad: ni leen el .zshrc de quien las corre ni escriben en su historial.
const ZDOTDIR = mkdtempSync(join(tmpdir(), 'fi-pruebas-zsh-'))
writeFileSync(join(ZDOTDIR, '.zshrc'), "PS1='%% '\n")

export default defineConfig({
  test: {
    env: { ZDOTDIR },
    include: ['packages/*/test/**/*.test.{ts,tsx}', 'apps/*/test/**/*.test.{ts,tsx}'],
    // Las pruebas que abren PTYs esperan a un shell de login real.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    setupFiles: ['./apps/estacion/test/preparar.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'lcov'],
      reportsDirectory: 'dist/coverage',
      include: ['packages/*/src/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}'],
      exclude: ['**/*.d.ts'],
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 90,
        lines: 90,
        'packages/protocol/src/**/*.ts': {
          lines: 95,
          branches: 90,
        },
        'packages/client/src/**/*.ts': {
          lines: 95,
          branches: 90,
        },
        'packages/daemon/src/**/*.ts': {
          lines: 95,
          branches: 90,
        },
      },
    },
  },
})
