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

Importing a project, or opening «Gestionar proyectos → Arranque de la app», reads
its files and says what it understood and what it did not. It runs nothing, calls no
AI, and works in a thread of its own with a limit of 20 seconds and of files read, so
the board goes on answering; a look that did not finish says so.

It only knows how to start a front end (Vite, Next.js, Angular CLI or Vue CLI) and a
NestJS backend, in one package, separate folders or a monorepo. Everything else that
matters is listed with its file and **never gets a guessed command**: compose files,
Dockerfiles, other backends (Python, Go, Java, PHP, Ruby, Rust, .NET, other JavaScript
servers), mock servers, databases, variables of `.env.example` the recipe does not set
(names only) and addresses fixed in the code.

- **Complete**: nothing relevant is left unexplained.
- **Partial**: part of it was understood; the proposal may start half the app.
- **Not understood**: no app it knows how to start.

With several front ends all are listed and the person chooses. Folder and script names
with characters that mean something to a shell are not put in a command: they are
reported instead.

It is only ever a **proposal**: its commands come from the repository, and tasks
(Browser QA too) then install and start the app with nobody watching. It becomes the
project's own recipe (place 1 above) when a person confirms it. A recipe that already
exists, on the board or in a file, is never replaced without showing the differences
and asking.

**Probar una vez** installs and starts the recipe without a task, once the person
accepts running its commands. It works in a temporary git worktree of the checkout's
last commit, `<worktrees root>/_prueba`, for the reason tasks have one: your folder is
not installed in, built in or changed. So uncommitted changes and files git ignores
(`.env`) are not in it. It says how long each service took to answer, or shows its last
lines, and always stops and deletes everything, also when cancelled or, on the next
start, if the board died halfway. The recipe then shows when it was last tried with
success; changing it clears that.

**Terminar con IA** opens the project's chat with a message ready to send: what was
found, the draft and this guide. Nothing is sent until you send it.

**Guardar para el equipo** writes `.board/stack.json` without committing it: review it
and commit it yourself. It refuses values that look like secrets. From a recipe that
is in a file it also refuses any value the board does not show. While the board or
the machine's own file has a recipe, that one still wins over the team's.

A recipe looks like this:

```json
{
  "installCommand": "npm --prefix frontend install && npm --prefix backend install",
  "installFolders": ["frontend", "backend"],
  "requireHealthy": true,
  "services": {
    "web": {
      "command": "npm run dev -- --port {port} --strictPort --host 127.0.0.1",
      "cwd": "frontend", "healthPath": "/",
      "env": { "API_PORT": "{port:api}" }
    },
    "api": {
      "command": "npm run start", "cwd": "backend",
      "portEnv": "PORT", "healthPath": "/", "healthAny": true
    }
  }
}
```

- `{port:<service>}`, in `command`, `stopCommand` and `env`, is the port of another
  service of the same task. `{port}` is the service's own.
- `healthAny: true`: any answer but a 5xx counts as up. An API often has nothing at `/`.
  After the board loses sight of a stack, such an answer only counts if the process
  that gives it is the one the board started.
- `requireHealthy: true`: a service with no good answer within `healthTimeoutMinutes`
  (5 by default) fails the start. Without it the stack is shown as running, with a warning.
- `installFolders`: folders with a lockfile of their own; a change in one installs again.
- The first service is the one Browser QA opens, so the front end goes first. With
  `requireHealthy`, the app counts as ready only once every service answers.

The project has to let itself be told the ports. The backend reads its own from
the environment (`process.env.PORT ?? 3000`); the front end gets the backend's from
the environment too, in its dev server proxy or in its API address. An address
written in the code is reported, never edited: every task would call the same port.
Dev servers listen on 127.0.0.1, so on a runner only that machine reaches them.

**From a phone.** Sharing an app with a phone relays the front end only. When the page
calls the backend through its dev server proxy (`/api`), that works. When the page
itself calls `http://127.0.0.1:<port>`, 127.0.0.1 is the phone and the calls fail. So a
front end that has both gets the proxy's path in its address variable; one that only
has the variable is told `http://127.0.0.1:{port:api}`, with a note. A proxy that
rewrites the path, and Next.js (whose server cannot fetch a relative address), are
left with the full address.

## Which file to write

**A repository that is not only yours gets no board files.** Teammates do not use
your board: put the recipe in the machine's own file. First look for a compose
file or deploy recipe the project already ships that works unchanged, and keep
secrets in a separate file (for example an `--env-file` next to the recipe), not
in the JSON.

`.board/stack.json` is for a repository where everyone wants it.

## Rules

- The machine's file is read on the machine that runs the task, so one file
  serves every board that uses that machine.
- `.board/stack.json` is read from the **main checkout**, never from a task's
  worktree: a change takes effect once it is in that checkout.
- Leave `portRange` out: each board then uses its own `config.stack.portRange`,
  or 18080-18200.
- An invalid file is reported, by name, when the stack is started.
