# Benchmarks de fi

Hay dos: el del daemon solo (`benchmark`) y el de la terminal completa, con ventana (`medir:terminal`, al final).

Este harness mide presupuestos internos de fi. No mide Ghostty ni Warp y sus resultados no deben presentarse como paridad con una terminal nativa.

## Entorno y comandos

El gate soportado es macOS arm64 con Node 22. El equipo debe estar conectado a corriente, sin modo de bajo consumo y con carga de fondo estable. La baseline versionada fue capturada en el hardware descrito dentro del propio JSON.

```sh
npm run benchmark:run
npm run benchmark:compare
```

`benchmark:run` compila únicamente el daemon y escribe `dist/benchmarks/current.json`. No forma parte de `npm test` ni de `npm run check`. Para una ejecución nightly más estable se recomienda:

```sh
ESTACION_BENCH_SAMPLES=15 npm run benchmark
```

Para guardar otro resultado o comparar archivos explícitos:

```sh
node scripts/benchmark-estacion.mjs dist/benchmarks/candidate.json
node scripts/compare-benchmarks.mjs benchmarks/baselines/macos-arm64.json dist/benchmarks/candidate.json
```

## Metodología

- `daemon_ready_ms`: nuevo HOME privado y nuevo proceso por muestra; mide desde `spawn` hasta que acepta una conexión en su socket v3.
- `pty_10mib_ms`: usa un daemon nuevo por muestra, crea y adjunta una zsh real, genera 10 MiB y mide hasta recibir esa cantidad en frames binarios. El proceso nuevo evita que trabajo diferido de una muestra contamine la siguiente.
- `resize_{1,10,32}_sessions_ms`: 20 ciclos completos de resize con request/response para cada sesión.
- `rss_{1,10,32}_sessions_bytes`: RSS del daemon leído mediante `/bin/ps` después de crear esa cantidad de PTYs.
- `daemon_bundle_bytes`: tamaño del JS compilado del daemon. No representa el `.app`, ASAR, frameworks Electron ni binarios auxiliares.

Cada métrica conserva muestras crudas, mediana y p95. El comparador falla si la mediana empeora más de 10% o el p95 más de 15%. Exige el mismo sistema operativo, arquitectura y major de Node. Una CPU distinta genera una advertencia porque los runners hospedados no garantizan un modelo fijo; para un gate de release fuerte debe usarse un runner Apple Silicon dedicado y estable.

## Actualización de baseline

La baseline solo se actualiza después de investigar una regresión y documentar por qué el nuevo costo es aceptable. Se captura preferiblemente con el árbol limpio, el mismo Node major y al menos 15 muestras; el JSON registra explícitamente `workingTreeDirty` para que una captura de integración todavía sea auditable. Después se revisa y copia deliberadamente a `benchmarks/baselines/macos-arm64.json`. Nunca se actualiza automáticamente desde CI.

## La terminal completa

```sh
npm run medir:terminal            # compila, mide y escribe dist/benchmarks/terminal.json
npm run medir:terminal:comparar   # lo mismo, y lo compara con benchmarks/baselines/terminal-macos-arm64.json
```

Abre la app de los e2e (invisible, sin foco, con `HOME` temporal) y mide desde dentro del visor. Tarda minuto y medio. No está en
`test:e2e:electron` ni en el CI. `FI_MEDIDAS_MUESTRAS` cambia las repeticiones (5) y `FI_MEDIDAS_SALIDA`, el archivo.

- `caudal_{texto,color,unicode}_20mib_ms`: de Enter a ver pintada la línea que sigue a un `cat` de 20 MiB.
- `caudal_*_sin_pintar_ms`: durante ese `cat`, lo más que la pantalla pasó sin cambiar.
- `tecla_en_reposo_ms`, `tecla_con_otro_panel_imprimiendo_ms`: 150 teclas, de la hora que el navegador le pone a `keydown` al momento en que
  xterm dibuja su eco (el de la tty, con `cat`). No incluye el teclado, el compositor de macOS ni la pantalla.
- `arranque_en_frio_ms`, `arranque_con_daemon_ms`: del nacimiento del proceso a ver el prompt; el segundo, con el daemon ya vivo. Es el
  Electron de los e2e, no la app empaquetada.
- `memoria_{app,daemon}_{1,8}_bytes`: `phys_footprint` de todos los procesos de la app y del daemon, con 1 y 8 terminales de historial lleno.
  `_8_en_reposo`: lo mismo a los 40 s, cuando las que no se ven ya soltaron su lienzo.
- De fondo, macOS atiende menos a la app: `tecla_en_reposo_ms` sale con un p95 de 60 a 120 ms que con fi al frente es de 9 (31-dic-2026).
  `FI_E2E_VISIBLE=1` la abre a la vista y con el foco.
- `resincronizaciones`: cuántas veces el visor perdió el hilo y pidió la pantalla entera. Lo normal es 0. No hace fallar la comparación.

Los tiempos toleran el doble en la mediana y el triple en el p95, porque la línea base se tomó con el Mac cargado (`loadAverage` está en el
JSON); la memoria, 15 % y 20 %, porque apenas varía. Así se ven los saltos, no los cambios pequeños: para esos, alternar las dos versiones
varias veces y comparar las medianas.

### Antes y después de juntar la salida (30-dic-2026)

Alternando las dos versiones, 4 rondas, con carga de 35 a 105. Mediana y p95:

| Medida                             | Antes             | Después          |
| ---------------------------------- | ----------------- | ---------------- |
| 20 MiB de texto                    | 2.688 / 15.583 ms | 1.056 / 1.536 ms |
| 20 MiB con color                   | 2.967 / 12.678 ms | 1.123 / 1.534 ms |
| 20 MiB con Unicode                 | 2.101 / 12.124 ms | 743 / 909 ms     |
| Sin pintar durante el de texto     | 358 / 506 ms      | 22 / 57 ms       |
| Tecla en reposo                    | 2,2 / 9,0 ms      | 1,8 / 9,2 ms     |
| Tecla con otro panel imprimiendo   | 52,4 / 161,1 ms   | 7,1 / 17,4 ms    |
| Resincronizaciones por cada 20 MiB | unas 10 a 13      | 0                |
| Memoria del daemon, 1 terminal     | 160 MB            | 63 MB            |
| Memoria del daemon, 8 terminales   | 397 MB            | 295 MB           |

La causa: en macOS cada lectura de la PTY trae como mucho 1 KB, el visor recibía una por vuelta y a las 256 en cola se soltaba y volvía a pedir
la pantalla con sus 10.000 líneas. Ahora lo que llega mientras está ocupado va junto, hasta 64 KB.

Lo que pesa y sigue igual: cada terminal abierta y ya vista gasta unos 60 MB de GPU (los búferes de su lienzo WebGL, aunque esté oculta) y unos
35 MB en el visor, hasta un máximo de 8 montadas. Soltar el lienzo de las ocultas lo bajaría, a cambio de rehacerlo al volver a ellas.

## Conformidad

`apps/estacion/e2e/conformidad.e2e.ts` la comprueba en cada e2e, preguntando desde un programa dentro de fi, y otra vez tras cerrar y reabrir la app.

| Qué                                                             | fi      | Detalle                                                                   |
| --------------------------------------------------------------- | ------- | ------------------------------------------------------------------------- |
| DA1, DA2, DSR, CPR, color de fondo (OSC 11)                     | sí      |                                                                           |
| DECRQM de 25, 1000, 1002, 1004, 1006, 1049, 2004 y 2026         | sí      | Dice bien puesto y quitado                                                |
| Pantalla alternativa, región de scroll, insertar y borrar       | sí      |                                                                           |
| SGR: atributos, 256 y truecolor                                 | sí      | Se guardan exactos; en pantalla fi los pasa a gris si no hay `color`      |
| Título                                                          | sí      |                                                                           |
| Salida sincronizada (2026)                                      | sí      | Ningún fotograma a medias, ni congelada si van seguidos; se suelta en 1 s |
| Enlaces OSC 8                                                   | parcial | Funcionan, pero al reabrir fi el texto vuelve sin su enlace               |
| Anchos: tildes compuestas y combinadas, chino, japonés, coreano | sí      |                                                                           |
| Anchos: emoji (✅, 😀) y con VS16 (❤️)                          | no      | fi les da 1 columna y son 2                                               |
| Anchos: tono de piel, ZWJ y banderas                            | parcial | Ocupan 2, pero como dos piezas sueltas y no como un solo dibujo           |
| Teclado de Kitty, XTVERSION                                     | no      | No están en xterm.js 6.0; no contesta                                     |
| Volver a engancharse: celdas, historial, cursor y modos         | sí      | Desde el 30-dic, también cursor oculto, ratón SGR y región de scroll      |

Los anchos salen de las tablas de Unicode 6 de xterm.js. Se arreglan con `@xterm/addon-unicode-graphemes` en los dos emuladores a la vez, el
del visor y el del daemon: si no coinciden, la pantalla al reabrir no sería la misma.
