# fi: guía de uso

fi es una terminal. En reposo solo se ve la terminal y un pie de una línea; todo lo demás sale en una franja
abajo cuando lo pides.

## Lo esencial

| Atajo  | Qué hace                                                                        |
| ------ | ------------------------------------------------------------------------------- |
| ⌘K     | Comandos                                                                        |
| ⌘P     | Proyectos: sus agentes, procesos y bucles. Escribiendo, también conversaciones  |
| ⌘J     | Abrir un agente (Claude, Codex, Gemini…) en una terminal nueva                  |
| ⌘T     | Terminal nueva                                                                  |
| ⌘D     | Dividir a la derecha · ⇧⌘D abajo · ⌥⌘W cierra el panel (la terminal sigue viva) |
| ⌥⌘←→↑↓ | Mover el foco entre paneles · ⇧⌘↵ amplía el panel y lo devuelve                 |
| ⌘U     | La mesa: todos los agentes, y responderles sin ir a su terminal                 |
| ⌃Tab   | Volver a la terminal anterior                                                   |
| ⌘1…⌘9  | Ir a una terminal · ⌘B muestra la lista                                         |
| ⌘↑ ⌘↓  | Saltar al comando anterior o siguiente                                          |
| ⇧⌘C    | Copiar la selección o, si no hay, la salida del último comando                  |
| ⌥⌘R    | Repetir el último comando en un panel al lado (queda escrito; lo envías tú)     |
| ⌘ dcha | Mantenerla para dictar; dos toques, manos libres (ver «Dictar»)                 |
| ⌘F     | Buscar · ⌘L limpiar · ⌘W terminar el proceso                                    |

En los menús de la franja: `↵` abre, `⌘↵` abre al lado, `←` y `esc` vuelven al paso anterior; en el primero, `esc` cierra.

## Agentes

- Se abren con su propia CLI y sus permisos normales. fi nunca añade banderas que los omitan.
- El pie dice si trabaja o te necesita; si no estás mirando esa terminal, llega una notificación de macOS.
  Con Claude abierto desde fi el estado es exacto.
- Un programa que diga su estado con OSC 7501 (Claude Code desde la 2.1.295) lo muestra también tecleado a mano, en
  bash y **dentro de `ssh`**: trabaja, te necesita, terminó o falló. Si no lo emite, con Codex solo se sabe que pide
  atención, y con Grok, que pita.
- Grok sale en ⌘J de fábrica. Si tu `~/.fi/config.json` define `agentes`, solo salen esos: añádelo ahí. fi no lo instala ni toca
  su configuración.
- ⇧↵ baja de línea sin enviar. ⌘V con una imagen y soltar archivos llegan a la CLI.
- Pegar varias líneas en Claude, Codex o zsh no pregunta: las reciben como texto. fi avisa si el programa no distingue un
  pegado, porque cada línea sería una orden, y siempre que traiga caracteres invisibles.
- ⌘W no pregunta en un prompt vacío. Con algo escrito o corriendo, sí.

### Seguir un Claude desde el móvil

`"remoto": true` en un agente de Claude de `~/.fi/config.json` lo abre con `--remote-control`: la misma sesión se sigue
desde claude.ai o la app. Viene apagado, y el pie dice `remoto` mientras corre. **La conversación, con lo que hacen las
herramientas, pasa por los servidores de Anthropic y se guarda allí**; los archivos y la ejecución siguen en tu Mac. No se
aplica a los bucles ni a lo que tecleas a mano. Pide haber iniciado sesión con una cuenta de claude.ai.

## La mesa (⌘U)

Una fila por agente: primero quien te necesita, luego quien terminó sin que lo vieras, lo que dejaron las rutinas, quien
trabaja y quien está en reposo. Debajo del campo, lo último que dijo el elegido, en vivo. También la abre el clic en
«te necesita» o en «pendientes».

- **Escribe o dicta (⌘ derecha) y `↵`:** le llega y se envía, sin moverte de donde estás. `⇧↵` baja de línea. Después pasa al
  siguiente que te necesita y, si no queda ninguno, se cierra.
- **Un permiso o una pregunta no se contestan aquí:** `↵` te deja frente al diálogo, en su terminal. `⌘U ↵` basta.
- Claude encola lo que recibe mientras trabaja. A Codex y a los demás se les escribe cuando terminan. Mientras tanto, donde
  iría el campo pone `está trabajando`; si hay algo a medias en el suyo, `tiene algo escrito`.
- Codex también te necesita cuando, al abrir, pregunta si confías en la carpeta o en sus hooks.
- `↑ ↓` cambian de fila y cada una guarda lo que llevabas escrito, también si cierras la mesa: la fila dice `sin enviar`. `⌘↵` va a la terminal; `⌫`, con el campo vacío, la da por
  vista. ⌘U otra vez va a la primera que te necesita.
- **«cambió mientras escribías»:** no se envió nada. Lee lo nuevo y vuelve a pulsar `↵`.
- **«no llegó»:** el texto no se vio en su campo y no se pulsó Enter. Sigue en la mesa, y puede haber quedado también en su terminal: mírala.
- **«no se sabe si llegó»:** se cortó la conexión. Antes de repetirlo, `⌘↵` para mirar.
- Si la terminal elegida se cierra, su fila se queda con tu texto y dice `se cerró`; no pasa a otra hasta que tú elijas.
- Dos agentes del mismo proyecto se distinguen por el título de su conversación o por su `⌘n`.
- Donde pone `↵ ir` no se puede responder: un shell, un bucle, uno de solo lectura, dentro de `ssh` o `tmux`, un agente con
  algo escrito en su campo (también una orden vieja que trajo ↑) o en una pantalla que fi no reconoce. Lo que empieza por `!`
  tampoco se manda: sería una orden para el shell.

## Dictar

Mantén **⌘ derecha**, habla cuando el pie diga `dictando` y suéltala: el texto queda escrito en la terminal, sin Enter.
Con **dos toques** quedas en manos libres hasta el siguiente toque; también «Dictar» en ⌘K. `esc` cancela y no escribe nada.
⌘ derecha con otra tecla sigue siendo un atajo.

- Si sales de fi con ⌘ abajo (⌘Tab), no se escribe: lo que llevaras dicho queda para copiar.
- En la mesa se dicta en su campo, y tampoco se envía solo.
- Se escribe donde empezaste, aunque cambies de terminal. Si ya no se puede, la franja guarda el texto y ofrece copiarlo.
- Sirve igual con Claude, Codex, Grok, el shell y dentro de `ssh`. El audio se transcribe en el Mac, no se guarda ni sale de él.
- Pide macOS 26 y el modelo de voz del idioma: lo instala macOS al activar Ajustes del Sistema › Teclado › Dictado.
- La primera vez macOS pide permiso para el micrófono; acéptalo y vuelve a mantener la tecla.
- Termina solo a los 10 minutos y, en manos libres, tras un minuto sin voz.

Los nombres de tus proyectos, procesos y agentes ya los reconoce, y también commit, push, worktree, deploy y otros: si el
motor escribe «conmit» o «kodex», sale `commit` o `Codex`. Solo cambia palabras que no están en el diccionario del Mac;
«hazlo con mi cuenta» se queda como está. Lo que siga oyendo mal se arregla en `~/.fi/config.json`: `vocabulario` son
términos de una palabra que se escriben más o menos como suenan, y `correcciones`, lo que oye → lo que dijiste. Una
corrección se aplica siempre: `"cómic": "commit"` te dejaría sin cómics.

```json
"dictado": {
  "idioma": "es-MX",
  "vocabulario": ["Almagre"],
  "correcciones": { "merch": "merge", "al magre": "Almagre" }
}
```

### Hablarle a otro agente

Desde cualquier terminal, di a quién va: «dile a Facturas que corra las pruebas», «pregúntale a Notas por qué falla», «pídele a
Codex de Tienda un resumen», «Tienda, revisa el PR». Se abre la mesa con ese agente y el encargo escrito: `↵` lo envía, `esc`
devuelve la frase a donde dictabas, con lo que le hayas añadido. Si no hay agente abierto en ese proyecto, `↵` lo abre con el encargo.

Solo con nombres de tu configuración y al principio de la frase. «El informe de Facturas quedó bien» se escribe como siempre.

## Proyectos e informe de arranque

Un proyecto es una carpeta con lo que abres en ella: agentes, comandos y pruebas. De ahí salen el informe de arranque, la
mesa por proyecto, hablarle por su nombre y los intentos.

**Añadir uno:** entra en su carpeta con `cd`, pulsa ⌘P y elige la última fila, «Añadir … como proyecto». fi enseña lo que va a
escribir y `↵` lo añade. **Quitarlo:** en ⌘P, `⌫` sobre él y `↵`. Sale de fi; su carpeta y sus terminales no se tocan.

- Si estás dentro de un repositorio de Git, se añade su raíz. La carpeta personal y la raíz de un disco no se ofrecen.
- Propone solo lo evidente, sin ejecutar nada: Claude y Codex si los encuentra; `dev` y `test` de `package.json`, con el gestor de
  su lockfile; `cargo test`, `go test ./...`, `pytest`, o `dev` y `test` de un Makefile. Unas pruebas que se quedan mirando
  (`vitest` a secas, `--watch`) no se proponen.
- fi escribe solo ese proyecto en `~/.fi/config.json` y deja lo demás como estaba. Lo de antes queda en
  `~/.fi/config.json.anterior`, una sola copia: la del último cambio.
- Si el archivo tiene comentarios, un error de sintaxis o permisos que no son de fiar, no lo toca: dice por qué y te deja copiar el
  proyecto para pegarlo tú.

Lo demás se edita en el archivo: ⌘K → «Abrir configuración» (hay un ejemplo en [`ejemplos/config.json`](../ejemplos/config.json)). Cada
proyecto tiene una carpeta, procesos (un comando o un agente) y bucles.

Si hay un texto `arranque`, al abrir un agente desde ⌘P recibe ese encargo: leer la memoria compartida y decir
qué se hizo, qué espera tu decisión y qué propone. `⌥↵` lo abre sin informe.

## Retomar una conversación

⌘P y escribe de qué se habló: `iva retefuente`. Debajo de los proyectos salen las conversaciones de Claude Code y de Codex
donde se dijo eso, de cualquier día. `↵` abre una terminal en su carpeta con la línea que la reanuda **escrita y sin enviar**.

- Tienen que estar todas las palabras. Da igual tildes y mayúsculas, y basta con el principio de cada una.
- Primero las que lo dicen en su primer encargo, su título o su carpeta; luego el resto, las recientes antes.
- Con un proyecto elegido, solo las suyas.
- Si ya está abierta en fi, o escrita y sin enviar, `↵` te lleva a ella. Si su carpeta ya no existe, lo dice y abre en la personal.
- No salen las de subagentes ni las que corrió otro programa (`claude -p`, `codex exec`, automatizaciones).
- Codex comprime sus conversaciones viejas, y leerlas tarda: van al final, y a los 5 segundos se deja de buscar.
- Mira la carpeta de cada CLI (`~/.claude`, `~/.codex`, o la de `CLAUDE_CONFIG_DIR` y `CODEX_HOME`) y las de tus otras cuentas de
  Claude (`~/.claude-…`). Una conversación solo existe en su cuenta, y la línea la dice: `CLAUDE_CONFIG_DIR=… claude --resume …`.

fi lee esos archivos y no los cambia. Guarda para ir rápido un índice (`conversaciones.json`, en sus datos, solo para ti) con
la carpeta, la fecha, el título, el principio del primer encargo y en qué parte del archivo hay mensajes; nunca lo que dicen.

Las que se abrieron con el informe de arranque salen con el título que les puso Claude o, si no tienen, con lo siguiente que pediste.

## Bucle construir → verificar → corregir

⌘P → proyecto → «Bucle: …» → confirmar. Corre el agente, luego tu verificación (por ejemplo `npm test`); si
falla, le devuelve el error y repite hasta que pase, se agoten las vueltas o el agente no cambie nada. ⌃C lo
detiene. El registro queda en `~/.fi/bucles/`.

La verificación ejecuta con tus permisos el código que acaba de escribir el agente: úsalo en repos donde ya
confiarías en correr esas pruebas.

## Intentos en paralelo

⌘P → proyecto → **Encargar…** → escribir qué hay que hacer → `↵`. fi enseña qué hará y `↵` empieza: cada agente del
proyecto (Claude y Codex, máximo 3) lo intenta en su propia copia del repositorio, con el mismo bucle de arriba. Más abajo
está «Solo Claude» o «Solo Codex».

```json
{
  "id": "web",
  "nombre": "Sitio web",
  "carpeta": "~/web",
  "preparar": "npm ci",
  "verificar": "npm test",
  "procesos": [{ "id": "claude", "nombre": "Claude", "agente": "claude" }]
}
```

Pide Git 2.43 o posterior: el de macOS 15 es más viejo, y `brew install git` lo resuelve; fi usa el primero que sirva.

Las dos son opcionales. `preparar` corre una vez en cada copia, que no trae `node_modules` ni nada que Git ignore (tampoco
`.env`). Sin `verificar` vale la del primer bucle; si tampoco hay, una vuelta y sin veredicto.

`verificar` ejecuta en tu Mac, con tus permisos, el código que acaba de escribir el agente: la copia separa archivos, no
permisos. Úsalo en repos donde ya confiarías en correr esas pruebas.

- Parten del último commit. Lo que tengas sin guardar no entra, y la confirmación lo dice.
- Cada copia es un clon aparte y sin remoto: el agente puede hacer commits, cambiar de rama o romper su Git sin que nada
  de eso llegue a tu repositorio, y no puede hacer push. fi solo lee el tuyo.
- Corren en terminales normales, sin tomar el foco. En la mesa (⌘U) se ve en qué vuelta van; `↵` lleva a ellas y ⌃C las detiene.
- Al acabar todos, el pie dice `1 pendiente`. La comparación también está en ⌘P, dentro del proyecto, hasta descartarlos:
  `↵` ver cambios · `⌘↵` quedarme con este · `⌫` descartar.
- **`pruebas ✓` vale para lo que se verificó, exactamente.** Si la copia cambió después, o la verificación reescribió lo del
  agente, dice `sin comprobar`. `tocó pruebas` avisa de que el agente cambió pruebas o lo que nombra `verificar`: míralo antes de
  fiarte. `tocó dependencias`, que cambió algo que Git ignora y las pruebas usan (`.env`, `node_modules`): su rama no lo trae. Lo que solo cambiaron `preparar` o `verificar` no cuenta como suyo.
- El ✓ dice que tu verificación pasó en esa copia, no que el agente sea honesto: pudo tocar pruebas o dependencias, y la
  comparación lo avisa cuando lo ve. Por eso, mira los cambios antes de unir.
- **Quedarme con este** abre una terminal en tu carpeta con la orden de traer su rama y unir justo el commit que viste, escrita. La
  envías tú; si la copia cambió desde entonces, no escribe nada y te enseña lo nuevo.
- **Descartar** dice antes qué se pierde: también los archivos nuevos que Git ignora y lo que el agente guardara en otra rama o
  en stash de su copia, que no sale en la comparación. Borra la copia entera y su terminal.
- Si fi encuentra copias sin saber de qué encargo eran, sale la fila «Copias sin dueño»; se miran en `~/.fi/intentos/copias` y se
  borran con `⌫`.
- No sirve con submódulos, Git LFS u otros filtros, clones parciales, ni sin un commit: lo dice antes de empezar.

**Permisos.** Aquí nadie puede contestar si el agente pregunta: lo que tu configuración no permita, se le niega. fi no añade
ninguna bandera; si no pudo editar, la comparación dice `sin cambios` y qué permiso pidió. Para que pueda, elige tú:

- Claude: `"argumentos": ["--permission-mode", "acceptEdits"]` en ese agente, o `"defaultMode": "acceptEdits"` en
  `permissions` de `~/.claude/settings.json`. Los comandos que necesite, en `permissions.allow`. El archivo
  `.claude/settings.local.json` no se copia si Git lo ignora.
- Codex: `"argumentos": ["--sandbox", "workspace-write"]`, o `sandbox_mode = "workspace-write"` en `~/.codex/config.toml`.

La copia separa los archivos, no los permisos: un agente sin límites (`danger-full-access`, `bypassPermissions`) puede escribir
también fuera de ella.

## Rutinas

Una rutina es un agente que mira algo cada cierto tiempo y solo te avisa si hay algo. Se escribe en su proyecto:

```json
"rutinas": [
  { "id": "sin-guardar", "nombre": "Trabajo sin guardar", "agente": "codex", "cada": "4h",
    "horario": "07:00-22:00", "maximoDiario": 4,
    "encargo": "Mira git status y git log -5. ¿Hay algo a medias que pida una decisión?" }
]
```

`cada` va de `15m` a `24h`. `horario`, `maximoDiario` (24) y `minutos` por vuelta (5) son opcionales.

- **Escribirla no la pone a correr.** ⌘K → «Rutinas…» → elegirla → `↵ activar`, después de leer qué hará. Si luego
  cambia su definición o su agente, se apaga y te lo dice. Ahí mismo se pausa, también a mitad de una vuelta, o se corre ahora.
- Si dejó algo, el pie dice `1 pendiente`. Clic, o ⌘U: `↵` abre su informe, `⌫` lo da por visto. El aviso de macOS nunca lleva lo que escribió el agente.
- Corren en este Mac, de a una, también con la ventana cerrada. No corren con el Mac dormido (al despertar, una vuelta,
  no las perdidas), con menos del 20 % de batería sin corriente, ni tras reiniciar hasta que abras fi.
- Topes: 96 vueltas al día entre todas. Tres errores seguidos, o un límite de uso, la pausan hasta mañana; tras errores, si esa vuelta sale
  mal, espera otro día.
- Los registros quedan en `~/.fi/rutinas/`, los 50 últimos de cada una.

**Solo pueden leer.** No depende del encargo: lo impide la propia CLI. La confirmación enseña el comando completo, con la
ruta de la CLI, y el encargo entero (`fn↓` si no cabe).

| Agente | Puede                                                                | No puede                                               |
| ------ | -------------------------------------------------------------------- | ------------------------------------------------------ |
| Claude | Leer y buscar dentro de la carpeta del proyecto                      | Comandos (ni `git`), escribir, red, MCP, hooks         |
| Codex  | Leer cualquier archivo y correr comandos que no escriban (`git log`) | Escribir, red (`ssh`, `curl`, `git fetch`), MCP, hooks |

- Los hooks y servidores MCP tuyos y del proyecto no corren en las rutinas. Los que imponga un administrador del Mac sí:
  fi no puede apagarlos.
- **Grok no tiene rutinas:** sus hooks no se pueden apagar al lanzarlo y su caja de arena puede no aplicarse. Gemini y
  las demás tampoco: fi no sabe limitarlas.
- **Con un lanzador propio tampoco:** fi no puede comprobar que le pase los límites a Claude. Añade un agente
  aparte, con `claude` directo, y ponlo en la rutina (`"agente": "claude-rutinas"`):

  ```json
  { "id": "claude-rutinas", "nombre": "Claude (rutinas)", "comando": "claude", "integracion": "claude" }
  ```

  Usa la cuenta de Claude por defecto, sin rotar. En `argumentos` solo admite el modelo: `["--model", "sonnet"]`.

Por eso una rutina **no puede mirar otra máquina por `ssh`**. Si necesitas eso, haz que ese informe llegue a la carpeta
(por ejemplo, con un `cron` que lo copie) y que la rutina lo lea. Con Codex la carpeta debe ser un repositorio de Git.

## Encargos de Duet y Grok

Claude Duet y Grok Bot no llegan a una terminal de tu Mac. Pueden dejar un archivo en una carpeta de tu Google Drive, y fi lo
enseña. Crea la carpeta y dile a fi cuál es, con la ruta que tiene en el Mac:

```json
"encargos": "~/Library/CloudStorage/GoogleDrive-…/Mi unidad/fi/encargos"
```

Dentro, una carpeta por proyecto, con su `id` o su nombre de `config.json` (`Tienda`), y en ella archivos `.md`.

- Uno nuevo cuenta en `1 pendiente` y sale en la mesa (⌘U): «Tienda · encargo», de quién **dice** ser y su primera línea.
- `↵` abre una terminal nueva con el agente de ese proyecto y, cuando está listo, le deja escrita **sin enviar** una línea: que
  lo lea, que no lo escribiste tú, que confirme contigo lo irreversible y dónde dejar el resultado (`<nombre>.resultado.md`).
  Lo envías tú. Si primero te pregunta si confías en la carpeta, contéstale: la línea llega después.
- El agente no lee el archivo de Drive, sino una copia de lo que fi te enseñó, en `~/.fi/encargos/` (las 50 últimas): si lo cambian
  después, da igual. Los caracteres invisibles salen a la vista, como `⟨U+202E⟩`.
- `⌫` lo da por visto. fi nunca cambia, mueve ni borra nada de esa carpeta. Si el archivo cambia, vuelve a salir.
- fi mira al abrir la mesa y cada minuto, y espera a que el archivo deje de crecer.
- Uno que Drive no haya bajado sale como `sin descargar`: `↵` lo trae, y luego se abre. Para que no pase, en Finder: clic derecho
  en la carpeta › «Disponible sin conexión».
- No se abren los Google Docs (son un enlace, sin texto dentro), los de más de 8.000 caracteres ni los que llevan en el nombre
  signos como comillas o barras, o caracteres invisibles. Los enlaces simbólicos no salen.
- La primera vez macOS puede preguntar si fi puede ver los archivos de Google Drive.

**Lo que dice un encargo no es de fiar.** Duet o Grok pudieron copiarlo de un correo o de una página. Lee la línea y el archivo
antes de enviar, y no le quites los permisos al agente para uno de estos.

Para pegarle a **Claude Duet**:

> Cuando te pida «déjale un encargo a fi», crea un archivo de texto en mi Google Drive, en `fi/encargos/<Proyecto>/`,
> con el nombre exacto del proyecto. Debe ser un archivo `.md` de texto plano (text/markdown), no un Google Doc. Nombre corto, con
> letras, números y guiones: `2026-12-31-revisar-iva.md`. Primera línea: `de: Duet`. Línea en blanco. Luego qué hay que hacer, en
> una frase, y después el contexto necesario, en menos de 8.000 caracteres. Si algo viene de un correo o de una página, dilo. Un
> archivo por encargo; no edites los anteriores. El resultado aparecerá al lado, como `<nombre>.resultado.md`.

Para pegarle a **Grok Bot**:

> Cuando te pida «déjale un encargo a fi», guarda un archivo en mi Google Drive, en `fi/encargos/<Proyecto>/`, con el
> nombre exacto del proyecto. Tiene que ser un `.md` de texto plano (text/markdown), nunca un Google Doc. Nombre corto, con letras,
> números y guiones: `2026-12-31-revisar-iva.md`. Primera línea: `de: Grok`. Línea en blanco. Después, la tarea en una frase y el
> contexto justo, en menos de 8.000 caracteres. Señala lo que venga de correos o páginas. Un archivo por encargo, sin editar los
> anteriores. Busca la respuesta al lado, en `<nombre>.resultado.md`.

**De ida:** ⌘K → «Enviar a Grok» deja escrita en Grok Bot, sin enviarla, la selección o, si no hay, la salida del último comando
(los primeros 1.000 caracteres). Va a tu bot principal y con su campo vacío; si no, Grok no hace nada. Sale solo si Grok Bot está
instalado y hay algo que enviar. Para Duet no hay un camino comprobado: copia con ⇧⌘C y pégalo.

## Configuración (`~/.fi/config.json`)

| Clave                   | Para qué                                                             |
| ----------------------- | -------------------------------------------------------------------- |
| `fontSize`              | Tamaño de letra (11 por defecto; ⌘= y ⌘- lo cambian)                 |
| `tema`                  | `"oscuro"` o `"claro"`                                               |
| `color`                 | `true` devuelve los colores de los programas; por defecto, en grises |
| `encabezado`            | `false` quita la línea `φ v0.0.1 · ⌘K comandos`                      |
| `agentes`, `proyectos`  | Qué CLI y qué proyectos (con procesos, bucles y rutinas) ofrece fi   |
| `preparar`, `verificar` | En un proyecto: para «Intentos en paralelo»                          |
| `arranque`              | Texto del informe de arranque                                        |
| `dictado`               | Idioma, vocabulario y correcciones al dictar                         |
| `encargos`              | Carpeta donde Duet y Grok te dejan encargos; sin ella, apagado       |

⌘K → «Abrir configuración» lo abre en tu editor de texto. El archivo se recarga solo. Si tiene un error de sintaxis, fi conserva la configuración anterior y lo dice.

## Al actualizar o reiniciar

- Tras reiniciar el Mac, fi reabre las terminales en su carpeta con su comando escrito y sin ejecutar.
  «Reanudar agentes», en ⌘K, los envía tras confirmar.
- Al abrir una versión nueva, fi releva sola al daemon anterior si no tiene terminales abiertas, ni terminadas sin cerrar. Si las tiene,
  lo dice y ofrece «Terminar la actualización…» en ⌘K. Las terminales vuelven en su carpeta, sin el historial en
  pantalla; los agentes y procesos que fi reconoce, con su línea escrita. Lo tecleado a mano no se vuelve a escribir.
- Si dejaste abierta otra copia de fi, la nueva dice cuál es y no abre: ciérrala con ⌘Q (sus terminales siguen vivas) y
  vuelve a abrir la nueva.
- El chat propio que fi tuvo al principio ya no existe. Sus archivos y worktrees siguen en el disco, sin tocar (carpetas `chats` y
  `worktrees` de `~/Library/Application Support/fi`, y `~/.termd/chats`).

## Límites conocidos

- La mesa responde a Claude, Codex, Grok y Gemini. Probada con Claude Code 2.1.358 y Codex 0.172; con los otros dos, no.
  Un agente tecleado a mano sin decir su estado no sale hasta que pide atención.
- Las copias de los intentos viven en `~/.fi/intentos` y ocupan disco hasta descartarlas (máximo 16 encargos guardados).
- Estados, comandos y repetición dependen de zsh. En otros shells fi funciona como una terminal normal.
- Dentro de `ssh`, fi solo sabe de los agentes que dicen su estado con OSC 7501; dentro de `tmux`, tampoco de esos.
- Claude toma el tema claro u oscuro de fi al abrir la terminal: si lo cambias, vale para las nuevas.
- Las marcas de comandos se pierden en una terminal que lleva mucho sin mostrarse (se conservan las 8 últimas).
- La app local va sin firmar ni notarizar. Por eso macOS puede volver a pedir el micrófono tras cada actualización.
- **El micrófono se concede a fi entera, no solo a «Dictar».** Cualquier comando que corra en una terminal de fi, y
  cualquier programa tuyo que lance el binario de fi como Node, puede grabar a nombre de fi, sin otro diálogo. Si no te
  sirve, niega el permiso: todo lo demás sigue igual.
- Al dictar, los nombres propios y el inglés salen peor que el español: ver «Dictar» para corregirlos.
- Un dictado de más de 700 caracteres entra por trozos, para que Claude Code no lo convierta en `[Pasted text]`.
