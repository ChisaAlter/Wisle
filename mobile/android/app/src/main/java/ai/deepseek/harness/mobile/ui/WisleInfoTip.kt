package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.ui.theme.dsh
import android.graphics.Rect
import android.view.View
import android.view.ViewTreeObserver
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

internal data class WisleInfoBlock(val text: String, val bullet: Boolean)

/** Splits tooltip copy into paragraphs and `• ` bullets, also accepting `⏎` as a line break. */
internal fun parseWisleInfoBlocks(raw: String): List<WisleInfoBlock> {
    val normalized = raw.replace("⏎", "\n").replace("\r\n", "\n").replace('\r', '\n')
    return normalized.split('\n').mapNotNull { line ->
        val trimmed = line.trim()
        when {
            trimmed.isEmpty() -> null
            trimmed.startsWith("• ") -> trimmed.removePrefix("• ").trim().takeIf { it.isNotEmpty() }
                ?.let { WisleInfoBlock(it, bullet = true) }
            else -> WisleInfoBlock(trimmed, bullet = false)
        }
    }
}

internal fun wisleInfoDescription(subject: String, language: String = Locale.getDefault().language): String =
    if (language == "en") "About $subject" else "关于「$subject」的说明"

private fun windowViewport(view: View): IntRect {
    val frame = Rect()
    val origin = IntArray(2)
    view.getWindowVisibleDisplayFrame(frame)
    view.rootView.getLocationOnScreen(origin)
    if (frame.width() <= 0 || frame.height() <= 0) return IntRect.Zero
    return IntRect(frame.left - origin[0], frame.top - origin[1], frame.right - origin[0], frame.bottom - origin[1])
}

/**
 * Compact `ⓘ` trigger with an anchored, scrollable explanation card.
 * Tapping outside or pressing Back dismisses the card; long copy wraps inside a bounded surface.
 */
@Composable
internal fun WisleInfoTip(
    subject: String,
    text: String,
    modifier: Modifier = Modifier,
    tint: Color = dsh().labelTertiary,
) {
    val anchor = remember { NativeMenuAnchor() }
    var open by remember { mutableStateOf(false) }
    val colors = dsh()
    val view = LocalView.current
    var viewport by remember { mutableStateOf(IntRect.Zero) }

    DisposableEffect(view, open) {
        if (!open) return@DisposableEffect onDispose {}
        fun update() { viewport = windowViewport(view) }
        update()
        val listener = ViewTreeObserver.OnGlobalLayoutListener { update() }
        view.viewTreeObserver.addOnGlobalLayoutListener(listener)
        onDispose { view.viewTreeObserver.removeOnGlobalLayoutListener(listener) }
    }

    NativeIconButton(
        glyph = NativeGlyph.Info,
        description = wisleInfoDescription(subject),
        onClick = {
            viewport = windowViewport(view)
            open = true
        },
        modifier = modifier.nativeMenuAnchor(anchor),
        hitWidth = 36.dp,
        hitHeight = 36.dp,
        visualSize = 26.dp,
        iconSize = 14.dp,
        tint = tint,
    )

    if (open) {
        NativeAnchoredMenu(
            anchor = anchor,
            viewport = viewport,
            title = subject,
            onDismiss = { open = false },
            minWidth = 200.dp,
            maxWidth = 320.dp,
            maxHeight = 420.dp,
            allowFlipBelow = true,
            alignStart = true,
            dismissOnBackFirst = true,
        ) {
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    subject,
                    color = colors.labelPrimary,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                parseWisleInfoBlocks(text).forEach { block ->
                    if (block.bullet) {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Text("•", color = colors.labelSecondary, fontSize = 13.sp, lineHeight = 19.sp)
                            Text(
                                block.text,
                                Modifier.weight(1f),
                                color = colors.labelSecondary,
                                fontSize = 13.sp,
                                lineHeight = 19.sp,
                            )
                        }
                    } else {
                        Text(
                            block.text,
                            Modifier.fillMaxWidth(),
                            color = colors.labelSecondary,
                            fontSize = 13.sp,
                            lineHeight = 19.sp,
                        )
                    }
                }
            }
        }
    }
}
