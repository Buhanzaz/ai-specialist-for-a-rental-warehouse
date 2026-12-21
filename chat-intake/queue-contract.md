# Контракт локальной SQLite-очереди заявок

## 1. Назначение

Слой очереди — локальное синхронное хранилище для первого агента (`chat-intake`). Первый агент читает переписку, при необходимости отправляет уточнение менеджеру (повторно — только после подтверждённого удаления прежнего вопроса) и ставит заявку на аренду бытовки в очередь для будущего приложения руководителя. Очередь не работает с браузером, LLM или сетью: только `node:sqlite` (`DatabaseSync`) и файловая система.

Точка входа — `openQueue(dbPath, options = {})` из `src/queue/queue.js`. Возвращается объект `TaskQueue`; все публичные методы синхронные. Ошибки домена — `QueueError` с полями `code` и `details` (`message` — человекочитаемое описание).

```js
import { openQueue, QueueError } from './src/queue/queue.js';

const queue = openQueue('./data/intake.sqlite', { now: () => new Date().toISOString() });
// ... синхронные вызовы ...
queue.close();
```

`dbPath` — путь к файлу или `':memory:'`. Для файла родительский каталог создаётся автоматически. `options.now` — функция, возвращающая ISO-строку времени; по умолчанию `() => new Date().toISOString()`.

Хранилище локальное и приватное: в пакетах, уточнениях и снимке evidence задачи лежат тексты сообщений и уточняющих вопросов. Файл БД нельзя публиковать, передавать во внешние сервисы или использовать в тестах с реальными переписками и персональными данными. В тестах и документации применяются только синтетические данные.

## 2. Открытие, миграции и закрытие

- Для каждой соединения при открытии: `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`.
- Для файловой БД дополнительно включается `PRAGMA journal_mode = WAL`; для `':memory:'` WAL не требуется.
- Версия схемы хранится в `PRAGMA user_version`. Текущая версия — `1`.
- Миграция выполняется в `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`: пустая БД получает все таблицы, индексы и триггеры v1 и `user_version = 1`. Повторное открытие уже мигрированной БД ничего не сбрасывает и не пересоздаёт.
- Если `user_version` новее поддерживаемой, открытие завершается `QueueError('UNSUPPORTED_SCHEMA_VERSION')`; соединение закрывается.
- `close()` закрывает соединение и идемпотентен. После закрытия любой публичный метод, кроме повторного `close()`, даёт `QueueError('QUEUE_CLOSED')`.

Все многошаговые изменения выполняются в транзакции `BEGIN IMMEDIATE` с `COMMIT` при успехе и `ROLLBACK` при любой ошибке, включая ошибки валидации и исключения внешнего валидатора. Частично изменённых статусов, курсоров или событий после ошибки не остаётся.

## 3. Схема v1

### `tasks`

Очередь заданий для будущего приложения руководителя.

| Поле | Назначение |
|---|---|
| `id` | UUID задания, `TEXT PRIMARY KEY` |
| `idempotency_key` | SHA-256 hex, `NOT NULL UNIQUE` |
| `schema_version` | `INTEGER NOT NULL DEFAULT 1` |
| `kind` | `TEXT NOT NULL DEFAULT 'cabin_rental_request'`, CHECK только `cabin_rental_request` |
| `title`, `brief` | Нормализованный заголовок и описание |
| `requirements_json` | JSON требований |
| `uncertainties_json` | JSON массива неопределённостей |
| `evidence_json` | Снимок источника: диалог, триггерные сообщения и тексты сообщений |
| `source_channel` | `TEXT NOT NULL DEFAULT 'bitrix24_chat'`, CHECK только `bitrix24_chat` |
| `source_dialog_id`, `source_dialog_name` | Источник |
| `source_message_ids_json` | JSON списка id сообщений, запустивших заявку |
| `created_by` | `TEXT NOT NULL DEFAULT 'chat-intake-v1'` |
| `status` | Статус задачи, см. ниже |
| `created_at`, `updated_at` | Временные метки |

Статусы задачи: `pending_approval`, `approved`, `rejected`, `in_progress`, `completed`, `failed`, `cancelled`. Первый агент создаёт задачу **только** в `pending_approval`. Остальные статусы зарезервированы под будущее приложение руководителя; API для их установки в этом слое отсутствует.

Индексы: `(status, created_at, id)` и `(created_at, id)`.

### `task_events`

Журнал событий задачи, только добавление.

| Поле | Назначение |
|---|---|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` |
| `task_id` | `TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT` |
| `event_type`, `actor`, `occurred_at` | Тип, автор и время события |
| `data_json` | `TEXT NOT NULL DEFAULT '{}'` |

Первый агент пишет единственное событие `task_created` с `actor = 'chat-intake-v1'` и `data = { batchId, sourceDialogId }`. Триггеры `task_events_no_update` и `task_events_no_delete` запрещают `UPDATE`/`DELETE` журнала на уровне SQLite. События будущего приложения не создаются.

### `dialog_state`

Курсор обработанной переписки и признак ожидания ответа.

| Поле | Назначение |
|---|---|
| `dialog_id` | `TEXT PRIMARY KEY` |
| `dialog_name` | Имя диалога или `NULL` |
| `last_processed_message_id`, `last_processed_at` | Курсор |
| `awaiting_reply` | `INTEGER NOT NULL DEFAULT 0 CHECK (0,1)` |
| `last_clarification_id` | Последнее завершённое уточнение |
| `updated_at` | Время обновления |

### `intake_batches`

Снимок пакета входящих сообщений, по которому принимается решение.

| Поле | Назначение |
|---|---|
| `id` | `TEXT PRIMARY KEY` |
| `dialog_id`, `dialog_name` | Диалог |
| `trigger_message_ids_json` | JSON упорядоченного списка триггерных id |
| `last_trigger_message_id`, `last_trigger_at` | Последнее триггерное сообщение и его время (может быть `NULL`) |
| `messages_json` | Исходный JSON-массив сообщений |
| `status` | Статус пакета, см. ниже |
| `outcome_json` | Итог (`{reason}` для `skipped`, `{taskId}` для `enqueued`, данные уточнения для `clarification_sent`) |
| `created_at`, `updated_at` | Временные метки |

Статусы пакета: `pending`, `clarifying`, `enqueued`, `skipped`, `clarification_sent`.

Частичный уникальный индекс `idx_intake_batches_one_open_per_dialog` по `dialog_id` для `status IN ('pending','clarifying')` гарантирует не более одного открытого пакета на диалог.

### `clarifications`

Внутренние попытки уточнения. Не являются заданиями для нижестоящих исполнителей.

| Поле | Назначение |
|---|---|
| `id` | UUID уточнения, `TEXT PRIMARY KEY` |
| `batch_id` | `TEXT NOT NULL REFERENCES intake_batches(id)` |
| `dialog_id` | Диалог |
| `trigger_message_ids_json`, `last_trigger_message_id` | Скопированы из пакета на момент создания намерения |
| `fields_json` | JSON массива уточняемых полей (порядок сохранён) |
| `text`, `text_hash` | Текст вопроса и его 64-символьный hex-хеш |
| `status` | Статус попытки, см. ниже |
| `sent_message_id` | id фактически отправленного сообщения после `sent` |
| `created_at`, `updated_at` | Временные метки |

Статусы уточнения: `sending`, `sent`, `unknown`, `aborted`.

Частичный уникальный индекс `idx_clarifications_one_active_per_batch` по `batch_id` для `status IN ('sending','unknown')` гарантирует не более одной активной попытки уточнения у пакета.

## 4. Публичный API

Все методы синхронные; невалидные входные данные дают `QueueError('INVALID_INPUT')`, отсутствие сущности — `QueueError('NOT_FOUND')`, недопустимый переход — `QueueError('INVALID_STATE')`.

### Диалог

- `getDialogState(dialogId)` → `{ dialogId, dialogName, lastProcessedMessageId, lastProcessedAt, awaitingReply: boolean, lastClarificationId, updatedAt } | null`.
- `setDialogBaseline({ dialogId, dialogName?, lastMessageId })` → состояние. Только первичная фиксация истории: если состояния ещё нет, создаёт его с `lastProcessedMessageId = lastMessageId`, `lastProcessedAt = now`, `awaitingReply = false`, без задач и событий. Если состояние уже есть, возвращает существующее без изменений: курсор, имя и `awaitingReply` не перезаписываются.

### Пакеты

- `getBatch(batchId)` → разобранный пакет или `null`.
- `getOpenBatchForDialog(dialogId)` → пакет в `pending`/`clarifying` или `null`.
- `listPendingBatches()` → пакеты `pending` по `(created_at, id)`.
- `createPendingBatch({ id, dialogId, dialogName?, triggerMessageIds, lastTriggerMessageId, lastTriggerAt?, messages })` → `{ batch, created }`. Требует непустые `id`, `dialogId`, уникальные непустые `triggerMessageIds`, вхождение `lastTriggerMessageId` в `triggerMessageIds`, массив `messages`. Повтор с тем же `id` и тем же `dialogId` возвращает существующий пакет с `created: false`; тот же `id` для другого диалога или второй открытый пакет того же диалога — `BATCH_CONFLICT`.
- `markBatchSkipped(batchId, { reason })` → пакет. Из `pending` одной транзакцией: `status = 'skipped'`, `outcome = { reason }`, `updated_at = now`, курсор диалога на `lastTriggerMessageId`/`lastTriggerAt || now`, `awaitingReply = false`, имя диалога. Повтор для уже `skipped` с тем же `reason` идемпотентен; с другим `reason` — `INVALID_STATE`. Для уже `enqueued` пакет возвращается без изменений (идемпотентный ответ). Из `clarifying`/`clarification_sent` — `INVALID_STATE`.

### Задачи

- `enqueueTaskFromBatch(batchId, draft, { validator? } = {})` → `{ task, created }`.
  - Структура `draft`: ровно четыре поля `title`, `brief`, `requirements`, `uncertainties`; лишние или недостающие поля — `INVALID_DRAFT`.
  - `title`: строка, после `trim` 1..120 символов; `brief`: строка, после `trim` 1..4000; сохраняются обрезанными.
  - `requirements`: непустой plain-объект (не массив), JSON-сериализация не длиннее 32768 символов; должен быть сериализуем в JSON.
  - `uncertainties`: массив до 20 непустых строк длиной до 500 символов каждая.
  - `validator(requirements)` вызывается после структурной проверки и может вернуть массив строк ошибок; непустой массив, исключение или некорректный результат дают `INVALID_DRAFT` с `details.errors`. Валидатор не вызывается для структурно неверного черновика и для повторного вызова по уже `enqueued` пакету.
  - Идемпотентный ключ: `sha256_hex('bitrix24_chat\0' + dialogId + '\0' + triggerMessageIds.join('\0'))`.
  - Разрешено только из `pending`. Если пакет уже `enqueued`, возвращается связанная задача (по `outcome.taskId` или ключу) с `created: false`.
  - Если задача с таким ключом уже есть, пакет привязывается как `enqueued` с `outcome = { taskId }`, курсор диалога двигается, но новая задача и новое событие не создаются (`created: false`).
  - Иначе одной транзакцией: `INSERT tasks` (UUID, `kind = 'cabin_rental_request'`, `status = 'pending_approval'`, `created_by = 'chat-intake-v1'`, source-поля и evidence из пакета), `INSERT task_events` (`task_created`), `UPDATE intake_batches` в `enqueued`, upsert `dialog_state` с курсором на `lastTriggerMessageId`, `lastProcessedAt = lastTriggerAt || now`, `awaitingReply = false`.
- `getTask(id)` → `{ id, idempotencyKey, schemaVersion, kind, title, brief, requirements, uncertainties, evidence, sourceChannel, sourceDialogId, sourceDialogName, sourceMessageIds, createdBy, status, createdAt, updatedAt } | null`.
- `listTasks({ status? } = {})` → массив задач по `(created_at, id)`; необязательный фильтр допустимого статуса.
- `getTaskEvents(taskId)` → массив `{ id, taskId, eventType, actor, occurredAt, data }` по возрастанию `id`; для отсутствующих событий — `[]`.

### Уточнения

- `createClarificationIntent({ batchId, fields, text, textHash })` → `{ clarification, created }`.
  - `fields` — непустой массив уникальных непустых строк, порядок сохраняется; `text` — непустая строка до 2000 символов; `textHash` — 64 hex-символа.
  - Намерение сохраняется в БД **до** фактической отправки. Из `pending` одной транзакцией: `INSERT clarifications` со статусом `sending` (триггерные id копируются из пакета) и перевод пакета в `clarifying`.
  - Если пакет уже `clarifying` и активно то же намерение (совпадают `fields` и `textHash`), возвращается оно с `created: false`. Другое активное намерение — `CLARIFY_EXISTS`. Для остальных статусов пакета — `INVALID_STATE`.
- `getClarification(id)` → `{ id, batchId, dialogId, triggerMessageIds, lastTriggerMessageId, fields, text, textHash, status, sentMessageId, createdAt, updatedAt } | null`.
- `getActiveClarificationForBatch(batchId)` → уточнение в `sending` или `unknown`, иначе `null`.
- `markClarificationUnknown(id)` → уточнение. Переводит `sending` в `unknown`; повтор для `unknown` идемпотентен. Для `sent`/`aborted` — `INVALID_STATE`. Пакет остаётся `clarifying`.
- `abortClarification(id)` → обновлённое уточнение. Разрешено только из `sending`: одной транзакцией пакет возвращается в `pending` (только если это уточнение действительно является активным у пакета в `clarifying`), уточнение получает `aborted`. `unknown` аварийно не откатывается: для него, как и для `sent`/`aborted`, — `INVALID_STATE`.
- `completeClarification(id, { sentMessageId })` → `{ clarification, batch }`. Требует непустой `sentMessageId`.
  - Если уже `sent` с тем же `sentMessageId`, возвращает текущие объекты без изменений (идемпотентно). Другой `sentMessageId` для `sent` — `INVALID_STATE`.
  - Из `sending` или `unknown` одной транзакцией: уточнение переводится в `sent` с `sentMessageId`; пакет — в `clarification_sent` с `outcome = { clarificationId, fields, sentMessageId, textHash }`; upsert `dialog_state` ставит курсор на `lastTriggerMessageId` уточнения, `lastProcessedAt = lastTriggerAt || now`, `awaitingReply = true`, `lastClarificationId = id`.
  - Из `aborted` — `INVALID_STATE`.
- `reopenClarificationBatch(batchId)` → пакет. Разрешено только из `clarification_sent`, если `outcome.clarificationId` указывает на существующую запись `clarifications`, принадлежащую этому пакету, со статусом `sent`; иначе `INVALID_STATE`. Одной транзакцией пакет переводится обратно в `pending` с `outcome = null`, а `dialog_state` этого диалога получает `awaitingReply = false` и `last_clarification_id = NULL`; курсор `last_processed_message_id` не меняется. Прежняя запись уточнения остаётся в `clarifications` со статусом `sent` и своим `sentMessageId` для аудита. Новое уточнение затем создаётся обычным `createClarificationIntent`; его активный индекс не конфликтует с архивной `sent`-записью. Ручное переоткрытие не является идемпотентным повтором: повторный вызов для уже `pending` даст `INVALID_STATE`.

## 5. Инварианты

1. **Один открытый пакет на диалог.** Статусы `pending` и `clarifying` считаются открытыми; уникальность обеспечивается и проверкой в транзакции, и частичным уникальным индексом.
2. **Одна активная попытка уточнения на пакет.** Активны `sending` и `unknown`; обеспечивается транзакцией и частичным уникальным индексом. Перед фактической отправкой намерение уже зафиксировано в `clarifications`.
3. **Атомарность постановки задачи.** Задача, событие `task_created`, перевод пакета в `enqueued` и сдвиг курсора диалога происходят в одной транзакции. Ошибка валидации или валидатора откатывает всё.
4. **Идемпотентность.** Повторные вызовы не создают дублей задач, событий, пакетов или активных уточнений; идемпотентные повторы не меняют `updatedAt` и курсор. Явное `reopenClarificationBatch` — отдельная контролируемая операция для уже завершённого `clarification_sent`; она сохраняет старую `sent`-запись и разрешает новое намерение только после перевода пакета в `pending`.
5. **Первый агент не подтверждает задачи.** В `TaskQueue` нет методов `approve`, `confirm`, `setStatus` и аналогичных. Созданная задача всегда остаётся в `pending_approval` до появления отдельного будущего приложения руководителя, которое в этом слое не реализовано.
6. **Уточнения внутренние.** Записи `clarifications` и пакеты в `clarifying`/`clarification_sent` не являются заданиями для нижестоящих исполнителей. Будущее приложение руководителя должно получать только `tasks` (в первую очередь `pending_approval`); после ответа менеджера следующие сообщения образуют новый пакет.
7. **Журнал только добавляется.** События `task_events` создаются только вставкой; API изменения/удаления отсутствует, а триггеры SQLite запрещают `UPDATE`/`DELETE`.
8. **Локальность и приватность.** Тексты переписок и уточнений хранятся только в локальной БД; сетевых вызовов слой не делает.

## 6. Коды ошибок

| Код | Когда возникает |
|---|---|
| `INVALID_INPUT` | Неверные типы, пустые обязательные строки/массивы, дубликаты id триггеров или полей, слишком длинный текст уточнения, неверный `textHash`, неверные `options`/`options.now` |
| `NOT_FOUND` | Нет пакета, уточнения или связанной задачи для операции |
| `INVALID_STATE` | Недопустимый переход статуса, несовпадение активного уточнения с пакетом, уже отправленное уточнение с другим `sentMessageId`, переоткрытие пакета без сохранённой `sent`-записи |
| `BATCH_CONFLICT` | Второй открытый пакет диалога или повтор `id` пакета для другого диалога |
| `INVALID_DRAFT` | Структурно неверный черновик, превышения размеров, ошибки или исключение `validator` (`details.errors` — массив строк) |
| `CLARIFY_EXISTS` | У пакета уже есть другое активное намерение уточнения |
| `QUEUE_CLOSED` | Вызов публичного метода после `close()` |
| `UNSUPPORTED_SCHEMA_VERSION` | `user_version` новее версии, поддерживаемой кодом |

## 7. Проверка

Автотесты `test/queue/queue.test.js` используют `node:test`, `node:assert/strict` и временные файлы через `mkdtempSync(os.tmpdir())`; после закрытия соединений временные каталоги удаляются. Покрыты миграция и повторное открытие, baseline без отката курсора, конфликты пакетов, skip и повторы, полный enqueue с событием и курсором, ошибки валидатора без изменений БД, идемпотентный ключ и повтор после reopen, все переходы уточнений, идемпотентные повторы, запрет подтверждения задачи, граничные размеры черновика и два одновременных соединения с файловой БД. Сценарий `reopenClarificationBatch` и повторная отправка после удаления проверяются через оркестратор `test/service.test.js` (сохранение архива, отсутствие дубля при видимом старом тексте, новое намерение только после подтверждённого отсутствия). Все тестовые данные синтетические.
