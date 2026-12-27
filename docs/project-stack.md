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

Importing a project made of a front end (Vite, Next.js, Angular CLI or Vue CLI)
and, if there is one, a NestJS backend reads how to start it from its own files:
one package, separate folders or a monorepo. When the files settle everything the
recipe is saved as the project's own (place 1 above); when something is missing it
stays a proposal that says what. Both are seen and corrected in the import dialog
and in «Gestionar proyectos → Arranque de la app». Nothing is proposed over a
recipe file, which goes on deciding, and a recipe removed there does not come back.

```json
{
  "installCommand": "npm --prefix frontend install && npm --prefix backend install",
  "installFolders": ["frontend", "backend"],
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
- `installFolders`: folders with a lockfile of their own; a change in one installs again.
- The first service is the one Browser QA opens, so the front end goes first. The
  app counts as ready once every service answers.

The project has to let itself be told the ports. The backend reads its own from
the environment (`process.env.PORT ?? 3000`); the front end gets the backend's from
the environment too, in its dev server proxy or in its API address. An address
written in the code is reported, never edited: every task would call the same port.
Dev servers listen on 127.0.0.1, so on a runner only that machine reaches them.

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
