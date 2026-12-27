# Actualización a `dsh-v0.4.0-rc.1`: pendiente de una decisión

La rama `actualizacion/dsh-v0.4.0-rc.1` está completa y en verde, pero `main` sigue en
`dsh-v0.3.0-rc.5`: esta versión del original elimina una función que Digital Nexo traía
activa y que no se puede conservar sin una decisión del dueño del repositorio (reglas 3
y 6 de [`ACTUALIZAR.md`](ACTUALIZAR.md)).

## Comprobaciones de la rama

- Compilación: las 8 fases de artefactos y las 2 comprobaciones de tipos.
- `check-composition`: correcta en los seis perfiles; las 20 filas de DeepSeek siguen
  desactivadas y ninguna fila nueva habla con DeepSeek.
- `smoke`: 5 de 5.
- Pruebas: 73.933. Ningún fallo propio de Digital Nexo (`compare-tests`); los 93 que
  quedan fallan también en el original en esta máquina. Los cuatro ficheros que fallaban
  solo aquí se arreglaron en la rama; uno más solo falla con la máquina cargada.
- `compare-ui`: 498 controles en 13 pantallas, solo las 7 diferencias esperadas, sin
  errores ni peticiones fuera de la máquina.
- Flujo `Escritorio`: Windows x64 y Linux x64 (`.deb`, AppImage y carpeta) en verde.

## Qué elimina el original

- **`workflow`**: el modelo escribía un guion de JavaScript que lanzaba varios
  subagentes, en paralelo o en cadena, y esperaba sus resultados, con un esquema JSON si
  hacía falta. Venía montada por defecto en todos los perfiles (web, escritorio,
  headless, acp y sdk), con su tarjeta en el chat. Paquetes: `packages/workflow/workflow`,
  `tool-workflow`, `workflow-ptc` y `packages/client/ui-workflow-run`.
- **`ralph`**: rondas de un subagente nuevo hacia un objetivo. Experimental y sin montar
  por defecto (`packages/experimental/tool-ralph` y `ralph-bundle`).

En su lugar, el original remite a las herramientas de subagentes (`subagent`,
`subagent_fork` y los mensajes entre agentes), que Digital Nexo sigue teniendo: delegan
tareas sueltas y avisan al terminar, pero no ejecutan un guion que espere y combine
resultados.

## Por qué no se ha conservado sin más

`workflow-ptc` pide a cada subagente un resultado estructurado (`outputSchema` y
`structured`). La 0.4.0 quita esa función del núcleo de subagentes
(`packages/subagent/subagent/src/structured.ts` y su enganche en `manager.ts`) y la
sección `TOOL_WORKFLOW` del prompt de sistema. Recuperar los paquetes de `main` no basta:
habría que volver a meter la salida estructurada en el núcleo y mantenerla en cada
actualización, o cambiar cómo `workflow` devuelve un resultado con esquema. Es el mismo
caso que `ptc-runtime-python` en la 0.3.0-rc.1, con una diferencia: aquella no venía
montada y esta sí.

## Las dos salidas

1. **Aceptar que se pierde.** `main` avanza a la rama tal cual:

   ```sh
   git fetch origin
   git checkout -B main origin/main
   git merge --ff-only origin/actualizacion/dsh-v0.4.0-rc.1
   git push --no-verify origin main
   ```

   La rama `upstream` ya está subida. Al llegar a `main`, el flujo `Escritorio` publica los
   instaladores en `escritorio-v0.4.0-rc.1`. Después, pasar el párrafo «Sin decidir» de
   `ACTUALIZAR.md` a la tabla de eliminados que no se conservan y borrar este fichero.
2. **Conservarla.** Portar a la 0.4.0 los cuatro paquetes de `workflow` (unas 3.600
   líneas, más sus pruebas), volver a poner la salida estructurada de subagentes como
   cambio propio de Digital Nexo y registrarlos (bundles, `tsconfig`, políticas de
   paquetes, prompt de sistema). Es un encargo aparte de varias horas; mientras tanto,
   `main` se queda en `dsh-v0.3.0-rc.5`.

Antes de avanzar `main`, tener en cuenta que esta versión pasa `workspace.json` y
`schedule.json` (en `~/.dsh/storages/`) a su versión 3: una vez abiertos con ella, una
versión anterior ya no los lee.
