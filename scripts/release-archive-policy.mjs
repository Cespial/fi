import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify, TextDecoder } from 'node:util'

const execFileAsync = promisify(execFile)
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ALLOWED_EXTRA_FIELDS = new Set([0x5455, 0x5855])
const UTF8 = new TextDecoder('utf-8', { fatal: true })

export const RELEASE_ARCHIVE_LIMITS = Object.freeze({
  archiveBytes: 1024 * 1024 * 1024,
  expandedBytes: 3 * 1024 * 1024 * 1024,
  centralDirectoryBytes: 64 * 1024 * 1024,
  entries: 50_000,
  pathBytes: 4096,
  extraBytes: 4096,
  symlinkBytes: 4096,
  compressionRatio: 100,
})

function assertContained(parent, candidate, label) {
  const path = relative(parent, candidate)
  if (path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))) return
  throw new Error(`${label} escapó de ${parent}`)
}

async function readExact(handle, length, position, label) {
  const buffer = Buffer.allocUnsafe(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  if (bytesRead !== length) throw new Error(`${label} está truncado`)
  return buffer
}

function decodeUtf8(buffer, label) {
  let value
  try {
    value = UTF8.decode(buffer)
  } catch {
    throw new Error(`${label} no usa UTF-8 válido`)
  }
  if (value.includes('\0')) throw new Error(`${label} contiene NUL`)
  if (
    [...value].some((character) => {
      const code = character.codePointAt(0)
      return code !== undefined && ((code >= 1 && code <= 31) || code === 127)
    })
  ) {
    throw new Error(`${label} contiene caracteres de control`)
  }
  if (value !== value.normalize('NFC') && value !== value.normalize('NFD')) {
    throw new Error(`${label} usa una forma Unicode no canónica`)
  }
  return value
}

function validateExtraFields(buffer, label, limits) {
  if (buffer.length > limits.extraBytes) throw new Error(`${label} excede el límite de metadata extra`)
  let cursor = 0
  while (cursor < buffer.length) {
    if (cursor + 4 > buffer.length) throw new Error(`${label} tiene metadata extra truncada`)
    const id = buffer.readUInt16LE(cursor)
    const length = buffer.readUInt16LE(cursor + 2)
    cursor += 4
    if (cursor + length > buffer.length) throw new Error(`${label} tiene metadata extra truncada`)
    if (!ALLOWED_EXTRA_FIELDS.has(id)) {
      throw new Error(`${label} usa metadata ZIP no permitida 0x${id.toString(16).padStart(4, '0')}`)
    }
    cursor += length
  }
}

function validateEntryName(name, isDirectory) {
  if (name.includes('\\')) throw new Error(`entrada ZIP usa backslash: ${name}`)
  if (name.includes(':')) throw new Error(`entrada ZIP usa dos puntos no permitidos: ${name}`)
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new Error(`entrada ZIP absoluta: ${name}`)
  if (isDirectory !== name.endsWith('/')) throw new Error(`tipo y sufijo de entrada ZIP no coinciden: ${name}`)
  const normalized = isDirectory ? name.slice(0, -1) : name
  const components = normalized.split('/')
  if (
    components.length === 0 ||
    components.some(
      (component) => component === '' || component === '.' || component === '..' || Buffer.byteLength(component) > 255,
    )
  ) {
    throw new Error(`entrada ZIP contiene un componente inseguro: ${name}`)
  }
  if (components[0] !== 'fi.app') throw new Error(`entrada fuera de fi.app: ${name}`)
  if (components.length === 1 && !isDirectory) throw new Error('fi.app debe ser un directorio')
  return normalized
}

function validateSymlinkTarget(name, target) {
  if (target.includes('\0') || target.includes('\\') || target.startsWith('/') || /^[A-Za-z]:/.test(target)) {
    throw new Error(`symlink ZIP inseguro ${name} -> ${target}`)
  }
  const components = target.split('/')
  if (components.some((component) => component === '' || component === '.' || component === '..')) {
    throw new Error(`symlink ZIP inseguro ${name} -> ${target}`)
  }
  const parent = resolve('/', name, '..')
  const destination = resolve(parent, target)
  assertContained('/fi.app', destination, `symlink ZIP ${name}`)
}

function collisionKey(name) {
  return name.normalize('NFD').toUpperCase().toLowerCase()
}

async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function copyArchivePrivately(source, destination, expectedSha256, limits) {
  const sourceStats = await lstat(source)
  if (!sourceStats.isFile() || sourceStats.isSymbolicLink() || sourceStats.size > limits.archiveBytes) {
    throw new Error('el ZIP unsigned no puede copiarse de forma segura')
  }
  const sourceHandle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW)
  let destinationHandle
  try {
    destinationHandle = await open(
      destination,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o400,
    )
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let position = 0
    while (position < sourceStats.size) {
      const { bytesRead } = await sourceHandle.read(
        buffer,
        0,
        Math.min(buffer.length, sourceStats.size - position),
        position,
      )
      if (bytesRead === 0) throw new Error('el ZIP unsigned cambió o quedó truncado durante la copia')
      hash.update(buffer.subarray(0, bytesRead))
      let written = 0
      while (written < bytesRead) {
        const result = await destinationHandle.write(buffer, written, bytesRead - written, position + written)
        if (result.bytesWritten === 0) throw new Error('no se pudo completar la copia privada del ZIP')
        written += result.bytesWritten
      }
      position += bytesRead
    }
    const sourceAfter = await sourceHandle.stat()
    if (sourceAfter.size !== sourceStats.size || sourceAfter.mtimeMs !== sourceStats.mtimeMs) {
      throw new Error('el ZIP unsigned cambió durante la copia privada')
    }
    const copiedSha256 = hash.digest('hex')
    if (copiedSha256 !== expectedSha256) throw new Error('el SHA-256 del ZIP cambió antes de la validación')
    await destinationHandle.chmod(0o400)
    await destinationHandle.sync()
    return copiedSha256
  } finally {
    await destinationHandle?.close()
    await sourceHandle.close()
  }
}

async function writeManifestExclusive(manifestPath, manifest) {
  const parent = dirname(manifestPath)
  const parentStats = await lstat(parent)
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new Error('el directorio del manifest no es regular')
  }
  const handle = await open(
    manifestPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await handle.chmod(0o600)
    await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function assertPrivateArchiveIdentity(path, identity) {
  const stats = await lstat(path)
  if (
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    (stats.mode & 0o222) !== 0 ||
    stats.dev !== identity.dev ||
    stats.ino !== identity.ino ||
    stats.size !== identity.size
  ) {
    throw new Error('la copia privada del ZIP fue sustituida o modificada')
  }
}

export async function validateReleaseArchive(archive, customLimits = {}) {
  const limits = { ...RELEASE_ARCHIVE_LIMITS, ...customLimits }
  if (!isAbsolute(archive)) throw new Error('el ZIP unsigned debe usar una ruta absoluta')
  const inputStats = await lstat(archive)
  if (!inputStats.isFile() || inputStats.isSymbolicLink()) throw new Error('el ZIP unsigned debe ser regular')
  if (inputStats.size <= 0 || inputStats.size > limits.archiveBytes)
    throw new Error('el ZIP unsigned excede su presupuesto')
  await realpath(archive)

  const handle = await open(archive, 'r')
  try {
    const tailLength = Math.min(inputStats.size, 65_557)
    const tailPosition = inputStats.size - tailLength
    const tail = await readExact(handle, tailLength, tailPosition, 'final ZIP')
    let eocdInTail = -1
    for (let cursor = tail.length - 22; cursor >= 0; cursor -= 1) {
      if (tail.readUInt32LE(cursor) !== EOCD_SIGNATURE) continue
      const commentLength = tail.readUInt16LE(cursor + 20)
      if (cursor + 22 + commentLength === tail.length) {
        eocdInTail = cursor
        break
      }
    }
    if (eocdInTail < 0) throw new Error('ZIP sin EOCD canónico')
    const eocd = tail.subarray(eocdInTail, eocdInTail + 22)
    if (eocd.readUInt16LE(4) !== 0 || eocd.readUInt16LE(6) !== 0 || eocd.readUInt16LE(20) !== 0) {
      throw new Error('ZIP multidisco o con comentario no permitido')
    }
    const entriesOnDisk = eocd.readUInt16LE(8)
    const entryCount = eocd.readUInt16LE(10)
    const centralSize = eocd.readUInt32LE(12)
    const centralOffset = eocd.readUInt32LE(16)
    const eocdOffset = tailPosition + eocdInTail
    if (
      entryCount === 0 ||
      entryCount === 0xffff ||
      entriesOnDisk !== entryCount ||
      entryCount > limits.entries ||
      centralSize > limits.centralDirectoryBytes ||
      centralOffset === 0xffffffff ||
      centralSize === 0xffffffff ||
      centralOffset + centralSize !== eocdOffset
    ) {
      throw new Error('directorio central ZIP inválido, Zip64 o fuera de presupuesto')
    }

    const central = await readExact(handle, centralSize, centralOffset, 'directorio central ZIP')
    const entries = []
    const names = new Set()
    const collisions = new Set()
    let expandedBytes = 0
    let cursor = 0
    for (let index = 0; index < entryCount; index += 1) {
      if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
        throw new Error(`entrada ${index + 1} del directorio central es inválida`)
      }
      const madeBy = central.readUInt16LE(cursor + 4)
      const flags = central.readUInt16LE(cursor + 8)
      const method = central.readUInt16LE(cursor + 10)
      const crc = central.readUInt32LE(cursor + 16)
      const compressedSize = central.readUInt32LE(cursor + 20)
      const uncompressedSize = central.readUInt32LE(cursor + 24)
      const nameLength = central.readUInt16LE(cursor + 28)
      const extraLength = central.readUInt16LE(cursor + 30)
      const commentLength = central.readUInt16LE(cursor + 32)
      const disk = central.readUInt16LE(cursor + 34)
      const externalAttributes = central.readUInt32LE(cursor + 38)
      const localOffset = central.readUInt32LE(cursor + 42)
      const end = cursor + 46 + nameLength + extraLength + commentLength
      if (end > central.length || nameLength === 0 || nameLength > limits.pathBytes || commentLength !== 0) {
        throw new Error(`metadata de entrada ZIP ${index + 1} inválida`)
      }
      if (madeBy >> 8 !== 3 || (flags & ~0x0808) !== 0 || ![0, 8].includes(method) || disk !== 0) {
        throw new Error(`entrada ZIP ${index + 1} usa flags, plataforma o compresión no permitidos`)
      }
      if ([compressedSize, uncompressedSize, localOffset].includes(0xffffffff)) {
        throw new Error('Zip64 no está permitido')
      }
      const nameBuffer = central.subarray(cursor + 46, cursor + 46 + nameLength)
      const extra = central.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength)
      const name = decodeUtf8(nameBuffer, `nombre ZIP ${index + 1}`)
      validateExtraFields(extra, `entrada ZIP ${name}`, limits)
      const mode = externalAttributes >>> 16
      const type = mode & 0o170000
      const isDirectory = type === 0o040000
      const isRegular = type === 0o100000
      const isSymlink = type === 0o120000
      if (!isDirectory && !isRegular && !isSymlink) throw new Error(`tipo ZIP no permitido: ${name}`)
      if ((mode & 0o7000) !== 0) throw new Error(`permisos especiales no permitidos: ${name}`)
      const normalizedName = validateEntryName(name, isDirectory)
      const key = collisionKey(normalizedName)
      if (names.has(name) || collisions.has(key)) throw new Error(`entrada ZIP duplicada o con colisión: ${name}`)
      names.add(name)
      collisions.add(key)
      if (isDirectory && (compressedSize !== 0 || uncompressedSize !== 0)) {
        throw new Error(`directorio ZIP con contenido: ${name}`)
      }
      if (isSymlink && (method !== 0 || uncompressedSize === 0 || uncompressedSize > limits.symlinkBytes)) {
        throw new Error(`symlink ZIP no almacenable de forma segura: ${name}`)
      }
      if (
        uncompressedSize > 0 &&
        (compressedSize === 0 || uncompressedSize / compressedSize > limits.compressionRatio)
      ) {
        throw new Error(`entrada ZIP excede el ratio de compresión: ${name}`)
      }
      expandedBytes += uncompressedSize
      if (expandedBytes > limits.expandedBytes) throw new Error('ZIP excede el presupuesto expandido')
      entries.push({
        name,
        nameBuffer,
        flags,
        method,
        crc,
        compressedSize,
        uncompressedSize,
        localOffset,
        isSymlink,
      })
      cursor = end
    }
    if (cursor !== central.length) throw new Error('directorio central ZIP contiene bytes o entradas ocultas')

    let expectedLocalOffset = 0
    for (const entry of [...entries].sort((left, right) => left.localOffset - right.localOffset)) {
      if (entry.localOffset !== expectedLocalOffset) throw new Error(`ZIP contiene gaps o entradas locales ocultas`)
      const local = await readExact(handle, 30, entry.localOffset, `header local ${entry.name}`)
      if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error(`header local inválido: ${entry.name}`)
      const nameLength = local.readUInt16LE(26)
      const extraLength = local.readUInt16LE(28)
      const localName = await readExact(handle, nameLength, entry.localOffset + 30, `nombre local ${entry.name}`)
      const localExtra = await readExact(
        handle,
        extraLength,
        entry.localOffset + 30 + nameLength,
        `metadata local ${entry.name}`,
      )
      validateExtraFields(localExtra, `header local ${entry.name}`, limits)
      const usesDescriptor = (entry.flags & 0x0008) !== 0
      const localIntegrityMatches = usesDescriptor
        ? local.readUInt32LE(14) === 0 && local.readUInt32LE(18) === 0 && local.readUInt32LE(22) === 0
        : local.readUInt32LE(14) === entry.crc &&
          local.readUInt32LE(18) === entry.compressedSize &&
          local.readUInt32LE(22) === entry.uncompressedSize
      if (
        !localName.equals(entry.nameBuffer) ||
        local.readUInt16LE(6) !== entry.flags ||
        local.readUInt16LE(8) !== entry.method ||
        !localIntegrityMatches
      ) {
        throw new Error(`header local y central no coinciden: ${entry.name}`)
      }
      const dataOffset = entry.localOffset + 30 + nameLength + extraLength
      expectedLocalOffset = dataOffset + entry.compressedSize
      if (usesDescriptor) {
        const descriptor = await readExact(handle, 16, expectedLocalOffset, `descriptor ${entry.name}`)
        if (
          descriptor.readUInt32LE(0) !== 0x08074b50 ||
          descriptor.readUInt32LE(4) !== entry.crc ||
          descriptor.readUInt32LE(8) !== entry.compressedSize ||
          descriptor.readUInt32LE(12) !== entry.uncompressedSize
        ) {
          throw new Error(`descriptor ZIP inválido: ${entry.name}`)
        }
        expectedLocalOffset += 16
      }
      if (expectedLocalOffset > centralOffset) throw new Error(`datos ZIP fuera de rango: ${entry.name}`)
      if (entry.isSymlink) {
        const targetBuffer = await readExact(handle, entry.compressedSize, dataOffset, `symlink ${entry.name}`)
        const target = decodeUtf8(targetBuffer, `target de symlink ${entry.name}`)
        validateSymlinkTarget(entry.name, target)
      }
    }
    if (expectedLocalOffset !== centralOffset) throw new Error('ZIP contiene datos locales ocultos')
    return {
      archiveSha256: await sha256File(archive),
      archiveBytes: inputStats.size,
      expandedBytes,
      entryCount,
    }
  } finally {
    await handle.close()
  }
}

function hashRecord(hash, type, path, mode, size, content = undefined) {
  const metadata = Buffer.from(`${type}\0${path}\0${mode.toString(8)}\0${size}\0`, 'utf8')
  hash.update(Buffer.from(`${metadata.length}:`, 'ascii'))
  hash.update(metadata)
  if (content !== undefined) hash.update(content)
}

export async function fingerprintPreparedTree(stage, customLimits = {}) {
  const limits = { ...RELEASE_ARCHIVE_LIMITS, ...customLimits }
  const stageStats = await lstat(stage)
  if (!stageStats.isDirectory() || stageStats.isSymbolicLink())
    throw new Error('staging debe ser un directorio regular')
  const canonicalStage = await realpath(stage)
  const roots = await readdir(canonicalStage)
  if (roots.length !== 1 || roots[0] !== 'fi.app') throw new Error('staging debe contener solo fi.app')
  const app = resolve(canonicalStage, 'fi.app')
  const hash = createHash('sha256')
  let entryCount = 0
  let expandedBytes = 0
  const collisions = new Set()

  async function visit(path) {
    const stats = await lstat(path)
    const name = relative(canonicalStage, path)
    const key = collisionKey(name)
    if (collisions.has(key)) throw new Error(`colisión en staging: ${name}`)
    collisions.add(key)
    entryCount += 1
    if (entryCount > limits.entries) throw new Error('staging excede el límite de entradas')
    if (stats.isSymbolicLink()) {
      const target = await readlink(path)
      validateSymlinkTarget(name, target)
      const canonicalTarget = await realpath(path)
      assertContained(app, canonicalTarget, `symlink preparado ${name}`)
      hashRecord(hash, 'l', name, stats.mode & 0o7777, Buffer.byteLength(target), Buffer.from(target))
      return
    }
    if (stats.isDirectory()) {
      hashRecord(hash, 'd', name, stats.mode & 0o7777, 0)
      const children = await readdir(path)
      for (const child of children.sort((left, right) => Buffer.from(left).compare(Buffer.from(right)))) {
        await visit(resolve(path, child))
      }
      return
    }
    if (!stats.isFile() || stats.nlink !== 1) throw new Error(`entrada preparada no regular o hardlink: ${name}`)
    expandedBytes += stats.size
    if (expandedBytes > limits.expandedBytes) throw new Error('staging excede el presupuesto expandido')
    hashRecord(hash, 'f', name, stats.mode & 0o7777, stats.size)
    for await (const chunk of createReadStream(path)) hash.update(chunk)
  }

  await visit(app)
  return { treeSha256: hash.digest('hex'), entryCount, expandedBytes }
}

export async function prepareReleaseArchive({ archive, stage, manifestPath, expectedArchiveSha256, limits = {} }) {
  const effectiveLimits = { ...RELEASE_ARCHIVE_LIMITS, ...limits }
  if (!/^[0-9a-f]{64}$/.test(expectedArchiveSha256)) throw new Error('SHA-256 esperado inválido')
  const privateDirectory = await mkdtemp(resolve(dirname(stage), '.release-prepare-'))
  const privateStats = await lstat(privateDirectory)
  if (!privateStats.isDirectory() || privateStats.isSymbolicLink() || (privateStats.mode & 0o077) !== 0) {
    throw new Error('no se pudo crear un staging privado 0700')
  }
  const privateArchive = resolve(privateDirectory, 'unsigned.zip')
  let completed = false
  let stageWasPrepared = false
  try {
    await copyArchivePrivately(archive, privateArchive, expectedArchiveSha256, effectiveLimits)
    const privateIdentity = await lstat(privateArchive)
    await assertPrivateArchiveIdentity(privateArchive, privateIdentity)
    const archiveResult = await validateReleaseArchive(privateArchive, effectiveLimits)
    if (archiveResult.archiveSha256 !== expectedArchiveSha256) {
      throw new Error('la copia privada no coincide con el SHA-256 aprobado')
    }
    await execFileAsync('/usr/bin/unzip', ['-tqq', privateArchive], {
      timeout: 15 * 60 * 1000,
      maxBuffer: 1024 * 1024,
    })
    await rm(stage, { recursive: true, force: true })
    await mkdir(stage, { recursive: true, mode: 0o700 })
    stageWasPrepared = true
    await assertPrivateArchiveIdentity(privateArchive, privateIdentity)
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', privateArchive, stage], {
      timeout: 15 * 60 * 1000,
      maxBuffer: 4 * 1024 * 1024,
    })
    await assertPrivateArchiveIdentity(privateArchive, privateIdentity)
    if ((await sha256File(privateArchive)) !== expectedArchiveSha256) {
      throw new Error('la copia privada cambió durante la extracción')
    }
    const tree = await fingerprintPreparedTree(stage, effectiveLimits)
    const manifest = { schemaVersion: 1, ...archiveResult, ...tree }
    await writeManifestExclusive(manifestPath, manifest)
    completed = true
    return manifest
  } finally {
    if (!completed && stageWasPrepared) await rm(stage, { recursive: true, force: true })
    await rm(privateDirectory, { recursive: true, force: true })
  }
}

export async function verifyPreparedRelease({ stage, manifestPath, expectedArchiveSha256, expectedManifestSha256 }) {
  if (!isAbsolute(manifestPath)) throw new Error('manifest de staging debe usar ruta absoluta')
  const manifestStats = await lstat(manifestPath)
  if (!manifestStats.isFile() || manifestStats.isSymbolicLink() || (manifestStats.mode & 0o077) !== 0) {
    throw new Error('manifest de staging debe ser regular 0600')
  }
  if (!/^[0-9a-f]{64}$/.test(expectedManifestSha256) || (await sha256File(manifestPath)) !== expectedManifestSha256) {
    throw new Error('manifest de staging cambió después de su generación')
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const keys = Object.keys(manifest).sort().join(',')
  if (
    keys !== 'archiveBytes,archiveSha256,entryCount,expandedBytes,schemaVersion,treeSha256' ||
    manifest.schemaVersion !== 1 ||
    !Number.isSafeInteger(manifest.archiveBytes) ||
    manifest.archiveBytes <= 0 ||
    !Number.isSafeInteger(manifest.expandedBytes) ||
    manifest.expandedBytes < 0 ||
    !Number.isSafeInteger(manifest.entryCount) ||
    manifest.entryCount <= 0 ||
    !/^[0-9a-f]{64}$/.test(manifest.archiveSha256) ||
    !/^[0-9a-f]{64}$/.test(manifest.treeSha256) ||
    !/^[0-9a-f]{64}$/.test(expectedArchiveSha256) ||
    manifest.archiveSha256 !== expectedArchiveSha256
  ) {
    throw new Error('manifest de staging inválido o no corresponde al artefacto verificado')
  }
  const actual = await fingerprintPreparedTree(stage)
  if (
    actual.treeSha256 !== manifest.treeSha256 ||
    actual.entryCount !== manifest.entryCount ||
    actual.expandedBytes !== manifest.expandedBytes
  ) {
    throw new Error('staging cambió después de su extracción validada')
  }
  return manifest
}
