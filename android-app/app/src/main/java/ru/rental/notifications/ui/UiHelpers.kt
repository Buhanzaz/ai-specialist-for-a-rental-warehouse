package ru.rental.notifications.ui

import androidx.compose.ui.graphics.Color
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.ui.theme.StatusPalette

data class KindColors(val accent: Color, val container: Color)

fun kindColors(kind: EventKind, palette: StatusPalette): KindColors = when (kind) {
    EventKind.RENTAL_TASK -> KindColors(palette.rental, palette.rentalContainer)
    EventKind.PERSONAL_MESSAGE -> KindColors(palette.personal, palette.personalContainer)
    EventKind.GROUP_MESSAGE -> KindColors(palette.group, palette.groupContainer)
}

/** Русское склонение: 1 событие, 2 события, 5 событий. */
fun pluralRu(count: Int, one: String, few: String, many: String): String {
    val mod100 = count % 100
    val mod10 = count % 10
    return when {
        mod100 in 11..14 -> many
        mod10 == 1 -> one
        mod10 in 2..4 -> few
        else -> many
    }
}

fun eventsCountLabel(count: Int): String = "$count ${pluralRu(count, "событие", "события", "событий")}"

fun unreadCountLabel(count: Int): String = "$count ${pluralRu(count, "непрочитанное", "непрочитанных", "непрочитанных")}"
