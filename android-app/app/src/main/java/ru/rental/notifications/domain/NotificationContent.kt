package ru.rental.notifications.domain

import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.NotificationEvent

/** Разрешены только http/https-ссылки; любые другие схемы не запускаются. */
object ChatLinkPolicy {
    private val httpUrl = Regex("^https?://[^\\s/?#]+[^\\s]*$", RegexOption.IGNORE_CASE)

    fun isOpenable(url: String?): Boolean = url != null && httpUrl.matches(url.trim())
}

data class NotificationContent(
    val channelId: String,
    val title: String,
    val text: String,
    val bigText: String,
    val chatUrl: String?,
)

/**
 * Тексты системных уведомлений по контракту v1. Чистая функция — покрывается JVM-тестами.
 */
object NotificationContentBuilder {
    const val CHANNEL_RENTAL = "rental_tasks"
    const val CHANNEL_PERSONAL = "personal_messages"
    const val CHANNEL_GROUP = "group_messages"
    const val CHANNEL_SERVICE = "service_status"

    fun build(event: NotificationEvent): NotificationContent = when (event.kind) {
        EventKind.RENTAL_TASK -> buildRental(event)
        EventKind.PERSONAL_MESSAGE -> buildPersonal(event)
        EventKind.GROUP_MESSAGE -> buildGroup(event)
    }

    private fun buildRental(event: NotificationEvent): NotificationContent {
        val taskTitle = nonBlank(event.title) ?: "Задача аренды"
        val body = nonBlank(event.body)
        val text = if (body == null) taskTitle else "$taskTitle — $body"
        val bigText = if (body == null || body == taskTitle) taskTitle else "$taskTitle\n\n$body"
        return NotificationContent(
            channelId = CHANNEL_RENTAL,
            title = "Аренда бытовок",
            text = text,
            bigText = bigText,
            chatUrl = null,
        )
    }

    private fun buildPersonal(event: NotificationEvent): NotificationContent {
        val sender = nonBlank(event.sender) ?: nonBlank(event.title) ?: "Личное сообщение"
        val body = nonBlank(event.body) ?: "Новое личное сообщение"
        return NotificationContent(
            channelId = CHANNEL_PERSONAL,
            title = sender,
            text = body,
            bigText = body,
            chatUrl = openableChatUrl(event.chatUrl),
        )
    }

    private fun buildGroup(event: NotificationEvent): NotificationContent {
        val groupTitle = nonBlank(event.chatTitle) ?: nonBlank(event.title) ?: "Групповой чат"
        val sender = nonBlank(event.sender)
        val body = nonBlank(event.body) ?: "Новое сообщение"
        val text = if (sender == null) body else "$sender: $body"
        return NotificationContent(
            channelId = CHANNEL_GROUP,
            title = groupTitle,
            text = text,
            bigText = text,
            chatUrl = openableChatUrl(event.chatUrl),
        )
    }

    private fun openableChatUrl(url: String?): String? =
        url?.trim()?.takeIf { ChatLinkPolicy.isOpenable(it) }

    private fun nonBlank(value: String?): String? = value?.trim()?.takeIf { it.isNotEmpty() }
}

