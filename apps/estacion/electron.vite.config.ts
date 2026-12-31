import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

// Los paquetes del monorepo se distribuyen como fuente TypeScript, así que NO
// pueden quedar externalizados: Electron intentaría cargarlos en tiempo de
// ejecución con el type stripping de Node, que rechaza las propiedades de
// parámetro del constructor y no reescribe los imports `.js` a `.ts`. Se
// empaquetan dentro del bundle en vez de resolverse en runtime.
const paquetesDelMonorepo = ['@estacion/client', '@estacion/protocol']
const CSP_PRODUCCION =
  "default-src 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'"

function cspProduccionPlugin() {
  return {
    name: 'estacion-csp-produccion',
    apply: 'build' as const,
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: CSP_PRODUCCION,
          },
          injectTo: 'head-prepend' as const,
        },
      ]
    },
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: paquetesDelMonorepo })],
    build: {
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          // Un hilo aparte: se carga por su archivo.
          conversaciones: 'src/main/conversaciones/trabajador.ts',
          // Un proceso aparte, por lo mismo.
          encargos: 'src/main/encargos/proceso.ts',
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: paquetesDelMonorepo })],
    build: {
      rollupOptions: {
        output: {
          // El sandbox de Chromium carga el preload mediante su wrapper CommonJS.
          format: 'cjs',
          entryFileNames: 'index.cjs',
        },
      },
    },
  },
  renderer: { plugins: [react(), cspProduccionPlugin()] },
})
