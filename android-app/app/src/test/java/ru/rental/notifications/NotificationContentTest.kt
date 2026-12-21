package ru.rental.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.rental.notifications.domain.Backoff
import ru.rental.notifications.domain.ChatLinkPolicy
import ru.rental.notifications.domain.NotificationContentBuilder
import ru.rental.notifications.domain.TimeFormatting
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryFilter
import ru.rental.notifications.model.HistoryItem
import java.time.ZoneId

class NotificationContentTest {
    @Test
    fun `rental notification uses rental title channel and full task text`() {
        val event = sampleEvent(
            kind = EventKind.RENTAL_TASK,
            title = "Четыре бытовки на Ленина",
            body = "Доставка до 09:00, подъезд со двора.",
            sender = null,
            chatUrl = "https://example.test/should-be-ignored-for-rental",
        )
        val content = NotificationContentBuilder.build(event)
        assertEquals(NotificationContentBuilder.CHANNEL_RENTAL, content.channelId)
        assertEquals("Аренда бытовок", content.title)
        assertTrue(content.text.contains("Четыре бытовки на Ленина"))
        assertTrue(content.text.contains("Доставка до 09:00, подъезд со двора."))
        assertTrue(content.bigText.contains("Четыре бытовки на Ленина"))
        assertTrue(content.bigText.contains("Доставка до 09:00, подъезд со двора."))
        assertNull("rental не должен открывать внешнюю ссылку", content.chatUrl)
    }

    @Test
    fun `rental notification keeps long text untruncated and handles missing parts`() {
        val longBody = "Очень длинное описание. ".repeat(200) + "КОНЕЦ"
        val content = NotificationContentBuilder.build(
            sampleEvent(kind = EventKind.RENTAL_TASK, title = "Задача", body = longBody),
        )
        assertTrue(content.bigText.contains(longBody))
        assertTrue(content.bigText.endsWith("КОНЕЦ"))
        val noTitle = NotificationContentBuilder.build(
            sampleEvent(kind = EventKind.RENTAL_TASK, title = "   ", body = "Только описание"),
        )
        assertEquals("Аренда бытовок", noTitle.title)
        assertEquals("Задача аренды — Только описание", noTitle.text)
        val onlyTitle = NotificationContentBuilder.build(
            sampleEvent(kind = EventKind.RENTAL_TASK, title = "Только название", body = null),
        )
        assertEquals("Только название", onlyTitle.bigText)
        assertEquals("Только название", onlyTitle.text)
    }

    @Test
    fun `personal notification uses sender title channel body and trimmed https link`() {
        val content = NotificationContentBuilder.build(
            sampleEvent(
                kind = EventKind.PERSONAL_MESSAGE,
                sender = "Мария",
                title = "Другой заголовок",
                body = "Когда сможете подвезти бытовку?",
                chatUrl = "  https://bitrix.example/chat/42?tab=main  ",
            ),
        )
        assertEquals(NotificationContentBuilder.CHANNEL_PERSONAL, content.channelId)
        assertEquals("Мария", content.title)
        assertEquals("Когда сможете подвезти бытовку?", content.text)
        assertEquals(content.text, content.bigText)
        assertEquals("https://bitrix.example/chat/42?tab=main", content.chatUrl)
    }

    @Test
    fun `personal notification falls back to title then default sender`() {
        val fromTitle = NotificationContentBuilder.build(
            sampleEvent(kind = EventKind.PERSONAL_MESSAGE, sender = " ", title = "Алексей", body = "Привет"),
        )
        assertEquals("Алексей", fromTitle.title)
        val noSender = NotificationContentBuilder.build(
            sampleEvent(kind = EventKind.PERSONAL_MESSAGE, sender = null, title = "", body = "Привет"),
        )
        assertEquals("Личное сообщение", noSender.title)
        assertNull(noSender.chatUrl)
    }

    @Test
    fun `group notification uses chat title sender prefix and chat link`() {
        val content = NotificationContentBuilder.build(
            sampleEvent(
                kind = EventKind.GROUP_MESSAGE,
                title = "Заголовок события",
                sender = "Иван",
                chatTitle = "Бригада № 2",
                body = "Выезжаем через час",
                chatUrl = "http://192.168.1.2/chat/7",
            ),
        )
        assertEquals(NotificationContentBuilder.CHANNEL_GROUP, content.channelId)
        assertEquals("Бригада № 2", content.title)
        assertEquals("Иван: Выезжаем через час", content.text)
        assertEquals("Иван: Выезжаем через час", content.bigText)
        assertEquals("http://192.168.1.2/chat/7", content.chatUrl)
    }

    @Test
    fun `group without sender does not add a colon and keeps long message`() {
        val longMessage = "Сообщение ".repeat(400) + "конец"
        val content = NotificationContentBuilder.build(
            sampleEvent(
                kind = EventKind.GROUP_MESSAGE,
                title = "Склад",
                sender = " ",
                chatTitle = null,
                body = longMessage,
                chatUrl = null,
            ),
        )
        assertEquals("Склад", content.title)
        assertEquals(longMessage, content.text)
        assertEquals(longMessage, content.bigText)
        assertNull(content.chatUrl)
    }

    @Test
    fun `unsafe or malformed chat links are never passed to notifications`() {
        val unsafe = listOf(
            "javascript:alert(1)",
            "intent://scan/#Intent;scheme=zxing;end",
            "file:///etc/passwd",
            "data:text/html,<h1>x</h1>",
            "content://ru.rental.provider/secret",
            "//evil.example/path",
            "https://",
            "http://",
            "https://exa mple.test/chat",
            "https://example.test/chat с пробелом",
            "",
            "   ",
        )
        for (url in unsafe) {
            assertFalse("Опасная или некорректная ссылка не должна открываться: $url", ChatLinkPolicy.isOpenable(url))
            val content = NotificationContentBuilder.build(sampleEvent(chatUrl = url))
            assertNull("Ссылка не должна попасть в уведомление: $url", content.chatUrl)
        }
        assertFalse(ChatLinkPolicy.isOpenable(null))
        assertTrue(ChatLinkPolicy.isOpenable("HTTPS://Bitrix.example/chat?id=1#msg"))
        assertTrue(ChatLinkPolicy.isOpenable("http://10.0.2.2:8080/chat?ID=5"))
    }

    @Test
    fun `channels are distinct for rental personal group and service`() {
        val ids = setOf(
            NotificationContentBuilder.CHANNEL_RENTAL,
            NotificationContentBuilder.CHANNEL_PERSONAL,
            NotificationContentBuilder.CHANNEL_GROUP,
            NotificationContentBuilder.CHANNEL_SERVICE,
        )
        assertEquals(4, ids.size)
    }

    @Test
    fun `time formatting uses today short date previous year and full forms in Russian`() {
        val utc = ZoneId.of("UTC")
        val now = java.time.Instant.parse("2026-12-21T15:00:00Z").toEpochMilli()
        assertEquals("Сегодня, 09:05", TimeFormatting.formatListTime("2026-12-21T09:05:00Z", null, 0L, now, utc))
        assertEquals("5 мар., 09:07", TimeFormatting.formatListTime("2026-03-05T09:07:00Z", null, 0L, now, utc))
        assertEquals("5 мар. 2025, 09:07", TimeFormatting.formatListTime("2025-03-05T09:07:00Z", null, 0L, now, utc))
        assertEquals(
            "21 декабря 2026, 12:05",
            TimeFormatting.formatFullTime("2026-12-21T09:05:00Z", null, 0L, ZoneId.of("Europe/Moscow")),
        )
    }

    @Test
    fun `time formatting falls back from created to received to stored time`() {
        val utc = ZoneId.of("UTC")
        val now = java.time.Instant.parse("2026-12-21T15:00:00Z").toEpochMilli()
        assertEquals(
            "Сегодня, 14:00",
            TimeFormatting.formatListTime("not-a-date", "2026-12-21T17:00:00+03:00", 0L, now, utc),
        )
        val storedAt = java.time.Instant.parse("2026-12-20T10:00:00Z").toEpochMilli()
        assertEquals("20 дек., 10:00", TimeFormatting.formatListTime(null, "   ", storedAt, now, utc))
        assertEquals("Сегодня, 15:00", TimeFormatting.formatListTime(null, null, now, now, utc))
    }

    @Test
    fun `history filters match only their event kind`() {
        val rental = historyItem(1L, EventKind.RENTAL_TASK)
        val personal = historyItem(2L, EventKind.PERSONAL_MESSAGE)
        val group = historyItem(3L, EventKind.GROUP_MESSAGE)
        assertEquals(listOf("Все", "Аренда", "Личные", "Группы"), HistoryFilter.entries.map { it.label })
        assertEquals(listOf(rental, personal, group), listOf(rental, personal, group).filter(HistoryFilter.ALL::matches))
        assertEquals(listOf(rental), listOf(rental, personal, group).filter(HistoryFilter.RENTAL::matches))
        assertEquals(listOf(personal), listOf(rental, personal, group).filter(HistoryFilter.PERSONAL::matches))
        assertEquals(listOf(group), listOf(rental, personal, group).filter(HistoryFilter.GROUP::matches))
    }

    @Test
    fun `backoff grows from one second to thirty seconds and is capped`() {
        assertEquals(listOf(1000L, 2000L, 5000L, 10000L, 30000L, 30000L, 30000L), (1..7).map(Backoff::delayMillis))
    }

    private fun historyItem(id: Long, kind: EventKind) = HistoryItem(
        id = id,
        kind = kind,
        title = null,
        body = null,
        sender = null,
        chatTitle = null,
        chatUrl = null,
        createdAt = null,
        receivedAt = null,
        storedAt = 0L,
        read = false,
        payload = "{}",
    )
}
