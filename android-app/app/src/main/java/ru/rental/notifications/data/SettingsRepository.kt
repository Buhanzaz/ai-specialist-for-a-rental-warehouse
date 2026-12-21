package ru.rental.notifications.data

import android.content.Context
import ru.rental.notifications.BuildConfig
import ru.rental.notifications.domain.SettingsValidator
import ru.rental.notifications.domain.ValidatedSettings
import java.util.UUID

/**
 * Постоянное хранилище настроек (SharedPreferences). Токен и deviceId не пишутся в логи.
 */
class SettingsRepository(
    context: Context,
    private val prefsName: String = PREFS_NAME,
    private val wsBuilder: (String, Int) -> String = SettingsValidator::buildWsUrl,
    private val builtInConnection: ValidatedSettings? = BuiltInConnection.resolve(
        BuildConfig.DEFAULT_HUB_HOST,
        BuildConfig.DEFAULT_HUB_PORT,
        BuildConfig.DEFAULT_HUB_TOKEN,
    ),
) {
    private val prefs = context.applicationContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
    private val lock = Any()

    private fun ensureDeviceId(): String = synchronized(lock) {
        val existing = prefs.getString(KEY_DEVICE_ID, null)
        if (!existing.isNullOrBlank()) return existing
        val created = UUID.randomUUID().toString()
        prefs.edit().putString(KEY_DEVICE_ID, created).commit()
        created
    }

    fun read(): AppSettings = synchronized(lock) {
        val deviceId = ensureDeviceId()
        val host = prefs.getString(KEY_HOST, "").orEmpty()
        val port = prefs.getInt(KEY_PORT, DEFAULT_PORT)
        val token = prefs.getString(KEY_TOKEN, "").orEmpty()
        val enabled = prefs.getBoolean(KEY_ENABLED, false)
        val wsUrl = if (host.isNotBlank() && port in 1..65535) wsBuilder(host, port) else ""
        AppSettings(
            host = host,
            port = port,
            token = token,
            enabled = enabled,
            deviceId = deviceId,
            wsUrl = wsUrl,
            lastEventId = prefs.getLong(KEY_LAST_EVENT_ID, 0L),
        )
    }

    fun isConfigured(): Boolean = read().isConfigured

    /**
     * На свежей установке сразу записывает endpoint и токен, подготовленные при
     * сборке APK, и включает получение уведомлений. Пользовательские настройки
     * (включая явное отключение) не перезаписываются. Без встроенных параметров
     * остаётся ручная настройка.
     */
    fun applyBuiltInConnectionIfNeeded(): AppSettings = synchronized(lock) {
        if (!prefs.contains(KEY_HOST) && builtInConnection != null) {
            prefs.edit()
                .putString(KEY_HOST, builtInConnection.host)
                .putInt(KEY_PORT, builtInConnection.port)
                .putString(KEY_TOKEN, builtInConnection.token)
                .putBoolean(KEY_ENABLED, true)
                .commit()
        }
        read()
    }

    fun saveConnection(host: String, port: Int, token: String, enabled: Boolean = true): AppSettings =
        synchronized(lock) {
            ensureDeviceId()
            prefs.edit()
                .putString(KEY_HOST, host)
                .putInt(KEY_PORT, port)
                .putString(KEY_TOKEN, token)
                .putBoolean(KEY_ENABLED, enabled)
                .apply()
            read()
        }

    fun setEnabled(enabled: Boolean): AppSettings = synchronized(lock) {
        prefs.edit().putBoolean(KEY_ENABLED, enabled).apply()
        read()
    }

    /** Сброс курсора используется только при CURSOR_AHEAD (журнал на ПК был пересоздан). */
    fun resetCursor(): AppSettings = synchronized(lock) {
        prefs.edit().putLong(KEY_LAST_EVENT_ID, 0L).apply()
        read()
    }

    companion object {
        const val PREFS_NAME = "rental_notifications_settings"
        const val DEFAULT_PORT = 8787
        const val KEY_HOST = "host"
        const val KEY_PORT = "port"
        const val KEY_TOKEN = "token"
        const val KEY_ENABLED = "enabled"
        const val KEY_DEVICE_ID = "device_id"
        const val KEY_LAST_EVENT_ID = "cursor_last_event_id"
    }
}
