package ru.rental.notifications.domain

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import ru.rental.notifications.model.NotificationEvent

data class TaskDetails(
    val title: String,
    val description: String?,
    val statusRaw: String?,
    val statusLabel: String?,
    val requirements: List<String>,
    val sourceDialogName: String?,
    val taskId: String?,
    val deliveryStatusRaw: String? = null,
    val deliveryStatusLabel: String? = null,
    val deliveryErrorCode: String? = null,
    val reply: String? = null,
    val revision: String? = null,
)

/**
 * Разбор `data` задачи аренды для экрана деталей. Требования могут прийти
 * массивом, объектом или строкой (в том числе строкой с JSON внутри).
 */
object TaskDetailsFactory {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun from(event: NotificationEvent): TaskDetails {
        val data = runCatching { json.parseToJsonElement(event.dataJson) as? JsonObject }.getOrNull()
            ?: JsonObject(emptyMap())
        val statusRaw = data.stringOrNull("status")
        return TaskDetails(
            title = event.title?.trim()?.takeIf { it.isNotEmpty() } ?: "Задача аренды",
            description = event.body?.trim()?.takeIf { it.isNotEmpty() },
            statusRaw = statusRaw,
            statusLabel = formatStatus(statusRaw),
            requirements = formatRequirements(data["requirements"]),
            sourceDialogName = data.stringOrNull("sourceDialogName")?.trim()?.takeIf { it.isNotEmpty() },
            taskId = data.scalarOrNull("taskId"),
            deliveryStatusRaw = data.stringOrNull("deliveryStatus"),
            deliveryStatusLabel = formatDeliveryStatus(data.stringOrNull("deliveryStatus")),
            deliveryErrorCode = data.stringOrNull("deliveryErrorCode")?.trim()?.takeIf { it.isNotEmpty() },
            reply = data.stringOrNull("reply")?.trim()?.takeIf { it.isNotEmpty() },
            revision = data.stringOrNull("revision"),
        )
    }

    fun formatRequirements(element: kotlinx.serialization.json.JsonElement?): List<String> {
        if (element == null || element is JsonNull) return emptyList()
        if (element is JsonPrimitive) {
            val text = element.content.trim()
            if (text.isEmpty()) return emptyList()
            if (text.startsWith("[") || text.startsWith("{")) {
                val parsed = runCatching { json.parseToJsonElement(text) }.getOrNull()
                if (parsed != null && parsed !is JsonPrimitive) return formatRequirements(parsed)
            }
            return listOf(text)
        }
        if (element is JsonArray) {
            return element.flatMap { item ->
                when (item) {
                    is JsonNull -> emptyList()
                    is JsonPrimitive -> {
                        val text = item.content.trim()
                        if (text.isEmpty()) emptyList() else listOf(text)
                    }
                    else -> formatRequirements(item)
                }
            }
        }
        if (element is JsonObject) {
            return element.map { (key, value) ->
                val rendered = render(value)
                if (rendered.isEmpty()) humanizeKey(key) else "${humanizeKey(key)}: $rendered"
            }
        }
        return emptyList()
    }

    fun formatStatus(raw: String?): String? {
        val status = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return when (status.lowercase()) {
            "pending_approval" -> "Ожидает согласования"
            "approved" -> "Согласована"
            "rejected" -> "Отклонена"
            "in_progress" -> "В работе"
            "completed", "done" -> "Выполнена"
            "failed" -> "Ошибка выполнения"
            "cancelled", "canceled" -> "Отменена"
            "already_handled" -> "Уже обработана на ПК"
            "not_found" -> "Не найдена на ПК"
            else -> status
        }
    }

    fun formatDeliveryStatus(raw: String?): String? = when (raw?.trim()?.lowercase()) {
        null, "", "none" -> null
        "pending", "sending" -> "Ответ отправляется в чат"
        "delivered" -> "Ответ доставлен в чат"
        "retryable" -> "Повторяем отправку ответа"
        "unknown" -> "Доставка ответа уточняется"
        "failed" -> "Ответ не доставлен"
        else -> "Состояние доставки уточняется"
    }

    /** Понятная владельцу причина без технических деталей и без текста ответа. */
    fun deliveryErrorLabel(code: String?): String? = when (code?.trim()?.uppercase()) {
        null, "" -> null
        "BITRIX_AUTH_UNAVAILABLE" -> "Не удалось подтвердить вход в Bitrix24. Обновите авторизацию на компьютере."
        "REPLY_UNKNOWN", "DELIVERY_TRANSPORT_EXCEPTION", "DELIVERY_INTERRUPTED" ->
            "Отправка не подтверждена. Сообщение автоматически повторно не отправится — проверьте чат."
        "REPLY_CONFIRMATION_TIMEOUT" -> "Не дождались подтверждения отправки. Проверьте чат перед повтором."
        "CHAT_INTAKE_NOT_AUTHENTICATED", "AUTH_REQUIRED" ->
            "Нужен обновлённый вход в Bitrix24 на компьютере. После этого отправка повторится."
        else -> "Ответ пока не отправлен. Причина указана в журнале на компьютере."
    }

    private fun render(value: kotlinx.serialization.json.JsonElement?): String = when (value) {
        null, is JsonNull -> ""
        is JsonPrimitive -> value.content.trim()
        is JsonArray -> value.mapNotNull { item ->
            when (item) {
                is JsonNull -> null
                is JsonPrimitive -> item.content.trim().takeIf { it.isNotEmpty() }
                else -> render(item).takeIf { it.isNotEmpty() }
            }
        }.joinToString(", ")
        is JsonObject -> value.entries.mapNotNull { (k, v) ->
            val rendered = render(v)
            if (rendered.isEmpty()) null else "${humanizeKey(k)}: $rendered"
        }.joinToString("; ")
        else -> ""
    }

    private fun humanizeKey(key: String): String = key
        .replace('_', ' ')
        .replace('-', ' ')
        .trim()
        .replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }

    private fun JsonObject.stringOrNull(key: String): String? {
        val value = this[key] as? JsonPrimitive ?: return null
        if (value is JsonNull) return null
        return value.content
    }

    private fun JsonObject.scalarOrNull(key: String): String? {
        val value = this[key] as? JsonPrimitive ?: return null
        if (value is JsonNull) return null
        return value.content
    }
}
