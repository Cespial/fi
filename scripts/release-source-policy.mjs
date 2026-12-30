import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function required(environment, name) {
  const value = environment[name]?.trim()
  if (!value) throw new Error(`política de source release bloqueada: falta ${name}`)
  return value
}

function decodePublicKey(encoded) {
  if (
    encoded.length > 128 * 1024 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
  ) {
    throw new Error('ESTACION_RELEASE_SIGNER_PUBLIC_KEY_BASE64 no es base64 canónico y acotado')
  }
  const key = Buffer.from(encoded, 'base64')
  if (key.length < 100 || key.length > 64 * 1024 || !key.includes('-----BEGIN PGP PUBLIC KEY BLOCK-----')) {
    throw new Error('el trust root debe ser una clave pública GPG ASCII-armored acotada')
  }
  return key
}

function primaryFingerprints(colonListing) {
  const fingerprints = []
  let expectsPrimaryFingerprint = false
  for (const line of colonListing.split('\n')) {
    const fields = line.split(':')
    if (fields[0] === 'pub') {
      expectsPrimaryFingerprint = true
    } else if (fields[0] === 'fpr' && expectsPrimaryFingerprint) {
      fingerprints.push(fields[9] ?? '')
      expectsPrimaryFingerprint = false
    } else if (fields[0] === 'sub') {
      expectsPrimaryFingerprint = false
    }
  }
  return fingerprints
}

export async function verifyReleaseSource({ repositoryRoot, environment = process.env, gpgExecutable = 'gpg' }) {
  if (environment.GITHUB_ACTIONS !== 'true') {
    throw new Error('la verificación de source firmada solo se ejecuta en GitHub Actions')
  }
  if (required(environment, 'GITHUB_EVENT_NAME') !== 'push' || required(environment, 'GITHUB_REF_TYPE') !== 'tag') {
    throw new Error('la release requiere un evento push de tag; workflow_dispatch y refs de rama se rechazan')
  }

  const tag = required(environment, 'GITHUB_REF_NAME')
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`tag release inválido: ${tag}`)

  let packageVersion
  try {
    const packageJson = JSON.parse(await readFile(join(repositoryRoot, 'apps/estacion/package.json'), 'utf8'))
    packageVersion = packageJson?.version
  } catch {
    throw new Error('no se pudo leer apps/estacion/package.json para verificar la versión de release')
  }
  if (typeof packageVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(packageVersion)) {
    throw new Error('apps/estacion/package.json no declara una versión de release válida')
  }
  const expectedTag = `v${packageVersion}`
  if (tag !== expectedTag) {
    throw new Error(`el tag release ${tag} no coincide exactamente con apps/estacion/package.json (${expectedTag})`)
  }

  const authorizedFingerprint = required(environment, 'ESTACION_RELEASE_SIGNER_FINGERPRINT')
    .replaceAll(' ', '')
    .toUpperCase()
  if (!/^[0-9A-F]{40}$/.test(authorizedFingerprint)) {
    throw new Error('ESTACION_RELEASE_SIGNER_FINGERPRINT debe ser un fingerprint GPG completo de 40 hexadecimales')
  }
  const publicKey = decodePublicKey(required(environment, 'ESTACION_RELEASE_SIGNER_PUBLIC_KEY_BASE64'))

  const git = async (args, options = {}) =>
    (
      await execFileAsync('/usr/bin/git', ['-C', repositoryRoot, ...args], {
        maxBuffer: 1024 * 1024,
        ...options,
      })
    ).stdout.trim()

  const objectType = await git(['cat-file', '-t', `refs/tags/${tag}`])
  if (objectType !== 'tag') throw new Error(`el tag ${tag} debe ser anotado, no lightweight`)

  const keyring = await mkdtemp(join(tmpdir(), 'estacion-release-gnupg-'))
  await chmod(keyring, 0o700)
  try {
    const keyPath = join(keyring, 'trusted-release-signer.asc')
    await writeFile(keyPath, publicKey, { mode: 0o600 })
    const gpgArgs = ['--batch', '--homedir', keyring]
    const { stdout: listing } = await execFileAsync(
      gpgExecutable,
      [...gpgArgs, '--with-colons', '--import-options', 'show-only', '--import', keyPath],
      { maxBuffer: 1024 * 1024 },
    )
    const fingerprints = primaryFingerprints(listing).map((value) => value.toUpperCase())
    if (fingerprints.length !== 1 || fingerprints[0] !== authorizedFingerprint) {
      throw new Error(
        `el bundle público no contiene exactamente el firmante autorizado ${authorizedFingerprint}; contiene ${fingerprints.join(', ') || 'ninguno'}`,
      )
    }
    await execFileAsync(gpgExecutable, [...gpgArgs, '--import', keyPath], { maxBuffer: 1024 * 1024 })
    let verification
    try {
      verification = await execFileAsync(
        '/usr/bin/git',
        [
          '-C',
          repositoryRoot,
          '-c',
          `gpg.program=${gpgExecutable}`,
          '-c',
          'gpg.format=openpgp',
          'verify-tag',
          '--raw',
          tag,
        ],
        { env: { ...environment, GNUPGHOME: keyring }, maxBuffer: 1024 * 1024 },
      )
    } catch {
      throw new Error(`la firma de ${tag} no pertenece al trust root autorizado`)
    }
    const validSignature = verification.stderr
      .split('\n')
      .map((line) => line.match(/\[GNUPG:\] VALIDSIG ([0-9A-F]+)(?: .* ([0-9A-F]{40}))?$/i))
      .find(Boolean)
    if (!validSignature) throw new Error(`git verify-tag no produjo VALIDSIG para ${tag}`)
    const signer = (validSignature[2] ?? validSignature[1]).toUpperCase()
    if (signer !== authorizedFingerprint) {
      throw new Error(`la firma de ${tag} corresponde a ${signer}, no a ${authorizedFingerprint}`)
    }
  } finally {
    await rm(keyring, { recursive: true, force: true })
  }

  const [head, taggedCommit, trustedMain] = await Promise.all([
    git(['rev-parse', 'HEAD^{commit}']),
    git(['rev-parse', `refs/tags/${tag}^{commit}`]),
    git(['rev-parse', 'refs/remotes/origin/main^{commit}']),
  ])
  if (head !== taggedCommit) throw new Error(`checkout ${head} no coincide con el commit firmado ${taggedCommit}`)
  if (taggedCommit !== trustedMain) {
    throw new Error(`el tag firmado debe apuntar exactamente al tip aprobado de origin/main (${trustedMain})`)
  }
  return { tag, commit: trustedMain, signer: authorizedFingerprint }
}
