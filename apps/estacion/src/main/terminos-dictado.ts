/**
 * El motor escribe como suena lo que no conoce: «Tribay», «conmit», «kodex». Aquí se
 * cambia por el término del vocabulario que suena igual. Solo se tocan palabras que no
 * están en el diccionario de macOS (`raras`): por eso «con mi cuenta», «cómic» o
 * «tribal» no pueden cambiar nunca, aunque se parezcan.
 */

export const TERMINOS_DE_FABRICA = [
  ...['commit', 'push', 'pull request', 'merge', 'rebase', 'branch', 'worktree', 'runner', 'deploy', 'prompt'],
  ...['token', 'daemon', 'backend', 'frontend', 'script', 'Claude', 'Codex', 'Grok', 'Gemini', 'GitHub', 'Vercel'],
  'TypeScript',
]

/** Cómo suenan en español los que no se dicen como se escriben. */
const SUENAN = new Map([
  ['push', ['puch', 'puz']],
  ['merge', ['merch']],
  ['rebase', ['ribeis']],
  ['worktree', ['uorktri', 'guorktri', 'voltri', 'vortri']],
  ['runner', ['raner']],
  ['deploy', ['diploi']],
  ['daemon', ['daimon', 'dimon']],
  ['backend', ['baken']],
  ['frontend', ['fronten']],
  ['prompt', ['promp', 'promt']],
  ['Claude', ['clod']],
  ['Gemini', ['yemini']],
  ['GitHub', ['guitjab']],
])

/** Dos palabras inglesas bien escritas que juntas no son español ni otra cosa. */
const JUNTAS: Array<[RegExp, string]> = [
  [/(?<![\p{L}\p{N}_])(?:pool|pul|poll|bull) request(?![\p{L}\p{N}_])/giu, 'pull request'],
  [/(?<![\p{L}\p{N}_])work tree(?![\p{L}\p{N}_])/giu, 'worktree'],
  [/(?<![\p{L}\p{N}_])type script(?![\p{L}\p{N}_])/giu, 'TypeScript'],
  [/(?<=(?<![\p{L}\p{N}_])(?:haz|hacer|haga|hagas) (?:un )?)bush(?![\p{L}\p{N}_])/giu, 'push'],
  [/(?<![\p{L}\p{N}_])git hub(?![\p{L}\p{N}_])/giu, 'GitHub'],
]

/** Con menos letras, un sonido de diferencia ya es otra palabra. */
const MINIMO_PARECIDO = 6

/** Lo que oye quien habla español: `b` y `v`, `k` y `c`, `y` e `i`, dobles y mudas dan lo mismo. */
export function comoSuena(palabra: string): string {
  return palabra
    .toLowerCase()
    .replace(/ñ/g, 'ny')
    .normalize('NFD')
    .replace(/[^a-z0-9]/g, '')
    .replace(/[sc]h/g, '1')
    .replace(/h/g, '')
    .replace(/ee/g, 'i')
    .replace(/qu(?=[ei])|ck|q/g, 'k')
    .replace(/c(?=[ei])|z/g, 's')
    .replace(/c/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/v/g, 'b')
    .replace(/y/g, 'i')
    .replace(/n(?=[mbp])/g, 'm')
    .replace(/(.)\1+/g, '$1')
}

/** Una letra de más, de menos o cambiada, nunca la primera. */
function seParecen(una: string, otra: string): boolean {
  if (una[0] !== otra[0] || Math.abs(una.length - otra.length) > 1) return false
  let i = 0
  while (i < una.length && una[i] === otra[i]) i++
  const [a, b] = [una.slice(i), otra.slice(i)]
  return a.slice(1) === b.slice(1) || a.slice(1) === b || a === b.slice(1)
}

export function reconocerTerminos(texto: string, vocabulario: string[], raras: string[]): string {
  const sonidos = new Map<string, string>()
  for (const termino of vocabulario) {
    if (termino.includes(' ')) continue
    for (const forma of [termino, ...(SUENAN.get(termino) ?? [])]) {
      const sonido = comoSuena(forma)
      // Dos términos que suenan igual: gana el primero, que es el más propio.
      if (sonido !== '' && !sonidos.has(sonido)) sonidos.set(sonido, termino)
    }
  }
  const propios = new Map(vocabulario.map((termino) => [termino.toLowerCase(), termino]))
  const desconocidas = new Set(raras.map((palabra) => palabra.toLowerCase()))

  const reconocer = (palabra: string): string => {
    const minuscula = palabra.toLowerCase()
    const propio = propios.get(minuscula)
    if (propio !== undefined) return propio === propio.toLowerCase() ? palabra : propio
    if (!desconocidas.has(minuscula)) return palabra
    const sonido = comoSuena(palabra)
    const igual = sonidos.get(sonido)
    if (igual !== undefined) return igual
    const plural = sonido.endsWith('s') ? sonidos.get(sonido.slice(0, -1)) : undefined
    if (plural !== undefined) return `${plural}s`
    // «engovia», «degovia»: la preposición se pegó al nombre.
    const pegada = /^(en|de)(.+)$/.exec(sonido)
    const nombre = pegada === null ? undefined : sonidos.get(pegada[2]!)
    if (nombre !== undefined) return `${minuscula.slice(0, 2)} ${nombre}`
    // «mergea» o «commiteado» no son un término mal oído: se dijeron así.
    const parecidos = new Set<string>()
    for (const [otro, termino] of sonidos) {
      if (sonido.startsWith(otro)) return palabra
      if (otro.length >= MINIMO_PARECIDO && seParecen(sonido, otro)) parecidos.add(termino)
    }
    return parecidos.size === 1 ? [...parecidos][0]! : palabra
  }

  return JUNTAS.reduce((corregido, [oido, dicho]) => corregido.replace(oido, dicho), texto).replace(
    /[\p{L}\p{N}]+/gu,
    reconocer,
  )
}
