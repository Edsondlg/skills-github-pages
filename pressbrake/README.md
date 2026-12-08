# Simulador de Plegado (press brake)

Aplicación web 100 % en el navegador: cargas una pieza de lámina en **STEP** y simula todo el proceso de plegadora CNC.

**Abrir:** `pressbrake/index.html` (GitHub Pages: `https://<usuario>.github.io/skills-github-pages/pressbrake/`).
Ejemplos directos: `?sample=bracket`, `?sample=canal`, `?sample=tray`.

## Qué hace
- **Lectura STEP** con OpenCascade (occt-import-js, WASM). El archivo no sale de tu equipo.
- **Reconocimiento de lámina:** espesor, dobleces (cilindros coaxiales interior/exterior), radio, ángulo, largo de doblez, alas, barrenos.
- **Desarrollo plano** con factor K (auto o manual): tamaño de blank, longitud de corte y perforaciones.
- **Secuencia de doblado** automática con chequeo de colisión pieza ↔ punzón / matriz / mesa y tipo de manipulación (reposición, giro, volteo).
- **Herramental y fuerza:** V recomendada, radio natural, tonelaje por doblez (fórmula de doblado al aire), ángulo de comando con recuperación elástica.
- **Tiempos:** carga, tope trasero, aproximación, doblado, descompresión, retorno, descarga; OEE.
- **Costo por pieza:** material + merma, corte láser, doblado (máquina + operador), preparación prorrateada al lote, margen. Exporta CSV y reporte imprimible.
- **Visualización 3D** (three.js, PBR, sombras, bloom): plegadora animada con trabe, punzón seccionado, matriz V, tope trasero, consola CNC en vivo; modo *Pieza / desarrollo* para ver plano ↔ formado.

## Herramental propio (U forming → O forming)
Botón **Herramental U/O**: simula un proceso de formado con tus herramientas en lugar de punzón/matriz V estándar.
1. Captura ancho, largo y espesor de la lámina (blank).
2. Carga un STEP de herramientas por operación, en orden (p. ej. Op 1 = U forming, Op 2 = O forming). Convención de AutoForm:
   herramientas en posición cerrada, Z = dirección de la prensa, el eje más largo = largo de la pieza.
3. Se detecta automáticamente el dado inferior, el punzón (U) o el dado de cierre (O) y el mandril, y sus radios.
4. **Simular proceso**: las herramientas se montan en la prensa, la lámina se forma en 3D (U con envolvente sobre el
   punzón; cierre O progresivo con mandril que entra y sale axialmente; recuperación elástica al abrir).

Resultados: carrera y fuerza por operación, diámetro exterior/interior, costura cerrada y tras recuperación elástica,
holgura del mandril, ciclo, piezas/hora y costo por pieza. La sección se calcula en deformación plana (2D) y se extruye a lo largo.
Si existe `samples/tools/manifest.json` (no se versiona: herramental de clientes) se ofrece como ejemplo y puede abrirse al inicio:
```json
{ "autostart": true, "blank": { "W": 245, "L": 1215, "T": 3.5 },
  "ops": [ { "name": "U forming", "file": "samples/tools/U.stp" }, { "name": "O forming", "file": "samples/tools/O.stp" } ] }
```

## Limitaciones
- Dobleces con radio interior 0 (aristas vivas) no se detectan como doblez.
- Piezas con esquinas cerradas/soldadas (lazos) no se desdoblan.
- Tiempos, tonelaje y K son estimaciones de ingeniería: ajusta los parámetros a tu máquina.

## Pruebas
```
cd pressbrake && npm install && npm test
```
Valida espesor, número de dobleces, barrenos, desdoblado plano exacto y secuencia sin colisiones en las piezas de `samples/`,
y la detección de herramental U/O, la cinemática de la sección y el plan U → O sobre herramental sintético.
