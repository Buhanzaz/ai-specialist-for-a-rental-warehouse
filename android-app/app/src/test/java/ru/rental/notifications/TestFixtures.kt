package ru.rental.notifications

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import ru.rental.notifications.data.AppSettings
import ru.rental.notifications.data.EventLedger
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.domain.TaskDetailsFactory
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.model.NotificationEvent
import ru.rental.notifications.service.HubSocket
import ru.rental.notifications.service.HubSocketHandle
import ru.rental.notifications.service.SocketListener
import ru.rental.notifications.service.SocketRequest
import java.io.IOException

fun sampleEvent(
    id: Long = 1L,
    kind: EventKind = EventKind.PERSONAL_MESSAGE,
    createdAt: String? = "2026-12-21T09:00:00Z",
    receivedAt: String? = "2026-12-21T09:00:01Z",
    title: String? = "Анна",
    body: String? = "Здравствуйте!",
    sender: String? = null,
    chatTitle: String? = null,
    chatUrl: String? = null,
    dataJson: String = "{}",
): NotificationEvent = NotificationEvent(
    id = id,
    kind = kind,
    createdAt = createdAt,
    receivedAt = receivedAt,
    title = title,
    body = body,
    sender = sender,
    chatTitle = chatTitle,
    chatUrl = chatUrl,
    dataJson = dataJson,
)

fun sampleSettings(
    configured: Boolean = true,
    token: String = "test-token-123",
    host: String = "192.168.1.50",
    port: Int = 8787,
): AppSettings = AppSettings(
    host = host,
    port = port,
    token = token,
    enabled = configured,
    deviceId = "device-test",
    wsUrl = "ws://$host:$port/ws",
    lastEventId = 0,
)

/**
 * In-memory ledger с возможностью инъекции сбоев. Повторяет семантику SQLite-хранилища:
 * событие сохраняется до показа уведомления, курсор только растёт.
 */
class FakeLedger(initialCursor: Long = 0L) : EventLedger {
    val events = LinkedHashMap<Long, NotificationEvent>()
    val notified = mutableSetOf<Long>()
    val calls = mutableListOf<String>()
    var cursorValue: Long = initialCursor
    val failInsertFor = mutableSetOf<Long>()
    val failIsNotifiedFor = mutableSetOf<Long>()
    var failMarkNotified = false
    var failAdvanceCursor = false
    var failResetCursor = false

    override fun getCursor(): Long = cursorValue

    override fun insertIfAbsent(event: NotificationEvent, storedAt: Long): Boolean {
        calls += "insert:${event.id}"
        if (event.id in failInsertFor) throw IOException("insert failed")
        if (events.containsKey(event.id)) return false
        events[event.id] = event
        return true
    }

    override fun isNotified(id: Long): Boolean? {
        calls += "isNotified:$id"
        if (id in failIsNotifiedFor) throw IOException("isNotified failed")
        if (!events.containsKey(id)) return null
        return id in notified
    }

    override fun markNotifiedAndAdvanceCursor(id: Long, cursorAtLeast: Long) {
        calls += "markNotified:$id:$cursorAtLeast"
        if (failMarkNotified) throw IOException("mark failed")
        if (events.containsKey(id)) notified += id
        cursorValue = maxOf(cursorValue, cursorAtLeast)
    }

    override fun advanceCursor(cursorAtLeast: Long) {
        calls += "advance:$cursorAtLeast"
        if (failAdvanceCursor) throw IOException("advance failed")
        cursorValue = maxOf(cursorValue, cursorAtLeast)
    }

    override fun resetCursor() {
        calls += "resetCursor"
        if (failResetCursor) throw IOException("reset failed")
        cursorValue = 0L
    }

    override fun observeHistory(): Flow<List<HistoryItem>> = MutableStateFlow(emptyList())

    override fun getEvent(id: Long): HistoryItem? = null

    override fun markRead(id: Long) = Unit

    override fun markAllRead() = Unit

    override fun clearHistory() = Unit

    override fun findRentalTaskEvent(taskId: String): HistoryItem? {
        calls += "findTask:$taskId"
        return events.values.firstOrNull { event ->
            runCatching { TaskDetailsFactory.from(event).taskId == taskId }.getOrDefault(false)
        }?.let { event ->
            HistoryItem(
                id = event.id,
                kind = event.kind,
                title = event.title,
                body = event.body,
                sender = event.sender,
                chatTitle = event.chatTitle,
                chatUrl = event.chatUrl,
                createdAt = event.createdAt,
                receivedAt = event.receivedAt,
                storedAt = 0L,
                read = false,
                payload = ProtocolCodec.encodeEvent(event),
            )
        }
    }

    override fun upsertRentalRevision(id: Long, event: NotificationEvent, storedAt: Long): Boolean {
        calls += "upsert:$id"
        if (!events.containsKey(id)) return false
        events[id] = event
        notified -= id
        return true
    }
}

/** Fake WebSocket-транспорт: тест сам управляет кадрами через listener активной сессии. */
class FakeSocket(var autoOpen: Boolean = true) : HubSocket {
    class Handle : HubSocketHandle {
        val sent = mutableListOf<String>()
        var cancelled = false
        override fun send(text: String): Boolean {
            if (cancelled) return false
            sent += text
            return true
        }

        override fun cancel() {
            cancelled = true
        }
    }

    data class Session(val request: SocketRequest, val listener: SocketListener, val handle: Handle)

    val sessions = mutableListOf<Session>()
    var maxActive = 0

    val current: Session get() = sessions.last()

    override fun connect(request: SocketRequest, listener: SocketListener): HubSocketHandle {
        val handle = Handle()
        val session = Session(request, listener, handle)
        sessions += session
        maxActive = maxOf(maxActive, sessions.count { !it.handle.cancelled })
        if (autoOpen) listener.onOpen()
        return handle
    }
}

fun welcomeFrame(serverId: String = "server-test", latestId: Long = 0L): String =
    """{"type":"welcome","protocol":1,"serverId":"$serverId","latestId":$latestId}"""

fun syncedFrame(latestId: Long): String = """{"type":"synced","latestId":$latestId}"""

fun singleEventFrame(event: NotificationEvent): String =
    """{"type":"event","event":${ProtocolCodec.encodeEvent(event)}}"""

fun eventsFrame(events: List<NotificationEvent>, latestId: Long = events.maxOfOrNull { it.id } ?: 0L): String {
    val payload = events.joinToString(",") { ProtocolCodec.encodeEvent(it) }
    return """{"type":"events","events":[$payload],"latestId":$latestId}"""
}
