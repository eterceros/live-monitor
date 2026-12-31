La rama `fix/787-inferno-us-core-nightly` del issue #787 ("ci(inferno): US Core nightly red since 2026-08-09 — care_team_role_search hits localhost:8080, asserted-date search does not filter") choca con `origin/<<baseBranch>>`: la rama base avanzó (<<behind>> commit(s) por delante) y la rama no se puede poner encima sola. Esta es la misma sesión del fix, reanudada: conoces lo que cambiaste y por qué. Los commits de la rama pueden tener otro SHA que el que recuerdas: el contenido es el mismo.

Archivos en conflicto (<<conflictCount>>):
<<conflictFiles>>

Instrucciones de trabajo:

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
- **Editar en paralelo, sólo en archivos distintos.** Los subagentes comparten
  este worktree: dos escribiendo el mismo archivo se pisan y gana el último sin
  avisar a nadie. Reparte por archivo o por módulo; si dos cambios dependen de
  verdad uno del otro, hazlos tú, en serie.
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

Qué hacer:

1. Ejecuta `git rebase origin/<<baseBranch>>` en este worktree. NUNCA uses `git merge`: en esta rama la base se integra siempre con rebase.
2. En cada parada, resuelve los archivos en conflicto conservando lo que hace esta rama **y** lo que trae la rama base. Ninguna de las dos partes se descarta sin decirlo. Ojo: durante un rebase `ours` (HEAD) es la rama base y `theirs` es el commit de esta rama, al revés que en un merge. Si ambas tocaron la misma lógica, combínalas de modo que se sigan cumpliendo las dos intenciones.
3. Añade lo resuelto con `git add <archivo>` y sigue con `GIT_EDITOR=true git rebase --continue` (sin editor: aquí no hay terminal), hasta que el rebase termine. Los mensajes de los commits no se cambian. No uses `git rebase --skip` salvo que el commit ya no aporte nada.
4. Comprueba que lo que tocaste compila o pasa su comprobación más rápida (un comando acotado, no la suite completa: la suite la corre el tablero después). Si hay que corregir algo, que quede dentro de los commits de la rama, sin cambios sin commitear.
5. En tu respuesta final escribe, **en inglés**, una línea por archivo en conflicto con la forma `- <ruta>: <cómo lo resolviste>` (qué conservaste de cada lado; si tuviste que quedarte con el comportamiento de uno solo, cuál y por qué). El tablero copia esas líneas al chat de la tarea: es lo que una persona leerá para saber qué decidiste.

Reglas:
- No hagas push, ni normal ni forzado: de eso se encarga el tablero, si toca.
- No pidas nada a una persona ni hagas preguntas. Si algún conflicto no tiene una resolución evidente y elegir una cambiaría lo que hace el código, ejecuta `git rebase --abort` y explica en tu respuesta final qué dos versiones chocan y por qué no pudiste decidir: el tablero lo dejará a una persona.
- No toques archivos que no estén en conflicto, salvo lo estrictamente necesario para que lo resuelto compile.
- No uses `--no-verify` ni cambies de rama, y no borres refs `refs/board-backup/`.
- **PROCESOS Y PUERTOS — lo tuyo, sí; lo ajeno, nunca.** Puedes parar y limpiar los procesos que arrancaste TÚ en esta tarea (tus servidores de prueba, tus comandos de fondo, los puertos que abriste). NUNCA toques un proceso que no arrancaste tú: los puertos 8080 y 8090 son los servidores de Edson en su checkout principal, y otros worktrees tienen los suyos. Si no sabes quién lo arrancó, no lo toques. Los servidores que levantó el tablero para esta tarea se paran desde el tablero: si necesitas reiniciarlos, dilo en vez de matarlos. Si necesitas levantar algo, usa un puerto libre >18000 y compruébalo antes. **Para esperar a algo tuyo en segundo plano, léelo con BashOutput cuando vayas a usar su resultado**, y si necesitas que termine antes de seguir, lánzalo en primer plano con su `timeout`. Nunca encadenes `sleep` en segundo plano para hacer tiempo: cada uno que vence te interrumpe, y los que dejes pendientes te seguirán interrumpiendo cuando ya hayas terminado. Every server or process you start to verify something, stop it before your final answer.
- Otra trampa: para descartar salida usa `/dev/null`, NUNCA `> nul`. El shell aquí es bash, así que `nul` no es el dispositivo de Windows sino un fichero que se crea en el worktree y que después impide borrarlo.
- No escribas nada en GitHub.
