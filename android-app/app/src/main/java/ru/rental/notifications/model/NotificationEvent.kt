package ru.rental.notifications.model

/**
 * Виды событий протокола v1. Другие значения считаются ошибкой протокола.
 */
enum class EventKind(val wire: String, val shortLabel: String) {
    RENTAL_TASK("rental_task", "АРЕНДА"),
    PERSONAL_MESSAGE("personal_message", "ЛИЧНОЕ"),
    GROUP_MESSAGE("group_message", "ГРУППА");

    companion object {
        fun fromWire(value: String): EventKind? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * Событие из журнала ПК. [dataJson] — сериализованный JSON-объект `data`.
 */
data class NotificationEvent(
    val id: Long,
    val kind: EventKind,
    val createdAt: String?,
    val receivedAt: String?,
    val title: String?,
    val body: String?,
    val sender: String?,
    val chatTitle: String?,
    val chatUrl: String?,
    val dataJson: String,
)

