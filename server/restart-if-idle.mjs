// The command of the transient unit that restarts an idle runner: it looks once
// more right before doing it. Builtins only, like the modules it loads.
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { restartIfIdle } from './src/siblingrunner.js';

const { values } = parseArgs({ options: { unit: { type: 'string' }, data: { type: 'string' } } });
if (!/^[A-Za-z0-9@_.:-]+\.service$/.test(String(values.unit)) || !values.data) {
  process.stderr.write('restart-if-idle: --unit <unit>.service --data <dir>\n');
  process.exit(2);
}
process.env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid?.() ?? 0}`;

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: 120_000 }, (e, stdout, stderr) => resolve({ code: e ? e.code ?? 1 : 0, stdout, stderr }));
});

const status = await restartIfIdle({ unit: values.unit, dataDir: values.data, run });
process.stdout.write(`restart-if-idle: ${values.unit} ${status}\n`);
process.exit(status === 'error' ? 1 : 0);
