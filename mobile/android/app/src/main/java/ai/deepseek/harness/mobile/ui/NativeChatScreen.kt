package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.CloudSharedDevice
import ai.deepseek.harness.mobile.remote.formatCloudSourceBadgeText
import ai.deepseek.harness.mobile.ui.theme.dsh
import android.view.View
import android.view.ViewTreeObserver
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.InputModeManager
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.invisibleToUser
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.roundToIntRect
import androidx.compose.ui.unit.sp
import kotlin.coroutines.resume
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject

@Composable
internal fun rememberPendingInbox(state: NativeChatState): NativePendingInbox =
    remember(state.pendingApprovals, state.pendingQuestions, state.approval, state.question) {
        state.pendingInbox()
    }

private data class PendingFocusRestore(
    val anchor: NativeMenuAnchor,
    val keyboardMode: Boolean,
)

@OptIn(ExperimentalComposeUiApi::class)
private suspend fun restoreMenuTriggerFocus(
    hostView: View,
    inputMode: InputModeManager,
    pending: PendingFocusRestore,
) {
    withFrameNanos { }
    if (!hostView.hasWindowFocus()) {
        var listener: ViewTreeObserver.OnWindowFocusChangeListener? = null
        try {
            withTimeoutOrNull(500L) {
                suspendCancellableCoroutine<Unit> { cont ->
                    val observer = ViewTreeObserver.OnWindowFocusChangeListener { hasFocus ->
                        if (hasFocus && cont.isActive) cont.resume(Unit)
                    }
                    listener = observer
                    if (hostView.viewTreeObserver.isAlive) {
                        hostView.viewTreeObserver.addOnWindowFocusChangeListener(observer)
                    }
                    if (hostView.hasWindowFocus() && cont.isActive) cont.resume(Unit)
                }
            }
        } finally {
            listener?.let { obs ->
                if (hostView.viewTreeObserver.isAlive) {
                    hostView.viewTreeObserver.removeOnWindowFocusChangeListener(obs)
                }
            }
        }
    }
    withFrameNanos { }
    if (pending.keyboardMode && (hostView.isInTouchMode || inputMode.inputMode != InputMode.Keyboard)) {
        inputMode.requestInputMode(InputMode.Keyboard)
        withFrameNanos { }
    }
    pending.anchor.restoreFocus()
}

/** Compose owns conversation state; bottom sheet selectors keep conversation mounted underneath. */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
internal fun NativeChatScreen(
    state: NativeChatState,
    workspaces: List<NativeWorkspace>,
    onAction: (NativeChatAction) -> Unit,
    onPanel: (String) -> Unit,
    onWorkspaceMenu: (NativeWorkspace) -> Unit,
    onSessionMenu: (NativeSession) -> Unit,
    onAttachment: () -> Unit = {},
    onRemoveAttachment: (Int) -> Unit,
    onLeave: () -> Unit,
    showConnectionNotice: Boolean = true,
    applySystemBarInsets: Boolean = false,
    subagentCount: Int = 0,
    onTakePhoto: (() -> Unit)? = null,
    onSelectGallery: (() -> Unit)? = null,
    onOpenGit: () -> Unit = { onPanel("git") },
    onReadTurn: suspend (NativeTurn) -> List<NativeRow> = { emptyList() },
    timelineObscured: Boolean = false,
    onTimelineVisible: (String, Boolean) -> Unit = { _, _ -> },
    onOpenSubagents: (String) -> Unit = { onPanel("subagents") },
    onReturnParent: () -> Unit = {},
    onNewInWorkspace: (String) -> Unit = { onPanel("new") },
    onOpenModelSettings: () -> Unit = {},
    isCloud: Boolean = false,
    allSessions: List<NativeSession> = state.sessions,
    onArchiveSessions: (List<String>) -> Unit = {},
    onUnarchiveSession: (NativeSession) -> Unit = {},
    mentionFiles: List<String> = emptyList(),
    onRequestMentionFiles: (String) -> Unit = {},
    onSelectFile: (() -> Unit)? = null,
    onRemoveFileAttachment: (Int) -> Unit = {},
    onAnswerQuestion: (List<JsonObject>, Boolean) -> Unit = { _, _ -> },
    onStartEditMessage: (Long, String) -> Unit = { _, _ -> },
    onCancelEditMessage: () -> Unit = {},
    mentionSessions: List<NativeMentionSession> = emptyList(),
    accountDevices: List<CloudSharedDevice> = emptyList(),
    botsPendingCount: Int = 0,
    onOpenBots: (() -> Unit)? = null,
) {
    val colors = dsh()
    val language = LocalMobilePreferences.current?.language
    val copy: (String, String) -> String = { zh, en -> nativeChatText(zh, en, language) }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    var picker by remember { mutableStateOf("") }
    var modelQuery by rememberSaveable { mutableStateOf("") }
    var drillModel by remember(picker) { mutableStateOf<NativeModelOption?>(null) }
    var riskConfirmOpen by remember { mutableStateOf(false) }
    var riskAck by remember { mutableStateOf(false) }
    var slashOpen by remember { mutableStateOf(false) }
    var slashCloseSignal by remember { mutableIntStateOf(0) }
    val modelAnchor = remember { NativeMenuAnchor() }
    val permissionAnchor = remember { NativeMenuAnchor() }
    var menuViewport by remember { mutableStateOf(IntRect.Zero) }
    var focusAfterPicker by remember { mutableStateOf<PendingFocusRestore?>(null) }
    val sessionId = state.sessionId
    val keyboard = LocalSoftwareKeyboardController.current
    val hostView = LocalView.current
    val inputMode = LocalInputModeManager.current
    val density = LocalDensity.current
    val imeInsets = WindowInsets.ime
    val imeVisible by remember(imeInsets, density) { derivedStateOf { imeInsets.getBottom(density) > 0 } }
    val reducedMotion = reduceMotion()
    var detailsOpen by remember(sessionId) { mutableStateOf(false) }
    var jumpLatest by remember(sessionId, state.openAtLatest) { mutableStateOf(state.openAtLatest) }
    var jumpTo by remember(sessionId) { mutableStateOf<NativeTurn?>(null) }
    val unobscured = !timelineObscured && drawer.isClosed && !detailsOpen && picker.isBlank()
    LaunchedEffect(sessionId, state.openAtLatest) {
        if (state.openAtLatest) {
            detailsOpen = false
            jumpTo = null
            picker = ""
            riskConfirmOpen = false
            drawer.snapTo(DrawerValue.Closed)
        }
    }
    fun openDetails() {
        if (unobscured && sessionId.isNotBlank()) {
            keyboard?.hide()
            detailsOpen = true
        }
    }

    fun closeDrawer(action: () -> Unit) {
        scope.launch {
            drawer.close()
            action()
        }
    }
    fun closePicker() {
        val keepKeyboard = inputMode.inputMode == InputMode.Keyboard || !hostView.isInTouchMode
        val target = if (picker == "model") modelAnchor else permissionAnchor
        keyboard?.hide()
        focusAfterPicker = PendingFocusRestore(target, keepKeyboard)
        drillModel = null
        picker = ""
    }
    fun openPicker(value: String) {
        if (picker == value) {
            closePicker()
            return
        }
        keyboard?.hide()
        focusAfterPicker = null
        modelQuery = ""
        drillModel = null
        picker = value
        if (value == "model" && !state.offline && sessionId.isNotBlank()) {
            onAction(NativeChatAction("refreshModels", sessionId))
        }
    }
    LaunchedEffect(picker, focusAfterPicker) {
        if (picker.isBlank()) {
            val pending = focusAfterPicker ?: return@LaunchedEffect
            restoreMenuTriggerFocus(hostView, inputMode, pending)
            focusAfterPicker = null
        }
    }

    BackHandler {
        when {
            riskConfirmOpen -> { riskConfirmOpen = false; riskAck = false }
            imeVisible -> keyboard?.hide()
            drillModel != null -> drillModel = null
            picker.isNotBlank() -> closePicker()
            drawer.isOpen -> scope.launch { drawer.close() }
            slashOpen -> slashCloseSignal++
            state.editingMessageSeq != null -> onCancelEditMessage()
            else -> onLeave()
        }
    }
    LaunchedEffect(sessionId, state.approval?.id, state.question?.requestId, state.readOnly) {
        picker = ""
        drillModel = null
        riskConfirmOpen = false
        riskAck = false
    }

    BoxWithConstraints(
        Modifier
            .fillMaxSize()
            .onGloballyPositioned { menuViewport = it.boundsInWindow().roundToIntRect() }
            .background(colors.bgBase),
    ) {
        val imeBottomDp = if (applySystemBarInsets) with(density) { imeInsets.getBottom(density).toDp() } else 0.dp
        val navBottomDp = if (applySystemBarInsets) with(density) { WindowInsets.navigationBars.getBottom(density).toDp() } else 0.dp
        val statusTopDp = if (applySystemBarInsets) with(density) { WindowInsets.statusBars.getTop(density).toDp() } else 0.dp
        val effectiveBottomInsetDp = maxOf(imeBottomDp, navBottomDp)
        val availableHeight = (maxHeight - statusTopDp - effectiveBottomInsetDp).coerceAtLeast(0.dp)
        val narrow = maxWidth < 350.dp
        // Only treat truly tight landscape/split panes (< 340dp) as compactHeight so portrait IME keeps full comfort.
        val compactHeight = availableHeight < 340.dp
        val editLineHeight = with(density) { 24.sp.toDp() }
        val tightIme = imeVisible && availableHeight < 160.dp + editLineHeight
        val drawerHiddenToA11y = drawer.currentValue == DrawerValue.Closed && !drawer.isAnimationRunning

        val drawerOpenProgress by animateFloatAsState(
            targetValue = if (drawer.targetValue == DrawerValue.Open) 1f else 0f,
            animationSpec = tween(if (reducedMotion) 0 else 240),
            label = "drawerCanvasScale",
        )

        ModalNavigationDrawer(
            drawerState = drawer,
            gesturesEnabled = true,
            scrimColor = colors.mask,
            drawerContent = {
                ModalDrawerSheet(
                    modifier = Modifier
                        .width(minOf(322.dp, maxWidth * 0.86f, (maxWidth - 48.dp).coerceAtLeast(256.dp)))
                        .fillMaxHeight()
                        .then(if (drawerHiddenToA11y) Modifier.semantics { invisibleToUser() } else Modifier),
                    drawerShape = RectangleShape,
                    drawerContainerColor = colors.sidebarFill,
                    drawerContentColor = colors.labelPrimary,
                    drawerTonalElevation = 0.dp,
                    windowInsets = WindowInsets(0, 0, 0, 0),
                ) {
                    Box(Modifier.fillMaxSize().then(if (applySystemBarInsets) Modifier.windowInsetsPadding(WindowInsets.safeDrawing) else Modifier)) {
                        NativeDrawer(
                            state = state,
                            workspaces = workspaces,
                            onClose = { scope.launch { drawer.close() } },
                            onNew = { closeDrawer { onPanel("new") } },
                            onNewInWorkspace = { wsId -> closeDrawer { onNewInWorkspace(wsId) } },
                            onSearch = { closeDrawer { onPanel("sessions") } },
                            onWork = { closeDrawer { onPanel("work") } },
                            onOpenSubagents = { parent -> closeDrawer { onOpenSubagents(parent) } },
                            onSettings = { closeDrawer { onPanel("settings") } },
                            onOpen = { row -> closeDrawer { onAction(NativeChatAction("open", row.id)) } },
                            onSessionMenu = { row -> closeDrawer { onSessionMenu(row) } },
                            onWorkspaceMenu = { ws -> closeDrawer { onWorkspaceMenu(ws) } },
                            isCloud = isCloud,
                            allSessions = allSessions,
                            onArchiveSessions = onArchiveSessions,
                            onUnarchiveSession = onUnarchiveSession,
                            accountDevices = accountDevices,
                            botsPendingCount = botsPendingCount,
                            onOpenBots = if (onOpenBots != null) ({ closeDrawer { onOpenBots() } }) else null,
                        )
                    }
                }
            },
        ) {
            val depthScale = if (reducedMotion) 1f else (1f - 0.03f * drawerOpenProgress)
            val depthRadius = if (reducedMotion) 0.dp else (18.dp * drawerOpenProgress)
            Column(
                Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        scaleX = depthScale
                        scaleY = depthScale
                    }
                    .clip(RoundedCornerShape(depthRadius))
                    .background(colors.bgBase),
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .then(if (applySystemBarInsets) Modifier.statusBarsPadding() else Modifier)
                        .heightIn(min = if (tightIme) 46.dp else 54.dp)
                        .padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    NativeIconButton(
                        glyph = NativeGlyph.Menu,
                        description = copy("展开侧栏", "Open sidebar"),
                        onClick = { keyboard?.hide(); scope.launch { drawer.open() } },
                        tint = colors.labelPrimary,
                        iconSize = 18.dp,
                    )
                    Column(
                        Modifier
                            .weight(1f)
                            .heightIn(min = 44.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .clickable(role = Role.Button) { keyboard?.hide(); onPanel("work") }
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            state.title,
                            color = colors.labelPrimary,
                            fontSize = 15.sp,
                            lineHeight = 20.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val currentSessionRow = remember(state.sessionId, allSessions, state.sessions) {
                            (allSessions + state.sessions).find { it.id == state.sessionId }
                        }
                        val sessionSourceBadge = remember(
                            isCloud,
                            state.sessionId,
                            currentSessionRow,
                            accountDevices,
                        ) {
                            if (!isCloud || state.sessionId.isBlank()) ""
                            else formatCloudSourceBadgeText(
                                isCloud = true,
                                entityId = state.sessionId,
                                shareSource = currentSessionRow?.shareSource.orEmpty(),
                                originMachineId = currentSessionRow?.originMachineId.orEmpty(),
                                originHostName = currentSessionRow?.originHostName.orEmpty(),
                                devices = accountDevices,
                            )
                        }
                        val presetLabelVisible = sessionPresetLabelVisible(state)
                        if (!tightIme && (presetLabelVisible || state.hostName.isNotBlank() || state.gitBranchSummary.isNotBlank() || sessionSourceBadge.isNotBlank())) {
                            val topStatusColor = when {
                                state.offline -> colors.error
                                state.offlinePeerBanner != null || state.loading -> colors.warn
                                else -> colors.success
                            }
                            val subtitleText = buildString {
                                if (state.hostName.isNotBlank()) append(state.hostName)
                                if (state.gitBranchSummary.isNotBlank()) {
                                    if (isNotEmpty()) append(" · ")
                                    append(state.gitBranchSummary)
                                    if (state.gitChangeCount > 0) append(" +${state.gitChangeCount}")
                                }
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                            ) {
                                if (presetLabelVisible) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        NativeIcon(NativeGlyph.Spark, tint = colors.labelTertiary, size = 11.dp)
                                        Text(
                                            currentPresetText(
                                                state.agentPresetRoster,
                                                state.agentPresetUnavailable,
                                                state.agentPreset,
                                                agentPresetUseEnglish(language),
                                            ).name,
                                            color = colors.labelTertiary,
                                            fontSize = 11.sp,
                                            lineHeight = 14.sp,
                                            maxLines = 1,
                                            softWrap = false,
                                        )
                                        if (subtitleText.isNotBlank() || sessionSourceBadge.isNotBlank()) {
                                            Text("·", color = colors.labelTertiary, fontSize = 11.sp, lineHeight = 14.sp, maxLines = 1)
                                        }
                                    }
                                } else {
                                    Box(Modifier.size(5.dp).background(topStatusColor, CircleShape))
                                }
                                if (sessionSourceBadge.isNotBlank()) {
                                    CloudSourceBadge(text = sessionSourceBadge, maxWidth = 128.dp)
                                }
                                if (subtitleText.isNotBlank()) {
                                    Text(
                                        subtitleText,
                                        modifier = if (presetLabelVisible) Modifier.weight(1f, fill = false) else Modifier,
                                        color = colors.labelTertiary,
                                        fontSize = 11.sp,
                                        lineHeight = 14.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                    if (!state.isSubagentView && subagentCount > 0 && !tightIme && !narrow) {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.cardFill,
                            border = BorderStroke(0.5.dp, colors.borderL2),
                            modifier = Modifier
                                .heightIn(min = 34.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .clickable(enabled = !state.offline, role = Role.Button) {
                                    keyboard?.hide()
                                    onOpenSubagents(state.sessionId)
                                },
                        ) {
                            Row(
                                Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                NativeIcon(NativeGlyph.Subagent, tint = colors.labelSecondary, size = 12.dp)
                                Text(
                                    "$subagentCount",
                                    color = colors.labelPrimary,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                    }
                    val inbox = rememberPendingInbox(state)
                    if (inbox.count > 0) {
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = colors.warn.copy(alpha = 0.14f),
                            border = BorderStroke(0.75.dp, colors.warn.copy(alpha = 0.32f)),
                            modifier = Modifier
                                .padding(end = 4.dp)
                                .heightIn(min = 32.dp)
                                .semantics { contentDescription = copy("${inbox.title}，${inbox.count} 项", "${inbox.title}, ${inbox.count} items") }
                                .clip(RoundedCornerShape(999.dp))
                                .clickable(role = Role.Button) {
                                    keyboard?.hide()
                                    onPanel("approvals")
                                },
                        ) {
                            Row(
                                Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                NativeIcon(NativeGlyph.Shield, tint = colors.warn, size = 14.dp)
                                Text(
                                    "${inbox.count}",
                                    color = colors.warn,
                                    fontSize = 12.sp,
                                    lineHeight = 16.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                    if (!state.cloudViewer) NativeIconButton(
                        glyph = NativeGlyph.NewChat,
                        description = copy("新会话", "New session"),
                        onClick = { keyboard?.hide(); onPanel("new") },
                        enabled = !state.offline,
                        iconSize = 18.dp,
                        tint = colors.labelPrimary,
                    )
                    if (sessionId.isNotBlank()) NativeIconButton(
                        NativeGlyph.Details, copy("会话详情", "Session details"), ::openDetails, iconSize = 18.dp,
                    )
                }

                if (state.rows.isNotEmpty() && !tightIme) {
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHair))
                }

                if (state.isSubagentView && state.parentSessionId.isNotBlank()) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .background(colors.bgLayer1)
                            .clickable(enabled = !state.offline && !state.busy, role = Role.Button, onClick = onReturnParent)
                            .padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        NativeIcon(NativeGlyph.Back, tint = colors.accent)
                        Text(
                            copy("返回上级会话", "Return to parent session"),
                            color = colors.accent,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }

                BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                    val contentAvailableHeight = (maxHeight - effectiveBottomInsetDp).coerceAtLeast(120.dp)
                    val controlsHeight = if (compactHeight) contentAvailableHeight * 0.72f else contentAvailableHeight * 0.60f
                    Column(Modifier.fillMaxSize()) {
                        Box(Modifier.weight(1f).fillMaxWidth().clipToBounds().sessionSwipe(opening = true, onSwipe = ::openDetails)) {
                            NativeTimeline(
                                state = state,
                                workspaces = workspaces,
                                onAction = onAction,
                                compactHeight = compactHeight || imeVisible,
                                isCloud = isCloud,
                                onOpenNewSession = if (state.cloudViewer) null else ({
                                    keyboard?.hide()
                                    onPanel("new")
                                }),
                                onOpenAgentPreset = if (state.cloudViewer) null else ({
                                    keyboard?.hide()
                                    openPicker("agentPreset")
                                }),
                                onOpenDiff = { onPanel("diff") },
                                onStartEditMessage = onStartEditMessage,
                                jumpTo = jumpTo,
                                jumpLatest = jumpLatest,
                                onJumped = { jumpTo = null; jumpLatest = false },
                                unobscured = unobscured,
                                onTimelineVisible = onTimelineVisible,
                            )
                            if (showConnectionNotice && picker.isBlank()) {
                                NativeConnectionNotice(state, onAction, Modifier.align(Alignment.TopCenter))
                            }
                        }
                        state.offlinePeerBanner?.let { offlineBanner ->
                            NativeOfflinePeerBannerCard(banner = offlineBanner)
                        }
                        Box(Modifier.fillMaxWidth().then(if (applySystemBarInsets) Modifier.navigationBarsPadding().imePadding() else Modifier)) {
                            when {
                                !state.cloudViewer && state.approval != null -> NativeApprovalCard(state, onAction, compactHeight, controlsHeight)
                                !state.cloudViewer && state.question != null -> NativeQuestionCard(
                                    state = state,
                                    onAnswerQuestion = onAnswerQuestion,
                                    onRefresh = { onAction(NativeChatAction("refresh", sessionId)) },
                                    compactHeight = compactHeight,
                                    maxHeight = contentAvailableHeight * 0.72f,
                                )
                                state.readOnly.isNotBlank() -> Text(
                                    state.readOnly,
                                    Modifier
                                        .fillMaxWidth()
                                        .heightIn(max = controlsHeight)
                                        .verticalScroll(rememberScrollState())
                                        .padding(16.dp),
                                    color = colors.labelSecondary,
                                    fontSize = 13.sp,
                                    lineHeight = 20.sp,
                                )
                                else -> NativeComposer(
                                    state = state,
                                    onAction = onAction,
                                    onAttachment = onAttachment,
                                    onTakePhoto = onTakePhoto,
                                    onSelectGallery = onSelectGallery,
                                    onRemoveAttachment = onRemoveAttachment,
                                    onModel = { openPicker("model") },
                                    onPermission = { openPicker("permission") },
                                    narrow = narrow,
                                    compactHeight = compactHeight,
                                    maxHeight = controlsHeight,
                                    tightHeight = tightIme,
                                    modelAnchor = modelAnchor,
                                    permissionAnchor = permissionAnchor,
                                    menuViewport = menuViewport,
                                    onCloseExternalPicker = { if (picker.isNotBlank()) closePicker() },
                                    isCloud = isCloud,
                                    slashCloseSignal = slashCloseSignal,
                                    onSlashOpenChanged = { slashOpen = it },
                                    mentionFiles = mentionFiles,
                                    onRequestMentionFiles = onRequestMentionFiles,
                                    onSelectFile = onSelectFile,
                                    onRemoveFileAttachment = onRemoveFileAttachment,
                                    onCancelEditMessage = onCancelEditMessage,
                                    mentionSessions = mentionSessions,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (detailsOpen) {
        NativeSessionPanel(
            state = state,
            isCloud = isCloud,
            subagentCount = subagentCount,
            onClose = { detailsOpen = false },
            onReadTurn = onReadTurn,
            onLatest = {
                jumpLatest = true
                detailsOpen = false
            },
            onJump = { turn ->
                jumpTo = turn
                detailsOpen = false
            },
            onOpen = { target ->
                detailsOpen = false
                when (target) {
                    "model", "permission", "agentPreset" -> openPicker(target)
                    "subagents" -> onOpenSubagents(sessionId)
                    "git" -> onOpenGit()
                    else -> onPanel(target)
                }
            },
        )
    }

    if (picker == "model") {
        val menuInteractive = !state.busy && !state.offline
        val targetModel = drillModel
        WisleBottomSheet(
            title = if (targetModel != null) targetModel.label else copy("选择模型", "Choose model"),
            subtitle = if (targetModel != null) (targetModel.providerLabel.ifBlank { targetModel.provider }) else copy("点选支持推理等级的模型可调节推理档位", "Select a model with reasoning levels to adjust its reasoning effort"),
            onDismiss = ::closePicker,
            onBack = if (targetModel != null) { { drillModel = null } } else null,
        ) {
            if (targetModel != null) {
                NativeModelEffortStepTwo(
                    model = targetModel,
                    currentProvider = state.modelCurrentProvider,
                    currentModelId = state.modelCurrentId,
                    currentEffortId = state.modelCurrentEffort,
                    menuInteractive = menuInteractive,
                    onApply = { provider, modelId, effortId ->
                        onAction(
                            NativeChatAction(
                                type = "model",
                                sessionId = sessionId,
                                provider = provider,
                                model = modelId,
                                reasoningEffort = effortId,
                            ),
                        )
                        closePicker()
                    },
                )
            } else {
                NativeModelPickerContent(
                    state = state,
                    modelQuery = modelQuery,
                    onModelQueryChange = { modelQuery = it },
                    menuInteractive = menuInteractive,
                    onSelectModel = { provider, modelId, effortId ->
                        onAction(
                            NativeChatAction(
                                type = "model",
                                sessionId = sessionId,
                                provider = provider,
                                model = modelId,
                                reasoningEffort = effortId,
                            ),
                        )
                        closePicker()
                    },
                    onDrillEffort = { selectedModel -> drillModel = selectedModel },
                    onRefreshModels = { onAction(NativeChatAction("refreshModels", sessionId)) },
                    onOpenModelSettings = {
                        closePicker()
                        onOpenModelSettings()
                    },
                )
            }
        }
    } else if (picker == "permission") {
        val menuInteractive = !state.busy && !state.offline
        WisleBottomSheet(
            title = copy("执行权限与审批范围", "Execution permissions and approval scope"),
            onDismiss = ::closePicker,
        ) {
            NativePermissionPickerContent(
                state = state,
                menuInteractive = menuInteractive,
                onSelectPermission = { permId ->
                    if (permId == "danger-full-access" && state.permissionCurrent != "danger-full-access") {
                        riskAck = false
                        riskConfirmOpen = true
                    } else {
                        onAction(NativeChatAction("permission", sessionId, id = permId))
                        closePicker()
                    }
                },
            )
        }
        } else if (picker == "agentPreset") {
        val menuInteractive = sessionPresetSelectable(state, visiblePresetModes(state.agentPresetRoster, state.agentPresetChatEnabled, state.agentPresetChatSwitchSupported).size) || state.agentPresetSelectable
        val useEnglish = agentPresetUseEnglish(language)
        val presetRows = visiblePresetModes(state.agentPresetRoster, state.agentPresetChatEnabled, state.agentPresetChatSwitchSupported)
        val currentPresetId = state.agentPreset.ifBlank { defaultVisiblePresetId(presetRows) }
        WisleBottomSheet(
            title = agentPresetCopy("nav", useEnglish),
            subtitle = if (state.sessionBlankMeta != false) agentPresetCopy("seatHint", useEnglish) else agentPresetCopy("composerSeatHint", useEnglish),
            onDismiss = ::closePicker,
        ) {
            if (presetRows.isNotEmpty()) {
                NativeGroupCard {
                    presetRows.forEachIndexed { idx, preset ->
                        if (idx > 0) NativeGroupDivider(startIndent = 44.dp)
                        val text = presetDisplayText(preset, useEnglish)
                        NativeChoiceRow(
                            label = text.name,
                            detail = text.description,
                            glyph = NativeGlyph.Spark,
                            selected = preset.id == currentPresetId,
                            enabled = menuInteractive && !state.busy && !state.offline,
                            onClick = {
                                onAction(NativeChatAction("agentPreset", sessionId, id = preset.id))
                                closePicker()
                            },
                        )
                    }
                }
            }
        }
    }

    if (riskConfirmOpen) {
        NativeDialog(
            title = copy("启用完全权限？", "Enable full access?"),
            onDismiss = { riskConfirmOpen = false; riskAck = false },
            feedbackHint = copy("完全权限将跳过终端命令与工作区外写入审批，仅推荐在受控环境中使用。", "Full access skips approvals for terminal commands and writes outside the workspace. Use only in a controlled environment."),
            actions = {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(
                        modifier = Modifier.heightIn(min = 48.dp),
                        onClick = { riskConfirmOpen = false; riskAck = false },
                    ) { Text(copy("取消", "Cancel")) }
                    TextButton(
                        enabled = riskAck && !state.busy && !state.offline,
                        modifier = Modifier.heightIn(min = 48.dp),
                        onClick = {
                            riskConfirmOpen = false
                            riskAck = false
                            onAction(NativeChatAction("permission", sessionId, id = "danger-full-access"))
                            closePicker()
                        },
                    ) {
                        Text(
                            copy("启用", "Enable"),
                            color = if (riskAck) colors.error else colors.labelCaption,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            },
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(role = Role.Checkbox) { riskAck = !riskAck }
                    .padding(horizontal = 4.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                WisleCheckbox(checked = riskAck, onCheckedChange = { riskAck = it }, minTouchTarget = 32.dp)
                Text(
                    copy("我了解完全权限会直接执行文件改动与终端命令，无需逐次审批。", "I understand that full access executes file changes and terminal commands without per-action approval."),
                    color = colors.labelPrimary,
                    fontSize = 13.5.sp,
                    lineHeight = 20.sp,
                )
            }
        }
    }
}
