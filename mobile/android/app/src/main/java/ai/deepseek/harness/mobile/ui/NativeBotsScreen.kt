package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.ActiveTargetKind
import ai.deepseek.harness.mobile.DshViewModel
import ai.deepseek.harness.mobile.remote.CloudSharedDevice
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun NativeBotsScreen(
    vm: DshViewModel,
    onBack: () -> Unit,
) {
    val colors = dsh()
    val copy = CloudScreenText.current()
    val state = vm.botsState
    val isCloud = vm.activeTargetKind == ActiveTargetKind.CLOUD
    val devices = vm.accountDevices
    val keyboard = LocalSoftwareKeyboardController.current
    val replyDrafts = remember(vm.uiOwnerEpoch) { mutableStateMapOf<String, String>() }
    val reviewDrafts = remember(vm.uiOwnerEpoch) { mutableStateMapOf<String, String>() }
    val groupDrafts = remember(vm.uiOwnerEpoch) { mutableStateMapOf<String, String>() }

    LaunchedEffect(vm.uiOwnerEpoch) {
        if (!state.hasLoaded && !state.loading) {
            vm.refreshBotsOverview()
        }
    }

    fun goBack() {
        keyboard?.hide()
        if (!vm.stepBackBotsPanel()) onBack()
    }

    BackHandler(onBack = ::goBack)

    val activeGroup = remember(state.groups, state.selectedGroupId) {
        state.groups.find { it.id == state.selectedGroupId }
    }
    val activeItem = remember(state.items, state.selectedItemUid) {
        state.items.find { it.uid == state.selectedItemUid }
    }
    val inSubView = activeGroup != null || activeItem != null
    val headerTitle = when {
        activeItem != null -> activeItem.title
        activeGroup != null -> activeGroup.name
        else -> copy.text("大肥鱼", "Bots")
    }

    Surface(Modifier.fillMaxSize(), color = colors.bgBase) {
        Column(
            Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing.union(WindowInsets.ime)),
        ) {
            // Top bar
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .padding(end = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                NativeIconButton(
                    glyph = NativeGlyph.Back,
                    description = if (inSubView) copy.text("返回上一级", "Back") else copy.text("返回聊天", "Back to chat"),
                    onClick = ::goBack,
                    tint = colors.labelSecondary,
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        text = headerTitle,
                        color = colors.labelPrimary,
                        fontSize = 16.sp,
                        lineHeight = 22.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (activeGroup != null) {
                        val badge = activeGroup.cloudSourceBadge(isCloud, devices)
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            if (badge.isNotBlank()) CloudSourceBadge(text = badge, maxWidth = 136.dp)
                            Text(
                                text = copy.text("${activeGroup.memberCount} 位成员", "${activeGroup.memberCount} members"),
                                color = colors.labelTertiary,
                                fontSize = 11.5.sp,
                                lineHeight = 15.sp,
                            )
                        }
                    } else if (activeItem != null) {
                        val badge = activeItem.cloudSourceBadge(isCloud, devices)
                        if (badge.isNotBlank()) CloudSourceBadge(text = badge, maxWidth = 136.dp)
                    }
                }
                if (state.loading || state.busy || state.groupMessagesLoading) {
                    CircularProgressIndicator(
                        modifier = Modifier.padding(end = 10.dp).size(18.dp),
                        color = colors.labelSecondary,
                        strokeWidth = 2.dp,
                    )
                } else {
                    NativeIconButton(
                        glyph = NativeGlyph.Refresh,
                        description = copy.text("刷新大肥鱼", "Refresh bots"),
                        onClick = { vm.refreshBotsOverview() },
                        enabled = !vm.chat.offline,
                        tint = colors.labelSecondary,
                    )
                }
            }
            Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHair))

            // 4-tab bar when at top level
            if (!inSubView) {
                val needsLabel = if (state.needsYouItems.isNotEmpty()) copy.text("待处理（${state.needsYouItems.size}）", "Needs you (${state.needsYouItems.size})") else copy.text("待处理", "Needs you")
                val accessLabel = if (state.pendingAccess.isNotEmpty()) copy.text("审批（${state.pendingAccess.size}）", "Access (${state.pendingAccess.size})") else copy.text("审批", "Access")
                Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                    WisleSegmentedControl(
                        options = listOf(
                            "overview" to copy.text("概览", "Overview"),
                            "needs_you" to needsLabel,
                            "access" to accessLabel,
                            "groups" to copy.text("群聊", "Groups"),
                        ),
                        selectedKey = state.tab,
                        onSelect = vm::selectBotTab,
                    )
                }
            }

            // Inline error / notice feedback
            if (state.error.isNotBlank()) {
                Text(
                    text = state.error,
                    color = colors.error,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.error.copy(alpha = 0.08f))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
            } else if (state.notice.isNotBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.bgLayer1)
                        .border(0.5.dp, colors.borderL2, RoundedCornerShape(10.dp))
                        .padding(start = 12.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = state.notice,
                        color = colors.labelSecondary,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        modifier = Modifier.heightIn(min = 36.dp),
                        onClick = vm::clearBotsFeedback,
                    ) {
                        Text(copy.text("收起", "Dismiss"), fontSize = 12.sp)
                    }
                }
            }

            // Main content area
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    state.unavailable -> BotsUnavailableState(
                        isCloud = isCloud,
                        onRetry = { vm.refreshBotsOverview() },
                    )
                    state.loading && !state.hasLoaded -> BotsLoadingState()
                    activeItem != null -> BotsItemDetailView(
                        item = activeItem,
                        decisions = state.itemDecisions,
                        bots = state.bots,
                    )
                    activeGroup != null -> BotsGroupRoomView(
                        group = activeGroup,
                        state = state,
                        draft = groupDrafts["${activeGroup.id}:${state.selectedThreadId}"].orEmpty(),
                        onDraftChange = { groupDrafts["${activeGroup.id}:${state.selectedThreadId}"] = it },
                        onSwitchThread = { tid -> vm.openBotGroup(activeGroup.id, tid) },
                        onSend = { text, tid ->
                            vm.sendBotGroupMessage(activeGroup.id, text, tid)
                            groupDrafts.remove("${activeGroup.id}:$tid")
                        },
                        onApprovePlan = { msg -> vm.approveBotGroupPlan(activeGroup.id, msg) },
                    )
                    state.tab == "overview" -> BotsOverviewTab(
                        state = state,
                        isCloud = isCloud,
                        devices = devices,
                        onSelectTab = vm::selectBotTab,
                        onOpenBotChat = vm::openBotDirectChat,
                    )
                    state.tab == "needs_you" -> BotsNeedsYouTab(
                        state = state,
                        isCloud = isCloud,
                        devices = devices,
                        replyDrafts = replyDrafts,
                        reviewDrafts = reviewDrafts,
                        onReply = { item, text ->
                            vm.replyBotItem(item, text)
                            replyDrafts.remove(item.uid)
                        },
                        onReview = { item, action, reason ->
                            vm.reviewBotItem(item, action, reason)
                            if (action == "accept" || reason.isNotBlank()) {
                                item.activeReview?.reviewUid?.let { reviewDrafts.remove(it) }
                            }
                        },
                        onSnooze = { uid -> vm.snoozeBotItem(uid) },
                        onOpenDetail = vm::openBotItemDetail,
                    )
                    state.tab == "access" -> BotsAccessTab(
                        state = state,
                        isCloud = isCloud,
                        devices = devices,
                        onDecide = vm::decideBotAccess,
                    )
                    else -> BotsGroupsTab(
                        state = state,
                        isCloud = isCloud,
                        devices = devices,
                        onOpenGroup = { gid, tid -> vm.openBotGroup(gid, tid) },
                    )
                }
            }
        }
    }
}

@Composable
private fun BotsLoadingState() {
        val colors = dsh()
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size(24.dp),
            color = colors.accent,
            strokeWidth = 2.dp,
        )
        Spacer(Modifier.height(10.dp))
        Text(CloudScreenText.current().text("正在读取队友和事项…", "Loading bots and items…"), color = colors.labelSecondary, fontSize = 13.sp)
    }
}

@Composable
private fun BotsUnavailableState(
    isCloud: Boolean,
    onRetry: () -> Unit,
) {
    val colors = dsh()
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        NativeIcon(NativeGlyph.Spark, tint = colors.labelTertiary, size = 24.dp)
        Spacer(Modifier.height(10.dp))
        Text(
            text = CloudScreenText.current().text("当前暂未启用大肥鱼服务", "Bots are not enabled"),
            color = colors.labelPrimary,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = if (isCloud) {
                CloudScreenText.current().text("请确认云端空间或共享电脑已启用大肥鱼后刷新。", "Enable bots in the cloud space or shared computer, then refresh.")
            } else {
                CloudScreenText.current().text("请在桌面端启用大肥鱼后刷新重试。", "Enable bots on the desktop app, then refresh.")
            },
            color = colors.labelSecondary,
            fontSize = 13.sp,
            lineHeight = 19.sp,
        )
        Spacer(Modifier.height(14.dp))
        OutlinedButton(
            onClick = onRetry,
            shape = RoundedCornerShape(10.dp),
            border = BorderStroke(0.75.dp, colors.borderL2),
            modifier = Modifier.heightIn(min = 44.dp),
        ) {
            Text(CloudScreenText.current().text("重新加载", "Reload"), color = colors.labelPrimary, fontSize = 13.sp)
        }
    }
}

@Composable
private fun BotsOverviewTab(
    state: NativeBotsUiState,
    isCloud: Boolean,
    devices: List<CloudSharedDevice>,
    onSelectTab: (String) -> Unit,
    onOpenBotChat: (NativeBotSummary) -> Unit,
) {
    val colors = dsh()
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "digest") {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                NativeSectionHeader(CloudScreenText.current().text("今日概览", "Today"))
                NativeGroupCard {
                    val t = CloudScreenText.current()
                    val accessSummary = if (state.accessUnavailable) t.text("审批读取失败，请刷新。", "Could not load access requests. Refresh.") else t.text("${state.pendingAccess.size} 条审批", "${state.pendingAccess.size} requests")
                    NativeChoiceRow(
                        label = t.text("待你处理", "Needs you"),
                        detail = if (state.itemsUnavailable) accessSummary else t.text("${state.pendingQuestionsCount} 条待确认 · ${state.pendingReviewsCount} 条待验收 · $accessSummary", "${state.pendingQuestionsCount} to answer · ${state.pendingReviewsCount} to review · $accessSummary"),
                        showChevron = true,
                        onClick = { onSelectTab(if (state.needsYouItems.isNotEmpty()) "needs_you" else "access") },
                    )
                    NativeGroupDivider()
                    NativeChoiceRow(
                        label = t.text("工作进展", "Work progress"),
                        detail = if (state.itemsUnavailable) t.text("云端任务暂不可用，请刷新。", "Cloud tasks are unavailable. Tap refresh to retry.")
                            else t.text("${state.activeItemCount} 进行中 · ${state.waitingItemCount} 等待中 · ${state.doneItemCount} 已完成", "${state.activeItemCount} active · ${state.waitingItemCount} waiting · ${state.doneItemCount} done"),
                        onClick = { onSelectTab("needs_you") },
                    )
                    NativeGroupDivider()
                    val groupSummary = if (state.groupsUnavailable) {
                        t.text("群聊读取失败，请刷新。", "Could not load groups. Refresh.")
                    } else {
                        t.text("${state.groups.size} 个群聊 · ${state.pendingPlanCount} 个计划待批", "${state.groups.size} groups · ${state.pendingPlanCount} plans to approve")
                    }
                    NativeChoiceRow(
                        label = t.text("群聊", "Groups"),
                        detail = groupSummary,
                        showChevron = true,
                        onClick = { onSelectTab("groups") },
                    )
                }
            }
        }
        item(key = "bots_header") {
            NativeSectionHeader(CloudScreenText.current().text("大肥鱼队友（${state.bots.size}）", "Bots (${state.bots.size})"))
        }
        if (state.bots.isEmpty()) {
            item(key = "bots_empty") {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgLayer1,
                    border = BorderStroke(0.5.dp, colors.borderHair),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = CloudScreenText.current().text("暂无大肥鱼队友，可在桌面端或云端空间创建。", "No bots yet. Create one on desktop or in a cloud space."),
                        color = colors.labelSecondary,
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        modifier = Modifier.padding(14.dp),
                    )
                }
            }
        } else {
            items(state.bots, key = { "bot:${it.id}" }) { bot ->
                val badge = bot.cloudSourceBadge(isCloud, devices)
                val statusColor = when (bot.status.lowercase()) {
                    "error", "failed" -> colors.error
                    "working", "busy", "running" -> colors.warn
                    else -> colors.success
                }
                val subtitle = buildList {
                    if (bot.role.isNotBlank()) add(bot.role)
                    if (bot.needsYouCount > 0) add(CloudScreenText.current().text("${bot.needsYouCount} 待处理", "${bot.needsYouCount} pending"))
                }.joinToString(" · ")
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgLayer2,
                    border = BorderStroke(0.5.dp, colors.borderL2),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(statusColor),
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = bot.name,
                                    color = colors.labelPrimary,
                                    fontSize = 14.sp,
                                    lineHeight = 19.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (badge.isNotBlank()) {
                                    CloudSourceBadge(text = badge, maxWidth = 132.dp)
                                }
                            }
                            if (subtitle.isNotBlank()) {
                                Text(
                                    text = subtitle,
                                    color = colors.labelSecondary,
                                    fontSize = 12.sp,
                                    lineHeight = 16.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.bgModule,
                            border = BorderStroke(0.5.dp, colors.borderL2),
                            modifier = Modifier
                                .heightIn(min = 36.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !state.busy, role = Role.Button) {
                                    onOpenBotChat(bot)
                                },
                        ) {
                            Box(
                                Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = CloudScreenText.current().text("对话", "Chat"),
                                    color = colors.labelPrimary,
                                    fontSize = 12.sp,
                                    lineHeight = 16.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BotsNeedsYouTab(
    state: NativeBotsUiState,
    isCloud: Boolean,
    devices: List<CloudSharedDevice>,
    replyDrafts: MutableMap<String, String>,
    reviewDrafts: MutableMap<String, String>,
    onReply: (NativeBotItem, String) -> Unit,
    onReview: (NativeBotItem, String, String) -> Unit,
    onSnooze: (String) -> Unit,
    onOpenDetail: (String) -> Unit,
) {
    val colors = dsh()
    val botNames = remember(state.bots) { state.bots.associate { it.id to it.name } }
    val needs = state.needsYouItems
    if (needs.isEmpty()) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            val copy = CloudScreenText.current()
            val message = if (state.itemsUnavailable) copy.text("云端任务暂不可用，请刷新。", "Cloud tasks are unavailable. Tap refresh to retry.")
                else copy.text("当前没有待确认事项。", "Nothing needs your attention.")
            Text(message, color = colors.labelSecondary, fontSize = 14.sp)
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(needs, key = { "item:${it.uid}" }) { item ->
            val badge = item.cloudSourceBadge(isCloud, devices)
            val copy = CloudScreenText.current()
            val ownerLabel = if (item.assigneeKind == "owner") copy.text("负责：我", "Assigned: me")
            else botNames[item.botId]?.let { copy.text("负责：$it", "Assigned: $it") }.orEmpty()
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.bgLayer2,
                border = BorderStroke(0.5.dp, colors.borderL2),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = item.title,
                            color = colors.labelPrimary,
                            fontSize = 14.5.sp,
                            lineHeight = 20.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (badge.isNotBlank()) CloudSourceBadge(text = badge, maxWidth = 128.dp)
                    }
                    val meta = listOf(
                        ownerLabel,
                        if (item.status == "review") copy.text("待验收", "Needs review") else item.summary.ifBlank { copy.text("等待你确认", "Waiting for your confirmation") },
                    ).filter { it.isNotBlank() }.joinToString(" · ")
                    if (meta.isNotBlank()) {
                        Text(meta, color = colors.labelSecondary, fontSize = 12.5.sp, lineHeight = 18.sp)
                    }

                    if (item.status == "review") {
                        val review = item.activeReview
                        if (review == null) {
                            Text(copy.text("暂未收到交付内容，请刷新或在桌面端查看。", "No delivery received yet. Refresh or check on desktop."), color = colors.labelTertiary, fontSize = 12.sp)
                        } else {
                            val isReport = review.kind == "report"
                            val publishing = review.phase == "publishing"
                            Surface(
                                shape = RoundedCornerShape(8.dp),
                                color = colors.bgLayer1,
                                border = BorderStroke(0.5.dp, colors.borderHair),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(
                                        text = if (isReport) copy.text("交付报告", "Delivery report") else copy.text("代码改动", "Code changes"),
                                        color = colors.labelPrimary,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    Text(
                                        text = review.summary.ifBlank { copy.text("未附交付说明", "No delivery notes attached") },
                                        color = colors.labelSecondary,
                                        fontSize = 12.sp,
                                        lineHeight = 17.sp,
                                    )
                                    if (!isReport) {
                                        val oidHint = review.candidateOid.take(8)
                                        Text(
                                            text = if (publishing) copy.text("正在合入", "Merging…") else copy.text("需在桌面端批准合并", "Approve merge on desktop") + if (oidHint.isNotBlank()) " · $oidHint" else "",
                                            color = colors.labelTertiary,
                                            fontSize = 11.5.sp,
                                        )
                                    }
                                }
                            }
                            if (!publishing) {
                                val reason = reviewDrafts[review.reviewUid].orEmpty()
                                NativeField(
                                    value = reason,
                                    onValueChange = { reviewDrafts[review.reviewUid] = it },
                                    label = copy.text("退回时请填写需要补充的内容", "When returning, describe what needs to be added"),
                                    enabled = !state.busy,
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    if (isReport) {
                                        BotPrimaryChipButton(copy.text("接受报告", "Accept report"), enabled = !state.busy) {
                                            onReview(item, "accept", "")
                                        }
                                    }
                                    BotSecondaryChipButton(copy.text("退回补充", "Request changes"), enabled = !state.busy) {
                                        onReview(item, "return", reason)
                                    }
                                    BotSecondaryChipButton(copy.text("决策记录", "Decision history"), enabled = !state.busy) {
                                        onOpenDetail(item.uid)
                                    }
                                }
                            }
                        }
                    } else {
                        if (item.questions.isNotEmpty()) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                item.questions.forEach { q ->
                                    Text(
                                        text = q.prompt,
                                        color = colors.labelPrimary,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    FlowRow(
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        q.options.forEach { opt ->
                                            val label = listOf(
                                                if (opt.recommended) copy.text("推荐：${opt.label}", "Recommended: ${opt.label}") else opt.label,
                                                opt.detail,
                                            ).filter { it.isNotBlank() }.joinToString(" · ")
                                            BotSecondaryChipButton(label, enabled = !state.busy) {
                                                val current = replyDrafts[item.uid].orEmpty().trim()
                                                replyDrafts[item.uid] = if (current.isEmpty()) opt.label else "$current\n${opt.label}"
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        val draft = replyDrafts[item.uid].orEmpty()
                        NativeField(
                            value = draft,
                            onValueChange = { replyDrafts[item.uid] = it },
                            label = copy.text("输入处理意见并回复…", "Enter your response…"),
                            enabled = !state.busy,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            BotPrimaryChipButton(copy.text("回复", "Reply"), enabled = !state.busy && draft.isNotBlank()) {
                                onReply(item, draft)
                            }
                            BotSecondaryChipButton(copy.text("延后 1 小时", "Snooze 1 hour"), enabled = !state.busy) {
                                onSnooze(item.uid)
                            }
                            BotSecondaryChipButton(copy.text("决策记录", "Decision history"), enabled = !state.busy) {
                                onOpenDetail(item.uid)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BotsItemDetailView(
    item: NativeBotItem,
    decisions: List<NativeBotDecisionRow>,
    bots: List<NativeBotSummary>,
) {
    val colors = dsh()
    val copy = CloudScreenText.current()
    val botNames = remember(bots) { bots.associate { it.id to it.name } }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (item.summary.isNotBlank()) {
            item(key = "summary") {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgLayer1,
                    border = BorderStroke(0.5.dp, colors.borderHair),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = item.summary,
                        color = colors.labelSecondary,
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            }
        }
        item(key = "trail_header") { NativeSectionHeader(copy.text("决策记录", "Decision history")) }
        if (decisions.isEmpty()) {
            item(key = "trail_empty") {
                Text(copy.text("暂无决策记录。", "No decisions recorded."), color = colors.labelTertiary, fontSize = 13.sp)
            }
        } else {
            items(decisions.size, key = { idx -> "dec:$idx" }) { idx ->
                val row = decisions[idx]
                val actorName = botNames[row.actor.removePrefix("bot:")]
                    ?: if (row.actor == "owner") copy.text("我", "Me") else row.actor
                val title = listOf(row.phase, row.decision).filter { it.isNotBlank() }.joinToString(" · ").ifBlank { copy.text("决策", "Decision") }
                val detail = listOf(
                    listOf(actorName, row.notes).filter { it.isNotBlank() }.joinToString(" · "),
                    row.evidence,
                ).filter { it.isNotBlank() }.joinToString("\n")
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = colors.bgLayer2,
                    border = BorderStroke(0.5.dp, colors.borderHair),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(title, color = colors.labelPrimary, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
                        if (detail.isNotBlank()) {
                            Text(detail, color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BotsAccessTab(
    state: NativeBotsUiState,
    isCloud: Boolean,
    devices: List<CloudSharedDevice>,
    onDecide: (String, String) -> Unit,
) {
    val colors = dsh()
    val copy = CloudScreenText.current()
    if (state.accessUnavailable) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text(copy.text("访问审批读取失败，请刷新。", "Could not load access requests. Refresh."), color = colors.error, fontSize = 13.5.sp)
        }
        return
    }
    val pending = state.pendingAccess
    if (pending.isEmpty()) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text(copy.text("暂无待处理审批。", "No pending access requests."), color = colors.labelSecondary, fontSize = 14.sp)
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(pending, key = { "access:${it.id}" }) { req ->
            val badge = req.cloudSourceBadge(isCloud, devices)
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.bgLayer2,
                border = BorderStroke(0.5.dp, colors.borderL2),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "${req.sender} · ${req.channel}",
                            color = colors.labelPrimary,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (badge.isNotBlank()) CloudSourceBadge(text = badge, maxWidth = 128.dp)
                    }
                    Text(
                        text = req.note.ifBlank { copy.text("请求加入大肥鱼会话", "Requested to join a bot conversation") },
                        color = colors.labelSecondary,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        BotPrimaryChipButton(copy.text("批准", "Approve"), enabled = !state.busy) {
                            onDecide(req.id, "granted")
                        }
                        BotSecondaryChipButton(copy.text("拒绝", "Decline"), danger = true, enabled = !state.busy) {
                            onDecide(req.id, "declined")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BotsGroupsTab(
    state: NativeBotsUiState,
    isCloud: Boolean,
    devices: List<CloudSharedDevice>,
    onOpenGroup: (String, String) -> Unit,
) {
    val colors = dsh()
    val copy = CloudScreenText.current()
    if (state.groupsUnavailable) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text(copy.text("群聊读取失败，请刷新。", "Could not load groups. Refresh."), color = colors.error, fontSize = 13.5.sp)
        }
        return
    }
    if (state.groups.isEmpty()) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text(copy.text("还没有大肥鱼群聊。", "No bot groups yet."), color = colors.labelSecondary, fontSize = 14.sp)
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        items(state.groups, key = { "group:${it.id}" }) { group ->
            val badge = group.cloudSourceBadge(isCloud, devices)
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.bgLayer2,
                border = BorderStroke(0.5.dp, colors.borderL2),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(enabled = !state.busy, role = Role.Button) {
                        onOpenGroup(group.id, "")
                    },
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = group.name,
                            color = colors.labelPrimary,
                            fontSize = 14.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (badge.isNotBlank()) CloudSourceBadge(text = badge, maxWidth = 128.dp)
                        NativeIcon(NativeGlyph.ChevronRight, tint = colors.labelCaption, size = 14.dp)
                    }
                    val meta = buildList {
                        val copy = CloudScreenText.current()
                        add(copy.text("${group.memberCount} 位成员", "${group.memberCount} members"))
                        if (group.pendingPlans.isNotEmpty()) add(copy.text("${group.pendingPlans.size} 个计划待批", "${group.pendingPlans.size} plans to approve"))
                        else if (group.awaitingApproval) add(copy.text("计划待批", "Plan to approve"))
                    }.joinToString(" · ")
                    Text(meta, color = colors.labelSecondary, fontSize = 12.sp)
                    group.pendingPlans.forEach { plan ->
                        val thread = group.threads.find { it.id == plan.threadId }
                        val threadLabel = thread?.displayTitle() ?: CloudScreenText.current().text("群话题", "Group topic")
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.bgLayer1,
                            border = BorderStroke(0.5.dp, colors.borderHair),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !state.busy, role = Role.Button) {
                                    onOpenGroup(group.id, plan.threadId)
                                },
                        ) {
                            Row(
                                Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(Modifier.size(6.dp).clip(CircleShape).background(colors.warn))
                                Text(
                                    text = CloudScreenText.current().text("$threadLabel · 第 ${plan.planRevision} 版计划待批", "$threadLabel · Plan revision ${plan.planRevision} to approve"),
                                    color = colors.labelPrimary,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(CloudScreenText.current().text("查看", "View"), color = colors.accent, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BotsGroupRoomView(
    group: NativeBotGroup,
    state: NativeBotsUiState,
    draft: String,
    onDraftChange: (String) -> Unit,
    onSwitchThread: (String) -> Unit,
    onSend: (String, String) -> Unit,
    onApprovePlan: (NativeBotGroupMessage) -> Unit,
) {
    val colors = dsh()
    val copy = CloudScreenText.current()
    val threads = group.threads.ifEmpty { listOf(NativeBotGroupThread(id = "", title = "")) }
    val activeThreadId = state.selectedThreadId
    val pendingPlanMessages = remember(state.groupMessages, activeThreadId) {
        state.groupMessages.filter { msg ->
            msg.planGate != null && msg.threadId == activeThreadId && msg.planGate.status == "awaiting_approval"
        }
    }

    Column(Modifier.fillMaxSize()) {
        if (threads.size > 1) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                threads.forEach { thread ->
                    val selected = thread.id == activeThreadId
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = if (selected) colors.navActive else colors.bgLayer1,
                        border = BorderStroke(0.5.dp, if (selected) colors.borderL3 else colors.borderHair),
                        modifier = Modifier
                            .heightIn(min = 34.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = !state.busy, role = Role.Button) {
                                onSwitchThread(thread.id)
                            },
                    ) {
                        Box(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), contentAlignment = Alignment.Center) {
                            Text(
                                text = thread.displayTitle(),
                                color = if (selected) colors.labelPrimary else colors.labelSecondary,
                                fontSize = 12.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
            Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHair))
        }

        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(pendingPlanMessages, key = { "plan:${it.id}" }) { msg ->
                val gate = msg.planGate ?: return@items
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgLayer1,
                    border = BorderStroke(0.75.dp, colors.borderL2),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = copy.text("协调计划 · 待批准", "Coordination plan · Pending approval"),
                            color = colors.labelPrimary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        val desc = listOf(
                            msg.text,
                            gate.error.ifBlank { gate.summary },
                            if (gate.steps.isEmpty()) gate.planText else "",
                        ).filter { it.isNotBlank() }.joinToString(" · ")
                        if (desc.isNotBlank()) {
                            Text(desc, color = colors.labelSecondary, fontSize = 12.5.sp, lineHeight = 18.sp)
                        }
                        gate.steps.forEach { step ->
                            val stepMeta = listOf(step.botName, step.error).filter { it.isNotBlank() }.joinToString(" · ")
                            Text(
                                text = if (stepMeta.isNotBlank()) "• ${step.title}（$stepMeta）" else "• ${step.title}",
                                color = colors.labelSecondary,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                            )
                        }
                        if (msg.id.isNotBlank() && gate.planRevision > 0) {
                            BotPrimaryChipButton(
                                label = copy.text("批准计划 · 第 ${gate.planRevision} 版", "Approve plan · Revision ${gate.planRevision}"),
                                enabled = !state.busy && !state.groupMessagesLoading,
                            ) {
                                onApprovePlan(msg)
                            }
                        }
                    }
                }
            }

            if (state.groupMessages.isEmpty() && !state.groupMessagesLoading) {
                item(key = "empty_msgs") {
                    Text(copy.text("暂无群聊消息。", "No group messages."), color = colors.labelTertiary, fontSize = 13.sp)
                }
            } else {
                items(state.groupMessages, key = { "gmsg:${it.id}:${it.sequence}" }) { msg ->
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (msg.authorKind == "owner") colors.bubble else colors.bgLayer2,
                        border = BorderStroke(0.5.dp, colors.borderHair),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = msg.authorLabel,
                                    color = colors.labelPrimary,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (msg.durationMs > 0L) {
                                    Text(
                                        text = "${((msg.durationMs + 500L) / 1000L).coerceAtLeast(1L)}s",
                                        color = colors.labelCaption,
                                        fontSize = 11.sp,
                                    )
                                }
                            }
                            if (msg.text.isNotBlank()) {
                                Text(
                                    text = msg.text,
                                    color = colors.labelPrimary,
                                    fontSize = 13.5.sp,
                                    lineHeight = 19.sp,
                                )
                            }
                        }
                    }
                }
            }
        }

        Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHair))
        Row(
            Modifier
                .fillMaxWidth()
                .background(colors.bgBase)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.weight(1f)) {
                NativeField(
                    value = draft,
                    onValueChange = onDraftChange,
                    label = copy.text("发消息到群聊…", "Message the group…"),
                    enabled = !state.busy,
                )
            }
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = if (!state.busy && draft.isNotBlank()) colors.buttonPrimaryFill else colors.selectorFill,
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .widthIn(min = 64.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(enabled = !state.busy && draft.isNotBlank(), role = Role.Button) {
                        onSend(draft, activeThreadId)
                    },
            ) {
                Box(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), contentAlignment = Alignment.Center) {
                    Text(
                        text = copy.text("发送", "Send"),
                        color = if (!state.busy && draft.isNotBlank()) colors.labelPrimaryForeground else colors.labelCaption,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
    }
}

@Composable
private fun BotPrimaryChipButton(
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = dsh()
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (enabled) colors.buttonPrimaryFill else colors.selectorFill,
        modifier = Modifier
            .heightIn(min = 38.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
    ) {
        Box(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), contentAlignment = Alignment.Center) {
            Text(
                text = label,
                color = if (enabled) colors.labelPrimaryForeground else colors.labelCaption,
                fontSize = 12.5.sp,
                lineHeight = 16.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun BotSecondaryChipButton(
    label: String,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = dsh()
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = colors.bgLayer1,
        border = BorderStroke(0.5.dp, colors.borderL2),
        modifier = Modifier
            .heightIn(min = 38.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
    ) {
        Box(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), contentAlignment = Alignment.Center) {
            Text(
                text = label,
                color = when {
                    !enabled -> colors.labelCaption
                    danger -> colors.error
                    else -> colors.labelPrimary
                },
                fontSize = 12.5.sp,
                lineHeight = 16.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
