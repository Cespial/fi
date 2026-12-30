const CONTROL_BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * El patch autoritativo conserva sus bytes para el hash/consentimiento. Esta
 * representación reemplaza únicamente controles bidi invisibles para que no
 * puedan invertir visualmente rutas, signos o líneas durante la revisión.
 */
export function patchVisible(value: string): string {
  return value.replace(CONTROL_BIDI, (control) => `[U+${control.codePointAt(0)!.toString(16).toUpperCase()}]`)
}
