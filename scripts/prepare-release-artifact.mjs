import { isAbsolute, resolve } from 'node:path'
import { root } from './packaging-paths.mjs'
import { prepareReleaseArchive } from './release-archive-policy.mjs'

const archive = process.argv[2]
if (!archive || !isAbsolute(archive)) {
  throw new Error('uso: prepare-release-artifact.mjs <absolute-unsigned.zip>')
}
const expectedArchive = resolve(root, 'dist/fi-macos-arm64-unsigned.zip')
if (archive !== expectedArchive) throw new Error(`el ZIP unsigned debe estar en ${expectedArchive}`)
const expectedArchiveSha256 = process.env.EXPECTED_ARCHIVE_SHA256?.trim()
if (!expectedArchiveSha256 || !/^[0-9a-f]{64}$/.test(expectedArchiveSha256)) {
  throw new Error('EXPECTED_ARCHIVE_SHA256 es obligatorio y debe ser SHA-256 hexadecimal')
}

const result = await prepareReleaseArchive({
  archive,
  stage: resolve(root, 'dist/mac-arm64'),
  manifestPath: resolve(root, 'dist/release-archive-manifest.json'),
  expectedArchiveSha256,
})
console.log(
  `artefacto preparado sin credenciales: ${result.entryCount} entradas, ${result.expandedBytes} bytes, ${result.archiveSha256}`,
)
