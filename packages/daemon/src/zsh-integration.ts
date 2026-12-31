import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { ENVOLTORIOS_ZSH } from './agentes-terminal.js'
import { citar } from './senales-archivos.js'

// Los cuatro archivos de arranque de un zsh -l. Cada uno hace passthrough al
// homónimo del usuario; .zshrc añade además los hooks que emiten OSC 7 (cwd),
// OSC 0 (título) y OSC 133 (dónde empieza y termina cada comando), y los
// envoltorios que dan su integración a los agentes. Se sobreescriben en cada arranque del demonio para que las versiones viejas no
// sobrevivan a una actualización.

const ZSHENV = `# Generado por termd; se sobreescribe en cada arranque. No editar.
# Antes de leer nada del usuario: el encargo es del primer agente de esta terminal,
# no de lo que lancen sus archivos. Sigue como variable de este shell.
[[ -z "\${FI_ARRANQUE-}" ]] || typeset -g +x FI_ARRANQUE
if [[ -f "$ESTACION_USER_ZDOTDIR/.zshenv" ]]; then
  _estacion_shim="$ZDOTDIR"
  ZDOTDIR="$ESTACION_USER_ZDOTDIR"
  source "$ESTACION_USER_ZDOTDIR/.zshenv"
  # Si el .zshenv del usuario no movió ZDOTDIR, volvemos al shim para que zsh
  # siga leyendo nuestro .zshrc; si lo movió a propósito, se respeta.
  [[ "$ZDOTDIR" == "$ESTACION_USER_ZDOTDIR" ]] && ZDOTDIR="$_estacion_shim"
  unset _estacion_shim
fi
`

// Con `if`, no con `&&`: sin el archivo, `&&` dejaba $? en 1 y un prompt con
// `%?` nacía marcando un error que nadie cometió.
function passthrough(nombre: string): string {
  return `# Generado por termd; se sobreescribe en cada arranque. No editar.
if [[ -f "$ESTACION_USER_ZDOTDIR/${nombre}" ]]; then source "$ESTACION_USER_ZDOTDIR/${nombre}"; fi
`
}

// El /etc/zshrc de macOS pone el historial en `${ZDOTDIR:-$HOME}`, que aquí es
// el shim: el usuario no vería el suyo ni encontraría fuera lo que hizo en fi.
// Va antes de su .zshrc, y también después por si él lo deriva de ZDOTDIR.
const HISTORIAL = `if [[ "\${HISTFILE-}" == "$ZDOTDIR"/* ]]; then HISTFILE="$ESTACION_USER_ZDOTDIR/\${HISTFILE#"$ZDOTDIR"/}"; fi
`

const HOOKS = `
# Envoltorios de los agentes, con las opciones de zsh por defecto sean cuales
# sean las del usuario, y sin sus alias.
emulate zsh -o no_aliases -c ${citar(ENVOLTORIOS_ZSH)}

# Hooks de Estación: cwd vivo (OSC 7), título (OSC 0) y marcas de comando
# (OSC 133: A prompt, C salida, D fin con su código). zsh repone $? después de
# cada hook, así que el prompt del usuario sigue viendo el del comando.
_estacion_precmd() {
  # Primera línea: antes de que nada pise $?.
  local _estacion_ret=$?
  if [[ -n "\${_estacion_cmd:-}" ]]; then
    printf '\\e]133;D;%s\\a' "$_estacion_ret"
    unset _estacion_cmd
    # Si el primer comando no lo gastó (la CLI no está), no es para lo que se teclee después.
    unset FI_ARRANQUE
  fi
  # Solo en el primer prompt de la terminal que abre la ventana; un zsh dentro de este no lo repite.
  if [[ -n "\${FI_ENCABEZADO-}" ]]; then
    unset FI_ENCABEZADO
    # zsh acaba de llenar la fila de espacios (PROMPT_SP): sin borrarla, al estrecharse partiría en dos.
    printf '\\r\\e[K\\e[1mφ\\e[0m\\e[2m%s · ⌘K comandos\\e[0m\\n\\n' "\${FI_VERSION:+ v$FI_VERSION}"
  fi
  # En el primer prompt ya se leyó todo lo del usuario, también su .zlogin.
  if (( \${+functions[_fi_envolver]} )); then
    _fi_envolver
    unfunction _fi_envolver
  fi
  local p="\${PWD//\\%/%25}"
  p="\${p// /%20}"
  printf '\\e]7;file://%s%s\\e\\\\' "\${HOST:-localhost}" "$p"
  printf '\\e]0;%s\\a' "\${PWD:t}"
  printf '\\e]133;A\\a'
}
_estacion_preexec() {
  typeset -g _estacion_cmd=1
  printf '\\e]133;C\\a'
  printf '\\e]0;%s\\a' "\${1%% *}"
  _estacion_anotar "$1"
}
# Dice al daemon qué línea se ejecutó, por si se pide repetirla. Por el socket y con
# el token de esta terminal: por la PTY lo podría decir la salida de cualquier programa.
# Sin fork. Una de varias líneas, o tan larga, va vacía: no se puede dejar escrita.
_estacion_anotar() {
  emulate -L zsh -o no_multibyte
  # Si el daemon cierra antes de leer, SIGPIPE mataría el shell. Solo dentro de esta función.
  trap '' PIPE
  [[ -n "\${FI_SENAL_SOCK-}" && -n "\${FI_SENAL_TOKEN-}" && -n "\${ESTACION_SESSION-}" ]] || return 0
  local texto="$1" REPLY
  if [[ "$texto" == *$'\\n'* ]] || (( $#texto > 4096 )); then texto=; fi
  zmodload zsh/net/socket 2>/dev/null && zsocket "$FI_SENAL_SOCK" 2>/dev/null || return 0
  print -r -u $REPLY -- "1 $ESTACION_SESSION $FI_SENAL_TOKEN comando $texto" 2>/dev/null
  exec {REPLY}>&-
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _estacion_precmd
add-zsh-hook preexec _estacion_preexec
# zsh pinta en inverso lo pegado, y lo que se dicta entra como un pegado.
[[ " \${zle_highlight[*]-}" == *" paste:"* ]] || zle_highlight+=(paste:none)
`

/**
 * Prepara ~/.termd/zdot y devuelve las variables de entorno que activan el
 * shim, o null si el shell no es zsh o el disco no coopera. Nunca lanza:
 * quedarse sin integración es aceptable, impedir una sesión no.
 */
export async function zshIntegrationEnv(
  shell: string = process.env.SHELL ?? '/bin/zsh',
  termdDir: string = join(homedir(), '.termd'),
): Promise<Record<string, string> | null> {
  if (basename(shell) !== 'zsh') return null
  const zdot = join(termdDir, 'zdot')
  try {
    await mkdir(zdot, { recursive: true })
    await writeFile(join(zdot, '.zshenv'), ZSHENV)
    await writeFile(join(zdot, '.zprofile'), passthrough('.zprofile'))
    await writeFile(join(zdot, '.zshrc'), HISTORIAL + passthrough('.zshrc') + HISTORIAL + HOOKS)
    await writeFile(join(zdot, '.zlogin'), passthrough('.zlogin'))
  } catch (error) {
    console.warn(`termd: sin integración zsh (${(error as Error).message})`)
    return null
  }
  return {
    ZDOTDIR: zdot,
    ESTACION_USER_ZDOTDIR: process.env.ZDOTDIR ?? homedir(),
  }
}
