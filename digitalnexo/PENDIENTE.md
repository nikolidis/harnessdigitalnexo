# Actualización a `dsh-v0.4.0-rc.1`: comprobaciones en curso

La rama `actualizacion/dsh-v0.4.0-rc.1` ya no espera ninguna decisión: el 28 de diciembre
se eligió conservar `workflow`, que es lo que pide la regla 3 de
[`ACTUALIZAR.md`](ACTUALIZAR.md) (lo útil que el original quita, se conserva). `main` sigue
en `dsh-v0.3.0-rc.5` hasta que pasen las comprobaciones de abajo.

## Hecho

- `workflow`, `tool-workflow`, `workflow-ptc` y `ui-workflow-run` recuperados de `main`,
  subidos a `0.4.0-rc.1`, montados por defecto como en la `0.3.0-rc.5` y registrados
  (ver «La herramienta workflow» en `ACTUALIZAR.md`). La salida estructurada de
  subagentes que el original quitó del núcleo vive ahora en `workflow-ptc/src/structured.ts`.
- Compilación: las 8 fases de artefactos y las 2 comprobaciones de tipos.
- `check-composition`: correcta; vuelven las filas de `workflow` de la `0.3.0-rc.5` y las
  20 filas de DeepSeek siguen desactivadas.
- `smoke`: 6 de 6, incluida una ejecución de `workflow` de extremo a extremo.
- Pruebas de `packages/workflow` y `ui-workflow-run`: 227 correctas, 3 omitidas (necesitan
  sandbox).

## Falta

- La batería completa comparada con el original (`compare-tests`).
- `compare-ui`.
- El flujo `Escritorio` sobre el último commit de la rama.

Si una ejecución posterior encuentra este fichero, lo que falta es del entorno (tiempo):
se reintenta sobre esta rama desde el paso 7 de `ACTUALIZAR.md`.
