package ru.rental.notifications.model

/**
 * Строка локальной истории. [payload] — полный JSON события для экрана деталей.
 */
data class HistoryItem(
    val id: Long,
    val kind: EventKind,
    val title: String?,
    val body: String?,
    val sender: String?,
    val chatTitle: String?,
    val chatUrl: String?,
    val createdAt: String?,
    val receivedAt: String?,
    val storedAt: Long,
    val read: Boolean,
    val payload: String,
)

enum class HistoryFilter(val label: String, val kind: EventKind?) {
    ALL("Все", null),
    RENTAL("Аренда", EventKind.RENTAL_TASK),
    PERSONAL("Личные", EventKind.PERSONAL_MESSAGE),
    GROUP("Группы", EventKind.GROUP_MESSAGE);

    fun matches(item: HistoryItem): Boolean = kind == null || item.kind == kind
}

