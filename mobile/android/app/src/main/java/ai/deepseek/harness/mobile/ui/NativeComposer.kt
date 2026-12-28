package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.delay
import kotlin.math.cos
import kotlin.math.sin

private fun formatFileSizeLabel(bytes: Long): String = when {
    bytes <= 0L -> ""
    bytes < 1024L -> "${bytes} B"
    bytes < 1024L * 1024L -> "${bytes / 1024L} KB"
    else -> String.format(java.util.Locale.US, "%.1f MB", bytes / (1024f * 1024f))
}

internal data class NativeChatAction(
    val type: String,
    val sessionId: String = "",
    val text: String = "",
    val approvalId: String = "",
    val actionId: String = "",
    val provider: String = "",
    val model: String = "",
    val reasoningEffort: String = "",
    val id: String = "",
    val line: String = "",
    val mode: String = "queue",
)

private val MENTION_TRIGGER_REGEX = Regex("(?:^|[\\s，。、；])@([^\\s@]*)$")

@Composable
internal fun NativeComposer(
    state: NativeChatState,
    onAction: (NativeChatAction) -> Unit,
    onAttachment: () -> Unit,
    onTakePhoto: (() -> Unit)?,
    onSelectGallery: (() -> Unit)?,
    onRemoveAttachment: (Int) -> Unit,
    onModel: () -> Unit,
    onPermission: () -> Unit,
    narrow: Boolean,
    compactHeight: Boolean,
    maxHeight: Dp,
    tightHeight: Boolean,
    modelAnchor: NativeMenuAnchor,
    permissionAnchor: NativeMenuAnchor,
    menuViewport: IntRect,
    onCloseExternalPicker: () -> Unit,
    isCloud: Boolean = false,
    slashCloseSignal: Int = 0,
    onSlashOpenChanged: (Boolean) -> Unit = {},
    mentionFiles: List<String> = emptyList(),
    onRequestMentionFiles: (String) -> Unit = {},
    onSelectFile: (() -> Unit)? = null,
    onRemoveFileAttachment: (Int) -> Unit = {},
    onCancelEditMessage: () -> Unit = {},
    mentionSessions: List<NativeMentionSession> = emptyList(),
) {
    val colors = dsh()
    val preferences = LocalMobilePreferences.current
    val copy: (String, String) -> String = { zh, en -> nativeChatText(zh, en, preferences?.language) }
    val draft = state.draft
    val sendMode = if (state.running && preferences?.runningSendMode == "steer") "steer" else "queue"
    val sendLabel = if (!state.running) copy("发送消息", "Send message") else if (sendMode == "steer") copy("发送到当前回复", "Send in current response") else copy("排队发送消息", "Queue message")
    val sessionId = state.sessionId

    // Guard IME composition so async host/draft updates do not reset Pinyin/Wubi composing spans.
    // The parent scopes this editor to the computer, space and session. A transport
    // reconnect changes state.epoch but must not move the caret or restart the IME.
    var lastLocalText by remember(sessionId) { mutableStateOf(draft) }
    var fieldValue by rememberSaveable(sessionId, stateSaver = TextFieldValue.Saver) {
        mutableStateOf(TextFieldValue(draft, TextRange(draft.length)))
    }
    LaunchedEffect(draft) {
        if (draft != lastLocalText && draft != fieldValue.text) {
            fieldValue = TextFieldValue(draft, TextRange(draft.length))
        }
        lastLocalText = draft
    }

    val editable = sessionId.isNotBlank()
    val peerOffline = state.offlinePeerBanner != null
    val available = editable && !state.loading && !state.offline && !state.busy && !peerOffline
    val attachmentAnchor = remember { NativeMenuAnchor() }
    var attachMenuOpen by remember { mutableStateOf(false) }
    var lightboxIndex by remember { mutableIntStateOf(-1) }
    var expandedDraft by rememberSaveable(sessionId) { mutableStateOf(false) }
    var mentionTab by rememberSaveable { mutableStateOf("files") }
    var mentionDismissedText by remember { mutableStateOf<String?>(null) }
    val keyboard = LocalSoftwareKeyboardController.current

    val readyFiles = remember(state.fileAttachments) {
        state.fileAttachments.filter { !it.uploading && it.error.isBlank() && it.receiptId.isNotBlank() }
    }
    val hasUploadingFiles = remember(state.fileAttachments) { state.fileAttachments.any { it.uploading } }

    fun send() {
        if (available && state.approval == null && state.question == null && !hasUploadingFiles &&
            (draft.isNotBlank() || state.attachments.isNotEmpty() || readyFiles.isNotEmpty())
        ) {
            onAction(NativeChatAction("send", sessionId, text = draft, mode = sendMode))
        }
    }
    fun handleAttachClick() {
        onCloseExternalPicker()
        keyboard?.hide()
        attachMenuOpen = !attachMenuOpen
    }

    val modelLabel = remember(state.modelOptions, state.modelCurrentProvider, state.modelCurrentId, state.model, state.modelCatalogLoading, state.loading, state.offline) {
        state.modelOptions.find { it.provider == state.modelCurrentProvider && it.id == state.modelCurrentId }?.label
            ?: state.modelCurrentId.ifBlank { state.model }
                .ifBlank { if (!state.offline && (state.loading || state.modelCatalogLoading)) copy("正在同步模型…", "Syncing models…") else copy("选择模型", "Choose model") }
    }
    val effortLabel = remember(state.modelOptions, state.modelCurrentProvider, state.modelCurrentId, state.modelCurrentEffort) {
        state.modelOptions.find { it.provider == state.modelCurrentProvider && it.id == state.modelCurrentId }
            ?.efforts?.find { it.id == state.modelCurrentEffort }?.label ?: state.modelCurrentEffort
    }

    val slashHasPrefix = draft.startsWith('/')
    val slashToken = remember(draft) { if (slashHasPrefix) draft.substringBefore(' ').removePrefix("/") else "" }
    var slashDismissed by remember(slashHasPrefix, slashToken) { mutableStateOf(false) }
    LaunchedEffect(slashCloseSignal) {
        if (slashCloseSignal > 0) slashDismissed = true
    }
    val commands = remember(editable, slashDismissed, draft, state.slashCommands) {
        if (!editable || slashDismissed || !draft.startsWith('/')) emptyList()
        else state.slashCommands.filter { it.name.contains(slashToken, ignoreCase = true) || slashToken.isBlank() }
    }
    val slashOpen = commands.isNotEmpty()

    val beforeCursor = remember(fieldValue.text, fieldValue.selection) {
        val end = fieldValue.selection.end.coerceIn(0, fieldValue.text.length)
        fieldValue.text.substring(0, end)
    }
    val mentionMatch = remember(beforeCursor, editable, slashOpen) {
        if (!editable || slashOpen) null else MENTION_TRIGGER_REGEX.find(beforeCursor)
    }
    val mentionQuery = mentionMatch?.groupValues?.getOrNull(1)
    val mentionOpen = mentionQuery != null && mentionDismissedText != fieldValue.text
    LaunchedEffect(mentionOpen, mentionQuery) {
        if (mentionOpen) {
            delay(120)
            onRequestMentionFiles(mentionQuery.orEmpty())
        }
    }
    SideEffect { onSlashOpenChanged(slashOpen || mentionOpen) }
    DisposableEffect(Unit) { onDispose { onSlashOpenChanged(false) } }

    val beamEnabled = preferences?.composerBeam != false
    val reducedMotion = reduceMotion()
    val borderBrush: Brush = if (state.running) {
        if (reducedMotion || !beamEnabled) {
            SolidColor(colors.accent.copy(alpha = 0.65f))
        } else {
            val transition = rememberInfiniteTransition(label = "composerBeam")
            val phase by transition.animateFloat(
                initialValue = 0f,
                targetValue = 6.2831855f,
                animationSpec = infiniteRepeatable(tween(durationMillis = 2200, easing = LinearEasing)),
                label = "beamAngle",
            )
            val dx = cos(phase)
            val dy = sin(phase)
            Brush.linearGradient(
                colors = listOf(colors.borderL2, colors.accent, colors.borderL2),
                start = Offset(120f * (1f - dx), 60f * (1f - dy)),
                end = Offset(120f * (1f + dx), 60f * (1f + dy)),
            )
        }
    } else {
        SolidColor(colors.borderL2)
    }

    val sendReady = available && state.question == null && !hasUploadingFiles &&
        (draft.isNotBlank() || state.attachments.isNotEmpty() || readyFiles.isNotEmpty())
    val hasMessages = state.rows.isNotEmpty()
    val permLabel = state.permission.ifBlank { copy("默认", "Default") }

    Column(Modifier.fillMaxWidth()) {
        if (state.queue.isNotEmpty() && !tightHeight) {
            NativeQueuePanel(
                queue = state.queue,
                running = state.running,
                available = !state.offline && !state.loading && !state.busy && state.readOnly.isBlank(),
                feedback = state.banner,
                onAction = { kind, id, text -> onAction(NativeChatAction("queue", sessionId, text = text, id = id, line = kind)) },
            )
        }
        if (state.nextPromptSuggestion.isNotBlank() && draft.isBlank() && state.editingMessageSeq == null && editable && !state.managedComposer && !compactHeight) {
            Box(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 4.dp)) {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.bgLayer1,
                    border = BorderStroke(0.75.dp, colors.borderL2),
                    modifier = Modifier
                        .widthIn(max = 460.dp)
                        .clip(RoundedCornerShape(14.dp)),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Row(
                            Modifier
                                .weight(1f, fill = false)
                                .semantics { contentDescription = copy("建议追问：${state.nextPromptSuggestion}", "Suggested follow-up: ${state.nextPromptSuggestion}") }
                                .clickable(enabled = editable, role = Role.Button) {
                                    val next = state.nextPromptSuggestion
                                    lastLocalText = next
                                    fieldValue = TextFieldValue(next, TextRange(next.length))
                                    onAction(NativeChatAction("acceptNextPrompt", sessionId, text = next))
                                }
                                .padding(start = 12.dp, top = 7.dp, end = 6.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            NativeIcon(NativeGlyph.Spark, tint = colors.accent, size = 13.dp)
                            Text(
                                state.nextPromptSuggestion,
                                color = colors.labelSecondary,
                                fontSize = 12.5.sp,
                                lineHeight = 18.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Box(
                            Modifier
                                .padding(end = 4.dp)
                                .size(26.dp)
                                .clip(CircleShape)
                                .semantics { contentDescription = copy("忽略建议追问", "Dismiss suggested follow-up") }
                                .clickable(enabled = editable, role = Role.Button) {
                                    onAction(NativeChatAction("dismissNextPrompt", sessionId))
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            NativeIcon(NativeGlyph.Close, tint = colors.labelTertiary, size = 11.dp)
                        }
                    }
                }
            }
        }
        Box(Modifier.fillMaxWidth()) {
            if (commands.isNotEmpty()) {
                Box(Modifier.align(Alignment.TopCenter)) {
                    Popup(
                        onDismissRequest = { slashDismissed = true },
                        popupPositionProvider = ComposerPopupPosition(),
                        properties = PopupProperties(focusable = false, dismissOnClickOutside = true),
                    ) {
                        Surface(
                            Modifier
                                .widthIn(max = 460.dp)
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp)
                                .topSpecularRim(colors.topRim, 16.dp),
                            shape = RoundedCornerShape(16.dp),
                            color = colors.specificMenu,
                            border = BorderStroke(0.75.dp, colors.borderL2),
                            shadowElevation = 10.dp,
                        ) {
                            LazyColumn(Modifier.fillMaxWidth().heightIn(max = if (compactHeight) 110.dp else 220.dp)) {
                                items(commands, key = { it.name }) { command ->
                                    NativeChoiceRow(
                                        label = "/${command.name}" + if (command.hint.isBlank()) "" else " ${command.hint}",
                                        detail = command.description,
                                        glyph = NativeGlyph.Terminal,
                                        enabled = editable,
                                        onClick = {
                                            val suffix = if (draft.contains(' ')) " " + draft.substringAfter(' ') else " "
                                            val updated = "/${command.name}$suffix"
                                            lastLocalText = updated
                                            fieldValue = TextFieldValue(updated, TextRange(updated.length))
                                            onAction(NativeChatAction("draft", sessionId, text = updated))
                                            slashDismissed = true
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
            if (mentionOpen) {
                val activeQuery = mentionQuery.orEmpty()
                val filteredFiles = remember(mentionFiles, activeQuery) {
                    mentionFiles
                        .filter { activeQuery.isBlank() || it.contains(activeQuery, ignoreCase = true) }
                        .take(12)
                }
                val filteredSessions = remember(mentionSessions, state.sessions, activeQuery, sessionId) {
                    val base = if (mentionSessions.isNotEmpty()) {
                        mentionSessions.filter { it.sessionId != sessionId }
                    } else {
                        state.sessions
                            .filter { !it.archived && it.origin != "subagent" && it.id != sessionId }
                            .map { s ->
                                val escaped = s.title.replace("]", "\\]")
                                NativeMentionSession(
                                    sessionId = s.id,
                                    label = s.title,
                                    displayTitle = s.title,
                                    cwd = s.cwd,
                                    mention = "@[$escaped](dsh-session:${s.id})",
                                )
                            }
                    }
                    base.filter {
                        activeQuery.isBlank() ||
                            it.label.contains(activeQuery, ignoreCase = true) ||
                            it.displayTitle.contains(activeQuery, ignoreCase = true) ||
                            it.sessionId.contains(activeQuery, ignoreCase = true)
                    }.take(10)
                }
                Box(Modifier.align(Alignment.TopCenter)) {
                    Popup(
                        onDismissRequest = { mentionDismissedText = fieldValue.text },
                        popupPositionProvider = ComposerPopupPosition(),
                        properties = PopupProperties(focusable = false, dismissOnClickOutside = true),
                    ) {
                        Surface(
                            Modifier
                                .widthIn(max = 460.dp)
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp)
                                .topSpecularRim(colors.topRim, 16.dp),
                            shape = RoundedCornerShape(16.dp),
                            color = colors.specificMenu,
                            border = BorderStroke(0.75.dp, colors.borderL2),
                            shadowElevation = 10.dp,
                        ) {
                            Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                WisleSegmentedControl(
                                    options = listOf("files" to copy("文件与文件夹", "Files and folders"), "sessions" to copy("关联会话", "Linked sessions")),
                                    selectedKey = mentionTab,
                                    onSelect = { mentionTab = it },
                                )
                                LazyColumn(Modifier.fillMaxWidth().heightIn(max = if (compactHeight) 100.dp else 184.dp)) {
                                    if (mentionTab == "files") {
                                        if (filteredFiles.isEmpty()) {
                                            item {
                                                Text(
                                                    if (activeQuery.isBlank()) copy("当前工作区暂无可引用文件", "No mentionable files in this workspace") else copy("此文件夹没有匹配「$activeQuery」的项", "No matches for ‘$activeQuery’ in this folder"),
                                                    Modifier.padding(10.dp),
                                                    color = colors.labelTertiary,
                                                    fontSize = 12.5.sp,
                                                )
                                            }
                                        }
                                        items(filteredFiles, key = { "mf:$it" }) { pathItem ->
                                            NativeChoiceRow(
                                                label = pathItem,
                                                glyph = if (pathItem.endsWith("/")) NativeGlyph.Folder else NativeGlyph.File,
                                                onClick = {
                                                    val cursor = fieldValue.selection.end.coerceIn(0, fieldValue.text.length)
                                                    val atIdx = beforeCursor.lastIndexOf('@')
                                                    val prefix = if (atIdx >= 0) fieldValue.text.substring(0, atIdx) else beforeCursor
                                                    val suffix = fieldValue.text.substring(cursor)
                                                    val inserted = "@$pathItem "
                                                    val updated = prefix + inserted + suffix
                                                    lastLocalText = updated
                                                    fieldValue = TextFieldValue(updated, TextRange(prefix.length + inserted.length))
                                                    onAction(NativeChatAction("draft", sessionId, text = updated))
                                                },
                                            )
                                        }
                                    } else {
                                        if (filteredSessions.isEmpty()) {
                                            item {
                                                Text(
                                                    copy("没有匹配的可关联会话", "No matching sessions to link"),
                                                    Modifier.padding(10.dp),
                                                    color = colors.labelTertiary,
                                                    fontSize = 12.5.sp,
                                                )
                                            }
                                        }
                                        items(filteredSessions, key = { "ms:${it.sessionId}" }) { sItem ->
                                            val title = sItem.displayTitle.ifBlank { sItem.label }
                                            NativeChoiceRow(
                                                label = title,
                                                detail = sItem.cwd,
                                                glyph = NativeGlyph.Chat,
                                                onClick = {
                                                    val cursor = fieldValue.selection.end.coerceIn(0, fieldValue.text.length)
                                                    val atIdx = beforeCursor.lastIndexOf('@')
                                                    val prefix = if (atIdx >= 0) fieldValue.text.substring(0, atIdx) else beforeCursor
                                                    val suffix = fieldValue.text.substring(cursor)
                                                    val canonical = sItem.mention.ifBlank {
                                                        "@[${title.replace("]", "\\]")}](dsh-session:${sItem.sessionId})"
                                                    }
                                                    val inserted = "$canonical "
                                                    val updated = prefix + inserted + suffix
                                                    lastLocalText = updated
                                                    fieldValue = TextFieldValue(updated, TextRange(prefix.length + inserted.length))
                                                    onAction(NativeChatAction("draft", sessionId, text = updated))
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Surface(
                shape = RoundedCornerShape(24.dp),
                color = colors.composerSurface,
                border = BorderStroke(if (state.running) 1.5.dp else 0.75.dp, borderBrush),
                shadowElevation = if (tightHeight) 0.dp else 6.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = maxHeight)
                    .padding(
                        start = 12.dp,
                        end = 12.dp,
                        top = if (tightHeight) 0.dp else 4.dp,
                        bottom = if (tightHeight) 0.dp else if (compactHeight) 4.dp else 8.dp,
                    )
                    .then(if (!state.running) Modifier.topSpecularRim(colors.topRim, 24.dp) else Modifier),
            ) {
                Column(
                    Modifier.padding(
                        start = 12.dp,
                        end = 8.dp,
                        top = if (tightHeight) 0.dp else if (compactHeight) 4.dp else 9.dp,
                        bottom = if (tightHeight) 0.dp else 4.dp,
                    ),
                ) {
                    if (state.editingMessageSeq != null) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(start = 2.dp, end = 4.dp, bottom = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = colors.accentSoft,
                                border = BorderStroke(0.5.dp, colors.accent.copy(alpha = 0.35f)),
                                modifier = Modifier.weight(1f),
                            ) {
                                Row(
                                    Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Box(Modifier.size(6.dp).clip(CircleShape).background(colors.accent))
                                    Text(
                                         copy("正在编辑上一条消息，发送将替换原轮次内容", "Editing a previous message; sending will replace that turn"),
                                        Modifier.weight(1f),
                                        color = colors.accent,
                                        fontSize = 11.5.sp,
                                        lineHeight = 16.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = colors.bgModule,
                                modifier = Modifier
                                    .heightIn(min = 30.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .clickable(role = Role.Button, onClick = onCancelEditMessage),
                            ) {
                                Box(Modifier.padding(horizontal = 10.dp, vertical = 5.dp), contentAlignment = Alignment.Center) {
                                     Text(copy("取消编辑", "Cancel edit"), color = colors.labelSecondary, fontSize = 11.5.sp, lineHeight = 16.sp)
                                }
                            }
                        }
                    }
                    if (state.planOn) {
                        Row(
                            Modifier.fillMaxWidth().padding(start = 2.dp, end = 4.dp, bottom = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.accentSoft,
                                border = BorderStroke(0.75.dp, colors.accent.copy(alpha = 0.45f)),
                                modifier = Modifier
                                    .heightIn(min = 32.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .clickable(enabled = available, role = Role.Button) {
                                        onAction(NativeChatAction("planOff", sessionId))
                                    }
                                    .semantics(mergeDescendants = true) {
                                        contentDescription = copy("计划模式已开启，点按退出", "Plan mode is on; tap to exit")
                                    },
                            ) {
                                Row(
                                    Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    NativeIcon(NativeGlyph.Spark, tint = colors.accent, size = 12.dp)
                                    Text(copy("计划", "Plan"), color = colors.accent, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.SemiBold)
                                    NativeIcon(NativeGlyph.Close, tint = colors.accent, size = 10.dp)
                                }
                            }
                        }
                    }
                    if (state.attachments.isNotEmpty()) {
                        LazyRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.padding(start = 2.dp, bottom = 6.dp, end = 8.dp),
                        ) {
                            items(state.attachments.size, key = { index -> "$index:${state.attachments[index].data.hashCode()}" }) { index ->
                                val thumbSize = if (compactHeight) 44.dp else 52.dp
                                Box(Modifier.size(thumbSize)) {
                                    NativeImagePreview(
                                        state.attachments[index],
                                        Modifier
                                            .matchParentSize()
                                            .clip(RoundedCornerShape(12.dp))
                                            .border(0.5.dp, colors.borderL1, RoundedCornerShape(12.dp))
                                            .clickable(role = Role.Button, onClickLabel = copy("预览附件图片", "Preview attached image")) {
                                                lightboxIndex = index
                                            },
                                    )
                                    Surface(
                                        shape = CircleShape,
                                        color = colors.connection.torchSurface,
                                        modifier = Modifier
                                            .align(Alignment.TopEnd)
                                            .padding(2.dp)
                                            .size(18.dp)
                                            .clip(CircleShape)
                                            .clickable(enabled = editable && !state.busy, role = Role.Button, onClickLabel = copy("移除图片附件", "Remove image attachment")) {
                                                onRemoveAttachment(index)
                                            },
                                    ) {
                                        Box(contentAlignment = Alignment.Center) {
                                            NativeIcon(NativeGlyph.Close, tint = colors.connection.cameraInk, size = 9.dp)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (state.fileAttachments.isNotEmpty()) {
                        LazyRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.padding(start = 2.dp, bottom = 6.dp, end = 8.dp),
                        ) {
                            items(state.fileAttachments.size, key = { idx -> "file:${state.fileAttachments[idx].receiptId}:$idx" }) { idx ->
                                val file = state.fileAttachments[idx]
                                Surface(
                                    shape = RoundedCornerShape(10.dp),
                                    color = colors.bgLayer1,
                                    border = BorderStroke(0.75.dp, colors.borderL2),
                                ) {
                                    Row(
                                        Modifier
                                            .heightIn(min = 34.dp)
                                            .padding(start = 10.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        if (file.uploading) {
                                            CircularProgressIndicator(Modifier.size(13.dp), color = colors.accent, strokeWidth = 1.6.dp)
                                        } else {
                                            NativeIcon(NativeGlyph.File, tint = colors.labelSecondary, size = 14.dp)
                                        }
                                        val sizeNote = formatFileSizeLabel(file.sizeBytes)
                                        Text(
                                            if (sizeNote.isBlank()) file.name else "${file.name} · $sizeNote",
                                            color = colors.labelPrimary,
                                            fontSize = 12.sp,
                                            lineHeight = 16.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.widthIn(max = 180.dp),
                                        )
                                        Box(
                                            Modifier
                                                .size(24.dp)
                                                .clip(CircleShape)
                                                .clickable(enabled = editable && !state.busy, role = Role.Button, onClickLabel = copy("移除文件附件", "Remove file attachment")) {
                                                    onRemoveFileAttachment(idx)
                                                },
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            NativeIcon(NativeGlyph.Close, tint = colors.labelTertiary, size = 11.dp)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    val showExpandToggle = !compactHeight && (draft.lines().size > 5 || draft.length > 220)
                    Row(Modifier.fillMaxWidth().weight(1f, fill = false), verticalAlignment = Alignment.Top) {
                        BasicTextField(
                            value = fieldValue,
                            onValueChange = {
                                if (editable) {
                                    fieldValue = it
                                    mentionDismissedText = null
                                    if (it.text != lastLocalText) {
                                        lastLocalText = it.text
                                        onAction(NativeChatAction("draft", sessionId, text = it.text))
                                    }
                                }
                            },
                            enabled = editable,
                            textStyle = MaterialTheme.typography.bodyLarge.copy(
                                color = colors.labelPrimary,
                                fontSize = 16.sp,
                                lineHeight = 24.sp,
                            ),
                            cursorBrush = SolidColor(colors.accent),
                            keyboardOptions = KeyboardOptions.Default.copy(
                                imeAction = if (preferences?.sendWithEnter == true) ImeAction.Send else ImeAction.Default,
                            ),
                            keyboardActions = KeyboardActions(onSend = { send() }),
                            minLines = if (compactHeight || hasMessages) 1 else 2,
                            maxLines = when {
                                compactHeight -> 3
                                expandedDraft -> 12
                                else -> 6
                            },
                            decorationBox = { inner ->
                                Box(
                                    Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = if (compactHeight) 36.dp else 40.dp)
                                        .padding(start = 4.dp, top = 4.dp, bottom = 2.dp),
                                    contentAlignment = if (compactHeight || hasMessages) Alignment.CenterStart else Alignment.TopStart,
                                ) {
                                    if (draft.isEmpty()) {
                                        Text(
                                            when {
                                                sessionId.isBlank() -> copy("新建会话后开始对话…", "Start a conversation after creating a session…")
                                                peerOffline -> copy("源设备已离线，上线后可继续发送…", "Source device is offline; you can send when it reconnects…")
                                                state.planOn -> copy("计划模式 · 描述需要规划的任务…", "Plan mode · Describe the task to plan…")
                                                isCloud -> copy("给云端空间发送消息…", "Send a message to the cloud space…")
                                                else -> copy("发消息，/ 调用指令或 @ 引用…", "Message, / for commands, or @ to mention…")
                                            },
                                            fontSize = 15.sp,
                                            lineHeight = 22.sp,
                                            color = colors.labelCaption,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    inner()
                                }
                            },
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 38.dp)
                                .padding(end = 6.dp)
                                .onPreviewKeyEvent { event ->
                                    if (preferences?.sendWithEnter == true && event.key == Key.Enter) {
                                        if (event.type == KeyEventType.KeyDown) {
                                            if (event.isShiftPressed) {
                                                val start = fieldValue.selection.min
                                                val end = fieldValue.selection.max
                                                val text = fieldValue.text.replaceRange(start, end, "\n")
                                                lastLocalText = text
                                                fieldValue = TextFieldValue(text, TextRange(start + 1))
                                                onAction(NativeChatAction("draft", sessionId, text = text))
                                            } else {
                                                send()
                                            }
                                        }
                                        true
                                    } else {
                                        false
                                    }
                                }
                                .semantics { contentDescription = copy("消息", "Message") },
                        )
                        if (showExpandToggle) {
                            Box(
                                modifier = Modifier
                                    .widthIn(min = 48.dp)
                                    .heightIn(min = 40.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(role = Role.Button) { expandedDraft = !expandedDraft }
                                    .padding(horizontal = 6.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    if (expandedDraft) copy("收起", "Collapse") else copy("展开", "Expand"),
                                    color = colors.labelTertiary,
                                    fontSize = 11.5.sp,
                                    lineHeight = 16.sp,
                                )
                            }
                        }
                    }

                    @Composable
                    fun modelControl(modifier: Modifier) {
                        val displayModel = modelLabel + if (effortLabel.isBlank()) "" else " · $effortLabel"
                        val modelDesc = copy("选择模型：$displayModel", "Choose model: $displayModel")
                        Row(
                            modifier
                                .nativeMenuAnchor(modelAnchor)
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .clickable(enabled = available, role = Role.Button) {
                                    attachMenuOpen = false
                                    onModel()
                                }
                                .semantics(mergeDescendants = true) {
                                    contentDescription = modelDesc
                                }
                                .padding(horizontal = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.End),
                        ) {
                            if (effortLabel.isNotBlank()) {
                                Box(Modifier.size(6.dp).clip(CircleShape).background(colors.accent))
                            }
                            Text(
                                displayModel,
                                Modifier.weight(1f, fill = false),
                                color = colors.labelSecondary,
                                fontSize = 12.5.sp,
                                lineHeight = 18.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            NativeIcon(NativeGlyph.Down, tint = colors.labelTertiary, size = 12.dp)
                        }
                    }

                    val permShortLabel = when (state.permissionCurrent) {
                        "read-only" -> copy("仅可查看", "Read only")
                        "workspace-write" -> copy("工作区内", "Workspace")
                        "auto" -> copy("自动审查", "Auto review")
                        "danger-full-access" -> copy("完全权限", "Full access")
                        else -> permLabel
                    }
                    val permissionDesc = copy("切换权限：$permLabel", "Change permission: $permLabel")
                    val permDotColor = permissionSemanticColor(state.permissionCurrent, colors)
                    val attachModifier = Modifier.nativeMenuAnchor(attachmentAnchor)
                    val hasPendingInput = draft.isNotBlank() || state.attachments.isNotEmpty() || state.fileAttachments.isNotEmpty()

                    @Composable
                    fun plusButton() {
                        NativeIconButton(
                            glyph = NativeGlyph.Plus,
                            description = copy("添加文件或调用指令", "Add attachment or command"),
                            onClick = ::handleAttachClick,
                            enabled = available,
                            modifier = attachModifier,
                            hitWidth = 42.dp,
                            visualSize = 32.dp,
                            iconSize = 15.dp,
                            containerColor = colors.selectorFill,
                            tint = colors.labelPrimary,
                        )
                    }

                    @Composable
                    fun permissionControl(compact: Boolean, modifier: Modifier = Modifier) {
                        val permEnabled = available && state.permissionOptions.isNotEmpty()
                        Row(
                            modifier
                                .nativeMenuAnchor(permissionAnchor)
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .clickable(enabled = permEnabled, role = Role.Button) {
                                    attachMenuOpen = false
                                    onPermission()
                                }
                                .semantics(mergeDescendants = true) {
                                    contentDescription = permissionDesc
                                }
                                .padding(horizontal = if (compact) 6.dp else 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Box(Modifier.size(7.dp).clip(CircleShape).background(permDotColor))
                            if (!compact) {
                                AnimatedContent(
                                    targetState = permShortLabel,
                                    transitionSpec = {
                                        if (reducedMotion) {
                                            fadeIn(tween(0)) togetherWith fadeOut(tween(0))
                                        } else {
                                            (fadeIn(tween(140)) + slideInVertically(tween(140)) { it / 3 }) togetherWith
                                                (fadeOut(tween(90)) + slideOutVertically(tween(90)) { -it / 3 })
                                        }
                                    },
                                    label = "permFlip",
                                ) { label ->
                                    Text(
                                        label,
                                        color = colors.labelSecondary,
                                        fontSize = 12.5.sp,
                                        lineHeight = 18.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            NativeIcon(NativeGlyph.Down, tint = colors.labelTertiary, size = 11.dp)
                        }
                    }

                    @Composable
                    fun primaryActions() {
                        if (state.running) {
                            NativeIconButton(
                                glyph = NativeGlyph.Stop,
                                description = copy("停止生成", "Stop generation"),
                                onClick = { onAction(NativeChatAction("cancel", sessionId)) },
                                enabled = available,
                                primary = true,
                                hitWidth = 42.dp,
                                visualSize = 34.dp,
                                iconSize = 14.dp,
                            )
                        }
                        if (!state.running || hasPendingInput) {
                            NativeIconButton(
                                glyph = NativeGlyph.Send,
                                description = sendLabel,
                                onClick = ::send,
                                enabled = sendReady,
                                primary = true,
                                accent = true,
                                hitWidth = 42.dp,
                                visualSize = 34.dp,
                                iconSize = 15.dp,
                                containerColor = if (sendReady) colors.accent else colors.selectorFill,
                            )
                        }
                    }

                    if (compactHeight) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            plusButton()
                            permissionControl(compact = true)
                            modelControl(Modifier.weight(1f))
                            primaryActions()
                        }
                    } else if (narrow) {
                        Row(Modifier.fillMaxWidth().padding(end = 6.dp), horizontalArrangement = Arrangement.End) {
                            modelControl(Modifier.fillMaxWidth())
                        }
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            plusButton()
                            permissionControl(compact = false)
                            Spacer(Modifier.weight(1f))
                            primaryActions()
                        }
                    } else {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            plusButton()
                            permissionControl(compact = false)
                            modelControl(Modifier.weight(1f))
                            primaryActions()
                        }
                    }
                }
            }
        }
    }

    if (attachMenuOpen) {
        WisleBottomSheet(
            title = copy("添加附件与指令", "Attachments and commands"),
            onDismiss = { attachMenuOpen = false },
        ) {
            NativeGroupCard {
                if (onTakePhoto != null && onSelectGallery != null) {
                    NativeChoiceRow(copy("拍照并附带发送", "Take a photo"), glyph = NativeGlyph.Camera, iconBadge = true, onClick = { attachMenuOpen = false; onTakePhoto() })
                    NativeGroupDivider(startIndent = 52.dp)
                    NativeChoiceRow(copy("从相册选择图片", "Choose image from gallery"), glyph = NativeGlyph.Image, iconBadge = true, onClick = { attachMenuOpen = false; onSelectGallery() })
                } else {
                    NativeChoiceRow(copy("添加图片附件", "Add image attachment"), glyph = NativeGlyph.Image, iconBadge = true, onClick = { attachMenuOpen = false; onAttachment() })
                }
                if (onSelectFile != null) {
                    NativeGroupDivider(startIndent = 52.dp)
                    NativeChoiceRow(copy("选择文件（文档 / 代码 / PDF）", "Choose file (document / code / PDF)"), glyph = NativeGlyph.File, iconBadge = true, onClick = { attachMenuOpen = false; onSelectFile() })
                }
                NativeGroupDivider(startIndent = 52.dp)
                NativeChoiceRow(
                    label = if (state.planOn) copy("退出计划模式", "Exit plan mode") else copy("进入计划模式", "Enter plan mode"),
                    detail = copy("先梳理方案与步骤，确认后再修改", "Outline the approach and steps before making changes"),
                    selected = state.planOn,
                    glyph = NativeGlyph.Spark,
                    iconBadge = true,
                    enabled = available,
                    onClick = {
                        attachMenuOpen = false
                        onAction(NativeChatAction(if (state.planOn) "planOff" else "plan", sessionId))
                    },
                )
            }
            val visibleCommands = state.slashCommands.filterNot { it.name == "plan" }
            if (visibleCommands.isNotEmpty()) {
                NativeSectionHeader(copy("常用指令", "Common commands"))
                NativeGroupCard {
                    visibleCommands.forEachIndexed { idx, command ->
                        if (idx > 0) NativeGroupDivider(startIndent = 52.dp)
                        NativeChoiceRow(
                            label = "/${command.name}",
                            detail = command.description,
                            glyph = NativeGlyph.Terminal,
                            iconBadge = true,
                            enabled = available,
                            onClick = {
                                attachMenuOpen = false
                                when (command.name) {
                                    "model" -> onModel()
                                    "permission" -> onPermission()
                                    else -> {
                                        val next = "/${command.name} "
                                        lastLocalText = next
                                        fieldValue = TextFieldValue(next, TextRange(next.length))
                                        onAction(NativeChatAction("draft", sessionId, text = next))
                                    }
                                }
                            },
                        )
                    }
                }
            }
        }
    }
    if (lightboxIndex >= 0 && lightboxIndex < state.attachments.size) {
        NativeImageLightbox(state.attachments, lightboxIndex, { lightboxIndex = -1 })
    }
}

private class ComposerPopupPosition : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset = IntOffset(
        ((windowSize.width - popupContentSize.width) / 2).coerceAtLeast(0),
        (anchorBounds.top - popupContentSize.height).coerceAtLeast(0),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NativeApprovalCard(
    state: NativeChatState,
    onAction: (NativeChatAction) -> Unit,
    compactHeight: Boolean,
    maxHeight: Dp,
) {
    val approval = state.approval ?: return
    val language = LocalMobilePreferences.current?.language
    val copy: (String, String) -> String = { zh, en -> nativeChatText(zh, en, language) }
    val colors = dsh()
    val rpcReady = approval.rpcId.isNotBlank()
    val enabled = !state.busy && !state.offline && !state.loading && state.readOnly.isBlank() && rpcReady
    Surface(
        shape = RoundedCornerShape(24.dp),
        color = colors.composerSurface,
        border = BorderStroke(1.dp, colors.warn.copy(alpha = 0.65f)),
        shadowElevation = 6.dp,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = maxHeight)
            .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = if (compactHeight) 4.dp else 8.dp)
            .topSpecularRim(colors.topRim, 24.dp),
    ) {
        Column(
            Modifier.padding(horizontal = 14.dp, vertical = if (compactHeight) 8.dp else 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.fillMaxWidth().height(3.dp).clip(RoundedCornerShape(2.dp)).background(colors.warn))
            Column(
                Modifier.weight(1f, fill = false).heightIn(max = if (compactHeight) 96.dp else 208.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    approval.title.ifBlank { copy("需要审批", "Approval required") },
                    fontWeight = FontWeight.SemiBold,
                    color = colors.labelPrimary,
                    fontSize = 14.5.sp,
                    lineHeight = 22.sp,
                )
                if (approval.command.isNotBlank()) {
                    SelectionContainer {
                        Text(
                            approval.command,
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.bgModule)
                                .border(0.75.dp, colors.borderHair, RoundedCornerShape(10.dp))
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            color = colors.labelPrimary,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            lineHeight = 18.sp,
                        )
                    }
                }
                if (approval.error.isNotBlank()) {
                    Text(approval.error, color = colors.error, fontSize = 13.sp, lineHeight = 20.sp)
                }
                if (!rpcReady) {
                    Text(
                        copy("正在等待桌面端同步审批状态；如果持续未就绪，请刷新会话。", "Waiting for approval status from the desktop; refresh the session if it stays unavailable."),
                        color = colors.labelSecondary,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                    )
                }
            }
            @Composable
            fun approvalAction(action: NativeApprovalAction, primary: Boolean) {
                val click = {
                    onAction(NativeChatAction("approve", state.sessionId, approvalId = approval.id, actionId = action.id))
                }
                if (primary) {
                    Button(
                        onClick = click,
                        enabled = enabled,
                        shape = RoundedCornerShape(16.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.buttonPrimaryFill,
                            contentColor = colors.labelPrimaryForeground,
                        ),
                        modifier = Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp),
                    ) { Text(action.label, fontSize = 14.sp, lineHeight = 20.sp) }
                } else {
                    OutlinedButton(
                        onClick = click,
                        enabled = enabled,
                        shape = RoundedCornerShape(16.dp),
                        border = BorderStroke(1.dp, colors.borderL2),
                        modifier = Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp),
                    ) { Text(action.label, fontSize = 14.sp, lineHeight = 20.sp, color = colors.labelPrimary) }
                }
            }
            if (!rpcReady) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedButton(
                        onClick = { onAction(NativeChatAction("refresh", state.sessionId)) },
                        shape = RoundedCornerShape(16.dp),
                        border = BorderStroke(1.dp, colors.borderL2),
                        modifier = Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp),
                    ) { Text(copy("刷新会话", "Refresh session"), fontSize = 14.sp, color = colors.labelPrimary) }
                }
            } else if (compactHeight) {
                LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(approval.actions.size, key = { approval.actions[it].id }) { index ->
                        val action = approval.actions[index]
                        approvalAction(action, primary = action.id == "allowed-once")
                    }
                }
            } else {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    approval.actions.forEach { action ->
                        approvalAction(action, primary = action.id == "allowed-once")
                    }
                }
            }
        }
    }
}
