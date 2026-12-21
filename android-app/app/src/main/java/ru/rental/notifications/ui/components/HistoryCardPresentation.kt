package ru.rental.notifications.ui.components

import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.domain.TaskDetailsFactory

/**
 * Тексты карточки истории, отделённые от Compose для JVM-проверки.
 *
 * У группового события в истории [HistoryItem.title] — название группы,
 * [HistoryItem.body] — только текст сообщения, а автор лежит в [HistoryItem.sender].
 * Поэтому автора показываем отдельной подписью, не изменяя текст сообщения.
 */
internal data class HistoryCardPresentation(
    val title: String,
    val senderLabel: String?,
    val statusLine: String?,
    val body: String?,
    val actionLabel: String,
)

internal fun historyCardPresentation(item: HistoryItem): HistoryCardPresentation {
    val title = item.title?.trim()?.takeIf { it.isNotEmpty() } ?: when (item.kind) {
        EventKind.RENTAL_TASK -> "Задача аренды"
        EventKind.PERSONAL_MESSAGE -> "Личное сообщение"
        EventKind.GROUP_MESSAGE -> item.chatTitle?.trim()?.takeIf { it.isNotEmpty() } ?: "Групповой чат"
    }
    val groupSender = if (item.kind == EventKind.GROUP_MESSAGE) {
        item.sender?.trim()?.takeIf { it.isNotEmpty() }
    } else {
        null
    }
    val details = if (item.kind == EventKind.RENTAL_TASK) {
        ProtocolCodec.decodeStoredEvent(item.payload)?.let(TaskDetailsFactory::from)
    } else {
        null
    }
    val statusLine = details?.statusLabel?.let { status ->
        buildString {
            append("Статус: ").append(status)
            details.deliveryStatusLabel?.let { append(" · ").append(it) }
        }
    }
    return HistoryCardPresentation(
        title = title,
        senderLabel = groupSender?.let { "Отправитель: $it" },
        statusLine = statusLine,
        body = item.body?.takeIf { it.isNotBlank() },
        actionLabel = if (item.kind == EventKind.RENTAL_TASK) "Открыть детали задачи" else "Открыть чат",
    )
}
