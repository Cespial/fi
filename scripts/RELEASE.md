# Release macOS arm64

`npm run package:dir` sigue siendo la ruta unsigned para desarrollo. No usa certificados ni notarización. El workflow de release tampoco publica ni actualiza aplicaciones: entrega evidencia descargable para que el owner decida la publicación.

La release privilegiada se inicia manualmente desde la versión revisada de `.github/workflows/release-macos.yml` en la rama protegida `main`. El input es un tag semver anotado y firmado, por ejemplo `v0.0.1`. El verifier exige que:

- el workflow en ejecución sea exactamente el tip de `origin/main`;
- el tag sea anotado, coincida con la versión y apunte al mismo tip de `main`;
- la firma GPG corresponda al fingerprint y clave pública configurados fuera del repositorio.

No se crean tags ni releases desde el workflow.

## Fronteras de ejecución

La pipeline usa tres runners sucesivos:

1. `verify-release-source` carga la policy confiable de `main`, trata el tag como dato no confiable y no accede a secretos.
2. `build-release-candidate` obtiene el commit inmutable ya verificado y, todavía sin environment ni secretos, ejecuta `npm ci`, `npm run check`, el E2E Electron completo sobre ese mismo SHA, paquete unsigned, inspección, smoke, archivo y SBOM. Publica un artefacto intermedio inmutable durante un día y expone su SHA-256.
3. `build-sign-notarize` es un runner fresco protegido por `macos-release`. Solo obtiene la policy confiable, descarga el ZIP unsigned y el SBOM con `actions/download-artifact` fijado a commit, comprueba forma y SHA-256, valida el manifiesto ZIP y lo extrae sin credenciales. Entonces solicita las credenciales Apple.

Antes de extraer, la policy copia el ZIP mediante `O_NOFOLLOW`/`O_EXCL` a un directorio privado `0700`, lo deja read-only, verifica inode, tamaño y SHA-256, y compara headers locales con el directorio central. Rechaza rutas absolutas o con traversal/backslash/NUL, nombres Unicode que no sean NFC/NFD, entradas ocultas o duplicadas, colisiones Unicode/case-insensitive, tipos especiales, hardlinks, symlinks externos y archivos fuera de `fi.app`. También aplica presupuestos de tamaño, ratio de compresión y número de entradas. Solo esa copia privada validada llega a `unzip -t` y `ditto`; su identidad y hash se revisan otra vez después. Tras extraer a `dist/mac-arm64`, la policy vuelve a comprobar tipos y symlinks, rechaza hardlinks y genera un fingerprint de contenido y metadata. El manifest se crea de forma exclusiva con `O_NOFOLLOW`, modo `0600` y `fsync`. El signer solo acepta ese staging si SHA-256 del manifest, SHA-256 del archivo y fingerprint siguen intactos; nunca abre ni extrae el ZIP.

El runner privilegiado no ejecuta `npm ci`, lifecycle scripts, scripts del checkout candidato ni caches. Certificado y P8 existen únicamente dentro de un solo paso: ese paso revalida el staging preparado, importa un keychain efímero, firma todos los Mach-O arm64 y bundles con la policy de `main`, notariza/staplea aplicación y DMG, valida Gatekeeper y genera checksums/provenance. Un `trap` elimina el keychain, certificado y P8 antes de las acciones posteriores de attest y upload.

Los resultados esperados son:

- `fi-<version>-macos-arm64.dmg`;
- `fi-<version>-macos-arm64.zip`;
- `SHA256SUMS`;
- SBOM CycloneDX;
- provenance local in-toto/SLSA;
- attestations de GitHub para DMG y ZIP.

## Protección obligatoria de GitHub

Antes de habilitar el workflow se debe crear el environment `macos-release` con:

- al menos un required reviewer distinto de quien inició la ejecución;
- `Prevent self-review` activado;
- deployment branch rule limitada a la rama protegida `main` (no a tags);
- los ocho secretos siguientes como **environment secrets**, nunca repository secrets;
- protección de `main` que impida pushes directos y exija revisión.

Secretos del environment:

- `MACOS_DEVELOPER_ID_APPLICATION`;
- `MACOS_CERTIFICATE_P12_BASE64`;
- `MACOS_CERTIFICATE_PASSWORD`;
- `MACOS_TEMP_KEYCHAIN_PASSWORD`;
- `APPLE_TEAM_ID`;
- `APPLE_API_KEY_ID`;
- `APPLE_API_ISSUER`;
- `APPLE_API_KEY_P8_BASE64`.

También deben existir dos variables públicas de repositorio u organización, administradas fuera del tag:

- `RELEASE_SIGNER_GPG_FINGERPRINT`: fingerprint completo de 40 hexadecimales de la clave primaria autorizada;
- `RELEASE_SIGNER_GPG_PUBLIC_KEY_BASE64`: export ASCII-armored de esa única clave pública, codificado en base64.

La clave privada GPG nunca se almacena en el repositorio ni en estas variables. La rotación exige actualizar ambas variables mediante un administrador y revisar el fingerprint por un canal independiente.

El reviewer del environment debe comprobar tag, commit, fingerprint, resultado del job sin secretos y SHA-256 del artefacto antes de liberar credenciales. La release permanece bloqueada hasta provisionar el environment y una identidad Developer ID válida; no existe fallback unsigned ni “skip notarization”.

## Uso local y verificación

El orquestador local histórico sigue disponible para una release controlada desde un árbol limpio:

```sh
npm run release:macos
```

Variables locales obligatorias:

- `ESTACION_MAC_IDENTITY`: identidad completa `Developer ID Application: … (TEAMID)`;
- `APPLE_TEAM_ID`: Team ID de 10 caracteres incluido en la identidad;
- `APPLE_API_KEY`: ruta absoluta a un archivo regular `0600` llamado `AuthKey_<APPLE_API_KEY_ID>.p8`;
- `APPLE_API_KEY_ID`: Key ID de 10 caracteres;
- `APPLE_API_ISSUER`: Issuer UUID de App Store Connect;
- `CSC_KEYCHAIN`: opcional, para limitar la búsqueda del certificado.

No se admite combinar API key con Apple ID/password ni perfiles guardados de `notarytool`. El preflight consulta `notarytool history` sin crear una submission y exige árbol Git limpio.

La evidencia local se verifica sin credenciales:

```sh
node scripts/verify-release-evidence.mjs
```

Firma, notarización, tickets y Gatekeeper se verifican con:

```sh
node scripts/verify-release-macos.mjs
```

Una attestación descargada puede comprobarse con GitHub CLI:

```sh
gh attestation verify dist/fi-0.0.1-macos-arm64.dmg --repo OWNER/REPO
```
