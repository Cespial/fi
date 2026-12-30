import paquete from '../../package.json' with { type: 'json' }

/** Lo que se ve cuando no queda ninguna terminal: la línea con la que empieza una, y cómo abrirla. */
export function EstadoVacio() {
  return (
    <div className="vacio-fi">
      <p>
        <b>φ</b> v{paquete.version} · ⌘K comandos
      </p>
      <p>⌘T terminal</p>
    </div>
  )
}
