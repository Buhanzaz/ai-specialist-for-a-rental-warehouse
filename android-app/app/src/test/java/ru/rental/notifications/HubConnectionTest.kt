package ru.rental.notifications

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.rental.notifications.domain.EventNotifier
import ru.rental.notifications.domain.EventProcessor
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.service.ConnectionState
import ru.rental.notifications.service.HubConnection
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

@OptIn(ExperimentalCoroutinesApi::class)
class HubConnectionTest {
    private class Harness(
        val connection: HubConnection,
        val scope: CoroutineScope,
        val socket: FakeSocket,
        val ledger: FakeLedger,
        val states: MutableList<ConnectionState>,
    ) {
        fun dispose(testScheduler: kotlinx.coroutines.test.TestCoroutineScheduler) {
            connection.stop()
            scope.cancel()
            testScheduler.runCurrent()
        }
    }

    private fun TestScope.newHarness(
        ledger: FakeLedger = FakeLedger(),
        settings: ru.rental.notifications.data.AppSettings = sampleSettings(),
        socket: FakeSocket = FakeSocket(),
        notifier: EventNotifier = EventNotifier { true },
    ): Harness {
        val scope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val states = mutableListOf<ConnectionState>()
        val connection = HubConnection(
            socket = socket,
            settingsProvider = { settings },
            ledger = ledger,
            processor = EventProcessor(ledger, notifier),
            scope = scope,
            onState = { states += it },
        )
        return Harness(connection, scope, socket, ledger, states)
    }

    private fun FakeSocket.Session.push(vararg frames: String) {
        frames.forEach { listener.onText(it) }
    }

    private fun subscribeAfter(sent: String): Long =
        Json.parseToJsonElement(sent).jsonObject.getValue("after").jsonPrimitive.long

    @Test
    fun `disabled settings emit not configured and never open a socket`() = runTest {
        val h = newHarness(settings = sampleSettings(configured = false))
        try {
            h.connection.restart()
            runCurrent()

            assertEquals(listOf<ConnectionState>(ConnectionState.NotConfigured), h.states)
            assertTrue(h.socket.sessions.isEmpty())
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `happy path subscribes with token and saved cursor processes catch-up and live dedup then reconnects`() = runTest {
        val ledger = FakeLedger(initialCursor = 41L)
        val shown = mutableListOf<Long>()
        val h = newHarness(ledger = ledger, notifier = EventNotifier { shown += it.id; true })
        try {
            h.connection.restart()
            runCurrent()

            assertEquals(1, h.socket.sessions.size)
            val first = h.socket.current
            assertEquals("ws://192.168.1.50:8787/ws", first.request.url)
            assertEquals("test-token-123", first.request.token)
            assertEquals(1, first.handle.sent.size)
            val subscribe = Json.parseToJsonElement(first.handle.sent.single()).jsonObject
            assertEquals("subscribe", subscribe.getValue("type").jsonPrimitive.content)
            assertEquals(1, subscribe.getValue("protocol").jsonPrimitive.int)
            assertEquals("device-test", subscribe.getValue("deviceId").jsonPrimitive.content)
            assertEquals(41L, subscribe.getValue("after").jsonPrimitive.long)
            assertEquals(listOf<ConnectionState>(ConnectionState.Connecting), h.states)

            val rental = sampleEvent(
                id = 42L,
                kind = EventKind.RENTAL_TASK,
                title = "Четыре бытовки",
                body = "Доставить к 09:00",
                dataJson = """{"taskId":5,"status":"pending_approval"}""",
            )
            val group = sampleEvent(
                id = 43L,
                kind = EventKind.GROUP_MESSAGE,
                title = "Бригада",
                sender = "Иван",
                chatTitle = "Бригада",
                body = "Выезжаем",
                chatUrl = "https://chat.example/7",
            )
            val personal = sampleEvent(id = 44L, title = "Анна", body = "Привет")

            first.push(welcomeFrame("pc-main", 41L), eventsFrame(listOf(rental, group), 43L), syncedFrame(43L))
            runCurrent()
            assertEquals(listOf(42L, 43L), shown)
            assertEquals(43L, ledger.cursorValue)
            assertEquals(ConnectionState.Connected("pc-main"), h.states.last())

            first.push(singleEventFrame(personal))
            runCurrent()
            assertEquals(listOf(42L, 43L, 44L), shown)
            assertEquals(44L, ledger.cursorValue)
            assertEquals(setOf(42L, 43L, 44L), ledger.events.keys)
            assertTrue(ledger.notified.containsAll(setOf(42L, 43L, 44L)))

            // Повторная доставка последнего события не создаёт дубль и не вызывает уведомление.
            first.push(singleEventFrame(group))
            runCurrent()
            assertEquals(listOf(42L, 43L, 44L), shown)
            assertEquals(44L, ledger.cursorValue)
            assertEquals(3, ledger.events.size)
            assertEquals(1, h.socket.sessions.size)

            first.listener.onClosed(1000, "bye")
            runCurrent()
            assertEquals(
                ConnectionState.Reconnecting(attempt = 1, delaySeconds = 1, reason = "Сервер закрыл соединение."),
                h.states.last(),
            )
            assertTrue(first.handle.cancelled)
            assertEquals(1, h.socket.sessions.size)

            advanceTimeBy(1000)
            runCurrent()
            assertEquals(2, h.socket.sessions.size)
            assertEquals(1, h.socket.maxActive)
            val second = h.socket.current
            assertEquals(1, second.handle.sent.size)
            assertEquals(44L, subscribeAfter(second.handle.sent.single()))
            assertEquals(
                ConnectionState.Reconnecting(attempt = 1, delaySeconds = 0, reason = "Сервер закрыл соединение."),
                h.states.last(),
            )

            second.push(welcomeFrame("pc-main", 44L))
            runCurrent()
            assertEquals(ConnectionState.Connected("pc-main"), h.states.last())
            assertEquals(2, h.socket.sessions.size)
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `restart cancels previous socket and rapid restarts never keep two active sockets`() = runTest {
        val h = newHarness()
        try {
            h.connection.restart()
            runCurrent()
            val first = h.socket.current
            first.push(welcomeFrame())
            runCurrent()
            assertEquals(ConnectionState.Connected("server-test"), h.states.last())

            h.connection.restart()
            runCurrent()
            assertTrue(first.handle.cancelled)
            assertEquals(1, h.socket.maxActive)
            val second = h.socket.current
            assertEquals(1, h.socket.sessions.count { !it.handle.cancelled })
            second.push(welcomeFrame())
            runCurrent()
            assertEquals(ConnectionState.Connected("server-test"), h.states.last())

            h.connection.restart()
            h.connection.restart()
            runCurrent()

            assertEquals(1, h.socket.maxActive)
            assertTrue(second.handle.cancelled)
            val active = h.socket.sessions.filter { !it.handle.cancelled }
            assertEquals(1, active.size)
            assertTrue(active.single() === h.socket.current)
            assertEquals(ConnectionState.Connecting, h.states.last())
            h.socket.current.push(welcomeFrame())
            runCurrent()
            assertEquals(ConnectionState.Connected("server-test"), h.states.last())
            assertEquals(1, h.socket.sessions.count { !it.handle.cancelled })
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `event delivery failure keeps cursor and retries with growing backoff until recovered`() = runTest {
        val ledger = FakeLedger()
        var allow = false
        val attempts = mutableListOf<Long>()
        val h = newHarness(
            ledger = ledger,
            notifier = EventNotifier {
                attempts += it.id
                allow
            },
        )
        val event7 = sampleEvent(id = 7L, title = "Первое")
        val event8 = sampleEvent(id = 8L, title = "Второе")
        val failureReason =
            "Не удалось сохранить событие или показать уведомление. Проверьте разрешение на уведомления и повторим синхронизацию."
        try {
            h.connection.restart()
            runCurrent()
            val first = h.socket.current
            first.push(welcomeFrame(), singleEventFrame(event7))
            runCurrent()

            assertEquals(listOf(7L), attempts)
            assertEquals(0L, ledger.cursorValue)
            assertEquals(setOf(7L), ledger.events.keys)
            assertTrue(ledger.notified.isEmpty())
            assertEquals(ConnectionState.Reconnecting(1, 1, failureReason), h.states.last())
            assertTrue(first.handle.cancelled)

            advanceTimeBy(1000)
            runCurrent()
            assertEquals(2, h.socket.sessions.size)
            val second = h.socket.current
            assertEquals(0L, subscribeAfter(second.handle.sent.single()))
            second.push(welcomeFrame(), singleEventFrame(event7))
            runCurrent()
            assertEquals(listOf(7L, 7L), attempts)
            assertEquals(0L, ledger.cursorValue)
            assertEquals(1, ledger.events.size)
            assertEquals(ConnectionState.Reconnecting(2, 2, failureReason), h.states.last())
            assertEquals(1, h.socket.maxActive)

            advanceTimeBy(2000)
            runCurrent()
            assertEquals(3, h.socket.sessions.size)
            val third = h.socket.current
            third.push(welcomeFrame(), singleEventFrame(event7))
            runCurrent()
            assertEquals(listOf(7L, 7L, 7L), attempts)
            assertEquals(0L, ledger.cursorValue)
            assertEquals(1, ledger.events.size)
            assertEquals(ConnectionState.Reconnecting(3, 5, failureReason), h.states.last())
            assertEquals(1, h.socket.maxActive)

            allow = true
            advanceTimeBy(5000)
            runCurrent()
            assertEquals(4, h.socket.sessions.size)
            val fourth = h.socket.current
            fourth.push(welcomeFrame(), eventsFrame(listOf(event7, event8), 8L), syncedFrame(8L))
            runCurrent()

            assertEquals(listOf(7L, 7L, 7L, 7L, 8L), attempts)
            assertEquals(8L, ledger.cursorValue)
            assertEquals(setOf(7L, 8L), ledger.events.keys)
            assertEquals(setOf(7L, 8L), ledger.notified)
            assertEquals(ConnectionState.Connected("server-test"), h.states.last())
            assertEquals(listOf(1, 2, 3), h.states.filterIsInstance<ConnectionState.Reconnecting>().dropLastWhile { it.delaySeconds == 0 }.map { it.attempt }.distinct())
            assertEquals(listOf(1, 2, 5), h.states.filterIsInstance<ConnectionState.Reconnecting>().filter { it.delaySeconds > 0 }.map { it.delaySeconds })
            assertEquals(1, h.socket.maxActive)
            assertTrue(fourth.handle.cancelled.not())
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `http 401 and 403 produce auth error without reconnect loop`() = runTest {
        val h = newHarness()
        try {
            h.connection.restart()
            runCurrent()
            val first = h.socket.current
            first.listener.onFailure(IOException("unauthorized"), 401)
            runCurrent()

            val state = h.states.last() as ConnectionState.AuthError
            assertTrue(state.message.contains("Неверный токен"))
            assertEquals(1, h.socket.sessions.size)
            assertTrue(first.handle.cancelled)
            advanceTimeBy(120_000)
            runCurrent()
            assertEquals(1, h.socket.sessions.size)
            assertEquals(2, h.states.size)
            assertEquals(ConnectionState.Connecting, h.states.first())

            h.connection.restart()
            runCurrent()
            assertEquals(2, h.socket.sessions.size)
            h.socket.current.listener.onFailure(IOException("forbidden"), 403)
            runCurrent()
            val forbidden = h.states.last() as ConnectionState.AuthError
            assertTrue(forbidden.message.contains("HTTP 403"))
            advanceTimeBy(120_000)
            runCurrent()
            assertEquals(2, h.socket.sessions.size)
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `cursor ahead resets only cursor then resync deduplicates old history and shows new events`() = runTest {
        val ledger = FakeLedger(initialCursor = 5L)
        val old = sampleEvent(id = 1L, title = "Старое событие")
        ledger.events[1L] = old
        ledger.notified += 1L
        val shown = mutableListOf<Long>()
        val h = newHarness(ledger = ledger, notifier = EventNotifier { shown += it.id; true })
        val fresh = sampleEvent(id = 2L, title = "Новое событие")
        try {
            h.connection.restart()
            runCurrent()
            val first = h.socket.current
            assertEquals(5L, subscribeAfter(first.handle.sent.single()))

            first.push("""{"type":"error","code":"CURSOR_AHEAD","message":"journal recreated"}""")
            runCurrent()

            assertEquals(0L, ledger.cursorValue)
            assertEquals(setOf(1L), ledger.events.keys)
            assertEquals(setOf(1L), ledger.notified)
            assertTrue(shown.isEmpty())
            assertEquals(
                ConnectionState.Reconnecting(1, 1, "Журнал на ПК изменился. Загружаем историю заново."),
                h.states.last(),
            )
            assertTrue(first.handle.cancelled)

            advanceTimeBy(1000)
            runCurrent()
            assertEquals(2, h.socket.sessions.size)
            val second = h.socket.current
            assertEquals(0L, subscribeAfter(second.handle.sent.single()))
            second.push(welcomeFrame(), eventsFrame(listOf(old, fresh), 2L), syncedFrame(2L))
            runCurrent()

            assertEquals(listOf(2L), shown)
            assertEquals(setOf(1L, 2L), ledger.events.keys)
            assertEquals(setOf(1L, 2L), ledger.notified)
            assertEquals(2L, ledger.cursorValue)
            assertEquals(ConnectionState.Connected("server-test"), h.states.last())
            assertEquals(1, h.socket.maxActive)
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `network failures back off one two five ten thirty and reset after successful connection`() = runTest {
        val h = newHarness()
        val reason = "Не удалось подключиться к серверу. Проверьте, что ПК включён, а порт доступен."
        try {
            h.connection.restart()
            runCurrent()
            assertEquals(1, h.socket.sessions.size)
            assertEquals(ConnectionState.Connecting, h.states.last())
            var previous = h.socket.current
            previous.listener.onFailure(ConnectException("refused"), null)
            runCurrent()

            for ((attempt, delaySeconds) in listOf(1 to 1, 2 to 2, 3 to 5, 4 to 10, 5 to 30)) {
                assertEquals(ConnectionState.Reconnecting(attempt, delaySeconds, reason), h.states.last())
                assertTrue(previous.handle.cancelled)
                assertTrue(h.socket.sessions.all { it.handle === previous.handle || it.handle.cancelled })

                advanceTimeBy(delaySeconds * 1000L)
                runCurrent()
                assertEquals(attempt + 1, h.socket.sessions.size)
                assertEquals(ConnectionState.Reconnecting(attempt, 0, reason), h.states.last())
                val next = h.socket.current
                assertFalse(next.handle.cancelled)
                next.listener.onFailure(ConnectException("refused"), null)
                runCurrent()
                previous = next
            }

            assertEquals(ConnectionState.Reconnecting(6, 30, reason), h.states.last())
            assertEquals(6, h.socket.sessions.size)
            advanceTimeBy(30_000)
            runCurrent()
            assertEquals(7, h.socket.sessions.size)
            assertEquals(ConnectionState.Reconnecting(6, 0, reason), h.states.last())
            h.socket.current.listener.onFailure(ConnectException("refused"), null)
            runCurrent()
            assertEquals(ConnectionState.Reconnecting(7, 30, reason), h.states.last())
            assertEquals(1, h.socket.maxActive)

            // После седьмой неудачи сокет ещё закрыт; следующий открывается только по таймеру.
            advanceTimeBy(30_000)
            runCurrent()
            assertEquals(8, h.socket.sessions.size)
            assertEquals(ConnectionState.Reconnecting(7, 0, reason), h.states.last())
            val recovered = h.socket.current
            recovered.push(welcomeFrame())
            runCurrent()
            assertEquals(ConnectionState.Connected("server-test"), h.states.last())
            recovered.listener.onClosed(1001, "restart")
            runCurrent()
            assertEquals(ConnectionState.Reconnecting(1, 1, "Сервер завершает работу."), h.states.last())
            assertTrue(recovered.handle.cancelled)
            assertEquals(8, h.socket.sessions.size)
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `missing welcome times out after fifteen seconds and returns to backoff`() = runTest {
        val h = newHarness()
        val reason = "Сервер не ответил вовремя. Проверьте адрес и порт."
        try {
            h.connection.restart()
            runCurrent()
            val first = h.socket.current
            assertEquals(ConnectionState.Connecting, h.states.last())
            assertTrue(first.handle.sent.isNotEmpty())

            advanceTimeBy(HubConnection.HANDSHAKE_TIMEOUT_MS)
            runCurrent()

            assertEquals(ConnectionState.Reconnecting(1, 1, reason), h.states.last())
            assertTrue(first.handle.cancelled)
            assertEquals(1, h.socket.sessions.size)

            advanceTimeBy(1000)
            runCurrent()
            assertEquals(2, h.socket.sessions.size)
            assertEquals(ConnectionState.Reconnecting(1, 0, reason), h.states.last())
            assertEquals(1, h.socket.maxActive)
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `malformed server frame leads to informative backoff and closed socket`() = runTest {
        val h = newHarness()
        try {
            h.connection.restart()
            runCurrent()
            val first = h.socket.current
            first.push("not-json")
            runCurrent()

            assertEquals(
                ConnectionState.Reconnecting(1, 1, "Некорректный ответ сервера: Кадр не является корректным JSON"),
                h.states.last(),
            )
            assertTrue(first.handle.cancelled)
            assertEquals(0L, h.ledger.cursorValue)
        } finally {
            h.dispose(testScheduler)
        }
    }

    @Test
    fun `network error descriptions are human readable and never include token`() {
        val token = "super-secret-token"
        val cases = listOf(
            UnknownHostException(token) to "Адрес сервера не найден. Проверьте адрес ПК.",
            SocketTimeoutException(token) to "Превышено время ожидания подключения.",
            SSLException(token) to "Ошибка защищённого соединения с сервером.",
            IOException(token) to "Нет связи с сервером. Проверьте адрес, порт и сеть.",
        )
        for ((error, expected) in cases) {
            val message = HubConnection.describeNetworkError(error, null)
            assertEquals(expected, message)
            assertFalse(message.contains(token))
        }
        assertEquals(
            "Сервер недоступен (HTTP 502). Проверьте адрес, порт и доступность ПК.",
            HubConnection.describeNetworkError(IOException(token), 502),
        )
        assertEquals("Соединение закрыто сервером (код 1011).", HubConnection.describeClose(1011))
        assertEquals("Сервер отклонил подписку (код 1008). Проверьте настройки подключения.", HubConnection.describeClose(1008))
    }
}
