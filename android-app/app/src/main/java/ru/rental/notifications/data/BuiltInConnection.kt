package ru.rental.notifications.data

import ru.rental.notifications.domain.SettingsValidation
import ru.rental.notifications.domain.SettingsValidator
import ru.rental.notifications.domain.ValidatedSettings

/**
 * Параметры домашнего ПК, вшитые в конкретную сборку APK. Токен не хранится
 * в исходниках: он попадает в BuildConfig из игнорируемого локального файла.
 */
object BuiltInConnection {
    fun resolve(host: String, port: Int, token: String): ValidatedSettings? {
        val result = SettingsValidator.validate(host, port.toString(), token)
        return (result as? SettingsValidation.Valid)?.value
    }
}
