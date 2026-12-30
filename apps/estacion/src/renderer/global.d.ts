/// <reference types="vite/client" />
import type { EstacionApi } from '../preload/index.js'

declare global {
  interface Window {
    estacion: EstacionApi
  }
}
