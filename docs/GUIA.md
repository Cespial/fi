# fi: guía de uso

fi es una terminal. En reposo solo se ve la terminal y un pie de una línea; todo lo demás sale en una franja
abajo cuando lo pides.

## Lo esencial

| Atajo  | Qué hace                                                                        |
| ------ | ------------------------------------------------------------------------------- |
| ⌘K     | Comandos                                                                        |
| ⌘P     | Proyectos: abre sus agentes, procesos y bucles en su carpeta                    |
| ⌘J     | Abrir un agente (Claude, Codex, Grok, Gemini) en una terminal nueva             |
| ⌘T     | Terminal nueva                                                                  |
| ⌘D     | Dividir a la derecha · ⇧⌘D abajo · ⌥⌘W cierra el panel (la terminal sigue viva) |
| ⌥⌘←→↑↓ | Mover el foco entre paneles · ⇧⌘↵ amplía el panel y lo devuelve                 |
| ⌘U     | Ir a la siguiente terminal que te necesita                                      |
| ⌃Tab   | Volver a la terminal anterior                                                   |
| ⌘1…⌘9  | Ir a una terminal · ⌘B muestra la lista                                         |
| ⌘↑ ⌘↓  | Saltar al comando anterior o siguiente                                          |
| ⇧⌘C    | Copiar la selección o, si no hay, la salida del último comando                  |
| ⌥⌘R    | Repetir el último comando en un panel al lado (queda escrito; lo envías tú)     |
| ⌘ dcha | Mantenerla para dictar; dos toques, manos libres (ver «Dictar»)                 |
| ⌘F     | Buscar · ⌘L limpiar · ⌘W terminar el proceso                                    |

En los menús de la franja: `↵` abre, `⌘↵` abre al lado, `←` vuelve, `esc` cierra.

## Agentes

- Se abren con su propia CLI y sus permisos normales. fi nunca añade banderas que los omitan.
- El pie dice si trabaja o te necesita; si no estás mirando esa terminal, llega una notificación de macOS.
  Con Claude abierto desde fi el estado es exacto.
- Un programa que diga su estado con OSC 7501 (Claude Code desde la 2.1.295) lo muestra también tecleado a mano, en
  bash y **dentro de `ssh`**: trabaja, te necesita, terminó o falló. Si no lo emite, con Codex solo se sabe que pide
  atención, y con Grok, que pita.
- Grok aparece en ⌘J como los demás; fi no lo instala ni toca su configuración.
- ⇧↵ baja de línea sin enviar. ⌘V con una imagen y soltar archivos llegan a la CLI.

### Seguir un Claude desde el móvil

`"remoto": true` en un agente de Claude de `~/.fi/config.json` lo abre con `--remote-control`: la misma sesión se sigue
desde claude.ai o la app. Viene apagado, y el pie dice `remoto` mientras corre. **La conversación, con lo que hacen las
herramientas, pasa por los servidores de Anthropic y se guarda allí**; los archivos y la ejecución siguen en tu Mac. No se
aplica a los bucles ni a lo que tecleas a mano. Pide haber iniciado sesión con una cuenta de claude.ai.

## Dictar

Mantén **⌘ derecha**, habla cuando el pie diga `dictando` y suéltala: el texto queda escrito en la terminal, sin Enter.
Con **dos toques** quedas en manos libres hasta el siguiente toque; también «Dictar» en ⌘K. `esc` cancela y no escribe nada.
⌘ derecha con otra tecla sigue siendo un atajo.

- Si sales de fi con ⌘ abajo (⌘Tab), no se escribe: lo que llevaras dicho queda para copiar.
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

## Proyectos e informe de arranque

Se definen en `~/.fi/config.json` (hay un ejemplo en [`ejemplos/config.json`](../ejemplos/config.json)). Cada proyecto tiene
una carpeta, procesos (un comando o un agente) y bucles.

Si hay un texto `arranque`, al abrir un agente desde ⌘P recibe ese encargo: leer la memoria compartida y decir
qué se hizo, qué espera tu decisión y qué propone. `⌥↵` lo abre sin informe.

## Bucle construir → verificar → corregir

⌘P → proyecto → «Bucle: …» → confirmar. Corre el agente, luego tu verificación (por ejemplo `npm test`); si
falla, le devuelve el error y repite hasta que pase, se agoten las vueltas o el agente no cambie nada. ⌃C lo
detiene. El registro queda en `~/.fi/bucles/`.

La verificación ejecuta con tus permisos el código que acaba de escribir el agente: úsalo en repos donde ya
confiarías en correr esas pruebas.

## Rutinas y bandeja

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
- Si dejó algo, el pie dice `1 pendiente`. Clic, o ⌘K → «Bandeja»: `↵` abre su informe, `⌫` lo da por visto. También
  están ahí las terminales que te necesitan. El aviso de macOS nunca lleva lo que escribió el agente.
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

## Configuración (`~/.fi/config.json`)

| Clave                  | Para qué                                                             |
| ---------------------- | -------------------------------------------------------------------- |
| `fontSize`             | Tamaño de letra (11 por defecto; ⌘= y ⌘- lo cambian)                 |
| `tema`                 | `"oscuro"` o `"claro"`                                               |
| `color`                | `true` devuelve los colores de los programas; por defecto, en grises |
| `encabezado`           | `false` quita la línea `φ v0.0.1 · ⌘K comandos`                      |
| `agentes`, `proyectos` | Qué CLI y qué proyectos (con procesos, bucles y rutinas) ofrece fi   |
| `arranque`             | Texto del informe de arranque                                        |
| `dictado`              | Idioma, vocabulario y correcciones al dictar                         |

El archivo se recarga solo. Si tiene un error de sintaxis, fi conserva la configuración anterior y lo dice.

## Al actualizar o reiniciar

- Tras reiniciar el Mac, fi reabre las terminales en su carpeta con su comando escrito y sin ejecutar.
  «Reanudar agentes», en ⌘K, los envía tras confirmar.
- Al abrir una versión nueva, fi releva sola al daemon anterior si no tiene terminales abiertas, ni terminadas sin cerrar. Si las tiene,
  lo dice y ofrece «Terminar la actualización…» en ⌘K.

## Límites conocidos

- Estados, comandos y repetición dependen de zsh. En otros shells fi funciona como una terminal normal.
- Dentro de `ssh`, fi solo sabe de los agentes que dicen su estado con OSC 7501; dentro de `tmux`, tampoco de esos.
- Las marcas de comandos se pierden en una terminal que lleva mucho sin mostrarse (se conservan las 8 últimas).
- La app local va sin firmar ni notarizar. Por eso macOS puede volver a pedir el micrófono tras cada actualización.
- **El micrófono se concede a fi entera, no solo a «Dictar».** Cualquier comando que corra en una terminal de fi, y
  cualquier programa tuyo que lance el binario de fi como Node, puede grabar a nombre de fi, sin otro diálogo. Si no te
  sirve, niega el permiso: todo lo demás sigue igual.
- Al dictar, los nombres propios y el inglés salen peor que el español: ver «Dictar» para corregirlos.
- Un dictado de más de 700 caracteres entra por trozos, para que Claude Code no lo convierta en `[Pasted text]`.
