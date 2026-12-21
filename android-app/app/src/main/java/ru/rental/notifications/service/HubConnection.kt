package ru.rental.notifications.service

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import ru.rental.notifications.data.AppSettings
import ru.rental.notifications.data.EventLedger
import ru.rental.notifications.data.SettingsRepository
import ru.rental.notifications.domain.Backoff
import ru.rental.notifications.domain.EventProcessor
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.domain.ProtocolException
import ru.rental.notifications.domain.ServerMessage
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/**
 * Один цикл подключения/переподключения. В каждый момент существует не более одного
 * WebSocket: новый цикл стартует только после завершения предыдущего.
 */
class HubConnection(
    private val socket: HubSocket,
    private val settingsProvider: () -> AppSettings,
    private val ledger: EventLedger,
    private val processor: EventProcessor,
    private val scope: CoroutineScope,
    private val onState: (ConnectionState) -> Unit,
) {
    constructor(
        socket: HubSocket,
        settingsRepository: SettingsRepository,
        ledger: EventLedger,
        processor: EventProcessor,
        scope: CoroutineScope,
        onState: (ConnectionState) -> Unit,
    ) : this(socket, { settingsRepository.read() }, ledger, processor, scope, onState)

    private val lock = Any()
    private var job: Job? = null
    private val connectionMutex = Mutex()

    /** Запуск или перезапуск с актуальными настройками; старый сокет закрывается до нового. */
    fun restart() {
        synchronized(lock) {
            val previous = job
            previous?.cancel()
            val next = scope.launch(start = CoroutineStart.LAZY) {
                previous?.join()
                runLoop()
            }
            job = next
            next.start()
        }
    }

    /**
     * Полная остановка цикла. Итоговое состояние при необходимости публикует сервис:
     * onDestroy не должен затирать «Отключено» состоянием «Не настроено».
     */
    fun stop() {
        synchronized(lock) {
            job?.cancel()
            job = null
        }
    }

    /** Публикация состояния только от актуального цикла: отменённый/старый цикл не перезапишет статус. */
    private suspend fun emit(state: ConnectionState) {
        val self = currentCoroutineContext()[Job]
        synchronized(lock) {
            if (job === self && self != null) onState(state)
        }
    }

    private sealed interface Attempt {
        data class Auth(val message: String) : Attempt
        data class Lost(val reason: String, val wasConnected: Boolean) : Attempt
    }

    private sealed interface Signal {
        data object Open : Signal
        data class Text(val text: String) : Signal
        data class Closed(val code: Int, val reason: String) : Signal
        data class Failed(val error: Throwable, val httpStatus: Int?) : Signal
    }

    private suspend fun runLoop() {
        var failures = 0
        var lastReason = ""
        while (currentCoroutineContext().isActive) {
            val settings = settingsProvider()
            if (!settings.isConfigured) {
                emit(ConnectionState.NotConfigured)
                return
            }
            if (failures == 0) {
                emit(ConnectionState.Connecting)
            } else {
                emit(ConnectionState.Reconnecting(attempt = failures, delaySeconds = 0, reason = lastReason))
            }

            // Мьютекс удерживается на время жизни сокета: отменённый цикл обязан
            // закрыть своё соединение (finally в connectOnce) до открытия следующего.
            when (val outcome = connectionMutex.withLock { connectOnce(settings) }) {
                is Attempt.Auth -> {
                    // Ошибка авторизации не лечится переподключением: ждём сохранения новых настроек.
                    emit(ConnectionState.AuthError(outcome.message))
                    return
                }

                is Attempt.Lost -> {
                    if (outcome.wasConnected) failures = 0
                    failures += 1
                    lastReason = outcome.reason
                    val delayMs = Backoff.delayMillis(failures)
                    emit(
                        ConnectionState.Reconnecting(
                            attempt = failures,
                            delaySeconds = (delayMs / 1000L).toInt(),
                            reason = outcome.reason,
                        ),
                    )
                    delay(delayMs)
                }
            }
        }
    }

    private suspend fun connectOnce(settings: AppSettings): Attempt {
        val signals = Channel<Signal>(Channel.UNLIMITED)
        val listener = object : SocketListener {
            override fun onOpen() {
                signals.trySend(Signal.Open)
            }

            override fun onText(text: String) {
                signals.trySend(Signal.Text(text))
            }

            override fun onClosed(code: Int, reason: String) {
                signals.trySend(Signal.Closed(code, reason))
            }

            override fun onFailure(error: Throwable, httpStatus: Int?) {
                signals.trySend(Signal.Failed(error, httpStatus))
            }
        }

        val handle = try {
            socket.connect(SocketRequest(settings.wsUrl, settings.token), listener)
        } catch (e: Exception) {
            signals.close()
            return Attempt.Lost(describeNetworkError(e, null), wasConnected = false)
        }

        var welcomed = false
        var subscribed = false
        try {
            while (true) {
                val signal: Signal = if (!welcomed) {
                    val received = withTimeoutOrNull(HANDSHAKE_TIMEOUT_MS) { signals.receiveCatching() }
                        ?: return Attempt.Lost("Сервер не ответил вовремя. Проверьте адрес и порт.", welcomed)
                    val value = received.getOrNull()
                        ?: return Attempt.Lost("Соединение закрыто до завершения подключения.", welcomed)
                    value
                } else {
                    signals.receiveCatching().getOrNull()
                        ?: return Attempt.Lost("Соединение закрыто сервером.", wasConnected = true)
                }

                when (signal) {
                    Signal.Open -> {
                        if (subscribed) continue
                        val subscribe = try {
                            ProtocolCodec.encodeSubscribe(settings.deviceId, ledger.getCursor())
                        } catch (_: Exception) {
                            return Attempt.Lost("Не удалось прочитать локальный курсор синхронизации.", false)
                        }
                        if (!handle.send(subscribe)) {
                            return Attempt.Lost("Не удалось отправить подписку на сервер.", false)
                        }
                        subscribed = true
                    }

                    is Signal.Text -> {
                        val message = try {
                            ProtocolCodec.parseServerMessage(signal.text)
                        } catch (e: ProtocolException) {
                            return Attempt.Lost("Некорректный ответ сервера: ${e.message}", welcomed)
                        }
                        when (message) {
                            is ServerMessage.Welcome -> {
                                if (!welcomed) {
                                    welcomed = true
                                    emit(ConnectionState.Connected(message.serverId))
                                }
                            }

                            is ServerMessage.Events -> {
                                if (!welcomed) {
                                    return Attempt.Lost("Сервер нарушил порядок протокола: события до приветствия.", false)
                                }
                                for (event in message.events) {
                                    if (processor.process(event) is EventProcessor.Outcome.Retry) {
                                        // Прикладная ошибка (нет разрешения, сбой записи) не считается
                                        // успешным подключением: применяем нарастающий backoff.
                                        return Attempt.Lost(EVENT_FAILURE, wasConnected = false)
                                    }
                                }
                            }

                            is ServerMessage.Synced -> {
                                if (!welcomed) {
                                    return Attempt.Lost("Сервер нарушил порядок протокола: подтверждение до приветствия.", false)
                                }
                            }

                            is ServerMessage.SingleEvent -> {
                                if (!welcomed) {
                                    return Attempt.Lost("Сервер нарушил порядок протокола: событие до приветствия.", false)
                                }
                                if (processor.process(message.event) is EventProcessor.Outcome.Retry) {
                                    return Attempt.Lost(EVENT_FAILURE, wasConnected = false)
                                }
                            }

                            is ServerMessage.ServerError -> {
                                if (message.code == "CURSOR_AHEAD") {
                                    // Журнал ПК пересоздан: начинаем синхронизацию с нуля.
                                    // История на телефоне сохраняется; уже показанные события не дублируются.
                                    try {
                                        ledger.resetCursor()
                                    } catch (_: Exception) {
                                        return Attempt.Lost("Не удалось сбросить локальный курсор синхронизации.", welcomed)
                                    }
                                    return Attempt.Lost("Журнал на ПК изменился. Загружаем историю заново.", welcomed)
                                }
                                val reason = if (message.code == "BAD_SUBSCRIBE") {
                                    "Сервер отклонил подписку. Проверьте настройки подключения."
                                } else {
                                    val detail = message.message.trim().take(300)
                                    "Ошибка сервера (${message.code})${if (detail.isEmpty()) "" else ": $detail"}"
                                }
                                return Attempt.Lost(reason, welcomed)
                            }

                            ServerMessage.Pong, ServerMessage.Unknown -> Unit
                        }
                    }

                    is Signal.Closed -> {
                        return Attempt.Lost(describeClose(signal.code), welcomed)
                    }

                    is Signal.Failed -> {
                        val status = signal.httpStatus
                        if (status == 401 || status == 403) {
                            return Attempt.Auth(
                                if (status == 401) {
                                    "Неверный токен устройства. Проверьте токен в настройках и сохраните его снова."
                                } else {
                                    "Доступ запрещён (HTTP 403). Проверьте токен устройства."
                                },
                            )
                        }
                        return Attempt.Lost(describeNetworkError(signal.error, status), welcomed)
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            return Attempt.Lost("Внутренняя ошибка подключения. Повторим попытку.", welcomed)
        } finally {
            handle.cancel()
            signals.close()
        }
    }

    companion object {
        const val HANDSHAKE_TIMEOUT_MS = 15_000L
        private const val EVENT_FAILURE =
            "Не удалось сохранить событие или показать уведомление. Проверьте разрешение на уведомления и повторим синхронизацию."

        fun describeClose(code: Int): String = when (code) {
            1000 -> "Сервер закрыл соединение."
            1001 -> "Сервер завершает работу."
            1008 -> "Сервер отклонил подписку (код 1008). Проверьте настройки подключения."
            else -> "Соединение закрыто сервером (код $code)."
        }

        fun describeNetworkError(error: Throwable, httpStatus: Int?): String {
            if (httpStatus != null) {
                return "Сервер недоступен (HTTP $httpStatus). Проверьте адрес, порт и доступность ПК."
            }
            return when (error) {
                is UnknownHostException -> "Адрес сервера не найден. Проверьте адрес ПК."
                is ConnectException -> "Не удалось подключиться к серверу. Проверьте, что ПК включён, а порт доступен."
                is SocketTimeoutException -> "Превышено время ожидания подключения."
                is SSLException -> "Ошибка защищённого соединения с сервером."
                else -> "Нет связи с сервером. Проверьте адрес, порт и сеть."
            }
        }
    }
}
