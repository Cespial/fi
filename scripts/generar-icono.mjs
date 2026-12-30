import { spawnSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { root } from './packaging-paths.mjs'

// Regenera el icono de fi desde los SVG de apps/estacion/build/icono/.
if (process.platform !== 'darwin') throw new Error('iconutil solo está disponible en macOS')

const build = resolve(root, 'apps/estacion/build')
const fuentes = join(build, 'icono')
const iconset = join(fuentes, 'fi.iconset')

async function exportar(fuente, lado, destino) {
  const svg = await readFile(join(fuentes, fuente))
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: lado }, font: { loadSystemFonts: false } }).render()
  await writeFile(destino, png.asPng())
}

await rm(iconset, { recursive: true, force: true })
await mkdir(iconset, { recursive: true })
for (const puntos of [16, 32, 128, 256, 512]) {
  // Por debajo de 128 puntos el trazo del grande se perdería.
  const fuente = puntos <= 32 ? 'fi-icono-pequeno.svg' : 'fi-icono.svg'
  // A 16 px reales cada trazo tiene que caer en píxeles enteros.
  const exacta = puntos === 16 ? 'fi-icono-16.svg' : fuente
  await exportar(exacta, puntos, join(iconset, `icon_${puntos}x${puntos}.png`))
  await exportar(fuente, puntos * 2, join(iconset, `icon_${puntos}x${puntos}@2x.png`))
}
const icns = join(build, 'icon.icns')
const { status } = spawnSync('/usr/bin/iconutil', ['-c', 'icns', '-o', icns, iconset], { stdio: 'inherit' })
if (status !== 0) throw new Error(`iconutil terminó con código ${status}`)

// El Dock en desarrollo: `app.dock.setIcon` no lee .icns.
await exportar('fi-icono.svg', 512, join(fuentes, 'fi-dock.png'))
await exportar('fi-plantilla.svg', 16, join(fuentes, 'fiTemplate.png'))
await exportar('fi-plantilla.svg', 32, join(fuentes, 'fiTemplate@2x.png'))
console.log(`icono generado: ${icns}`)
