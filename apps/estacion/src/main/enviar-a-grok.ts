import { app, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { validarIpcDesdeRenderer } from '../shared/ipc-seguro.js'

/** https://docs.grok.com/grok-bot/deep-links.md: lo deja escrito en el bot principal, sin enviarlo. */
export function urlDeGrok(texto: string): string {
  return `grokbot://app/v1/prompt?text=${encodeURIComponent(texto)}`
}

let registrado = false

export function registrarEnvioAGrok(esConfiable: (evento: IpcMainInvokeEvent) => boolean): void {
  if (registrado) return
  registrado = true
  const comprobar = (canal: string, evento: IpcMainInvokeEvent, args: unknown[]) => {
    if (!esConfiable(evento) || !validarIpcDesdeRenderer(canal, args)) throw new Error('mensaje IPC inválido')
  }
  ipcMain.handle('estacion:grok-disponible', (evento, ...args: unknown[]) => {
    comprobar('estacion:grok-disponible', evento, args)
    return app.getApplicationNameForProtocol('grokbot://') !== ''
  })
  ipcMain.handle('estacion:enviar-a-grok', async (evento, ...args: unknown[]) => {
    comprobar('estacion:enviar-a-grok', evento, args)
    await shell.openExternal(urlDeGrok(args[0] as string))
  })
}
