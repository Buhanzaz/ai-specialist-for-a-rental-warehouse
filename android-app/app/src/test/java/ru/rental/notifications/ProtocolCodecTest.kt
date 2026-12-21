package ru.rental.notifications

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.domain.ProtocolException
import ru.rental.notifications.domain.ServerMessage
import ru.rental.notifications.model.EventKind

class ProtocolCodecTest {
    @Test
    fun `subscribe frame has protocol version device id and cursor`() {
        val frame = Json.parseToJsonElement(ProtocolCodec.encodeSubscribe("device-7", 123L)).jsonObject
        assertEquals(setOf("type", "protocol", "deviceId", "after"), frame.keys)
        assertEquals("subscribe", frame.getValue("type").jsonPrimitive.content)
        assertEquals(1, frame.getValue("protocol").jsonPrimitive.int)
        assertEquals("device-7", frame.getValue("deviceId").jsonPrimitive.content)
        assertEquals(123L, frame.getValue("after").jsonPrimitive.long)
    }

    @Test
    fun `event round trip keeps cyrillic text newlines and nested data`() {
        val rawData = """{"taskId":17,"status":"pending_approval","requirements":["Каска","Жилет"],"nested":{"a":1,"ok":true}}"""
        val event = sampleEvent(
            id = 42L,
            kind = EventKind.RENTAL_TASK,
            createdAt = "2026-12-21T09:00:00.123Z",
            receivedAt = "2026-12-21T09:00:01+03:00",
            title = "Аренда бытовок № 12\nсрочно",
            body = "Нужны 4 кабины «Комфорт».\nПодъезд со двора.",
            sender = null,
            chatTitle = null,
            chatUrl = null,
            dataJson = Json.parseToJsonElement(rawData).toString(),
        )

        val encoded = ProtocolCodec.encodeEvent(event)
        val encodedObject = Json.parseToJsonElement(encoded).jsonObject
        assertTrue("data должен кодироваться объектом", encodedObject["data"] is JsonObject)
        assertEquals("rental_task", encodedObject.getValue("kind").jsonPrimitive.content)
        assertEquals(event, ProtocolCodec.decodeStoredEvent(encoded))
    }

    @Test
    fun `chat event round trip keeps nulls absent and fields intact`() {
        val event = sampleEvent(
            id = 99L,
            kind = EventKind.GROUP_MESSAGE,
            title = "Бригада",
            body = "Ссылка: https://example.test/a?b=1&c=2",
            sender = "Иван",
            chatTitle = "Общий чат",
            chatUrl = "https://example.test/chat/99",
        )
        val encoded = ProtocolCodec.encodeEvent(event)
        assertTrue(!encoded.contains("\"sender\":null"))
        assertEquals(event, ProtocolCodec.decodeStoredEvent(encoded))
        val withoutOptional = event.copy(sender = null, chatUrl = null)
        assertEquals(withoutOptional, ProtocolCodec.decodeStoredEvent(ProtocolCodec.encodeEvent(withoutOptional)))
    }

    @Test
    fun `invalid data json falls back to empty object on storage encode`() {
        val event = sampleEvent(id = 5L, dataJson = "not json")
        val decoded = ProtocolCodec.decodeStoredEvent(ProtocolCodec.encodeEvent(event))
        assertEquals("{}", decoded?.dataJson)
    }

    @Test
    fun `welcome decodes protocol server and latest id`() {
        val msg = ProtocolCodec.parseServerMessage(welcomeFrame("pc-01", 15L))
        assertEquals(ServerMessage.Welcome(1, "pc-01", 15L), msg)
        val noServer = ProtocolCodec.parseServerMessage("""{"type":"welcome","protocol":1}""")
        assertEquals(ServerMessage.Welcome(1, null, 0L), noServer)
    }

    @Test
    fun `events page decodes every kind with nullable fields and data`() {
        val rental = sampleEvent(
            id = 10L,
            kind = EventKind.RENTAL_TASK,
            title = "Бытовки на объект",
            body = "Краткое описание",
            sender = null,
            dataJson = """{"taskId":7,"status":"pending_approval"}""",
        )
        val group = sampleEvent(
            id = 11L,
            kind = EventKind.GROUP_MESSAGE,
            title = "Строители",
            body = "Доброе утро",
            sender = "Пётр",
            chatTitle = "Строители",
            chatUrl = "https://chat.example/1",
        )
        val page = """{"type":"events","latestId":11,"events":[${ProtocolCodec.encodeEvent(rental)},${ProtocolCodec.encodeEvent(group)}]}"""
        val parsed = ProtocolCodec.parseServerMessage(page) as ServerMessage.Events
        assertEquals(11L, parsed.latestId)
        assertEquals(listOf(rental, group), parsed.events)
    }

    @Test
    fun `single event synced pong unknown and error frames are supported`() {
        val event = sampleEvent(id = 3L)
        assertEquals(
            ServerMessage.SingleEvent(event),
            ProtocolCodec.parseServerMessage(singleEventFrame(event)),
        )
        assertEquals(ServerMessage.Synced(0L), ProtocolCodec.parseServerMessage("""{"type":"synced"}"""))
        assertEquals(ServerMessage.Synced(77L), ProtocolCodec.parseServerMessage("""{"type":"synced","latestId":77}"""))
        assertEquals(ServerMessage.Pong, ProtocolCodec.parseServerMessage("""{"type":"pong"}"""))
        assertEquals(ServerMessage.Unknown, ProtocolCodec.parseServerMessage("""{"type":"something_new"}"""))
        assertEquals(
            ServerMessage.ServerError("UNKNOWN", ""),
            ProtocolCodec.parseServerMessage("""{"type":"error"}"""),
        )
        assertEquals(
            ServerMessage.ServerError("CURSOR_AHEAD", "journal reset"),
            ProtocolCodec.parseServerMessage("""{"type":"error","code":"CURSOR_AHEAD","message":"journal reset"}"""),
        )
    }

    @Test
    fun `unsupported protocol version is rejected`() {
        assertProtocolError("""{"type":"welcome","protocol":2,"latestId":0}""", "Неподдерживаемая версия протокола: 2")
        assertProtocolError("""{"type":"welcome","latestId":0}""", "В welcome отсутствует protocol")
        assertProtocolError("""{"type":"welcome","protocol":"1"}""", "В welcome отсутствует protocol")
    }

    @Test
    fun `malformed frames are rejected with protocol exception`() {
        assertProtocolError("not-json", "Кадр не является корректным JSON")
        assertProtocolError("[]", "Ожидался JSON-объект")
        assertProtocolError("""{"protocol":1}""", "В кадре отсутствует type")
        assertProtocolError("""{"type":"events","events":{}}""", "В events нет массива events")
        assertProtocolError("""{"type":"event","event":[]}""", "В кадре event отсутствует объект event")
        assertProtocolError("""{"type":"events","events":[{"id":0,"kind":"rental_task"}]}""", "id события должен быть положительным")
        assertProtocolError("""{"type":"events","events":[{"id":-4,"kind":"rental_task"}]}""", "id события должен быть положительным")
        assertProtocolError("""{"type":"events","events":[{"id":"5","kind":"rental_task"}]}""", "Некорректный формат события")
        assertProtocolError("""{"type":"events","events":[{"id":5,"kind":"voice_call"}]}""", "Неизвестный вид события")
        assertProtocolError("""{"type":"events","events":[{"id":5,"kind":"personal_message","data":[]}]}""", "Некорректный формат события")
        assertProtocolError("""{"type":"events","events":[{"id":5,"kind":"personal_message","title":{"x":1}}]}""", "Некорректный формат события")
        assertProtocolError("""{"type":"event","event":{"id":5,"kind":"personal_message","title":[1]}}""", "Некорректный формат события")
    }

    @Test
    fun `invalid stored payload decodes to null`() {
        assertNull(ProtocolCodec.decodeStoredEvent("{"))
        assertNull(ProtocolCodec.decodeStoredEvent("""{"id":0,"kind":"rental_task"}"""))
        assertNull(ProtocolCodec.decodeStoredEvent("""{"id":5,"kind":"bad"}"""))
    }

    private fun assertProtocolError(frame: String, expectedMessage: String) {
        try {
            ProtocolCodec.parseServerMessage(frame)
            fail("Ожидалось ProtocolException для кадра: $frame")
        } catch (e: ProtocolException) {
            assertEquals(expectedMessage, e.message)
        }
    }
}
