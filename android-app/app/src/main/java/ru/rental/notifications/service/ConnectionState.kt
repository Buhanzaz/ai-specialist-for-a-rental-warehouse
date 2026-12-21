package ru.rental.notifications.service

/** Состояние постоянного подключения для UI и служебного уведомления. */
sealed interface ConnectionState {
    data object NotConfigured : ConnectionState
    /** Подключение было настроено, но пользователь выключил получение уведомлений. */
    data object Disabled : ConnectionState
    data object Connecting : ConnectionState
    data class Connected(val serverId: String?) : ConnectionState
    data class Reconnecting(val attempt: Int, val delaySeconds: Int, val reason: String) : ConnectionState
    data class AuthError(val message: String) : ConnectionState
}
