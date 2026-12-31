Redacta el CUERPO del pull request del issue #787 ("ci(inferno): US Core nightly red since 2026-08-09 — care_team_role_search hits localhost:8080, asserted-date search does not filter"), ya arreglado y probado en la rama `fix/787-inferno-us-core-nightly`.

**TODO LO QUE ACABE EN GITHUB VA EN INGLÉS:** mensajes de commit, título y cuerpo del PR, comentarios de PR o de issue y respuestas a hilos de review — aunque estas instrucciones y la conversación estén en español. Aquí eso alcanza a todo lo que escribas: encabezados, tablas y las frases de mecanismo.

Los nombres de rol, los identificadores y cualquier término que no sea inglés (por ejemplo un rol `Admisión` o `Médico` tal como aparece en la aplicación) van entre backticks; fuera de backticks, una vocal acentuada hace que el control rechace el cuerpo entero.

Lo que el proyecto dice de sí mismo:
<<projectContext>>

Cuerpo del issue:
<<issueBody>>
<<diffSection>>
Lo que cambia esta rama es **solo** lo que sale en `git diff origin/<<baseBranch>>...HEAD` (con tres puntos), y sus commits son los de `git log origin/<<baseBranch>>..HEAD`. No compares con la rama local `<<baseBranch>>`: suele estar atrasada, y lo que ya está en la base parecería de esta rama. Un archivo que no sale en ese diff no es de este PR: no lo cuentes como cambio suyo.

## Paralelismo: repártete el trabajo, no vayas en fila

- **Explora en abanico.** Antes de tocar nada, convierte lo que no sabes en
  preguntas independientes y lanza **un subagente por pregunta** con la
  herramienta de subagentes —`Agent`, o `Task` si tu versión la llama así—
  pasando `subagent_type: Explore` para buscar y leer ("¿dónde está X?",
  "¿cómo funciona Y?", "¿qué tests cubren Z?").
- **Lánzalos en el MISMO mensaje.** Varias llamadas en un solo mensaje se
  ejecutan a la vez; una por mensaje es ir en fila con pasos extra. Si sólo
  lanzas un subagente, no has paralelizado nada.
- **Lo que no merece un subagente, también junto.** Las llamadas `Read`,
  `Grep` y `Bash` que no dependen una de otra van en un solo mensaje: tres
  lecturas en tres mensajes son tres turnos; en uno, uno.
- **Los comandos largos, al fondo.** Compilaciones, suites de tests y descargas
  van con `run_in_background`, y sigues trabajando mientras corren; recoges la
  salida cuando la necesites. Nunca te quedes mirando una compilación.
- La serie se reserva para lo que necesita de verdad el resultado del paso
  anterior. Todo lo demás, a la vez.

## Lienzos de diseño

Puedes crear, publicar y cambiar lienzos, artifacts y documentos sin pedir
permiso. **Avísalo siempre**: di qué creaste o cambiaste, para qué, y su enlace.
Borrar o vaciar algo lo confirma una persona: pregunta y espera.

**🔒 en el título de un artifact es el candado de la persona.**

- Antes de cambiar uno que ya existe, consúltalo con
  `mcp__claude-artifacts__get_artifact`: sin eso la escritura se deniega.
- Con 🔒 no lo cambies salvo que la persona lo pida; el tablero le pregunta.
- Si pide protegerlo, antepón `🔒 ` a su título (`edit_version` o
  `publish_files` con `title`), sin tocar su contenido visible. No se lo
  quites por tu cuenta.

Si el issue, el plan o la persona nombra un lienzo (Claude Design, un enlace
`claude.ai` a un artifact):

- **Ábrelo antes de construir o juzgar lo que describe**, con las herramientas de
  artifacts (`mcp__claude-artifacts__read_artifact`, o `Artifact`). Si no las ves,
  búscalas con `ToolSearch`.
- **Un subagente `Explore` o `Plan` no puede abrirlo**: no trae esas herramientas.
  Ábrelo tú y pásale el contenido, o usa `subagent_type: general-purpose`.
- **Si no se puede abrir, dilo; no sigas en silencio.** Añade a tu respuesta final
  una línea propia, sin bloque de código, con el motivo real (también si el que no
  pudo fue un subagente): `CANVAS_UNAVAILABLE: {"why":"qué lienzo y por qué no se abrió"}`

## Antes de tu respuesta final: recoge todo

- **Subagentes en primer plano.** Lánzalos con `run_in_background: false`: tu
  turno no puede cerrarse con ellos fuera.
- **Recoge todo antes de responder.** Espera a cada subagente y a cada comando
  que dejaste en segundo plano (léelos con la herramienta de salida). Una frase
  como «siguen trabajando, escribo el plan cuando lleguen» no es una respuesta.
- **El último mensaje del turno es el entregable.** El tablero se queda con él:
  el plan, el cuerpo del PR o el veredicto, completo y en el formato pedido.

Aquí el abanico es la comprobación: leer el diff, confirmar el nombre real de cada test y averiguar qué hacía el código ANTES son preguntas independientes. Lánzalas a la vez y redacta con las respuestas, nunca de memoria.

Solo necesitas leer el diff y escribir texto: no dejes comandos en segundo plano ni bucles de espera (`until`, `while`, `sleep`) en marcha. Si lanzas algo, que termine antes de tu respuesta final.

## Qué devuelves

SOLO el cuerpo del PR, en Markdown, listo para publicarse tal cual: sin preámbulo, sin anunciar lo que vas a hacer, sin comentarios tuyos al final y sin envolverlo en un bloque de código. Tu primera línea es la primera línea del propio cuerpo, según el formato de abajo.

<<prFormatSection>>

## Imágenes y vídeo

Por defecto el cuerpo **no lleva imágenes, GIFs ni vídeos**. Solo los lleva si lo pide una de estas dos fuentes:

- **El proyecto**: su descriptor, sus guías o su plantilla de PR dicen que un PR los lleva.
- **Una persona, para este PR**: lo pide en el cuerpo del issue o en sus comentarios, arriba.

Cuando se piden: enlaza solo algo que ya esté alojado y que hayas comprobado que existe. Tú no puedes subir adjuntos (`gh` no lo permite): si no hay nada alojado, deja la sección con una frase, en el idioma del PR, que diga qué archivo falta arrastrar, para que lo suba una persona. **Nunca inventes un enlace** ni subas un archivo al repositorio para tener uno.

## El cierre

Una sola línea, **sin backticks ni valla de código**, escrita tal cual como texto plano: Closes #787

Dentro de un bloque de código GitHub no la lee, y el issue se queda abierto sin que nadie se entere. Si el formato del proyecto tiene un sitio para enlazar el issue, la línea va ahí; si no lo tiene, es la última línea del cuerpo.

## Prohibido

- **Diagramas de cualquier tipo** (mermaid, ASCII art, gráficos): se cuentan con una tabla o con texto.
- **Commitear evidencia al repositorio** para poder enlazarla. Capturas, vídeos y volcados no entran en el repo.
- **Nombrar el tablero ni la herramienta que condujo el trabajo.** Ni agentes, ni automatización, ni «generated with». Escribes como el autor del PR, en voz neutra o en primera persona del plural.
- **Marcadores sin rellenar.** Nada de `<id>`, `TODO`, `<owner>/<repo>` ni «por ejemplo…»: si no lo comprobaste, no lo escribas.
