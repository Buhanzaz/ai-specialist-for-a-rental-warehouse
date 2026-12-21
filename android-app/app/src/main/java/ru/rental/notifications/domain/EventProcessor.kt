package ru.rental.notifications.domain

import ru.rental.notifications.data.EventLedger
import ru.rental.notifications.model.NotificationEvent

/** Показ системного уведомления. Возвращает true только при успешном вызове NotificationManager. */
fun interface EventNotifier {
    fun show(event: NotificationEvent): Boolean
}

/**
 * Идемпотентная обработка события:
 * 1) сохранить в историю (INSERT OR IGNORE по event.id);
 * 2) если уведомление ещё не показано — показать;
 * 3) только после успеха атомарно отметить показанным и поднять курсор.
 *
 * При любой ошибке курсор не двигается дальше этого события; клиент обязан разорвать
 * соединение и повторить синхронизацию с сохранённого курсора.
 */
class EventProcessor(
    private val ledger: EventLedger,
    private val notifier: EventNotifier,
) {
    sealed interface Outcome {
        /** [newlyStored] — событие впервые попало в историю; [notified] — уведомление показано сейчас. */
        data class Processed(val id: Long, val newlyStored: Boolean, val notified: Boolean) : Outcome
        data object Retry : Outcome
    }

    fun process(event: NotificationEvent): Outcome {
        if (event.kind == ru.rental.notifications.model.EventKind.RENTAL_TASK) {
            val taskId = TaskDetailsFactory.from(event).taskId
            if (taskId != null) {
                val existing = try {
                    ledger.findRentalTaskEvent(taskId)
                } catch (_: Exception) {
                    return Outcome.Retry
                }
                if (existing != null && existing.id != event.id) {
                    val canonical = event.copy(id = existing.id)
                    val incomingRevision = TaskDetailsFactory.from(canonical).revision
                    val existingRevision = ProtocolCodec.decodeStoredEvent(existing.payload)
                        ?.let(TaskDetailsFactory::from)?.revision
                    if (incomingRevision != null && incomingRevision == existingRevision) {
                        val alreadyNotified = try {
                            ledger.isNotified(existing.id)
                        } catch (_: Exception) {
                            return Outcome.Retry
                        } ?: return Outcome.Retry
                        if (alreadyNotified) {
                            return try {
                                ledger.advanceCursor(event.id)
                                Outcome.Processed(existing.id, newlyStored = false, notified = false)
                            } catch (_: Exception) {
                                Outcome.Retry
                            }
                        }
                    }
                    val updated = try {
                        ledger.upsertRentalRevision(existing.id, canonical)
                    } catch (_: Exception) {
                        false
                    }
                    if (!updated) return Outcome.Retry
                    val shown = try {
                        notifier.show(canonical)
                    } catch (_: Exception) {
                        false
                    }
                    if (!shown) return Outcome.Retry
                    return try {
                        ledger.markNotifiedAndAdvanceCursor(existing.id, event.id)
                        Outcome.Processed(existing.id, newlyStored = false, notified = true)
                    } catch (_: Exception) {
                        Outcome.Retry
                    }
                }
            }
        }
        val newlyStored = try {
            ledger.insertIfAbsent(event)
        } catch (_: Exception) {
            return Outcome.Retry
        }

        val notified = try {
            ledger.isNotified(event.id)
        } catch (_: Exception) {
            return Outcome.Retry
        } ?: return Outcome.Retry

        if (notified) {
            // Повторная доставка уже обработанного события после сброса/отставания курсора.
            return try {
                ledger.advanceCursor(event.id)
                Outcome.Processed(event.id, newlyStored = newlyStored, notified = false)
            } catch (_: Exception) {
                Outcome.Retry
            }
        }

        val shown = try {
            notifier.show(event)
        } catch (_: Exception) {
            false
        }
        if (!shown) return Outcome.Retry

        return try {
            ledger.markNotifiedAndAdvanceCursor(event.id, event.id)
            Outcome.Processed(event.id, newlyStored = newlyStored, notified = true)
        } catch (_: Exception) {
            // Уведомление уже показано, но отметка не сохранена: повторим — детерминированный
            // ID уведомления заменит его, а дубль в истории не появится (id — первичный ключ).
            Outcome.Retry
        }
    }
}
