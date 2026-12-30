// Testing Library se rinde al segundo; con la máquina ocupada, pintar tarda más. El tope sigue siendo el de cada prueba.
if (typeof document !== 'undefined') {
  const { configure } = await import('@testing-library/react')
  configure({ asyncUtilTimeout: 5_000 })
}

export {}
