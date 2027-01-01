package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.ui.theme.dsh
import android.os.Build
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import kotlin.math.abs
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.ensureActive

/** Children, including horizontally scrollable code and tables, get first refusal. */
@Composable
internal fun Modifier.sessionSwipe(opening: Boolean, onSwipe: () -> Unit): Modifier {
    val action by rememberUpdatedState(onSwipe)
    return pointerInput(opening) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            if (opening && down.position.x < size.width - 56.dp.toPx()) return@awaitEachGesture
            while (true) {
                val change = awaitPointerEvent().changes.singleOrNull() ?: break
                if (change.isConsumed || !change.pressed || change.id != down.id) break
                val delta = change.position - down.position
                val distance = if (opening) -delta.x else delta.x
                if (abs(delta.y) > maxOf(viewConfiguration.touchSlop, distance * 0.65f)) break
                if (distance > viewConfiguration.touchSlop) change.consume()
                if (distance >= 48.dp.toPx()) {
                    action()
                    break
                }
            }
        }
    }
}

@Composable
internal fun NativeSessionPanel(
    state: NativeChatState,
    isCloud: Boolean,
    subagentCount: Int,
    onClose: () -> Unit,
    onOpen: (String) -> Unit,
    onReadTurn: suspend (NativeTurn) -> List<NativeRow>,
    onJump: (NativeTurn) -> Unit,
    onLatest: () -> Unit,
) {
    val colors = dsh()
    val language = LocalMobilePreferences.current?.language
    val copy: (String, String) -> String = { zh, en -> nativeChatText(zh, en, language) }
    var outline by remember { mutableStateOf(false) }
    var historical by remember { mutableStateOf<NativeTurn?>(null) }
    val turns = remember(state.overview, state.rows) { nativeTurnList(state.overview, state.rows) }
    fun back() {
        when {
            historical != null -> historical = null
            outline -> outline = false
            else -> onClose()
        }
    }
    val heading = when {
        historical != null -> copy("历史轮次", "History")
        outline -> copy("会话轨迹", "Session timeline")
        else -> copy("会话详情", "Session details")
    }
    val reduced = reduceMotion()
    Dialog(onDismissRequest = ::back, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        LaunchedEffect(window) {
            if (window != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.attributes = window.attributes.apply { fitInsetsTypes = 0 }
            }
        }
        val reveal = remember { Animatable(if (reduced) 1f else 0f) }
        LaunchedEffect(Unit) { reveal.animateTo(1f, tween(if (reduced) 0 else 220)) }
        BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.CenterEnd) {
            Box(Modifier.fillMaxSize().clickable(
                interactionSource = null, indication = null, onClickLabel = copy("关闭会话详情", "Close session details"), onClick = onClose,
            ))
            Surface(
                color = colors.sidebarFill,
                shadowElevation = 8.dp,
                modifier = Modifier
                    .width(minOf(380.dp, maxWidth * 0.9f))
                    .fillMaxHeight()
                    .graphicsLayer { translationX = size.width * (1f - reveal.value) }
                    .sessionSwipe(opening = false, onSwipe = ::back)
                    .semantics { paneTitle = heading },
            ) {
                Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).clipToBounds()) {
                    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (outline) NativeIconButton(NativeGlyph.Back, copy("返回", "Back"), ::back)
                        else Spacer(Modifier.width(20.dp))
                        Text(heading, Modifier.weight(1f), color = colors.labelPrimary, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                        NativeIconButton(NativeGlyph.Close, copy("关闭", "Close"), onClose)
                    }
                    val target = historical
                    when {
                        target != null -> {
                            val scope = "${LocalWhaleUiHostBinding.current.scopeKey}/history/${target.seq}"
                            CompositionLocalProvider(LocalWhaleUiHostBinding provides WhaleUiHostBinding(scopeKey = scope)) {
                                HistoricalTurn(target, onReadTurn, onLatest)
                            }
                        }
                        outline -> LazyColumn(contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp)) {
                            item { NativeChoiceRow(copy("回到最新", "Go to latest"), onLatest, glyph = NativeGlyph.Latest) }
                            items(turns.asReversed(), key = { it.seq }) { turn ->
                                val loaded = state.overview.firstLoadedSeq?.let { it <= turn.seq } != false &&
                                    turn.anchor(state.rows) != null
                                NativeChoiceRow(
                                    turn.title,
                                    detail = turn.response,
                                    enabled = loaded || !state.offline,
                                    onClick = { if (loaded) onJump(turn) else historical = turn },
                                    showChevron = true,
                                )
                                NativeGroupDivider()
                            }
                        }
                        else -> SessionSummary(state, isCloud, subagentCount, turns.size, { outline = true }, onOpen)
                    }
                }
            }
        }
    }
}

@Composable
private fun SessionSummary(
    state: NativeChatState,
    isCloud: Boolean,
    subagentCount: Int,
    turnCount: Int,
    onOutline: () -> Unit,
    onOpen: (String) -> Unit,
) {
    val colors = dsh()
    val language = LocalMobilePreferences.current?.language
    val copy: (String, String) -> String = { zh, en -> nativeChatText(zh, en, language) }
    val session = state.sessions.find { it.id == state.sessionId }
    val ready = !state.offline && !state.loading && !state.busy
    val hasDirectory = !session?.cwd.isNullOrBlank()
    val editable = ready && state.readOnly.isBlank() && state.approval == null && state.question == null
    val tasks = state.overview.todos
    val status = when {
        state.offline -> copy("已离线", "Offline")
        state.loading -> copy("正在同步", "Syncing")
        state.approval != null -> copy("等待审批", "Awaiting approval")
        state.question != null -> copy("等待回答", "Awaiting answer")
        state.running -> copy("运行中", "Running")
        state.rows.lastOrNull()?.role == "error" -> copy("执行失败", "Failed")
        state.rows.lastOrNull()?.metaKind == "stopped" -> copy("已停止", "Stopped")
        else -> copy("空闲", "Idle")
    }
    LazyColumn(
        contentPadding = PaddingValues(start = 14.dp, end = 14.dp, bottom = 22.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Column(Modifier.padding(horizontal = 5.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Text(state.title, color = colors.labelPrimary, fontSize = 15.sp, lineHeight = 21.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
                Text(listOf(status, state.hostName, session?.workspace.orEmpty(), state.transportLabel)
                    .filter { it.isNotBlank() }.joinToString(" · "), color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
            }
        }
        if (tasks.isNotEmpty()) item {
            val done = tasks.count { it.status == "completed" }
            Column(Modifier.padding(horizontal = 5.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(copy("任务进度  $done / ${tasks.size}", "Task progress  $done / ${tasks.size}"), fontSize = 13.sp, color = colors.labelSecondary)
                Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)).background(colors.borderL2)) {
                    Box(Modifier.fillMaxHeight().fillMaxWidth(done.toFloat() / tasks.size).background(colors.accent))
                }
                tasks.forEach { task ->
                    val marker = when (task.status) { "completed" -> "✓"; "in_progress" -> "◉"; else -> "○" }
                    Row {
                        Text(marker, Modifier.width(22.dp), color = if (task.status == "in_progress") colors.accent else colors.labelTertiary, fontSize = 13.sp)
                        Text(task.text, color = if (task.status == "completed") colors.labelSecondary else colors.labelPrimary, fontSize = 13.sp, lineHeight = 19.sp)
                    }
                }
            }
        }
        item {
            NativeGroupCard {
                NativeChoiceRow(copy("会话轨迹", "Session timeline"), onOutline, glyph = NativeGlyph.Chat, trailingText = copy("$turnCount 轮", "$turnCount turns"),
                    enabled = turnCount > 0, showChevron = true)
                val inbox = state.pendingInbox()
                if (inbox.count > 0) NativeChoiceRow(inbox.title, { onOpen("approvals") }, glyph = NativeGlyph.Shield,
                    trailingText = "${inbox.count}", showChevron = true)
                if (!state.isSubagentView) NativeChoiceRow(copy("子智能体", "Subagents"), { onOpen("subagents") }, glyph = NativeGlyph.Subagent,
                    trailingText = subagentCount.takeIf { it > 0 }?.toString().orEmpty(), enabled = ready, showChevron = true)
                val used = state.overview.contextPercent?.let { copy("上下文占用约 $it%", "Context used about $it%") }
                val tokens = state.usage?.let { "${it.input + it.output} tokens" }
                if (used != null || tokens != null) NativeChoiceRow(
                    used ?: copy("会话用量", "Session usage"), { onOpen("usage") }, glyph = NativeGlyph.Chart, detail = tokens.orEmpty(), showChevron = true,
                )
            }
        }
        if (hasDirectory) item {
            NativeGroupCard {
                NativeChoiceRow(copy("文件改动", "File changes"), { onOpen("diff") }, glyph = NativeGlyph.Diff,
                    trailingText = state.gitChangeCount.takeIf { it > 0 }?.let { copy("$it 个文件", "$it files") }.orEmpty(), enabled = ready, showChevron = true)
                if (!state.cloudViewer) NativeChoiceRow("Git", { onOpen("git") }, glyph = NativeGlyph.GitBranch,
                    detail = state.gitBranchSummary, enabled = ready, showChevron = true)
                NativeChoiceRow(copy("文件", "Files"), { onOpen("files") }, glyph = NativeGlyph.File, enabled = ready, showChevron = true)
                if (!isCloud) NativeChoiceRow(copy("终端", "Terminal"), { onOpen("terminal") }, glyph = NativeGlyph.Terminal, enabled = ready, showChevron = true)
            }
        }
        if (!state.isSubagentView) item {
            val presetVisibleRows = visiblePresetModes(state.agentPresetRoster, state.agentPresetChatEnabled, state.agentPresetChatSwitchSupported)
            val presetCurrentId = state.agentPreset.ifBlank { defaultVisiblePresetId(presetVisibleRows) }
            val showModeRow = !state.agentPresetOwned && (sessionPresetLabelVisible(state) || state.agentPresetSelectable)
            val modeInteractive = sessionPresetSelectable(state, presetVisibleRows.size) &&
                !isCurrentPresetOnlyChoice(presetVisibleRows, presetCurrentId)
            val modeName = currentPresetText(
                state.agentPresetRoster,
                state.agentPresetUnavailable,
                presetCurrentId,
                agentPresetUseEnglish(LocalMobilePreferences.current?.language),
            ).name
            NativeGroupCard {
                if (showModeRow) {
                    if (modeInteractive) {
                        NativeChoiceRow(copy("会话模式", "Session mode"), { onOpen("agentPreset") }, glyph = NativeGlyph.Spark,
                            trailingText = modeName, enabled = true, showChevron = true)
                    } else {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .padding(horizontal = 4.dp, vertical = 1.dp)
                                .padding(horizontal = 10.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
                                NativeIcon(NativeGlyph.Spark, tint = colors.labelSecondary, size = 16.dp)
                            }
                            Text(copy("会话模式", "Session mode"), Modifier.weight(1f), color = colors.labelPrimary, fontSize = 14.sp, lineHeight = 20.sp)
                            Text(modeName, color = colors.labelTertiary, fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, softWrap = false)
                        }
                    }
                }
                NativeChoiceRow(copy("模型", "Model"), { onOpen("model") }, glyph = NativeGlyph.Cpu, detail = state.model, enabled = editable, showChevron = editable)
                NativeChoiceRow(copy("权限", "Permissions"), { onOpen("permission") }, glyph = NativeGlyph.Shield, detail = state.permission, enabled = editable, showChevron = editable)
            }
        }
        item { NativeChoiceRow(copy("会话与工作区", "Session and workspace"), { onOpen("work") }, glyph = NativeGlyph.More, showChevron = true) }
    }
}

@Composable
private fun ColumnScope.HistoricalTurn(
    target: NativeTurn,
    read: suspend (NativeTurn) -> List<NativeRow>,
    onLatest: () -> Unit,
) {
    var items by remember(target) { mutableStateOf<List<DisplayItem>?>(null) }
    var error by remember(target) { mutableStateOf("") }
    var retry by remember(target) { mutableIntStateOf(0) }
    val language = LocalMobilePreferences.current?.language
    val copy: (String, String) -> String = { zh, en -> nativeChatText(zh, en, language) }
    val reasoning = LocalMobilePreferences.current?.showReasoning != false
    LaunchedEffect(target, retry) {
        error = ""
        try {
            items = groupNativeDisplayItems(read(target).filter { reasoning || it.role != "reasoning" })
        } catch (failure: Exception) {
            ensureActive()
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            error = failure.message ?: copy("无法读取本轮记录，请重试。", "Could not load this turn. Please try again.")
        }
    }
    LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        if (error.isNotBlank()) item { NativeChoiceRow(copy("重试", "Retry"), { retry++ }, detail = error, glyph = NativeGlyph.Refresh) }
        else if (items == null) item { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = dsh().accent) }
        items(items.orEmpty(), key = { it.id }) { item ->
            when (item) {
                is DisplayItem.SingleRow -> NativeMessage(item.row)
                is DisplayItem.TurnProcess -> NativeTurnProcessCard(item)
            }
        }
    }
    NativeChoiceRow(copy("回到最新", "Go to latest"), onLatest, glyph = NativeGlyph.Latest)
}
