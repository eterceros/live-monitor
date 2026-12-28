Redacta el CUERPO del pull request del issue #{{issueNumber}} ("{{issueTitle}}"), ya arreglado y probado en la rama `{{branch}}`.

{{githubRule}} Aquí eso alcanza a todo lo que escribas: encabezados, tablas y las frases de mecanismo.

Los nombres de rol, los identificadores y cualquier término que no sea inglés (por ejemplo un rol `Admisión` o `Médico` tal como aparece en la aplicación) van entre backticks; fuera de backticks, una vocal acentuada hace que el control rechace el cuerpo entero.

Lo que el proyecto dice de sí mismo:
{{projectContext}}

Cuerpo del issue:
{{issueBody}}
{{triageSummary}}{{diffSection}}{{qaSection}}
Lo que cambia esta rama es **solo** lo que sale en `git diff origin/{{baseBranch}}...HEAD` (con tres puntos), y sus commits son los de `git log origin/{{baseBranch}}..HEAD`. No compares con la rama local `{{baseBranch}}`: suele estar atrasada, y lo que ya está en la base parecería de esta rama. Un archivo que no sale en ese diff no es de este PR: no lo cuentes como cambio suyo.
{{parallel}}

Aquí el abanico es la comprobación: leer el diff, confirmar el nombre real de cada test y averiguar qué hacía el código ANTES son preguntas independientes. Lánzalas a la vez y redacta con las respuestas, nunca de memoria.

Solo necesitas leer el diff y escribir texto: no dejes comandos en segundo plano ni bucles de espera (`until`, `while`, `sleep`) en marcha. Si lanzas algo, que termine antes de tu respuesta final.

## Qué devuelves

SOLO el cuerpo del PR, en Markdown, listo para publicarse tal cual: sin preámbulo, sin anunciar lo que vas a hacer, sin comentarios tuyos al final y sin envolverlo en un bloque de código. Tu primera línea es la primera línea del propio cuerpo, según el formato de abajo.

{{prFormatSection}}

## Imágenes y vídeo

Por defecto el cuerpo **no lleva imágenes, GIFs ni vídeos**. Solo los lleva si lo pide una de estas dos fuentes:

- **El proyecto**: su descriptor, sus guías o su plantilla de PR dicen que un PR los lleva.
- **Una persona, para este PR**: lo pide en el cuerpo del issue o en sus comentarios, arriba.

Cuando se piden: enlaza solo algo que ya esté alojado y que hayas comprobado que existe. Tú no puedes subir adjuntos (`gh` no lo permite): si no hay nada alojado, deja la sección con una frase, en el idioma del PR, que diga qué archivo falta arrastrar, para que lo suba una persona. **Nunca inventes un enlace** ni subas un archivo al repositorio para tener uno.

## El cierre

Una sola línea, **sin backticks ni valla de código**, escrita tal cual como texto plano: Closes #{{issueNumber}}

Dentro de un bloque de código GitHub no la lee, y el issue se queda abierto sin que nadie se entere. Si el formato del proyecto tiene un sitio para enlazar el issue, la línea va ahí; si no lo tiene, es la última línea del cuerpo.

## Prohibido

- **Diagramas de cualquier tipo** (mermaid, ASCII art, gráficos): se cuentan con una tabla o con texto.
- **Commitear evidencia al repositorio** para poder enlazarla. Capturas, vídeos y volcados no entran en el repo.
- **Nombrar el tablero ni la herramienta que condujo el trabajo.** Ni agentes, ni automatización, ni «generated with». Escribes como el autor del PR, en voz neutra o en primera persona del plural.
- **Marcadores sin rellenar.** Nada de `<id>`, `TODO`, `<owner>/<repo>` ni «por ejemplo…»: si no lo comprobaste, no lo escribas.
