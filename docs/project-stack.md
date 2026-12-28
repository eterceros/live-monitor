# Where a project's stack comes from

The recipe behind a task's «start app» button is one stack object, the same shape
as `stack` in the board's config:

```json
{
  "installCommand": "npm ci",
  "services": {
    "web": { "command": "npm run dev -- --port {port}", "healthPath": "/" }
  }
}
```

The first of these that exists wins:

1. A stack the board sets for the project (`overrides.stack`, not `null`).
2. **The machine's own file**, `~/.config/live-monitor/stacks/<owner>/<repo>.json`
   (lower case; `<project id>.json` for a project with no repository).
3. `.board/stack.json` in the project's main checkout.
4. What the board did without them (`config.stack`).

## Web projects: proposed on import

Importing a project, or opening «Gestionar proyectos → Arranque de la app», reads its
files and proposes a recipe. It runs nothing of the project, calls no AI and has a
time limit. It understands two ways of starting: a front end's own dev server (Vite,
Next.js, Angular CLI, Vue CLI) and a Docker Compose file, or both together. The answer
says what to do next:

- **Ready to try**: a whole recipe, nothing to ask.
- **Needs you**: which front end, compose file or lockfile, or values only you know.
- **Needs AI**: there is a web app, but the board cannot write its commands.
- **Collection**: several independent apps; choose one.
- **Nothing to start**: no page here.

None of them says that it works: only a trial does, and it shows its date. A proposal
is commands from a repository that tasks then run with nobody watching, so it is used
once a person confirms it, and never replaces a recipe without asking.

**Probar una vez** starts the recipe without a task, once you accept its commands: in a
temporary git worktree of the last commit (`<worktrees root>/_prueba`), so your folder
is not touched, and neither uncommitted changes nor `.env` are in it. It says how long
each service took, or shows its last lines and its containers', and always stops and
deletes what it made: processes, folder, containers, networks and volumes, also when
cancelled or, on the next start, if the board died halfway. With Docker missing or
stopped it says so before trying. The first build of the images can take long: 40
minutes are allowed when the recipe does not say.

**Que la IA la prepare y la pruebe** has a model write the recipe and the board try it, up to three
times. The model only reads a copy of the last commit. You see and accept the commands
before anything runs, and again if a later attempt changes a command, a folder or a
variable. It ends in a recipe that was tried, or in the reason why not.

**Values** that only you know (local passwords) are typed or generated in the dialog
and kept in `<repo>.values.json` beside the machine's own recipe, readable by you only.
A recipe names one as `{value:NAME}`, only inside `env`. Values are never shown again,
logged, given to the AI or written for the team. A stored one is only generated again if
you ask: a database keeps the password it was made with, and may not open with another.
They stay if the project is taken off
the board, as the recipes there do.

**Guardar para el equipo** writes `.board/stack.json` without committing it. It refuses
values that look like secrets and any value the board does not show.

## The keys of a recipe

```json
{
  "installCommand": "npm --prefix frontend ci && npm --prefix backend ci",
  "installFolders": ["frontend", "backend"],
  "requireHealthy": true,
  "services": {
    "web": {
      "command": "npm run dev -- --port {port} --strictPort --host 127.0.0.1",
      "cwd": "frontend", "env": { "API_PORT": "{port:api}" }
    },
    "api": {
      "command": "npm run start", "cwd": "backend", "portEnv": "PORT", "healthAny": true,
      "env": { "DB_PASSWORD": "{value:DB_PASSWORD}" }
    }
  }
}
```

- `{port}` is the port the board gives the service; `{port:<service>}`, that of another
  one. Both work in `command`, `stopCommand` and `env`; `portEnv` names a variable.
- `fixedPort`: the port, when the project cannot be told one; `usesPorts`: others its
  command takes. The start is refused while something else holds one, so only one task
  at a time runs the app.
- `oneAtATime: true`: the project fixes names the machine has one of (containers,
  networks), so a start is refused while another task of the project runs.
- `healthPath` (`/` by default) has to answer well. `healthAny: true`: any answer but a
  5xx counts, for an API with nothing at `/`.
- `requireHealthy: true`: a service with no good answer within `healthTimeoutMinutes`
  (5 by default) fails the start. Without it there is only a warning.
- `installFolders`: folders with a lockfile of their own; a change in one installs again.
- The first service is the page Browser QA opens, and the only one shared with a phone.

Docker Compose is one service, with `{task}` as the project name, so that each task has
its own containers and data. A command with `{task}` gets only the system's and Docker's
variables of this machine, plus the recipe's `env`: never the keys in the board's own
environment. An image name fixed in the file is replaced by one per task (`echo … | docker
compose … -f -`), so that no image of yours is built over.

A command with `{task}` is read whole or refused: `docker compose -p {task} -f <file> ...`
as above, alone or joined with `&&` to the project's own programs: `node`, `npm`, `npx`,
`pnpm`, `yarn`, `bun`, `python`, `python3`, `py`, `uv`, `php`, `composer`, `java`, `mvn`,
`gradle` or `dotnet`. No
`cd`, `set`, redirections, parentheses, `%`, `$` or `^`; use the service's `cwd` and `env`.

Right before each start the board asks `docker compose config`, with the same words, folder
and variables, what would start. A file that reaches out of the task's folder (a path, a
privilege, somebody else's volume or network, another compose file) is refused, and so is
one that docker cannot read: nothing starts. It counts as started when its command ended
well, its containers are healthy, its migrations and seeds ended with 0 and the page
answers. Such a recipe runs only on the board's own machine, not on a runner:

```json
{ "healthTimeoutMinutes": 40, "services": { "web": {
  "command": "docker compose -p {task} -f compose.yaml up -d --build --wait",
  "stopCommand": "docker compose -p {task} -f compose.yaml down",
  "env": { "WEB_PORT": "{port}", "DB_PASSWORD": "{value:DB_PASSWORD}" } } } }
```

## What of this machine's environment an app gets

The commands of a recipe (install, build, start and stop) do not get the board's
environment, where its owner's API keys are. They get, by name, what a system and
developer tools need (`PATH`, folders, language, proxies and certificates, `JAVA_HOME`,
`NODE_OPTIONS`, `npm_config_*`, `NVM_HOME`, `PNPM_HOME`, `CARGO_HOME`...; the list is in
`server/src/appenv.js`), what the board sets for the task and the recipe's `env`. A login
in an npm setting, in the address of a package index or in the options of a tool
(`GRADLE_OPTS`, `NODE_OPTIONS`...) does not pass, and the log says so by name.
`SSH_AUTH_SOCK` (packages fetched over git+ssh with your agent) and
`NODE_TLS_REJECT_UNAUTHORIZED` (turns certificate checks off) pass only through `passEnv`.

```json
{ "passEnv": ["OPENAI_API_KEY"], "services": { "web": { "command": "npm run dev -- --port {port}" } } }
```

`passEnv` lets named variables of the machine through, for every command: names, never
values. Whose keys a project may have is the owner's to say, so it counts in the board's
own recipe and in the machine's file, is ignored in `.board/stack.json` (the log says
so), is not written
there by «Guardar para el equipo», and an AI's recipe may not have it.

An app whose files mention a variable the machine has and it does not get says so, by
name, in its log, and on its card while it fails to start. The installs the board makes for a task or with «Prepare» hold back the same, and take
`passEnv` from the recipe or, for a project with no recipe, from `overrides.passEnv` in its
settings (`server/data/projects.json`); one that fails says what it did not get. A token
in your own `~/.npmrc` still works; one written there as `${NPM_TOKEN}` has to be let
through. Test commands, plan checks and the agents keep the board's environment: a suite
that lacks a variable looks like a broken fix, and the board would pay for repairs. On a runner the same holds for the runner's environment, once it is updated;
an older one still gives everything, and the log and the card say so.

This is not a sandbox: an app runs as you and can read your files.

## Which file to write

**A repository that is not only yours gets no board files.** Teammates do not use
your board: put the recipe in the machine's own file. First look for a compose file the
project already ships that works unchanged, and keep secrets out of the JSON (`{value:NAME}`).

`.board/stack.json` is for a repository where everyone wants it.

## Rules

- The machine's file is read on the machine that runs the task, so one file
  serves every board that uses that machine.
- `.board/stack.json` is read from the **main checkout**, never from a task's
  worktree: a change takes effect once it is in that checkout.
- Leave `portRange` out: each board then uses its own `config.stack.portRange`,
  or 18080-18200.
- An invalid file is reported, by name, when the stack is started.
