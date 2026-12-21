package ru.rental.notifications.domain

data class SettingsErrors(
    val host: String? = null,
    val port: String? = null,
    val token: String? = null,
) {
    val hasErrors: Boolean get() = host != null || port != null || token != null
}

data class ValidatedSettings(val host: String, val port: Int, val token: String)

sealed interface SettingsValidation {
    data class Valid(val value: ValidatedSettings) : SettingsValidation
    data class Invalid(val errors: SettingsErrors) : SettingsValidation
}

/**
 * Проверка и нормализация настроек подключения. Используется экраном настроек и тестами.
 */
object SettingsValidator {
    private val labelRegex = Regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")

    fun validate(hostRaw: String, portRaw: String, tokenRaw: String): SettingsValidation {
        val host = normalizeHost(hostRaw)
        val port = parsePort(portRaw)
        val token = normalizeToken(tokenRaw)

        val hostError = when {
            hostRaw.isBlank() -> "Укажите адрес ПК"
            host == null -> "Некорректный адрес. Укажите IP или hostname без ws:// и пути"
            else -> null
        }
        val portError = when {
            portRaw.isBlank() -> "Укажите порт"
            port == null -> "Порт должен быть числом от 1 до 65535"
            else -> null
        }
        val tokenError = when {
            tokenRaw.isBlank() -> "Укажите токен устройства"
            token == null -> "Токен не должен содержать пробелы и управляющие символы"
            else -> null
        }
        val errors = SettingsErrors(hostError, portError, tokenError)
        return if (errors.hasErrors || host == null || port == null || token == null) {
            SettingsValidation.Invalid(errors)
        } else {
            SettingsValidation.Valid(ValidatedSettings(host, port, token))
        }
    }

    /** Возвращает нормализованный host (IPv6 в квадратных скобках) или null. */
    fun normalizeHost(raw: String): String? {
        // Переносы строк и прочие управляющие символы — признак вставленного мусора,
        // а не адреса; пробелы по краям обычного IP/hostname просто обрезаем.
        if (raw.any { it.isISOControl() }) return null
        val host = raw.trim()
        if (host.isEmpty() || host.length > 253) return null
        if (host.any { it.isWhitespace() || it.code < 0x21 }) return null
        if (host.contains("://") || host.contains('/') || host.contains('?') || host.contains('#') || host.contains('@')) {
            return null
        }
        if (host.startsWith("[") || host.endsWith("]")) {
            if (!host.startsWith("[") || !host.endsWith("]")) return null
            val inner = host.substring(1, host.length - 1)
            return if (isIpv6Like(inner)) "[$inner]" else null
        }
        if (host.contains(':')) {
            return if (isIpv6Like(host)) "[$host]" else null
        }
        val labels = host.split('.')
        if (labels.any { !labelRegex.matches(it) }) return null
        return host
    }

    fun parsePort(raw: String): Int? {
        val text = raw.trim()
        if (text.isEmpty() || text.any { !it.isDigit() }) return null
        // Ведущие нули допускаем, но значение обязано быть в диапазоне портов.
        val port = text.toLongOrNull() ?: return null
        return port.takeIf { it in 1L..65535L }?.toInt()
    }

    private fun normalizeToken(raw: String): String? {
        val token = raw.trim()
        if (token.isEmpty()) return null
        if (token.any { it.isWhitespace() || it.code < 0x21 || it.code == 0x7f }) return null
        return token
    }

    private fun isIpv6Like(value: String): Boolean {
        if (value.length !in 2..45 || !value.contains(':')) return false
        if (value.contains(":::")) return false
        if (value.count { it == ':' } < 2) return false
        return value.all { ch ->
            ch.isDigit() || ch in 'a'..'f' || ch in 'A'..'F' || ch == ':' || ch == '.'
        }
    }

    /** Строит URL WebSocket из уже нормализованного host. */
    fun buildWsUrl(normalizedHost: String, port: Int): String = "ws://$normalizedHost:$port/ws"
}
