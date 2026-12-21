package ru.rental.notifications.domain

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.NotificationEvent

/** Ошибка формата кадра протокола. Текст безопасен для логов: без содержимого событий. */
class ProtocolException(message: String) : Exception(message)

@Serializable
data class EventDto(
    val id: Long,
    val kind: String,
    val createdAt: String? = null,
    val receivedAt: String? = null,
    val title: String? = null,
    val body: String? = null,
    val sender: String? = null,
    val chatTitle: String? = null,
    val chatUrl: String? = null,
    val data: JsonObject? = null,
)

sealed interface ServerMessage {
    data class Welcome(val protocol: Int, val serverId: String?, val latestId: Long) : ServerMessage
    data class Events(val events: List<NotificationEvent>, val latestId: Long) : ServerMessage
    data class Synced(val latestId: Long) : ServerMessage
    data class SingleEvent(val event: NotificationEvent) : ServerMessage
    data class ServerError(val code: String, val message: String) : ServerMessage
    data object Pong : ServerMessage
    data object Unknown : ServerMessage
}

/**
 * Кодер/декодер WebSocket-протокола уведомлений v1.
 * Не логирует и не включает содержимое событий в тексты исключений.
 */
object ProtocolCodec {
    const val PROTOCOL_VERSION = 1

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    fun encodeSubscribe(deviceId: String, after: Long): String = buildJsonObject {
        put("type", "subscribe")
        put("protocol", PROTOCOL_VERSION)
        put("deviceId", deviceId)
        put("after", after)
    }.toString()

    fun encodeEvent(event: NotificationEvent): String {
        val data = runCatching { json.parseToJsonElement(event.dataJson) as? JsonObject }.getOrNull()
        return json.encodeToString(
            EventDto.serializer(),
            EventDto(
                id = event.id,
                kind = event.kind.wire,
                createdAt = event.createdAt,
                receivedAt = event.receivedAt,
                title = event.title,
                body = event.body,
                sender = event.sender,
                chatTitle = event.chatTitle,
                chatUrl = event.chatUrl,
                data = data,
            ),
        )
    }

    fun decodeStoredEvent(payload: String): NotificationEvent? = runCatching {
        val dto = json.decodeFromString(EventDto.serializer(), payload)
        dto.toDomain()
    }.getOrNull()

    fun parseServerMessage(text: String): ServerMessage {
        val root = try {
            json.parseToJsonElement(text)
        } catch (_: Exception) {
            throw ProtocolException("Кадр не является корректным JSON")
        }
        val obj = root as? JsonObject ?: throw ProtocolException(
            if (root is JsonPrimitive && !root.isString && root.content !in setOf("true", "false", "null")) {
                // parseToJsonElement лоялен к голым литералам вроде not-json: для протокола
                // это такой же мусор, как и синтаксическая ошибка.
                "Кадр не является корректным JSON"
            } else {
                "Ожидался JSON-объект"
            },
        )
        val type = obj.stringOrNull("type") ?: throw ProtocolException("В кадре отсутствует type")
        return when (type) {
            "welcome" -> {
                val protocol = obj.longOrNull("protocol")?.toInt()
                    ?: throw ProtocolException("В welcome отсутствует protocol")
                if (protocol != PROTOCOL_VERSION) {
                    throw ProtocolException("Неподдерживаемая версия протокола: $protocol")
                }
                ServerMessage.Welcome(
                    protocol = protocol,
                    serverId = obj.stringOrNull("serverId"),
                    latestId = obj.longOrNull("latestId") ?: 0L,
                )
            }

            "events" -> {
                val array = obj["events"] as? JsonArray ?: throw ProtocolException("В events нет массива events")
                ServerMessage.Events(
                    events = array.map { decodeEventElement(it) },
                    latestId = obj.longOrNull("latestId") ?: 0L,
                )
            }

            "synced" -> ServerMessage.Synced(obj.longOrNull("latestId") ?: 0L)

            "event" -> {
                val event = obj["event"] as? JsonObject
                    ?: throw ProtocolException("В кадре event отсутствует объект event")
                ServerMessage.SingleEvent(decodeEventElement(event))
            }

            "error" -> ServerMessage.ServerError(
                code = obj.stringOrNull("code") ?: "UNKNOWN",
                message = obj.stringOrNull("message").orEmpty(),
            )

            "pong" -> ServerMessage.Pong
            else -> ServerMessage.Unknown
        }
    }

    private fun decodeEventElement(element: kotlinx.serialization.json.JsonElement): NotificationEvent {
        // id — строго положительное целое число; строковые и дробные значения не принимаем,
        // даже если JSON-декодер готов их привести к Long.
        val rawId = (element as? JsonObject)?.get("id") as? JsonPrimitive
        if (rawId == null || rawId.isString || rawId.content.toLongOrNull() == null) {
            throw ProtocolException("Некорректный формат события")
        }
        val dto = try {
            json.decodeFromJsonElement(EventDto.serializer(), element)
        } catch (_: Exception) {
            throw ProtocolException("Некорректный формат события")
        }
        return try {
            dto.toDomain()
        } catch (e: ProtocolException) {
            throw e
        } catch (_: Exception) {
            throw ProtocolException("Некорректные поля события")
        }
    }

    private fun EventDto.toDomain(): NotificationEvent {
        if (id <= 0) throw ProtocolException("id события должен быть положительным")
        val parsedKind = EventKind.fromWire(kind) ?: throw ProtocolException("Неизвестный вид события")
        return NotificationEvent(
            id = id,
            kind = parsedKind,
            createdAt = createdAt,
            receivedAt = receivedAt,
            title = title,
            body = body,
            sender = sender,
            chatTitle = chatTitle,
            chatUrl = chatUrl,
            dataJson = (data ?: JsonObject(emptyMap())).toString(),
        )
    }

    private fun JsonObject.stringOrNull(key: String): String? {
        val value = this[key] as? JsonPrimitive ?: return null
        if (value is JsonNull) return null
        return value.content
    }

    private fun JsonObject.longOrNull(key: String): Long? {
        val value = this[key] as? JsonPrimitive ?: return null
        if (value is JsonNull || value.isString) return null
        return value.content.toLongOrNull()
    }
}
