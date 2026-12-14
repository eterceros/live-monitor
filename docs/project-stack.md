# A project's own stack: `.board/stack.json`

A project can keep the recipe behind a task's «start app» button in its own
repository, next to `.board/project.md`, so every board that watches it has it.
The file is one stack object, the same shape as `stack` in the board's config:

```json
{
  "installCommand": "npm ci",
  "services": {
    "web": { "command": "npm run dev -- --port {port}", "healthPath": "/" }
  }
}
```

- It is read from the project's **main checkout**, never from a task's worktree:
  a change takes effect once it is in that checkout. For a task on a runner, it
  is the runner's checkout.
- Order: a stack the board sets for the project (`overrides.stack`, not `null`),
  then this file, then what the board did without it.
- Leave `portRange` out: each board then uses its own `config.stack.portRange`,
  or 18080-18200.
- An invalid file is reported, by name, when the stack is started.
