package ru.rental.notifications.service

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

data class SocketRequest(val url: String, val token: String)

interface HubSocketHandle {
    fun send(text: String): Boolean
    fun cancel()
}

interface SocketListener {
    fun onOpen()
    fun onText(text: String)
    fun onClosed(code: Int, reason: String)
    fun onFailure(error: Throwable, httpStatus: Int?)
}

/** Транспорт поверх OkHttp WebSocket; в тестах подменяется фейком. */
interface HubSocket {
    fun connect(request: SocketRequest, listener: SocketListener): HubSocketHandle
}

/**
 * Реальный WebSocket-транспорт. Заголовок Authorization и токен нигде не логируются.
 * Исходящие ping-кадры OkHttp держат соединение живым; входящие WS ping сервер шлёт сам.
 */
class OkHttpHubSocket(
    private val client: OkHttpClient = defaultClient(),
) : HubSocket {
    override fun connect(request: SocketRequest, listener: SocketListener): HubSocketHandle {
        val wsRef = AtomicReference<WebSocket?>(null)
        val finished = AtomicBoolean(false)
        val cancelled = AtomicBoolean(false)

        val handle = object : HubSocketHandle {
            override fun send(text: String): Boolean = wsRef.get()?.send(text) ?: false

            override fun cancel() {
                cancelled.set(true)
                wsRef.getAndSet(null)?.cancel()
            }
        }

        val builtRequest = Request.Builder()
            .url(request.url)
            .header("Authorization", "Bearer ${request.token}")
            .build()

        val webSocket = client.newWebSocket(
            builtRequest,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    wsRef.set(webSocket)
                    if (!cancelled.get()) listener.onOpen()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (!cancelled.get()) listener.onText(text)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    runCatching { webSocket.close(code, null) }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    wsRef.compareAndSet(webSocket, null)
                    if (!cancelled.get() && finished.compareAndSet(false, true)) {
                        listener.onClosed(code, reason)
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    wsRef.compareAndSet(webSocket, null)
                    if (!cancelled.get() && finished.compareAndSet(false, true)) {
                        listener.onFailure(t, response?.code)
                    }
                }
            },
        )
        wsRef.compareAndSet(null, webSocket)
        return handle
    }

    companion object {
        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }
}

