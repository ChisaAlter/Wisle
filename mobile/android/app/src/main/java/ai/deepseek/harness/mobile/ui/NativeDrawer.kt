package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.CloudSharedDevice
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private const val COLLAPSED_GROUP_SESSION_LIMIT = 5

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun NativeDrawer(
    state: NativeChatState,
    workspaces: List<NativeWorkspace>,
    onClose: () -> Unit,
    onNew: () -> Unit,
    onNewInWorkspace: (String) -> Unit,
    onSearch: () -> Unit,
    onWork: () -> Unit,
    onOpenSubagents: (String) -> Unit,
    onSettings: () -> Unit,
    onOpen: (NativeSession) -> Unit,
    onSessionMenu: (NativeSession) -> Unit,
    onWorkspaceMenu: (NativeWorkspace) -> Unit,
    isCloud: Boolean = false,
    allSessions: List<NativeSession> = state.sessions,
    onArchiveSessions: (List<String>) -> Unit = {},
    onUnarchiveSession: (NativeSession) -> Unit = {},
    accountDevices: List<CloudSharedDevice> = emptyList(),
    botsPendingCount: Int = 0,
    onOpenBots: (() -> Unit)? = null,
) {
    val colors = dsh()
    val preferences = LocalMobilePreferences.current
    val drawerLanguage = preferences?.language
    fun copy(chinese: String, english: String) = drawerText(chinese, english, drawerLanguage)
    var statusFilter by rememberSaveable { mutableStateOf("all") }
    val viewMode = if (statusFilter == "all") preferences?.drawerViewMode ?: "grouped" else "flat"
    val sortBy = preferences?.drawerSortBy ?: "manual"
    val showArchived = statusFilter == "all" && preferences?.drawerShowArchived == true

    var collapsedWorkspaces by rememberSaveable { mutableStateOf(emptyList<String>()) }
    var pinnedSectionExpanded by rememberSaveable { mutableStateOf(true) }
    var expandedExtraGroups by rememberSaveable { mutableStateOf(emptyList<String>()) }
    var expandedAllSessionGroups by rememberSaveable { mutableStateOf(emptyList<String>()) }
    var inlineSearchOpen by rememberSaveable { mutableStateOf(false) }
    var inlineQuery by rememberSaveable { mutableStateOf("") }
    var sortSheetOpen by remember { mutableStateOf(false) }
    var multiSelect by rememberSaveable { mutableStateOf(false) }
    var selectedIds by rememberSaveable { mutableStateOf(emptyList<String>()) }
    var archiveSectionOpen by rememberSaveable { mutableStateOf(false) }

    val baseGroups = remember(workspaces, state.sessions, state.sessionId, sortBy) {
        val raw = nativeSessionGroups(workspaces, state.sessions, state.sessionId)
        if (sortBy == "recent") {
            raw.map { g ->
                g.copy(sessions = g.sessions.sortedWith(compareBy<NativeSession>({ !it.pinned }, { -it.updatedAtMs })))
            }
        } else {
            raw
        }
    }
    val subagentsByParent = remember(state.sessions) {
        state.sessions
            .filter { it.origin == "subagent" && it.parentSessionId.isNotBlank() }
            .groupBy { it.parentSessionId }
    }
    val trimmedQuery = inlineQuery.trim()
    val filteredGroups = remember(baseGroups, trimmedQuery) {
        if (trimmedQuery.isBlank()) baseGroups
        else baseGroups.mapNotNull { g ->
            val dirHit = g.title.contains(trimmedQuery, ignoreCase = true)
            val matched = if (dirHit) g.sessions else g.sessions.filter {
                it.title.contains(trimmedQuery, ignoreCase = true) ||
                    it.workspace.contains(trimmedQuery, ignoreCase = true) ||
                    it.cwd.contains(trimmedQuery, ignoreCase = true)
            }
            if (dirHit || matched.any { it.origin != "subagent" }) g.copy(sessions = matched) else null
        }
    }
    val inbox = rememberPendingInbox(state)
    val flatSessions = remember(state.sessions, state.sessionId, state.running, inbox, trimmedQuery, statusFilter) {
        state.sessions
            .filter { row ->
                !row.archived &&
                    row.origin != "subagent" &&
                    (!row.blank || row.id == state.sessionId) &&
                    when (statusFilter) {
                        "running" -> if (row.id == state.sessionId) state.running else row.running
                        "waiting" -> isSessionAwaitingAttention(state, row.id)
                        "unread" -> row.unread
                        else -> true
                    } &&
                    (trimmedQuery.isBlank() ||
                        row.title.contains(trimmedQuery, ignoreCase = true) ||
                        row.workspace.contains(trimmedQuery, ignoreCase = true))
            }
            .sortedWith(compareBy<NativeSession>({ !(it.blank && it.id == state.sessionId) }, { !it.pinned }, { -it.updatedAtMs }))
    }
    val archivedRows = remember(allSessions, trimmedQuery) {
        allSessions.filter { row ->
            row.archived &&
                row.origin != "subagent" &&
                (trimmedQuery.isBlank() ||
                    row.title.contains(trimmedQuery, ignoreCase = true) ||
                    row.workspace.contains(trimmedQuery, ignoreCase = true))
        }
    }
    val pinnedRows = remember(filteredGroups) {
        filteredGroups.flatMap { group ->
            group.sessions.filter { it.pinned && it.origin != "subagent" }
                .map { session -> session to group.title }
        }
    }
    val selectableIds = remember(filteredGroups, flatSessions, viewMode) {
        if (viewMode == "flat") flatSessions.map { it.id }
        else filteredGroups.flatMap { g -> g.sessions.filter { it.origin != "subagent" }.map { it.id } }
    }
    val nowMs = remember(state.sessions, state.seq) { System.currentTimeMillis() }
    val newEnabled = !state.offline && !state.loading

    fun toggleSelection(sessionId: String) {
        selectedIds = if (sessionId in selectedIds) selectedIds - sessionId else selectedIds + sessionId
    }

    Column(Modifier.fillMaxSize().drawSidebarEdge(colors.borderL2)) {
        // Brand row aligned with Scheme A warm paper drawer
        Row(
            Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, end = 4.dp, top = 8.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            WhaleWordmark(Modifier.weight(1f), compact = true)
            NativeIconButton(
                glyph = NativeGlyph.Panel,
                description = copy("收起侧栏", "Collapse sidebar"),
                onClick = onClose,
                tint = colors.labelSecondary,
            )
        }

        // Elevated "开启新对话" capsule with hairline stroke & top optical specular rim
        if (!state.cloudViewer) Box(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .padding(horizontal = 12.dp)
                .alpha(if (newEnabled) 1f else 0.5f)
                .clickable(enabled = newEnabled, role = Role.Button, onClick = onNew),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(40.dp)
                    .topSpecularRim(colors.topRim, 12.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.newSessionFill)
                    .border(0.75.dp, colors.borderL2, RoundedCornerShape(12.dp))
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp, Alignment.CenterHorizontally),
            ) {
                NativeIcon(NativeGlyph.NewChat, tint = colors.labelPrimary, size = 15.dp)
                Text(
                    copy("新建会话", "New chat"),
                    color = colors.labelPrimary,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // Clean Whale Bots entry accessible in both Cloud and Paired-PC modes (hidden for read-only cloudViewer)
        if (!state.cloudViewer && onOpenBots != null) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 2.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = colors.cardFill,
                    border = BorderStroke(0.5.dp, colors.borderHair),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 42.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .clickable(enabled = !state.offline, role = Role.Button, onClick = onOpenBots),
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        NativeIcon(NativeGlyph.Spark, tint = colors.labelSecondary, size = 14.dp)
                        Text(
                            copy("大肥鱼", "Whale Bots"),
                            Modifier.weight(1f),
                            color = colors.labelPrimary,
                            fontSize = 13.5.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (botsPendingCount > 0) {
                            Surface(
                                shape = RoundedCornerShape(999.dp),
                                color = colors.warn.copy(alpha = 0.14f),
                                border = BorderStroke(0.5.dp, colors.warn.copy(alpha = 0.30f)),
                            ) {
                                Text(
                                    "$botsPendingCount",
                                    color = colors.warn,
                                    fontSize = 11.sp,
                                    lineHeight = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    style = TextStyle(fontFeatureSettings = "tnum"),
                                    modifier = Modifier.padding(start = 6.dp, end = 6.dp, top = 1.dp, bottom = 2.dp),
                                )
                            }
                        }
                        NativeIcon(NativeGlyph.ChevronRight, tint = colors.labelCaption, size = 12.dp)
                    }
                }
            }
        }

        // 4-key Workspace Toolbar: Search · Sliders (View/Sort/Archive) · WisleCheckbox Multiselect · New Directory
        Row(
            Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                copy("工作区 · ${filteredGroups.size}", "Workspaces · ${filteredGroups.size}"),
                Modifier.weight(1f),
                color = colors.labelTertiary,
                fontSize = 11.5.sp,
                lineHeight = 16.sp,
                fontWeight = FontWeight.Medium,
                style = TextStyle(fontFeatureSettings = "tnum"),
                maxLines = 1,
            )
            NativeIconButton(
                glyph = NativeGlyph.Search,
                description = copy("筛选或搜索会话", "Filter or search chats"),
                onClick = {
                    inlineSearchOpen = !inlineSearchOpen
                    if (!inlineSearchOpen) inlineQuery = ""
                },
                hitWidth = 34.dp,
                hitHeight = 40.dp,
                visualSize = 26.dp,
                iconSize = 14.dp,
                containerColor = if (inlineSearchOpen) colors.navActive else Color.Transparent,
                tint = if (inlineSearchOpen) colors.labelPrimary else colors.labelSecondary,
            )
            NativeIconButton(
                glyph = NativeGlyph.Sliders,
                description = copy("工作区视图与排序", "Workspace view and sort"),
                onClick = { sortSheetOpen = true },
                hitWidth = 34.dp,
                hitHeight = 40.dp,
                visualSize = 26.dp,
                iconSize = 14.dp,
                tint = colors.labelSecondary,
            )
            if (!state.cloudViewer) NativeIconButton(
                glyph = NativeGlyph.CheckSquare,
                description = copy("多选整理会话", "Select chats for bulk actions"),
                onClick = {
                    multiSelect = !multiSelect
                    selectedIds = emptyList()
                },
                hitWidth = 34.dp,
                hitHeight = 40.dp,
                visualSize = 26.dp,
                iconSize = 14.dp,
                containerColor = if (multiSelect) colors.navActive else Color.Transparent,
                tint = if (multiSelect) colors.accent else colors.labelSecondary,
            )
            if (!state.cloudViewer) NativeIconButton(
                glyph = NativeGlyph.FolderPlus,
                description = copy("添加工作区与管理", "Add or manage workspaces"),
                onClick = onWork,
                hitWidth = 34.dp,
                hitHeight = 40.dp,
                visualSize = 26.dp,
                iconSize = 14.dp,
                tint = colors.labelSecondary,
            )
        }

        WisleSegmentedControl(
            options = listOf("all" to copy("全部", "All"), "running" to copy("运行中", "Running"), "waiting" to copy("待处理", "Needs attention"), "unread" to copy("未读", "Unread")),
            selectedKey = statusFilter,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            fitLabels = true,
            onSelect = {
                statusFilter = it
                selectedIds = emptyList()
            },
        )
        AnimatedVisibility(visible = inlineSearchOpen) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                NativeField(
                    value = inlineQuery,
                    onValueChange = { inlineQuery = it },
                    label = copy("按标题或工作区名筛选…", "Filter by chat or workspace…"),
                    leadingGlyph = NativeGlyph.Search,
                )
                if (trimmedQuery.isNotBlank()) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(role = Role.Button, onClick = onSearch)
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        NativeIcon(NativeGlyph.Search, tint = colors.accent, size = 13.dp)
                        Text(
                            if (isCloud) copy("在云端全文搜索「$trimmedQuery」", "Search all chats in cloud for ‘$trimmedQuery’") else copy("在桌面端全文搜索「$trimmedQuery」", "Search all desktop chats for ‘$trimmedQuery’"),
                            color = colors.accent,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
        ) {
            if (viewMode == "flat") {
                items(flatSessions, key = { "flat:${it.id}" }, contentType = { "flat_row" }) { row ->
                    DrawerSessionRow(
                        row = row,
                        active = row.id == state.sessionId && !multiSelect,
                        awaitingApproval = isSessionAwaitingAttention(state, row.id),
                        isRunning = if (row.id == state.sessionId) state.running else row.running,
                        relativeTime = remember(row.updatedAtMs, nowMs) { formatRelativeSessionTime(row.updatedAtMs, nowMs) },
                        subagentCount = subagentsByParent[row.id].orEmpty().size,
                        multiSelect = multiSelect,
                        selected = row.id in selectedIds,
                        enabled = !state.offline && !state.loading,
                        drawTreeGuide = false,
                        subtitle = row.workspace,
                        sourceBadge = row.cloudSourceBadge(isCloud, accountDevices),
                        onOpen = { onOpen(row) },
                        onToggleSelect = { toggleSelection(row.id) },
                        onSessionMenu = if (state.cloudViewer) null else ({ onSessionMenu(row) }),
                        onOpenSubagents = { onOpenSubagents(row.id) },
                    )
                }
            } else {
                if (pinnedRows.isNotEmpty()) {
                    item(key = "pinned:header", contentType = "group_header") {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 38.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .clickable(role = Role.Button) { pinnedSectionExpanded = !pinnedSectionExpanded }
                                .padding(start = 4.dp, end = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(Modifier.size(12.dp), contentAlignment = Alignment.Center) {
                                NativeIcon(
                                    glyph = NativeGlyph.ChevronRight,
                                    modifier = Modifier.rotate(if (pinnedSectionExpanded) 90f else 0f),
                                    tint = colors.labelCaption,
                                    size = 11.dp,
                                )
                            }
                            Spacer(Modifier.width(4.dp))
                            Box(Modifier.size(14.dp), contentAlignment = Alignment.Center) {
                                NativeIcon(
                                    glyph = NativeGlyph.Pin,
                                    tint = if (pinnedRows.any { it.first.id == state.sessionId }) colors.accent else colors.labelTertiary,
                                    size = 13.dp,
                                )
                            }
                            Spacer(Modifier.width(6.dp))
                            Text(
                                copy("已置顶", "Pinned"),
                                Modifier.weight(1f, fill = false),
                                color = colors.labelPrimary,
                                fontSize = 13.sp,
                                lineHeight = 18.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                            )
                            Spacer(Modifier.width(5.dp))
                            Text(
                                "${pinnedRows.size}",
                                color = colors.labelCaption,
                                fontSize = 11.sp,
                                lineHeight = 16.sp,
                                style = TextStyle(fontFeatureSettings = "tnum"),
                            )
                        }
                    }
                    if (pinnedSectionExpanded || trimmedQuery.isNotBlank()) {
                        items(pinnedRows, key = { (row, _) -> "pinned:${row.id}" }, contentType = { "session_row" }) { (row, groupTitle) ->
                            DrawerSessionRow(
                                row = row,
                                active = row.id == state.sessionId && !multiSelect,
                                awaitingApproval = isSessionAwaitingAttention(state, row.id),
                                isRunning = if (row.id == state.sessionId) state.running else row.running,
                                relativeTime = remember(row.updatedAtMs, nowMs) { formatRelativeSessionTime(row.updatedAtMs, nowMs) },
                                subagentCount = subagentsByParent[row.id].orEmpty().size,
                                multiSelect = multiSelect,
                                selected = row.id in selectedIds,
                                enabled = !state.offline && !state.loading,
                                drawTreeGuide = true,
                                subtitle = groupTitle,
                                sourceBadge = row.cloudSourceBadge(isCloud, accountDevices),
                                onOpen = { onOpen(row) },
                                onToggleSelect = { toggleSelection(row.id) },
                                onSessionMenu = if (state.cloudViewer) null else ({ onSessionMenu(row) }),
                                onOpenSubagents = { onOpenSubagents(row.id) },
                            )
                        }
                    }
                }
                filteredGroups.forEach { group ->
                    val topLevel = group.sessions.filter { it.origin != "subagent" }
                    val isWorkspace = group.workspace != null
                    val containsActive = topLevel.any { it.id == state.sessionId }
                    val isExpanded = if (trimmedQuery.isNotBlank()) {
                        true
                    } else if (isWorkspace) {
                        group.id !in collapsedWorkspaces
                    } else {
                        group.id in expandedExtraGroups || (containsActive && group.id !in collapsedWorkspaces)
                    }
                    item(key = "group:${group.id}", contentType = "group_header") {
                        // Directory header: left=4dp + chevron(12dp) + gap(4dp) + folder(14dp) + gap(6dp) = dirName at 40dp
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 44.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .combinedClickable(
                                    role = Role.Button,
                                    onClick = {
                                        if (isWorkspace) {
                                            collapsedWorkspaces = if (group.id in collapsedWorkspaces) {
                                                collapsedWorkspaces - group.id
                                            } else {
                                                collapsedWorkspaces + group.id
                                            }
                                        } else if (isExpanded) {
                                            expandedExtraGroups = expandedExtraGroups - group.id
                                            if (containsActive) collapsedWorkspaces = collapsedWorkspaces + group.id
                                        } else {
                                            collapsedWorkspaces = collapsedWorkspaces - group.id
                                            expandedExtraGroups = expandedExtraGroups + group.id
                                        }
                                    },
                                    onLongClick = if (group.workspace != null && !state.cloudViewer) {
                                        { onWorkspaceMenu(group.workspace) }
                                    } else null,
                                )
                                .padding(start = 4.dp, end = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(Modifier.size(12.dp), contentAlignment = Alignment.Center) {
                                NativeIcon(
                                    glyph = NativeGlyph.ChevronRight,
                                    modifier = Modifier.rotate(if (isExpanded) 90f else 0f),
                                    tint = colors.labelCaption,
                                    size = 11.dp,
                                )
                            }
                            Spacer(Modifier.width(4.dp))
                            Box(Modifier.size(14.dp), contentAlignment = Alignment.Center) {
                                NativeIcon(
                                    glyph = if (isExpanded && topLevel.isNotEmpty()) NativeGlyph.FolderOpen else NativeGlyph.Folder,
                                    tint = if (containsActive) colors.accent else colors.labelTertiary,
                                    size = 14.dp,
                                )
                            }
                            Spacer(Modifier.width(6.dp))
                            Row(
                                Modifier.weight(1f),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Text(
                                    group.title,
                                    Modifier.weight(1f, fill = false),
                                    color = if (isWorkspace) colors.labelPrimary else colors.labelTertiary,
                                    fontSize = 13.sp,
                                    lineHeight = 18.sp,
                                    fontWeight = if (isWorkspace) FontWeight.SemiBold else FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (topLevel.isNotEmpty()) {
                                    Text(
                                        "${topLevel.size}",
                                        color = colors.labelCaption,
                                        fontSize = 11.sp,
                                        lineHeight = 16.sp,
                                        style = TextStyle(fontFeatureSettings = "tnum"),
                                        maxLines = 1,
                                    )
                                }
                                if (isCloud && group.workspace != null) {
                                    val wsBadge = group.workspace.cloudSourceBadge(isCloud = true, devices = accountDevices)
                                    if (wsBadge.isNotBlank()) {
                                        CloudSourceBadge(text = wsBadge, maxWidth = 104.dp)
                                    }
                                }
                            }
                            if (group.workspace != null && !state.cloudViewer) {
                                val ws = group.workspace
                                NativeIconButton(
                                    glyph = NativeGlyph.Plus,
                                    description = copy("在${group.title}新建会话", "New chat in ${group.title}"),
                                    onClick = { onNewInWorkspace(ws.id) },
                                    enabled = newEnabled,
                                    hitWidth = 30.dp,
                                    hitHeight = 36.dp,
                                    visualSize = 24.dp,
                                    iconSize = 13.dp,
                                    tint = colors.labelTertiary,
                                )
                                NativeIconButton(
                                    glyph = NativeGlyph.More,
                                    description = copy("管理${group.title}", "Manage ${group.title}"),
                                    onClick = { onWorkspaceMenu(ws) },
                                    hitWidth = 30.dp,
                                    hitHeight = 36.dp,
                                    visualSize = 24.dp,
                                    iconSize = 13.dp,
                                    tint = colors.labelTertiary,
                                )
                            }
                        }
                    }
                    if (isExpanded) {
                        val showAll = trimmedQuery.isNotBlank() || group.id in expandedAllSessionGroups
                        val visibleRows = if (showAll) topLevel else topLevel.take(COLLAPSED_GROUP_SESSION_LIMIT)
                        val hiddenCount = (topLevel.size - visibleRows.size).coerceAtLeast(0)
                        items(visibleRows, key = { "session:${it.id}" }, contentType = { "session_row" }) { row ->
                            val inheritedBadge = row.cloudSourceBadge(isCloud, accountDevices).let { raw ->
                                val ws = group.workspace
                                if (isCloud && ws != null && ws.isLivePeer() && !row.isLivePeer()) {
                                    ws.cloudSourceBadge(isCloud = true, devices = accountDevices).ifBlank { raw }
                                } else {
                                    raw
                                }
                            }
                            DrawerSessionRow(
                                row = row,
                                active = row.id == state.sessionId && !multiSelect,
                                awaitingApproval = isSessionAwaitingAttention(state, row.id),
                                isRunning = if (row.id == state.sessionId) state.running else row.running,
                                relativeTime = remember(row.updatedAtMs, nowMs) { formatRelativeSessionTime(row.updatedAtMs, nowMs) },
                                subagentCount = subagentsByParent[row.id].orEmpty().size,
                                multiSelect = multiSelect,
                                selected = row.id in selectedIds,
                                enabled = !state.offline && !state.loading,
                                drawTreeGuide = true,
                                subtitle = "",
                                sourceBadge = inheritedBadge,
                                onOpen = { onOpen(row) },
                                onToggleSelect = { toggleSelection(row.id) },
                                onSessionMenu = if (state.cloudViewer) null else ({ onSessionMenu(row) }),
                                onOpenSubagents = { onOpenSubagents(row.id) },
                            )
                        }
                        if (hiddenCount > 0 || (showAll && topLevel.size > COLLAPSED_GROUP_SESSION_LIMIT && trimmedQuery.isBlank())) {
                            item(key = "more:${group.id}", contentType = "group_more") {
                                val guideColor = colors.borderL2
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .padding(start = 24.dp)
                                        .drawBehind {
                                            drawLine(guideColor, Offset(0f, 0f), Offset(0f, size.height), 1.dp.toPx())
                                        }
                                        .padding(start = 18.dp, bottom = 4.dp)
                                        .heightIn(min = 34.dp)
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(role = Role.Button) {
                                            expandedAllSessionGroups = if (group.id in expandedAllSessionGroups) {
                                                expandedAllSessionGroups - group.id
                                            } else {
                                                expandedAllSessionGroups + group.id
                                            }
                                        }
                                        .padding(horizontal = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        if (showAll) copy("收起部分会话", "Show fewer chats") else copy("展开其余 $hiddenCount 条会话", "Show $hiddenCount more chats"),
                                        color = colors.labelTertiary,
                                        fontSize = 11.5.sp,
                                        lineHeight = 16.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (showArchived && archivedRows.isNotEmpty()) {
                item(key = "archived_header", contentType = "archived_header") {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(start = 24.dp, top = 6.dp)
                            .heightIn(min = 36.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .clickable(role = Role.Button) { archiveSectionOpen = !archiveSectionOpen }
                            .padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        NativeIcon(
                            NativeGlyph.Archive,
                            tint = colors.labelTertiary,
                            size = 13.dp,
                        )
                        Text(
                            copy("已归档会话（${archivedRows.size}）", "Archived chats (${archivedRows.size})"),
                            Modifier.weight(1f),
                            color = colors.labelTertiary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        NativeIcon(
                            NativeGlyph.ChevronRight,
                            modifier = Modifier.rotate(if (archiveSectionOpen) 90f else 0f),
                            tint = colors.labelCaption,
                            size = 12.dp,
                        )
                    }
                }
                if (archiveSectionOpen) {
                    items(archivedRows, key = { "archived:${it.id}" }, contentType = { "archived_row" }) { row ->
                        val guideColor = colors.borderL2
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(start = 24.dp)
                                .drawBehind {
                                    drawLine(guideColor, Offset(0f, 0f), Offset(0f, size.height), 1.dp.toPx())
                                }
                                .padding(start = 18.dp, bottom = 2.dp)
                                .heightIn(min = 38.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                row.title.ifBlank { copy("未命名会话", "Untitled chat") },
                                Modifier.weight(1f),
                                color = colors.labelSecondary,
                                fontSize = 12.5.sp,
                                lineHeight = 18.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!state.cloudViewer) Surface(
                                shape = RoundedCornerShape(8.dp),
                                color = colors.bgModule,
                                border = BorderStroke(0.5.dp, colors.borderL1),
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(enabled = !state.offline && !state.loading, role = Role.Button) {
                                        onUnarchiveSession(row)
                                    },
                            ) {
                                Text(
                                    copy("恢复", "Restore"),
                                    Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    color = colors.labelPrimary,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                    }
                }
            }

            if ((viewMode == "flat" && flatSessions.isEmpty()) || (viewMode != "flat" && filteredGroups.isEmpty())) {
                item(key = "empty_all", contentType = "drawer_empty") {
                    Text(
                        when {
                            trimmedQuery.isNotBlank() -> copy("当前列表中没有匹配「$trimmedQuery」的会话", "No chats matching ‘$trimmedQuery’ in this list")
                            statusFilter != "all" -> copy("当前没有符合条件的会话", "No chats match this filter")
                            state.connected -> copy("还没有会话，开始新会话", "No chats yet. Start a new chat")
                            isCloud -> copy("正在同步云端空间上的会话…", "Syncing chats from cloud…")
                            else -> copy("正在同步电脑上的会话…", "Syncing chats from computer…")
                        },
                        Modifier.padding(14.dp),
                        color = colors.labelSecondary,
                        fontSize = 13.5.sp,
                        lineHeight = 20.sp,
                    )
                }
            }
        }

        // Bottom Dock: Multi-Select Bulk Action Dock OR Host & Settings Account Bar
        Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHair))
        if (multiSelect && !state.cloudViewer) {
            val allSelected = selectableIds.isNotEmpty() && selectedIds.size >= selectableIds.size
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp)
                    .topSpecularRim(colors.topRim, 14.dp),
                shape = RoundedCornerShape(14.dp),
                color = colors.cardFill,
                border = BorderStroke(0.5.dp, colors.borderL2),
                shadowElevation = 2.dp,
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        copy("已选 ${selectedIds.size} 条", "${selectedIds.size} selected"),
                        Modifier.weight(1f),
                        color = colors.labelSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        style = TextStyle(fontFeatureSettings = "tnum"),
                    )
                    Surface(
                        shape = RoundedCornerShape(9.dp),
                        color = colors.bgModule,
                        modifier = Modifier
                            .heightIn(min = 34.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .clickable(role = Role.Button) {
                                selectedIds = if (allSelected) emptyList() else selectableIds
                            },
                    ) {
                        Box(Modifier.padding(horizontal = 10.dp, vertical = 7.dp), contentAlignment = Alignment.Center) {
                            Text(if (allSelected) copy("清空", "Clear") else copy("全选", "Select all"), color = colors.labelPrimary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                    Surface(
                        shape = RoundedCornerShape(9.dp),
                        color = if (selectedIds.isNotEmpty()) colors.buttonPrimaryFill else colors.selectorFill,
                        modifier = Modifier
                            .heightIn(min = 34.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .clickable(enabled = selectedIds.isNotEmpty() && !state.offline, role = Role.Button) {
                                val targets = selectedIds
                                multiSelect = false
                                selectedIds = emptyList()
                                onArchiveSessions(targets)
                            },
                    ) {
                        Box(Modifier.padding(horizontal = 12.dp, vertical = 7.dp), contentAlignment = Alignment.Center) {
                            Text(
                                copy("批量归档", "Archive selected"),
                                color = if (selectedIds.isNotEmpty()) colors.labelPrimaryForeground else colors.labelCaption,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
        } else {
            val hostTitle = state.hostName.ifBlank { if (isCloud) copy("云端空间", "Cloud") else copy("我的电脑", "My computer") }
            val badgeChar = remember(hostTitle, isCloud) {
                if (isCloud && state.hostName.isBlank()) copy("云", "C")
                else hostTitle.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "W"
            }
            val statusColor = when {
                state.offline -> colors.error
                state.loading -> colors.warn
                else -> colors.success
            }
            val statusText = when {
                state.offline -> copy("连接已断开", "Disconnected")
                state.loading -> copy("正在同步", "Syncing")
                state.transportLabel.isNotBlank() -> copy("已连接 · ${state.transportLabel}", "Connected · ${state.transportLabel}")
                else -> copy("已连接", "Connected")
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = colors.cardFill,
                    border = BorderStroke(0.5.dp, colors.borderL1),
                    modifier = Modifier
                        .fillMaxWidth()
                        .topSpecularRim(colors.topRim, 14.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .clickable(role = Role.Button, onClick = onSettings),
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 50.dp)
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .background(colors.buttonPrimaryFill),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                badgeChar,
                                color = colors.labelPrimaryForeground,
                                fontSize = 12.5.sp,
                                lineHeight = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                            Text(
                                hostTitle,
                                color = colors.labelPrimary,
                                fontSize = 13.5.sp,
                                lineHeight = 18.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(Modifier.size(6.dp).background(statusColor, CircleShape))
                                Text(
                                    statusText,
                                    color = colors.labelTertiary,
                                    fontSize = 11.5.sp,
                                    lineHeight = 16.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        NativeIcon(NativeGlyph.Settings, tint = colors.labelSecondary, size = 16.dp)
                    }
                }
            }
        }
    }

    if (sortSheetOpen) {
        WisleBottomSheet(
            title = copy("列表显示与排序", "List view and sorting"),
            subtitle = copy("仅作用于此设备", "Applies only on this device"),
            onDismiss = { sortSheetOpen = false },
        ) {
            Text(copy("列表视图", "List view"), color = colors.labelTertiary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            WisleSegmentedControl(
                options = listOf("grouped" to copy("按工作区树", "Grouped by workspace"), "flat" to copy("平铺时间流", "Flat timeline")),
                selectedKey = viewMode,
                onSelect = { preferences?.updateDrawerViewMode(it) },
            )
            Text(copy("组内排序", "Sort within groups"), color = colors.labelTertiary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            WisleSegmentedControl(
                options = listOf("manual" to copy("手动排序", "Manual order"), "recent" to copy("最近活跃", "Recently active")),
                selectedKey = sortBy,
                onSelect = { preferences?.updateDrawerSortBy(it) },
            )
            NativeGroupCard {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        Modifier
                            .weight(1f)
                            .heightIn(min = 44.dp)
                            .clickable(role = Role.Switch) { preferences?.updateDrawerShowArchived(!showArchived) },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(copy("显示已归档会话", "Show archived chats"), Modifier.weight(1f), color = colors.labelPrimary, fontSize = 14.sp)
                        WisleInfoTip(
                            copy("显示已归档会话", "Show archived chats"),
                            copy(
                                "开启后，在左侧栏会话列表底部折叠显示已归档的会话，可随时展开查看或点按「恢复」取消归档。关闭后仅隐藏入口，不会删除已归档会话。",
                                "When enabled, archived chats appear collapsed at the bottom of the sidebar. Expand them and tap Restore to unarchive. Turning this off only hides the section; it does not delete archived chats.",
                            ),
                        )
                    }
                    WisleSwitch(checked = showArchived, onCheckedChange = { preferences?.updateDrawerShowArchived(it) })
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DrawerSessionRow(
    row: NativeSession,
    active: Boolean,
    awaitingApproval: Boolean,
    isRunning: Boolean,
    relativeTime: String,
    subagentCount: Int,
    multiSelect: Boolean,
    selected: Boolean,
    enabled: Boolean,
    drawTreeGuide: Boolean,
    subtitle: String,
    sourceBadge: String = "",
    onOpen: () -> Unit,
    onToggleSelect: () -> Unit,
    onSessionMenu: (() -> Unit)?,
    onOpenSubagents: () -> Unit,
) {
    val colors = dsh()
    val drawerLanguage = LocalMobilePreferences.current?.language
    fun copy(chinese: String, english: String) = drawerText(chinese, english, drawerLanguage)
    val guideColor = colors.borderL2
    val rowStatus = when {
        awaitingApproval -> copy("待处理", "Needs attention")
        isRunning -> copy("正在进行", "Running")
        row.unread -> copy("有新回复", "New reply")
        else -> copy("空闲", "Idle")
    }
    // Strict tree geometry: 24dp outer rail + 18dp inner pad = 42dp capsule left (>= 40dp dir title start)
    val outerModifier = if (drawTreeGuide) {
        Modifier
            .fillMaxWidth()
            .padding(start = 24.dp)
            .drawBehind {
                drawLine(guideColor, Offset(0f, 0f), Offset(0f, size.height), 1.dp.toPx())
            }
            .padding(start = 18.dp, bottom = 2.dp)
    } else {
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 1.dp)
    }

    Column(outerModifier) {
        Surface(
            shape = RoundedCornerShape(11.dp),
            color = when {
                multiSelect && selected -> colors.accentSoft
                active -> colors.navActive
                else -> Color.Transparent
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Row(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 44.dp)
                        .semantics(mergeDescendants = true) { stateDescription = rowStatus }
                        .combinedClickable(
                            enabled = enabled,
                            role = Role.Button,
                            onClick = { if (multiSelect) onToggleSelect() else onOpen() },
                            onLongClick = onSessionMenu,
                        )
                        .padding(start = 10.dp, end = 4.dp, top = 5.dp, bottom = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
                        when {
                            multiSelect -> WisleCheckbox(checked = selected, onCheckedChange = null, minTouchTarget = 20.dp)
                            awaitingApproval -> Box(Modifier.size(7.dp).background(colors.warn, CircleShape))
                            isRunning -> CircularProgressIndicator(
                                Modifier.size(13.dp),
                                color = colors.accent,
                                trackColor = colors.accentSoft,
                                strokeWidth = 1.7.dp,
                            )
                            row.unread -> Box(Modifier.size(7.dp).background(colors.accent, CircleShape))
                        }
                    }
                    Column(Modifier.weight(1f)) {
                        Text(
                            row.title,
                            color = colors.labelPrimary,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (subtitle.isNotBlank() || sourceBadge.isNotBlank()) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                                modifier = Modifier.padding(top = 1.dp),
                            ) {
                                if (sourceBadge.isNotBlank()) {
                                    CloudSourceBadge(text = sourceBadge, maxWidth = 118.dp)
                                }
                                if (subtitle.isNotBlank()) {
                                    Text(
                                        subtitle,
                                        color = colors.labelTertiary,
                                        fontSize = 11.sp,
                                        lineHeight = 15.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                    if (!multiSelect && !active && !row.blank && relativeTime.isNotBlank()) {
                        Text(
                            relativeTime,
                            color = colors.labelCaption,
                            fontSize = 11.sp,
                            lineHeight = 15.sp,
                            style = TextStyle(fontFeatureSettings = "tnum"),
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                if (!multiSelect && active && onSessionMenu != null) {
                    NativeIconButton(
                        glyph = NativeGlyph.More,
                        description = copy("管理会话${row.title}", "Manage chat ${row.title}"),
                        onClick = onSessionMenu,
                        hitWidth = 30.dp,
                        hitHeight = 36.dp,
                        visualSize = 24.dp,
                        iconSize = 13.dp,
                        tint = colors.labelSecondary,
                    )
                }
            }
        }
        if (subagentCount > 0) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 32.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .semantics { contentDescription = copy("查看${row.title}的 $subagentCount 个子智能体", "View $subagentCount subagents for ${row.title}") }
                    .clickable(role = Role.Button, onClick = onOpenSubagents)
                    .padding(start = 32.dp, end = 8.dp, top = 2.dp, bottom = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.selectorFill,
                ) {
                    Row(
                        Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        NativeIcon(NativeGlyph.Subagent, tint = colors.labelSecondary, size = 12.dp)
                        Text(
                            copy("$subagentCount 个子智能体", "$subagentCount subagents"),
                            color = colors.labelSecondary,
                            fontSize = 11.sp,
                            lineHeight = 15.sp,
                            style = TextStyle(fontFeatureSettings = "tnum"),
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

private fun isSessionAwaitingAttention(state: NativeChatState, sessionId: String): Boolean {
    if (sessionId.isBlank()) return false
    if (state.approval?.sessionId == sessionId || state.question?.sessionId == sessionId) return true
    if (state.pendingApprovals.any { it.sessionId == sessionId }) return true
    if (state.pendingQuestions.any { it.sessionId == sessionId }) return true
    return false
}

private fun Modifier.drawSidebarEdge(color: Color): Modifier = this.then(Modifier.drawBehind {
    val halfStroke = 0.25.dp.toPx()
    val x = if (layoutDirection == LayoutDirection.Rtl) halfStroke else size.width - halfStroke
    drawLine(color, Offset(x, 0f), Offset(x, size.height), 0.5.dp.toPx())
})

@Composable
internal fun NativePill(label: String, onClick: () -> Unit, primary: Boolean = false, glyph: NativeGlyph? = null, enabled: Boolean = true) {
    val colors = dsh()
    Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled, role = Role.Button, onClick = onClick), contentAlignment = Alignment.Center) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 38.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(if (primary) colors.buttonPrimaryFill else colors.navHover)
                .padding(horizontal = 14.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val ink = if (!enabled) colors.labelCaption else if (primary) colors.labelPrimaryForeground else colors.labelPrimary
            if (glyph != null) NativeIcon(glyph, tint = ink)
            Text(label, Modifier.weight(1f), color = ink, fontSize = 14.sp, lineHeight = 22.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
