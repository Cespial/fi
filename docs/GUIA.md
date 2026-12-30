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

## Configuración (`~/.fi/config.json`)

| Clave                  | Para qué                                                             |
| ---------------------- | -------------------------------------------------------------------- |
| `fontSize`             | Tamaño de letra (11 por defecto; ⌘= y ⌘- lo cambian)                 |
| `tema`                 | `"oscuro"` o `"claro"`                                               |
| `color`                | `true` devuelve los colores de los programas; por defecto, en grises |
| `encabezado`           | `false` quita la línea `φ v0.0.1 · ⌘K comandos`                      |
| `agentes`, `proyectos` | Qué CLI y qué proyectos ofrece fi                                    |
| `arranque`             | Texto del informe de arranque                                        |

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
- La app local va sin firmar ni notarizar.
