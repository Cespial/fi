import { createRoot } from 'react-dom/client'
import '@fontsource/geist-mono/400.css'
import '@fontsource/geist-mono/400-italic.css'
import '@fontsource/geist-mono/600.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/400-italic.css'
import '@fontsource/jetbrains-mono/700.css'
import '@fontsource/jetbrains-mono/700-italic.css'
import '@xterm/xterm/css/xterm.css'
import './estilos/tokens.css'
import './estilos/base.css'
import './estilos/sidebar.css'
import './estilos/estado.css'
import './estilos/terminal.css'
import './estilos/paneles.css'
import './estilos/superposiciones.css'
// Después de superposiciones: el borrador combina `.chat-transcript` y `.estado-vacio`.
import './estilos/chat.css'
import { App } from './App.js'

const raiz = createRoot(document.getElementById('root')!)
const montar = () => raiz.render(<App />)

// xterm mide los glifos al abrir: si la fuente aún no está, mide el fallback y
// la rejilla queda torcida. Se esperan los dos pesos y la cursiva de Geist
// Mono que usa la terminal y los cuatro de JetBrains Mono, su respaldo; si alguno falla, se
// monta igual.
const cargas = [
  document.fonts.load('11px "Geist Mono"'),
  document.fonts.load('600 11px "Geist Mono"'),
  document.fonts.load('italic 11px "Geist Mono"'),
  document.fonts.load('11px "JetBrains Mono"'),
  document.fonts.load('bold 11px "JetBrains Mono"'),
  document.fonts.load('italic 11px "JetBrains Mono"'),
  document.fonts.load('bold italic 11px "JetBrains Mono"'),
]
Promise.allSettled(cargas).then(montar, montar)
