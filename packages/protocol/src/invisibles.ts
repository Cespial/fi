/** Texto que no se ve y aun así llega: a un shell, a un agente. Sin nada de Node: también lo usa el renderer. */

/** Lo que no se ve o cambia el orden de lo que se lee. Los selectores de los emojis también están aquí. */
export const INVISIBLE = String.raw`\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}`

/** Un emoji entero lleva dentro signos invisibles que sí le tocan. El segundo caso, para los que Unicode añada después. */
const PIEZA = String.raw`\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?`
const EMOJI = String.raw`\p{RGI_Emoji}|${PIEZA}(?:\u200D${PIEZA})*`
const EMOJI_O_INVISIBLE = new RegExp(String.raw`${EMOJI}|([${INVISIBLE}])`, 'gv')
const ALGUNO = new RegExp(String.raw`(?![\t\n])[${INVISIBLE}]`, 'v')

function cambiar(texto: string, por: (invisible: string) => string): string {
  // Lo corriente es que no haya ninguno.
  if (!ALGUNO.test(texto)) return texto
  return texto.replace(EMOJI_O_INVISIBLE, (hallado, invisible?: string) =>
    invisible === undefined || invisible === '\n' || invisible === '\t' ? hallado : por(invisible),
  )
}

/** Lo que no se vería, a la vista: `⟨U+202E⟩`. Quien lee y el agente ven lo mismo. */
export const conMarcas = (texto: string): string =>
  cambiar(texto, (invisible) => `⟨U+${invisible.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`)

export const sinInvisibles = (texto: string): string => cambiar(texto, () => '')
