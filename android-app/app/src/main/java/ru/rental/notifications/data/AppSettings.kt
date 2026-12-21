package ru.rental.notifications.data

/**
 * Настройки подключения. [wsUrl] уже нормализован (IPv6 в скобках), [baseUrl] — http-основа для статуса.
 */
data class AppSettings(
    val host: String,
    val port: Int,
    val token: String,
    val enabled: Boolean,
    val deviceId: String,
    val wsUrl: String,
    val lastEventId: Long,
) {
    val baseUrl: String get() = wsUrl.removeSuffix("/ws").replaceFirst("ws://", "http://")

    val isConfigured: Boolean
        get() = enabled && host.isNotBlank() && port in 1..65535 && token.isNotBlank()
}

