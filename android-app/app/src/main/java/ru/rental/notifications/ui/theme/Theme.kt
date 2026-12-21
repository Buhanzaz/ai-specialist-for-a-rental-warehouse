package ru.rental.notifications.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** Смысловые цвета типов событий и статусов; различаются в светлой и тёмной теме. */
@Immutable
data class StatusPalette(
    val rental: Color,
    val rentalContainer: Color,
    val personal: Color,
    val personalContainer: Color,
    val group: Color,
    val groupContainer: Color,
    val success: Color,
    val warning: Color,
    val danger: Color,
    val heroStart: Color,
    val heroEnd: Color,
    val heroMuted: Color,
    val heroAccent: Color,
)

val LightStatusPalette = StatusPalette(
    rental = Color(0xFF9A5A00),
    rentalContainer = Color(0xFFFFEFD9),
    personal = Color(0xFF0F766E),
    personalContainer = Color(0xFFDCF5F0),
    group = Color(0xFF6044B5),
    groupContainer = Color(0xFFECE5FC),
    success = Color(0xFF167A58),
    warning = Color(0xFF9A6700),
    danger = Color(0xFFB3261E),
    heroStart = Color(0xFF123955),
    heroEnd = Color(0xFF1F6D89),
    heroMuted = Color(0xFFD4E8F5),
    heroAccent = Color(0xFF86E6C8),
)

val DarkStatusPalette = StatusPalette(
    rental = Color(0xFFFFC37A),
    rentalContainer = Color(0xFF3D2B10),
    personal = Color(0xFF6FDCCB),
    personalContainer = Color(0xFF123C38),
    group = Color(0xFFC9B8FF),
    groupContainer = Color(0xFF2F2554),
    success = Color(0xFF69D5A8),
    warning = Color(0xFFF2C45A),
    danger = Color(0xFFFFB4AB),
    heroStart = Color(0xFF174B67),
    heroEnd = Color(0xFF1B617D),
    heroMuted = Color(0xFFD4E8F5),
    heroAccent = Color(0xFF86E6C8),
)

val LocalStatusPalette = staticCompositionLocalOf { LightStatusPalette }

private val LightColors = lightColorScheme(
    primary = Color(0xFF1E5D8F),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD5E8F8),
    onPrimaryContainer = Color(0xFF0A2C47),
    secondary = Color(0xFF4E6272),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFD9E7F2),
    onSecondaryContainer = Color(0xFF172A37),
    tertiary = Color(0xFF8A5200),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFFFE1BC),
    onTertiaryContainer = Color(0xFF321A00),
    background = Color(0xFFF4F6FA),
    onBackground = Color(0xFF16202A),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF16202A),
    surfaceVariant = Color(0xFFE8EEF4),
    onSurfaceVariant = Color(0xFF52606D),
    outline = Color(0xFF8996A3),
    outlineVariant = Color(0xFFD9E1EA),
    error = Color(0xFFB3261E),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
    surfaceDim = Color(0xFFD8E0E8),
    surfaceBright = Color(0xFFFFFFFF),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF8FAFC),
    surfaceContainer = Color(0xFFEFF3F7),
    surfaceContainerHigh = Color(0xFFE9EEF4),
    surfaceContainerHighest = Color(0xFFE2E9EF),
    inverseSurface = Color(0xFF26313C),
    inverseOnSurface = Color(0xFFF0F4F8),
    inversePrimary = Color(0xFF9DCCF2),
    scrim = Color(0xFF000000),
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFFA7D3F5),
    onPrimary = Color(0xFF07314F),
    primaryContainer = Color(0xFF1A4C70),
    onPrimaryContainer = Color(0xFFD2E8FA),
    secondary = Color(0xFFB9CCD9),
    onSecondary = Color(0xFF22343F),
    secondaryContainer = Color(0xFF2A3E4B),
    onSecondaryContainer = Color(0xFFDCEAF3),
    tertiary = Color(0xFFFFB868),
    onTertiary = Color(0xFF472A00),
    tertiaryContainer = Color(0xFF5E3A00),
    onTertiaryContainer = Color(0xFFFFE0BF),
    background = Color(0xFF0E141A),
    onBackground = Color(0xFFE4E9EF),
    surface = Color(0xFF141B22),
    onSurface = Color(0xFFE4E9EF),
    surfaceVariant = Color(0xFF24303A),
    onSurfaceVariant = Color(0xFFB4C1CD),
    outline = Color(0xFF7E8E9C),
    outlineVariant = Color(0xFF303E4B),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
    surfaceDim = Color(0xFF0E141A),
    surfaceBright = Color(0xFF2C3945),
    surfaceContainerLowest = Color(0xFF0A1015),
    surfaceContainerLow = Color(0xFF121920),
    surfaceContainer = Color(0xFF19222B),
    surfaceContainerHigh = Color(0xFF202B35),
    surfaceContainerHighest = Color(0xFF293540),
    inverseSurface = Color(0xFFE4E9EF),
    inverseOnSurface = Color(0xFF2A323A),
    inversePrimary = Color(0xFF1E5D8F),
    scrim = Color(0xFF000000),
)

private val AppTypography = Typography(
    headlineMedium = TextStyle(
        fontWeight = FontWeight.Bold,
        fontSize = 27.sp,
        lineHeight = 33.sp,
        letterSpacing = (-0.4).sp,
    ),
    headlineSmall = TextStyle(
        fontWeight = FontWeight.Bold,
        fontSize = 23.sp,
        lineHeight = 29.sp,
        letterSpacing = (-0.2).sp,
    ),
    titleLarge = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 21.sp,
        lineHeight = 27.sp,
        letterSpacing = (-0.1).sp,
    ),
    titleMedium = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
    ),
    titleSmall = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    bodyLarge = TextStyle(
        fontWeight = FontWeight.Normal,
        fontSize = 16.sp,
        lineHeight = 24.sp,
    ),
    bodyMedium = TextStyle(
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    bodySmall = TextStyle(
        fontWeight = FontWeight.Normal,
        fontSize = 12.sp,
        lineHeight = 17.sp,
    ),
    labelLarge = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        letterSpacing = 0.1.sp,
    ),
    labelMedium = TextStyle(
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.2.sp,
    ),
    labelSmall = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 11.sp,
        lineHeight = 15.sp,
        letterSpacing = 0.6.sp,
    ),
)

@Composable
fun RentalNotificationsTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    CompositionLocalProvider(LocalStatusPalette provides if (darkTheme) DarkStatusPalette else LightStatusPalette) {
        MaterialTheme(
            colorScheme = if (darkTheme) DarkColors else LightColors,
            typography = AppTypography,
            content = content,
        )
    }
}

