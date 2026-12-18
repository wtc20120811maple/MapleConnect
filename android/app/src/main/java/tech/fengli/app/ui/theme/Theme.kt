package tech.fengli.app.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val LightColors = lightColorScheme(
    primary = Color(0xFF174C3A),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFB7E3C4),
    onPrimaryContainer = Color(0xFF002111),
    secondary = Color(0xFF4C6357),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFD0E8DB),
    onSecondaryContainer = Color(0xFF0A1F16),
    tertiary = Color(0xFFD96C4A),
    onTertiary = Color.White,
    tertiaryContainer = Color(0xFFFFDBCF),
    onTertiaryContainer = Color(0xFF3B0A00),
    background = Color(0xFFF7F8F3),
    onBackground = Color(0xFF191C19),
    surface = Color(0xFFF7F8F3),
    onSurface = Color(0xFF191C19),
    surfaceVariant = Color(0xFFDDE5DC),
    onSurfaceVariant = Color(0xFF414941),
    surfaceContainer = Color(0xFFEDF1E9),
    surfaceContainerHigh = Color(0xFFE7EBE3),
    outline = Color(0xFF717970),
    outlineVariant = Color(0xFFC1C9BF),
    error = Color(0xFFBA1A1A),
    onError = Color.White,
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002)
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFFA8D5B5),
    onPrimary = Color(0xFF003921),
    primaryContainer = Color(0xFF0E5138),
    onPrimaryContainer = Color(0xFFC4F1D0),
    secondary = Color(0xFFB4CCBE),
    onSecondary = Color(0xFF1F352A),
    secondaryContainer = Color(0xFF354B3F),
    onSecondaryContainer = Color(0xFFD0E8DB),
    tertiary = Color(0xFFFFB59E),
    onTertiary = Color(0xFF5F1500),
    tertiaryContainer = Color(0xFF822B10),
    onTertiaryContainer = Color(0xFFFFDBCF),
    background = Color(0xFF101410),
    onBackground = Color(0xFFE1E4DD),
    surface = Color(0xFF101410),
    onSurface = Color(0xFFE1E4DD),
    surfaceVariant = Color(0xFF414941),
    onSurfaceVariant = Color(0xFFC1C9BF),
    surfaceContainer = Color(0xFF1B201B),
    surfaceContainerHigh = Color(0xFF252A25),
    outline = Color(0xFF8B938A),
    outlineVariant = Color(0xFF414941),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6)
)

@Composable
fun FengliTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit
) {
    MaterialTheme(
        colorScheme = if (darkTheme) DarkColors else LightColors,
        content = content
    )
}
