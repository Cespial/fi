import { mirar, type Peticion } from './mirar.js'

// Vive lo que dura una mirada: quien lo lanza lo mata si no contesta a tiempo.
process.parentPort.once('message', ({ data }: { data: Peticion }) => {
  process.parentPort.postMessage(mirar(data))
})
