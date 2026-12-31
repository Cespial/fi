# ADR-0005: worktrees y lifecycle

Estado: retirada en parte.

> **Retirada el 30-dic-2026.** fi ya no tiene chat propio: los agentes corren con su CLI en una terminal, con sus
> permisos. Ya no hay threads, inspección ni diff en la interfaz, y los worktrees que crearon los
> chats siguen en el disco. `worktree-manager.ts` ya no existe: «Intentos en paralelo» usa clones aislados
> (`2026-12-30-fi-intentos-design.md`), porque un worktree comparte la configuración y los hooks del repositorio del usuario. Sigue vigente el ciclo de vida del daemon, sin turnos.

Estado de implementación: parcial. La inspección previa, consentimiento tracked
ligado a revisión, creación, binding, diff solo lectura, validación y rollback
de worktrees están activos. En un directorio elegible sin Git, la UI ofrece una
acción explícita que crea únicamente `.git`; si falta HEAD exige que la persona
cree el primer commit. Esa inicialización fija y comprueba el inode desde el
proceso hijo y adquiere `.git` de forma exclusiva antes de invocar Git; un
rename, symlink o inicialización concurrente falla cerrado. No existe todavía un GC/eviction automático ni su
snapshot/restore. Los repos con submódulos, filtros que alteran checkout o un
árbol fuera de los presupuestos fallan cerrados. Dependencias ignored como
`node_modules` no se copian y managed-safe aún no tiene instalación de
dependencias certificada.

## Decisión

Cada thread gestionado se vincula establemente a un worktree privado y una rama
`estacion/<threadId>-<slug>`, partiendo del HEAD elegido. Cambios locales tracked
solo se aplican por acción explícita; archivos untracked o ignored nunca se
copian automáticamente. En un directorio sin Git se ofrece inicializar Git o
usar `native-compat`; no se finge aislamiento.

El daemon puede sobrevivir a la ventana y termina tras inactividad cuando no
hay PTYs ni turns. Excepciones inesperadas provocan cierre controlado y
relanzado por el supervisor; un watchdog de apagado fuerza salida no-cero si un
runtime defectuoso impide cerrar durante quince segundos. Una actualización
espera a que no haya trabajo vivo. Antes de evictar un workspace se toma
snapshot verificable y la restauración se prueba.

## Consecuencias

V1 permite sesiones paralelas y revisión de diff, pero no merge, delegación o
limpieza destructiva autónoma. Cada operación valida rutas reales y symlinks;
copiar ignored files requiere una acción separada con advertencia de secretos.
