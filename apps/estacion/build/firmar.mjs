import { resolve } from 'node:path'
import { signAsync } from '@electron/osx-sign'

const deDictado = resolve(import.meta.dirname, 'entitlements.dictado.plist')

/** La firma de electron-builder, salvo que `fi-dictado` lleva sus propios permisos y no los heredados de Electron. */
export default function firmar(opciones) {
  const dictado = resolve(opciones.app, 'Contents/Resources/dictado/fi-dictado')
  return signAsync({
    ...opciones,
    optionsForFile: (archivo) => ({
      ...opciones.optionsForFile(archivo),
      ...(archivo === dictado && { entitlements: deDictado }),
    }),
  })
}
