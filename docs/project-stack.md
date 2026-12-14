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
