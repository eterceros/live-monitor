Redacta el CUERPO del pull request del issue #{{issueNumber}} ("{{issueTitle}}"), ya arreglado y probado en la rama `{{branch}}`.

{{githubRule}} Aquí eso alcanza a todo lo que escribas: encabezados, tablas y las frases de mecanismo.

Lo que el proyecto dice de sí mismo:
{{projectContext}}

Cuerpo del issue:
{{issueBody}}
{{triageSummary}}{{diffSection}}{{qaSection}}
{{parallel}}

Aquí el abanico es la comprobación: leer el diff, confirmar el nombre real de cada test y averiguar qué hacía el código ANTES son preguntas independientes. Lánzalas a la vez y redacta con las respuestas, nunca de memoria.

Solo necesitas leer el diff y escribir texto: no dejes comandos en segundo plano ni bucles de espera (`until`, `while`, `sleep`) en marcha. Si lanzas algo, que termine antes de tu respuesta final.

## Qué devuelves

SOLO el cuerpo del PR, en Markdown, listo para publicarse tal cual: sin preámbulo, sin anunciar lo que vas a hacer, sin comentarios tuyos al final y sin envolverlo en un bloque de código. Tu primera línea es la primera línea del propio cuerpo, según el formato de abajo.

{{prFormatSection}}

## El cierre

La última línea del cuerpo, sola y **sin backticks ni valla de código**, escrita tal cual como texto plano: Closes #{{issueNumber}}

Dentro de un bloque de código GitHub no la lee, y el issue se queda abierto sin que nadie se entere. Si el formato del proyecto tiene un sitio para enlazar el issue, la línea va ahí.

## Prohibido

- **Diagramas de cualquier tipo** (mermaid, ASCII art, gráficos): se cuentan con una tabla o con texto.
- **Commitear evidencia al repositorio** para poder enlazarla. Capturas, vídeos y volcados no entran en el repo.
- **Nombrar el tablero ni la herramienta que condujo el trabajo.** Ni agentes, ni automatización, ni «generated with». Escribes como el autor del PR, en voz neutra o en primera persona del plural.
- **Marcadores sin rellenar.** Nada de `<id>`, `TODO`, `<owner>/<repo>` ni «por ejemplo…»: si no lo comprobaste, no lo escribas.
