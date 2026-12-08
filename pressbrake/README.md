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
- **Cámara:** arrastrar para girar, rueda o pellizco para zoom (hasta ~20 m de distancia), clic derecho o dos dedos para mover, doble clic sobre una pieza o herramienta para girar alrededor de ese punto. Botones en pantalla: acercar/alejar (también teclas + y −), girar, inclinar, giro automático y restablecer la vista; en pantallas angostas las vistas predefinidas se alejan para que quepa lo mismo a lo ancho.

## Herramental propio (predoblez → U forming → O forming)
Botón **Herramental U/O**: simula un proceso de formado con tus herramientas en lugar de punzón/matriz V estándar.
1. Captura ancho, largo y espesor de la lámina (blank), o carga el **blank desarrollado en STEP**. Si el blank es
   **TRB** (espesor variable a lo largo, p. ej. 3.5 → 5 → 3.5 mm), se detectan las zonas, su ancho y sus colores del
   STEP; cada espesor se simula como sección propia con la misma carrera de la prensa. Las herramientas que van por
   dentro de la lámina (punzón del predoblez, punzón de la U y mandril) se **alivian** lo que la zona es más gruesa
   (transición lineal donde cambia el espesor) para conservar el Ø exterior, y en 3D se pintan con el color de la
   zona, igual que la lámina; los dados exteriores no cambian. Se toma como referencia el espesor menor.
2. **+ Predoblez** (opcional): predoblez del borde en la plegadora con punzón estándar y matriz V:
   lado, **zona** (los primeros N mm desde el borde: arco + ala recta), ángulo y **radio del punzón** (0 = punzón
   agudo, radio natural ≈ 0.156·V; p. ej. R22 para un predoblez de radio grande). La V se elige para que el ala quede
   apoyada en el hombro de la matriz (tope ≥ 0.7·V); el comando compensa la recuperación elástica (Gardiner) y el
   radio interior abre tras la recuperación. Para ambos lados se agregan dos operaciones; entre ellas el operador gira
   la lámina 180° (una sola preparación para las dos).
3. Carga un STEP de herramientas por operación, en orden (p. ej. U forming, luego O forming). Convención de AutoForm:
   herramientas en posición cerrada, Z = dirección de la prensa, el eje más largo = largo de la pieza.
4. Se detecta automáticamente el dado inferior, el punzón (U) o el dado de cierre (O) y el mandril, y sus radios.
   Con mandril se elige la inserción: **partido** (una mitad entra por cada extremo, cada una recorre la mitad) o completo
   por un extremo.
5. **Simular proceso**: las herramientas se montan en la prensa, la lámina se forma en 3D (predoblez al aire con
   recuperación elástica; U con envolvente sobre el punzón; cierre O progresivo con el mandril entrando y saliendo
   axialmente; recuperación elástica al abrir).

Resultados: carrera y fuerza por operación, ángulo del predoblez antes y después de la U (si la zona predoblada choca con el cuerpo
del punzón al envolver, se plancha y se reporta la zona máxima desde el borde que lo conservaría), diámetro exterior/interior,
costura cerrada y tras recuperación elástica, holgura del mandril (final y al entrar en la U), ciclo, piezas/hora y
costo por pieza (con TRB: ángulo, Ø interior, costura y holgura del mandril por zona; fuerza sumada por el largo de cada
zona; masa y perímetro reales del blank). La sección se calcula en deformación plana (2D) y se extruye a lo largo.
Si existe `samples/tools/manifest.json` (no se versiona: herramental de clientes) se ofrece como ejemplo y puede abrirse al inicio:
```json
{ "autostart": true, "blank": { "W": 246.1, "L": 1215, "T": 3.5, "file": "samples/tools/TRB_blank.step" },
  "ops": [ { "name": "Predoblez izq.", "kind": "prebend", "side": "L", "dist": 25, "angle": 20, "radius": 22 },
           { "name": "Predoblez der.", "kind": "prebend", "side": "R", "dist": 25, "angle": 20, "radius": 22 },
           { "name": "U forming", "file": "samples/tools/U.stp" },
           { "name": "O forming", "file": "samples/tools/O.stp", "coreSplit": true } ] }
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
y la detección de herramental U/O, la cinemática de la sección, el predoblez (sección al aire, planchado por el punzón de la U)
y el plan predoblez → U → O con mandril partido sobre herramental sintético; el análisis de un blank TRB y el proceso
por zona de espesor con herramental interior aliviado.
