Un revisor ha pedido cambios en el pull request de la tarea #787 ("ci(inferno): US Core nightly red since 2026-08-09 — care_team_role_search hits localhost:8080, asserted-date search does not filter"), rama fix/787-inferno-us-core-nightly.

IMPORTANTE — lo que NO hay que hacer: el requisito original del issue **ya está implementado y aprobado como trabajo**; no vuelvas a analizarlo ni propongas rehacerlo. Aquí solo se juzga **lo que pide la review**, nada más.

<<changeRequestSection>>

Explora el código SOLO lo mínimo necesario para estimar el esfuerzo de atender esa petición: qué módulos toca, cuántos archivos, si algún punto entra en conflicto con el diseño actual o con otro comentario del propio revisor. NO implementes nada.

Clasifica como "simple" (cambios localizados que siguen la línea de lo ya hecho) o "complex" (varios módulos, decisiones de diseño no obvias, o algún punto que convenga discutir con el revisor antes de tocar).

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

Cada punto de la review es independiente de los demás: investígalos a la vez, no uno detrás de otro.

Tu ÚLTIMA línea debe ser exactamente:
TRIAGE_RESULT: {"complexity":"simple|complex","reason":"<una frase, en español>","summary":"<2-3 sentences, IN ENGLISH>"}

Sobre el idioma: `reason` solo se ve en el tablero, así que va en español. `summary` se escribe **en inglés**, como todo lo que pueda acabar en el repositorio.
