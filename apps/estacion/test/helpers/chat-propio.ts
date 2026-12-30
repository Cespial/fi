import { act } from '@testing-library/react'
import { CONFIG_POR_DEFECTO } from '../../src/shared/config-tipos.js'

type Emitir = (canal: string, ...args: unknown[]) => void

/**
 * Enciende la vista de chat propia, oculta por defecto, como lo haría
 * `"chatPropio": true` en el archivo de configuración.
 */
export function conChatPropio({ emit }: { emit: Emitir }): void {
  act(() => emit('config', { ...CONFIG_POR_DEFECTO, chatPropio: true }))
}

/** Además deja a la vista el borrador, al que solo se llega con «Nuevo chat». */
export function conBorradorDeChat(station: { emit: Emitir }): void {
  conChatPropio(station)
  act(() => station.emit('menu', 'nueva'))
}
