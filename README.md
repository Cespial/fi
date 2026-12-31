<img src="docs/img/fi.png" width="72" alt="φ">

# fi

Una terminal para trabajar con agentes. Pequeña, en blanco y negro, para macOS.

[English](README.en.md) · [guía](docs/GUIA.md) · [ruta](docs/RUTA.md) · estado: experimental (0.0.1)

![Tres paneles: código, servidor y un bucle que falla y luego pasa](docs/img/paneles.png)

En reposo solo se ve la terminal y un pie de una línea. Todo lo demás sale en una franja abajo cuando lo pides,
y desaparece.

## Qué hace

- **Corre tus agentes con su propia CLI.** Claude Code, Codex, Grok, Gemini o la que uses, con sus permisos normales.
- **Sabe quién te necesita.** El pie dice si un agente trabaja o te espera, macOS te avisa y `⌘U` te lleva.
- **Arranca informada.** Al abrir un agente en un proyecto, lee tus notas y te dice qué pasó, qué espera tu
  decisión y qué propone.
- **Construir → verificar → corregir.** `fi-bucle` corre el agente, luego tus pruebas, y le devuelve el error
  hasta que pasen o se acaben las vueltas.
- **Escribe lo que dictas.** Mantén `⌘` derecha, habla y suelta. Se transcribe en tu Mac, conoce tus términos y nunca
  envía por ti.
- **Rutinas que solo leen.** Un agente revisa algo cada cierto tiempo y te deja en la bandeja lo que pide una decisión.
- **No ejecuta nada por su cuenta.** Tras reiniciar, cada terminal vuelve a su carpeta con el comando escrito.
- **Las terminales sobreviven a la ventana.** Viven en un proceso aparte: cierra fi y tus agentes siguen.

![El menú de un proyecto](docs/img/proyectos.png)

## Instalar

Por ahora se compila desde el código. Requiere macOS 14 o posterior en Apple Silicon y Node 22.12 o posterior.

```sh
git clone https://github.com/Cespial/fi.git
cd fi
npm ci
npm run package:dir
cp -R dist/mac-arm64/fi.app /Applications/
```

La app queda sin firmar ni notarizar. Para desarrollo: `npm run dev`.

## Teclas

|             |                                     |
| ----------- | ----------------------------------- |
| `⌘K`        | comandos                            |
| `⌘P`        | proyectos                           |
| `⌘J`        | abrir un agente                     |
| `⌘D` `⇧⌘D`  | dividir a la derecha, abajo         |
| `⌘` derecha | dictar, mientras la mantienes       |
| `⌘U`        | ir a quien te necesita              |
| `⌘↑` `⌘↓`   | comando anterior, siguiente         |
| `⇧⌘C`       | copiar la salida del último comando |
| `⌥⌘R`       | repetir el último comando al lado   |

El resto está en la [guía](docs/GUIA.md).

## Configurar

Un archivo, `~/.fi/config.json`, que se recarga solo. Hay un [ejemplo](ejemplos/config.json) con agentes,
un proyecto, un bucle y una rutina.

## Cómo está hecha

Electron y [xterm.js](https://github.com/xtermjs/xterm.js) para la ventana; un daemon en Node, dueño de las
terminales, que habla con ella por un socket local con un protocolo versionado. TypeScript de punta a punta.

```
apps/estacion      la app
packages/daemon    terminales, estado de los agentes, fi-bucle
packages/protocol  el protocolo entre los dos
packages/client    el cliente
docs/adr           por qué está hecha así
```

El nombre interno, `estacion`, es el que tuvo antes de llamarse fi.

```sh
npm run check              # formato, lint, tipos, pruebas y build
npm run test:e2e:electron  # la app de verdad, sin quitarte el foco
```

## Límites

Lo mejor de fi depende de zsh. No está firmada. Dictar pide macOS 26, y el permiso de micrófono es de toda la app, no
solo del dictado ([detalle](docs/GUIA.md#límites-conocidos)). Con Codex solo se sabe que pide atención, no por qué. Es un
proyecto de una persona, hecho con agentes, y todavía joven.

El aspecto le debe mucho a [fx](https://fx.sh), de Vercel Labs. fi no está afiliada a Vercel, Anthropic ni OpenAI.

## Licencia

[Apache-2.0](LICENSE)
