#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfigError,
  DEFAULT_CONFIG_REL,
  connectionInfo,
  initConfig,
  loadConfig,
} from './config.js';
import { HubListenError, NotificationHub } from './server.js';
import { StoreError } from './store.js';

const USAGE = `Использование: node notification-hub/src/cli.js <команда> [параметры]

Команды:
  init        создать файл конфигурации со случайными токенами (секреты не печатаются)
  connection  показать параметры подключения Android-устройства
  serve       запустить HTTP/WebSocket-мост

Общие параметры:
  --config <путь>   путь к config.json (иначе NOTIFY_HUB_CONFIG или ${DEFAULT_CONFIG_REL})
  -h, --help        показать справку

init:
  [--host <IPv4>]              явный адрес для прослушивания; иначе первый Tailscale IPv4
  [--port <число>]             порт (по умолчанию 8787)
  [--poll-interval-ms <число>] период опроса очереди (по умолчанию 1500)
  [--queue-db <путь>]          путь к очереди чат-интейка
  [--db <путь>]                путь к журналу событий моста
  [--force]                    перегенерировать существующий config.json

connection:
  [--json]                     машиночитаемый вывод
  [--with-ingest]              дополнительно показать ingestToken и URL приёма
                              (секрет; использовать только для настройки монитора)

serve:
  Загружает конфигурацию и работает до SIGINT/SIGTERM. Токены не выводятся.
`;

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliError';
  }
}

function parseFlags(args, { values = [], booleans = [] } = {}) {
  const result = { positional: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      result.positional.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      result.positional.push(arg);
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new CliError(`Неизвестный параметр: ${arg}`);
    }
    const equalIndex = arg.indexOf('=');
    const name = equalIndex >= 0 ? arg.slice(2, equalIndex) : arg.slice(2);
    const inlineValue = equalIndex >= 0 ? arg.slice(equalIndex + 1) : undefined;

    if (booleans.includes(name)) {
      if (inlineValue !== undefined) {
        throw new CliError(`Параметр --${name} не принимает значение`);
      }
      if (Object.hasOwn(result, name)) {
        throw new CliError(`Параметр --${name} указан повторно`);
      }
      result[name] = true;
      continue;
    }
    if (values.includes(name)) {
      if (Object.hasOwn(result, name)) {
        throw new CliError(`Параметр --${name} указан повторно`);
      }
      let value = inlineValue;
      if (value === undefined) {
        index += 1;
        value = args[index];
      }
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new CliError(`Для --${name} требуется непустое значение`);
      }
      result[name] = value;
      continue;
    }
    throw new CliError(`Неизвестный параметр: --${name}`);
  }
  return result;
}

function makeLogger(stream = console) {
  const write = (method, message) => {
    stream[method](`[notification-hub] ${message}`);
  };
  return {
    info: (message) => write('log', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
  };
}

function outputConnection(config, flags, stdout = process.stdout) {
  const withIngest = Boolean(flags['with-ingest']);
  const info = connectionInfo(config, { includeIngestToken: withIngest });
  if (flags.json) {
    stdout.write(`${JSON.stringify({ ok: true, protocol: 1, ...info }, null, 2)}\n`);
    return;
  }
  const lines = [
    'Подключение Android (deviceToken — секрет, не публиковать и не писать в логи):',
    `  WebSocket URL: ${info.websocketUrl}`,
    '  deviceId: постоянный случайный UUID, который генерирует приложение',
    `  deviceToken: ${info.deviceToken}`,
  ];
  if (withIngest) {
    lines.push(
      '',
      'Служебный приём монитора (ingestToken — отдельный секрет, не публиковать):',
      `  POST URL: ${info.ingestUrl}`,
      `  ingestToken: ${info.ingestToken}`,
    );
  }
  stdout.write(`${lines.join('\n')}\n`);
}

async function serveCommand(flags) {
  const config = loadConfig({ configPath: flags.config });
  const logger = makeLogger(console);
  const hub = new NotificationHub(config, { logger });
  try {
    await hub.start();
  } catch (error) {
    await hub.stop();
    throw error;
  }
  logger.info(`Сервер запущен на ${config.bindHost}:${hub.port}`);

  return new Promise((resolveExit) => {
    let stopping = false;
    const removeHandlers = () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    };
    const shutdown = async (signal) => {
      if (stopping) {
        // Повторный сигнал — явный запрос немедленного завершения.
        process.exit(signal === 'SIGINT' ? 130 : 143);
      }
      stopping = true;
      logger.info(`Получен ${signal}, корректно завершаю работу`);
      try {
        await hub.stop();
        logger.info('Сервер остановлен');
        removeHandlers();
        resolveExit(0);
      } catch {
        logger.error('Не удалось корректно остановить сервер');
        removeHandlers();
        resolveExit(1);
      }
    };
    const onSigint = () => {
      void shutdown('SIGINT');
    };
    const onSigterm = () => {
      void shutdown('SIGTERM');
    };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  });
}

/**
 * Точка входа CLI. Возвращает код выхода; при serve разрешается после
 * корректной остановки по сигналу. Секреты никогда не попадают в stderr.
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  try {
    const [command, ...rest] = argv;
    if (!command || command === '--help' || command === '-h' || command === 'help') {
      stdout.write(USAGE);
      return 0;
    }
    if (command === 'init') {
      const flags = parseFlags(rest, {
        values: ['config', 'host', 'port', 'poll-interval-ms', 'queue-db', 'db'],
        booleans: ['force'],
      });
      if (flags.help) {
        stdout.write(USAGE);
        return 0;
      }
      if (flags.positional.length > 0) throw new CliError('Команда init не принимает позиционных аргументов');
      if (flags.host !== undefined && flags.host.startsWith('-')) {
        // Отрицательные значения не являются корректным хостом, но подсказка
        // остаётся понятной без печати самих аргументов.
        throw new CliError('Параметр --host должен быть корректным IPv4-адресом');
      }
      const created = initConfig({
        configPath: flags.config,
        host: flags.host,
        port: flags.port,
        pollIntervalMs: flags['poll-interval-ms'],
        queueDb: flags['queue-db'],
        dbPath: flags.db,
        force: Boolean(flags.force),
      });
      stdout.write(
        `Конфигурация создана: ${created.configPath}\n` +
          'Случайные токены записаны только в файл и не выводятся.\n' +
          'Параметры для Android можно показать командой connection (секрет — не публиковать).\n',
      );
      return 0;
    }
    if (command === 'connection') {
      const flags = parseFlags(rest, { values: ['config'], booleans: ['json', 'with-ingest'] });
      if (flags.help) {
        stdout.write(USAGE);
        return 0;
      }
      if (flags.positional.length > 0) {
        throw new CliError('Команда connection не принимает позиционных аргументов');
      }
      const config = loadConfig({ configPath: flags.config });
      outputConnection(config, flags, stdout);
      return 0;
    }
    if (command === 'serve') {
      const flags = parseFlags(rest, { values: ['config'] });
      if (flags.help) {
        stdout.write(USAGE);
        return 0;
      }
      if (flags.positional.length > 0) {
        throw new CliError('Команда serve не принимает позиционных аргументов');
      }
      return await serveCommand(flags);
    }
    throw new CliError(`Неизвестная команда: ${command}. Используйте --help`);
  } catch (error) {
    if (
      error instanceof CliError ||
      error instanceof ConfigError ||
      error instanceof HubListenError ||
      error instanceof StoreError
    ) {
      // Сообщения этих ошибок не содержат значений токенов и текстов событий.
      stderr.write(`Ошибка: ${error.message}\n`);
      return 2;
    }
    stderr.write('Ошибка: непредвиденный сбой (подробности не выводятся из-за секретов в памяти)\n');
    return 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath && (invokedPath === modulePath || invokedPath.toLowerCase() === modulePath.toLowerCase())) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
