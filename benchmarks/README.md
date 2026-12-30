# Benchmarks de fi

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
