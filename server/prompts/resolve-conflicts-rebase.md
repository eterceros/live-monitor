La rama `{{branch}}` del issue #{{issueNumber}} ("{{issueTitle}}") choca con `origin/{{baseBranch}}`: la rama base avanzó ({{behind}} commit(s) por delante) y la rama no se puede poner encima sola. Esta es la misma sesión del fix, reanudada: conoces lo que cambiaste y por qué. Los commits de la rama pueden tener otro SHA que el que recuerdas: el contenido es el mismo.

Archivos en conflicto ({{conflictCount}}):
{{conflictFiles}}

Instrucciones de trabajo:
{{parallel}}

Qué hacer:

1. Ejecuta `git rebase origin/{{baseBranch}}` en este worktree. NUNCA uses `git merge`: en esta rama la base se integra siempre con rebase.
2. En cada parada, resuelve los archivos en conflicto conservando lo que hace esta rama **y** lo que trae la rama base. Ninguna de las dos partes se descarta sin decirlo. Ojo: durante un rebase `ours` (HEAD) es la rama base y `theirs` es el commit de esta rama, al revés que en un merge. Si ambas tocaron la misma lógica, combínalas de modo que se sigan cumpliendo las dos intenciones.
3. Añade lo resuelto con `git add <archivo>` y sigue con `GIT_EDITOR=true git rebase --continue` (sin editor: aquí no hay terminal), hasta que el rebase termine. Los mensajes de los commits no se cambian. No uses `git rebase --skip` salvo que el commit ya no aporte nada.
4. Comprueba que lo que tocaste compila o pasa su comprobación más rápida (un comando acotado, no la suite completa: la suite la corre el tablero después). Si hay que corregir algo, que quede dentro de los commits de la rama, sin cambios sin commitear.
5. En tu respuesta final escribe, **en inglés**, una línea por archivo en conflicto con la forma `- <ruta>: <cómo lo resolviste>` (qué conservaste de cada lado; si tuviste que quedarte con el comportamiento de uno solo, cuál y por qué). El tablero copia esas líneas al chat de la tarea: es lo que una persona leerá para saber qué decidiste.

Reglas:
- No hagas push, ni normal ni forzado: de eso se encarga el tablero, si toca.
- No pidas nada a una persona ni hagas preguntas. Si algún conflicto no tiene una resolución evidente y elegir una cambiaría lo que hace el código, ejecuta `git rebase --abort` y explica en tu respuesta final qué dos versiones chocan y por qué no pudiste decidir: el tablero lo dejará a una persona.
- No toques archivos que no estén en conflicto, salvo lo estrictamente necesario para que lo resuelto compile.
- No uses `--no-verify` ni cambies de rama, y no borres refs `refs/board-backup/`.
- {{processRule}} Every server or process you start to verify something, stop it before your final answer.
- {{shellRule}}Otra trampa: para descartar salida usa `/dev/null`, NUNCA `> nul`. El shell aquí es bash, así que `nul` no es el dispositivo de Windows sino un fichero que se crea en el worktree y que después impide borrarlo.
- No escribas nada en GitHub.
