import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readTasksFileMerged } from '../src/splitfmt.js';
import { durableHooks } from '../src/durable.js';

/**
 * El store es un singleton y `config.js` fija su directorio en la primera
 * importación, así que aquí hay **una** instancia para todo el archivo, sobre un
 * directorio temporal, y cada caso usa su propio número de tarea.
 */
const DIR = mkdtempSync(path.join(tmpdir(), 'hfsmon-store-'));
process.env.HFSMON_DATA_DIR = DIR;
// La ventana de producción es de 3 s; aquí basta una corta. Ninguna prueba cuenta con su
// duración: la escritura lleva fsync y puede tardar lo que quiera el disco.
process.env.HFSMON_PERSIST_DELAY_MS = '250';
const FILE = path.join(DIR, 'tasks.json');
const { store } = await import('../src/store.js');
after(async () => {
  await store.flushAsync();   // espera a la escritura en curso: aún tiene archivos abiertos en DIR
  store.flush();          // y de paso cancela el temporizador pendiente
  rmSync(DIR, { recursive: true, force: true });
});

const issue = (n) => ({ number: n, title: `prueba ${n}`, labels: [], url: 'x', closed: false });
const enDisco = () => readTasksFileMerged(FILE);
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera a que lo guardado cumpla `lista`; si no llega, el error dice qué faltaba. */
async function hastaQueEnDisco(que, lista) {
  const limite = Date.now() + 30_000;
  while (!lista(enDisco())) {
    if (Date.now() > limite) assert.fail(`no llegó al disco: ${que}`);
    await esperar(10);
  }
}

test('el arranque deja el archivo escrito sin esperar a nada', () => {
  assert.ok(existsSync(FILE), 'el store escribe al construirse');
});

test('una ráfaga de cambios se escribe una sola vez', async (t) => {
  const task = store.addTask(issue(1), 'hfs');
  // Que asiente lo del alta: escrito entero y sin ninguna escritura a medias.
  await hastaQueEnDisco('el alta de la tarea 1', (d) => d['1']?.log.length === task.log.length);
  await store.flushAsync();

  // Cada escritura del archivo de datos de la tarea acaba en un rename sobre él.
  const escrituras = [];
  const { renameSync } = durableHooks.ops;
  t.after(() => { durableHooks.ops.renameSync = renameSync; });
  durableHooks.ops.renameSync = (de, a) => {
    renameSync(de, a);
    if (path.dirname(a) !== DIR && /\.tmp(-s)?$/.test(de)) escrituras.push(a);
  };

  // La forma real de un turno: una entrada de log por llamada a herramienta.
  const antes = enDisco()['1'].log.length;
  for (let i = 0; i < 200; i++) store.addLog(task, 'chat', `🔧 Bash: paso ${i}`);

  // Todo esto va sin ceder el turno, y el rename de una escritura en segundo plano
  // necesita uno: solo una escritura hecha dentro de `addLog` puede verse aquí.
  assert.equal(enDisco()['1'].log.length, antes,
    'mientras dura la ráfaga el disco no se toca: ésa es toda la idea');
  assert.equal(task.log.length, antes + 200, 'aunque en memoria ya esté todo');

  await hastaQueEnDisco('la ráfaga de la tarea 1', (d) => d['1'].log.length !== antes);
  assert.equal(enDisco()['1'].log.length, antes + 200, 'y al asentarse se escribe entero');
  await store.flushAsync();   // acaba la escritura en curso y haría otra si quedara algo pendiente
  assert.equal(escrituras.length, 1, `una sola escritura: ${escrituras.join(', ')}`);
});

test('el estado en memoria es la verdad desde el primer instante', () => {
  const task = store.addTask(issue(2), 'hfs');
  store.addChat(task, null, 'user', 'hola');
  assert.equal(store.get(2).chats[0].messages.length, 1);
});

test('los eventos siguen siendo inmediatos', () => {
  const vistos = [];
  const escucha = (n, chatId, m) => { if (n === 3) vistos.push(m.text); };
  store.on('chat', escucha);
  const task = store.addTask(issue(3), 'hfs');
  store.addChat(task, null, 'assistant', 'respuesta');
  store.off('chat', escucha);
  assert.deepEqual(vistos, ['respuesta'], 'la interfaz no espera al disco');
});

test('flush escribe en el acto', () => {
  const task = store.addTask(issue(4), 'hfs');
  store.addChat(task, null, 'user', 'antes de salir');
  store.flush();
  assert.equal(enDisco()['4'].chats[0].messages.length, 1);
});

test('el chat tiene tope, como el log', () => {
  const task = store.addTask(issue(5), 'hfs');
  for (let i = 0; i < 700; i++) store.addChat(task, null, 'user', `mensaje ${i}`);

  const principal = task.chats[0];
  assert.equal(principal.messages.length, 600, 'se queda con los últimos 600');
  assert.equal(principal.messages.at(-1).text, 'mensaje 699');
  assert.equal(principal.messages[0].text, 'mensaje 100');
});

test('un mensaje que cambia en sitio viaja como delta y se persiste igual', async () => {
  const task = store.addTask(issue(9), 'hfs');
  const chat = task.chats[0];
  const updates = [];
  store.on('chat-update', (issue, chatId, u) => updates.push({ issue, chatId, ...u }));

  const bubble = store.addChat(task, null, 'user', 'a mitad de turno');
  assert.ok(bubble.id, 'todo mensaje nace con id');
  const tree = store.pushChat(task, chat, { role: 'activity', items: [] });
  assert.ok(tree.id);

  store.updateChat(task, chat, bubble, { patch: { delivery: 'inline' } });
  const item = { id: 't1', kind: 'tool', name: 'Read', status: 'running' };
  tree.items.push(item);
  store.updateChat(task, chat, tree, { item, parentId: null });

  assert.equal(bubble.delivery, 'inline', 'el parche se aplica al mensaje');
  assert.deepEqual(updates.map((u) => [u.messageId, u.patch, u.item?.id]), [
    [bubble.id, { delivery: 'inline' }, undefined],
    [tree.id, null, 't1'],
  ]);
  assert.equal(updates[1].issue, 9);
  assert.equal(updates[1].chatId, chat.id);

  // Se espera a que lleguen los mensajes, no a lo que se comprueba de ellos.
  await hastaQueEnDisco('los dos mensajes de la tarea 9', (d) => {
    const ids = d['9']?.chats[0]?.messages.map((m) => m.id) ?? [];
    return ids.includes(bubble.id) && ids.includes(tree.id);
  });
  const guardado = enDisco()['9'].chats[0].messages;
  assert.equal(guardado.find((m) => m.id === bubble.id).delivery, 'inline');
  assert.equal(guardado.find((m) => m.id === tree.id).items[0].id, 't1');
});

test('las tareas nuevas nacen en la máquina por defecto del tablero, que tiene que existir', async () => {
  const { settings } = await import('../src/settings.js');
  assert.equal(settings.defaultMachine, 'local');
  assert.throws(() => settings.update({ defaultMachine: 'marte' }), /defaultMachine must be one of/);
  const task = store.addTask(issue(11), 'hfs');
  assert.equal(task.machine, 'local', 'sin más máquinas configuradas, local');
  assert.equal(settings.snapshot().defaultMachine, 'local');
});

test('una tarea creada a mitad de una escritura no sale en tasks.json antes que su archivo de datos', async (t) => {
  await store.flushAsync();
  const { open, renameSync } = durableHooks.ops;
  t.after(() => Object.assign(durableHooks.ops, { open, renameSync }));
  let soltar;
  const suelta = new Promise((r) => { soltar = r; });
  const enMarcha = new Promise((avisar) => {
    durableHooks.ops.open = async (tmp, ...resto) => {
      if (path.basename(tmp) === '12.json.tmp') { avisar(); await suelta; }
      return open(tmp, ...resto);
    };
  });
  const fallos = [];
  durableHooks.ops.renameSync = (de, a) => {
    renameSync(de, a);
    // Lo que leería un arranque si el tablero muriera justo aquí.
    if (a === FILE) try { enDisco(); } catch (e) { fallos.push(e.message); }
  };

  store.addTask(issue(12), 'hfs');
  const escritura = store.flushAsync();
  await Promise.race([enMarcha, escritura]);
  store.addTask(issue(13), 'hfs');
  soltar();
  await escritura;
  await store.flushAsync();
  assert.deepEqual(fallos, []);
  assert.ok(enDisco()['13'], 'y la tarea nueva acaba guardada');
});

test('ni la que se crea en la pausa que precede al texto de tasks.json', async (t) => {
  await store.flushAsync();
  const { renameSync } = durableHooks.ops;
  t.after(() => Object.assign(durableHooks.ops, { renameSync }));
  const fallos = [];
  durableHooks.ops.renameSync = (de, a) => {
    renameSync(de, a);
    if (a === FILE) try { enDisco(); } catch (e) { fallos.push(e.message); }
  };

  const lenta = store.addTask(issue(14), 'hfs');
  let creada = false;
  // Serializarla gasta el turno: la escritura cede, y la tarea nueva entra antes de que siga.
  lenta.lenta = {
    toJSON() {
      for (const hasta = performance.now() + 20; performance.now() < hasta;);
      if (!creada) { creada = true; setImmediate(() => store.addTask(issue(15), 'hfs')); }
      return 1;
    },
  };
  await store.flushAsync();
  await store.flushAsync();
  delete lenta.lenta;
  store.persist(lenta);
  await store.flushAsync();
  assert.ok(creada);
  assert.deepEqual(fallos, []);
  assert.ok(enDisco()['15'], 'y la tarea nueva acaba guardada');
});
