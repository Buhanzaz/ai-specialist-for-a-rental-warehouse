package ru.rental.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.ui.components.historyCardPresentation

class HistoryCardPresentationTest {
    @Test
    fun `group history card shows sender explicitly and keeps message text separate`() {
        val message = "Выезжаем через час"
        val item = item(
            kind = EventKind.GROUP_MESSAGE,
            title = "Бригада № 2",
            sender = "Иван Соколов",
            chatTitle = "Бригада № 2",
            body = message,
        )

        val presentation = historyCardPresentation(item)

        assertEquals("Бригада № 2", presentation.title)
        assertEquals("Отправитель: Иван Соколов", presentation.senderLabel)
        assertEquals(message, presentation.body)
        assertEquals("Открыть чат", presentation.actionLabel)
        assertFalse("Текст сообщения не должен повторять автора", presentation.body!!.contains("Иван Соколов"))
        assertFalse("Имя автора не должно подменять название группы", presentation.title.contains("Иван Соколов"))
    }

    @Test
    fun `group sender is trimmed and shown even when the message has no body`() {
        val presentation = historyCardPresentation(
            item(
                kind = EventKind.GROUP_MESSAGE,
                title = "Склад",
                sender = "  Иван Соколов  ",
                body = "   ",
            ),
        )

        assertEquals("Склад", presentation.title)
        assertEquals("Отправитель: Иван Соколов", presentation.senderLabel)
        assertNull("Пустой текст сообщения не выводится", presentation.body)
    }

    @Test
    fun `group without sender hides sender label and keeps title fallbacks`() {
        for (sender in listOf(null, "", "   ")) {
            val fromChatTitle = historyCardPresentation(
                item(
                    kind = EventKind.GROUP_MESSAGE,
                    title = " ",
                    sender = sender,
                    chatTitle = "Бригада № 2",
                    body = "Вложение",
                ),
            )
            assertEquals("Бригада № 2", fromChatTitle.title)
            assertNull(fromChatTitle.senderLabel)
            assertEquals("Вложение", fromChatTitle.body)
            assertEquals("Открыть чат", fromChatTitle.actionLabel)

            val defaultTitle = historyCardPresentation(
                item(kind = EventKind.GROUP_MESSAGE, title = null, sender = sender, chatTitle = " "),
            )
            assertEquals("Групповой чат", defaultTitle.title)
            assertNull(defaultTitle.senderLabel)
        }
    }

    @Test
    fun `personal message keeps sender as title without an extra sender label`() {
        val presentation = historyCardPresentation(
            item(
                kind = EventKind.PERSONAL_MESSAGE,
                title = "Мария",
                sender = "Мария",
                body = "Когда сможете подвезти бытовку?",
            ),
        )

        assertEquals("Мария", presentation.title)
        assertNull("Для личных сообщений отправитель уже в заголовке", presentation.senderLabel)
        assertEquals("Когда сможете подвезти бытовку?", presentation.body)
        assertEquals("Открыть чат", presentation.actionLabel)
    }

    @Test
    fun `rental task keeps its title and details action without sender label`() {
        val presentation = historyCardPresentation(
            item(
                kind = EventKind.RENTAL_TASK,
                title = "Четыре бытовки на Ленина",
                sender = "Иван Соколов",
                body = "Доставка до 09:00",
            ),
        )

        assertEquals("Четыре бытовки на Ленина", presentation.title)
        assertNull("Поле sender не относится к задаче аренды", presentation.senderLabel)
        assertEquals("Доставка до 09:00", presentation.body)
        assertEquals("Открыть детали задачи", presentation.actionLabel)
    }

    @Test
    fun `rental card shows reply and delivery state from the latest server revision`() {
        val reply = "Свободных БК-2 в ДВП нет. Уточните, пожалуйста, допустима ли другая отделка."
        val event = sampleEvent(
            id = 77L,
            kind = EventKind.RENTAL_TASK,
            title = "2 бытовки БК-2 в ДВП, Обычные",
            body = reply,
            dataJson = """{"taskId":"task-77","status":"completed","deliveryStatus":"delivered","requirements":["2 БК-2"]}""",
        )
        val presentation = historyCardPresentation(
            item(kind = EventKind.RENTAL_TASK, title = event.title, body = reply, payload = ProtocolCodec.encodeEvent(event)),
        )
        assertEquals("Статус: Выполнена · Ответ доставлен в чат", presentation.statusLine)
        assertEquals(reply, presentation.body)
        assertEquals("Открыть детали задачи", presentation.actionLabel)
    }

    @Test
    fun `rental card shows in-progress status and pending reply delivery`() {
        val event = sampleEvent(
            id = 78L,
            kind = EventKind.RENTAL_TASK,
            title = "Задача",
            body = "Готовый ответ",
            dataJson = """{"taskId":"task-78","status":"completed","deliveryStatus":"pending"}""",
        )
        assertEquals(
            "Статус: Выполнена · Ответ отправляется в чат",
            historyCardPresentation(item(kind = EventKind.RENTAL_TASK, title = "Задача", payload = ProtocolCodec.encodeEvent(event))).statusLine,
        )
    }

    private fun item(
        kind: EventKind,
        title: String? = null,
        sender: String? = null,
        chatTitle: String? = null,
        body: String? = null,
        payload: String = "{}",
    ) = HistoryItem(
        id = 42L,
        kind = kind,
        title = title,
        body = body,
        sender = sender,
        chatTitle = chatTitle,
        chatUrl = null,
        createdAt = null,
        receivedAt = null,
        storedAt = 0L,
        read = false,
        payload = payload,
    )
}
