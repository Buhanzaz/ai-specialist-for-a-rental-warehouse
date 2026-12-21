#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { normalizeConfig } from './config.js';
import { DispatchError, openDispatchStore } from './store.js';

const HELP = `Использование:
  node src/cli.js approve <task-id> [--actor <имя>] [--db <путь>] [--json]
  node src/cli.js requeue <task-id> --reason <причина> [--allow-completed] [--actor <имя>] [--db <путь>] [--json]
  node src/cli.js status <task-id> [--db <путь>] [--json]
  node src/cli.js list [--status <статус>] [--db <путь>] [--json] [--actor <имя>]

Подтверждение — только явное действие человека. После approve задача
становится доступной Host-плагину task-dispatch для передачи отдельному
субагенту. Сам CLI никого не запускает и сообщения не отправляет.`;

const STATUSES = [
  'pending_approval',
  'approved',
  'in_progress',
  'clarification_draft',
  'clarification_sent',
  'completed',
  'failed',
];

function parseArgs(argv) {
  const positional = [];
  const flags = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--allow-completed') {
      flags.allowCompleted = true;
      continue;
    }
    if (arg === '--db' || arg === '--actor' || arg === '--status' || arg === '--reason') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new DispatchError('INVALID_ARGUMENT', `для ${arg} требуется значение`);
      }
      flags[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) throw new DispatchError('INVALID_ARGUMENT', `неизвестный параметр ${arg}`);
    positional.push(arg);
  }
  return { positional, flags };
}

function statusDetails(store, taskId) {
  const task = store.getTask(taskId);
  if (!task) throw new DispatchError('TASK_NOT_FOUND', `задача ${taskId} не найдена`);
  return { ...task, dispatches: store.listDispatches(taskId) };
}

function printJson(io, value) {
  io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeError(io, error) {
  const code = error?.code ?? 'CLI_ERROR';
  io.stderr.write(`Ошибка [${code}]: ${error?.message ?? String(error)}\n`);
}

/**
 * Synchronous CLI with injectable streams for tests.
 * Exit codes: 0 success, 1 operational error, 2 usage error.
 */
export function runCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const streams = { stdout, stderr };
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    stdout.write(`${HELP}\n`);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs(args);
  } catch (error) {
    writeError(streams, error);
    return 2;
  }
  const [command, taskId] = parsed.positional;
  if (!command || !['approve', 'requeue', 'status', 'list'].includes(command)) {
    stderr.write(`Неизвестная команда.\n${HELP}\n`);
    return 2;
  }
  if ((command === 'approve' || command === 'requeue' || command === 'status') && !taskId) {
    stderr.write(`Для ${command} нужен <task-id>.\n`);
    return 2;
  }
  if ((command === 'approve' || command === 'requeue' || command === 'status') && parsed.positional.length > 2) {
    stderr.write('Слишком много позиционных аргументов.\n');
    return 2;
  }
  if (command === 'list' && parsed.positional.length > 1) {
    stderr.write('list не принимает позиционных аргументов.\n');
    return 2;
  }
  if (parsed.flags.status !== undefined && !STATUSES.includes(parsed.flags.status)) {
    stderr.write(`Неизвестный статус: ${parsed.flags.status}\n`);
    return 2;
  }

  let store;
  try {
    const config = normalizeConfig(
      parsed.flags.db ? { dbPath: parsed.flags.db } : {},
      { env: io.env ?? process.env },
    );
    store = openDispatchStore(config.dbPath);
    if (command === 'approve') {
      const result = store.approveTask(taskId, { actor: parsed.flags.actor ?? 'owner' });
      if (parsed.flags.json) {
        printJson(streams, result);
      } else {
        const suffix = result.changed ? '' : ' (уже была подтверждена)';
        stdout.write(`Задача ${result.task.id} подтверждена${suffix}. Статус: ${result.task.status}.\n`);
      }
      return 0;
    }
    if (command === 'requeue') {
      const result = store.requeueTask(taskId, {
        actor: parsed.flags.actor ?? 'owner',
        reason: parsed.flags.reason,
        allowCompleted: parsed.flags.allowCompleted === true,
      });
      if (parsed.flags.json) {
        printJson(streams, result);
      } else {
        stdout.write(`Задача ${result.task.id} возвращена в очередь. Статус: ${result.task.status}.\n`);
      }
      return 0;
    }
    if (command === 'status') {
      const value = statusDetails(store, taskId);
      if (parsed.flags.json) {
        printJson(streams, value);
      } else {
        stdout.write(`Задача: ${value.id}\nСтатус: ${value.status}\nНазвание: ${value.title}\n`);
        stdout.write(`Диалог: ${value.sourceDialogName ?? '—'} (${value.sourceDialogId})\n`);
        stdout.write(`Обновлена: ${value.updatedAt}\n`);
        if (value.dispatches.length === 0) {
          stdout.write('Запуски: ещё не было\n');
        } else {
          stdout.write('Запуски:\n');
          for (const d of value.dispatches) {
            stdout.write(
              `  #${d.attempt} ${d.status} ${d.provider}/${d.model}/${d.reasoningEffort}` +
                ` (${d.childSessionId ?? '—'})${d.errorCode ? ` [${d.errorCode}]` : ''}\n`,
            );
          }
        }
      }
      return 0;
    }
    const tasks = store.listTasks({ status: parsed.flags.status });
    if (parsed.flags.json) {
      printJson(streams, tasks);
    } else if (tasks.length === 0) {
      stdout.write('Задач нет.\n');
    } else {
      for (const task of tasks) stdout.write(`${task.id}\t${task.status}\t${task.title}\n`);
    }
    return 0;
  } catch (error) {
    writeError(streams, error instanceof DispatchError ? error : error);
    return 1;
  } finally {
    if (store) {
      try {
        store.close();
      } catch {
        // Closing a read-only diagnostic command must not hide its result.
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli(process.argv.slice(2));
}
