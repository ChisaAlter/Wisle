package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonObject

@Composable
internal fun NativeTerminalPanel(
    controller: NativeDesktopController,
    available: Boolean,
) {
    val colors = dsh()
    val state = controller.state
    val terminals = state.data.objects("terminals")
    val activeId = controller.activeTerminalId
    val outputText = controller.terminalOutputText
    var commandText by rememberSaveable { mutableStateOf("") }
    var confirmKillId by remember { mutableStateOf("") }
    var renaming by remember { mutableStateOf(false) }
    var renameDraft by remember { mutableStateOf("") }
    val outputScroll = rememberScrollState()
    val density = LocalDensity.current

    LaunchedEffect(outputText.length) {
        outputScroll.scrollTo(outputScroll.maxValue)
    }

    Column(Modifier.fillMaxSize()) {
        if (state.error.isNotBlank()) Text(state.error, color = colors.error, fontSize = 12.sp)
        if (state.notice.isNotBlank()) DesktopNote(state.notice)

        // 1. Session switcher strip
        Row(
            Modifier
                .fillMaxWidth()
                .background(colors.bgLayer1)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                terminals.forEach { term ->
                    val id = term.string("id")
                    val label = term.string("title").ifBlank { term.string("name").ifBlank { id.take(8) } }
                    val isActive = id == activeId
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = if (isActive) colors.bgBase else Color.Transparent,
                        border = if (isActive) BorderStroke(1.dp, colors.borderHair) else null,
                        modifier = Modifier.clickable(enabled = available) {
                            confirmKillId = ""
                            renaming = false
                            controller.selectTerminal(id)
                        },
                    ) {
                        Row(
                            Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (isActive) {
                                Box(Modifier.size(6.dp).clip(CircleShape).background(Color(0xFF009844)))
                            }
                            Text(
                                label,
                                fontSize = 12.sp,
                                fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (isActive) colors.labelPrimary else colors.labelSecondary,
                                maxLines = 1,
                            )
                        }
                    }
                }
                TextButton(
                    onClick = {
                        confirmKillId = ""
                        renaming = false
                        controller.createTerminal()
                    },
                    enabled = available,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    Text("+ 新建", fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
            }
            if (activeId.isNotBlank()) {
                val activeTerm = terminals.find { it.string("id") == activeId }
                OutlinedButton(
                    onClick = {
                        renameDraft = activeTerm?.string("title")?.ifBlank { activeTerm.string("name") }.orEmpty()
                        renaming = !renaming
                        confirmKillId = ""
                    },
                    enabled = available,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    modifier = Modifier.height(30.dp),
                ) {
                    Text("改名", fontSize = 11.sp)
                }
                OutlinedButton(
                    onClick = {
                        confirmKillId = activeId
                        renaming = false
                    },
                    enabled = available,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    modifier = Modifier.height(30.dp),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFBA1A1A)),
                ) {
                    Text("关闭", fontSize = 11.sp)
                }
            }
        }
        HorizontalDivider(color = colors.borderHair)

        if (renaming && activeId.isNotBlank()) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(colors.bgLayer1)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = renameDraft,
                    onValueChange = { renameDraft = it },
                    singleLine = true,
                    placeholder = { Text("输入新的终端名称", fontSize = 12.sp) },
                    modifier = Modifier.weight(1f),
                )
                Button(
                    onClick = {
                        controller.renameTerminal(activeId, renameDraft)
                        renaming = false
                    },
                    enabled = available && renameDraft.isNotBlank(),
                ) { Text("保存", fontSize = 12.sp) }
            }
            HorizontalDivider(color = colors.borderHair)
        }

        if (confirmKillId.isNotBlank() && confirmKillId == activeId) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(Color(0x1ABA1A1A))
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "确认关闭当前终端并终止进程？",
                    Modifier.weight(1f),
                    fontSize = 12.sp,
                    color = colors.labelPrimary,
                )
                TextButton(onClick = { confirmKillId = "" }) { Text("取消", fontSize = 12.sp) }
                Button(
                    onClick = {
                        val idToKill = confirmKillId
                        confirmKillId = ""
                        controller.killTerminal(idToKill)
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFBA1A1A), contentColor = Color.White),
                ) { Text("确认关闭", fontSize = 12.sp) }
            }
            HorizontalDivider(color = colors.borderHair)
        }

        // 2. Dark monospace terminal viewport
        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(Color(0xFF1B1B1E))
                .onSizeChanged { size ->
                    if (activeId.isNotBlank() && size.width > 0 && size.height > 0) {
                        val widthDp = with(density) { size.width.toDp().value }
                        val heightDp = with(density) { size.height.toDp().value }
                        val cols = ((widthDp - 24f) / 7.5f).toInt().coerceIn(32, 200)
                        val rows = ((heightDp - 24f) / 18f).toInt().coerceIn(10, 80)
                        controller.resizeTerminal(rows = rows, cols = cols)
                    }
                }
                .verticalScroll(outputScroll)
                .padding(14.dp),
        ) {
            SelectionContainer {
                Text(
                    text = when {
                        activeId.isBlank() && terminals.isEmpty() -> "当前工作区暂无运行中的终端。\n点击上方「+ 新建」启动交互式 Shell。"
                        outputText.isBlank() -> "终端已连接，等待输出…"
                        else -> outputText
                    },
                    color = Color(0xFFF0F1F3),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        }

        // 3. Sticky touch shortcut bar + command input
        HorizontalDivider(color = colors.borderHair)
        Column(
            Modifier
                .fillMaxWidth()
                .background(colors.bgBase)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TERMINAL_SHORTCUT_KEYS.forEach { key ->
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = colors.bgLayer1,
                        border = BorderStroke(1.dp, colors.borderHair),
                        modifier = Modifier.clickable(enabled = available && activeId.isNotBlank()) {
                            controller.sendTerminalInput(key.seq)
                        },
                    ) {
                        Text(
                            key.label,
                            Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            color = colors.labelPrimary,
                        )
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                fun submitCommand() {
                    if (!available || activeId.isBlank()) return
                    val line = commandText
                    commandText = ""
                    controller.sendTerminalInput("$line\r")
                }
                OutlinedTextField(
                    value = commandText,
                    onValueChange = { commandText = it },
                    enabled = available && activeId.isNotBlank(),
                    singleLine = true,
                    placeholder = { Text(if (activeId.isNotBlank()) "输入终端命令…" else "新建终端后输入命令…", fontSize = 12.sp) },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { submitCommand() }),
                    modifier = Modifier.weight(1f),
                )
                Button(
                    onClick = ::submitCommand,
                    enabled = available && activeId.isNotBlank(),
                    shape = CircleShape,
                    contentPadding = PaddingValues(0.dp),
                    modifier = Modifier.size(40.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1B1B1E), contentColor = Color.White),
                ) {
                    Text("↑", fontSize = 16.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
internal fun NativeAutomationPanel(
    controller: NativeDesktopController,
    available: Boolean,
) {
    val colors = dsh()
    val state = controller.state
    val schedules = state.data.objects("schedules")
    val loops = state.data.objects("loops")
    val detail = state.detail
    var segment by rememberSaveable { mutableStateOf("schedules") }
    var showCreate by remember { mutableStateOf(false) }
    var createName by remember { mutableStateOf("") }
    var createCadence by remember { mutableStateOf("15m") }
    var createPrompt by remember { mutableStateOf("") }
    var confirmKind by remember { mutableStateOf("") } // "delete-schedule" | "stop-loop"
    var confirmId by remember { mutableStateOf("") }
    var confirmLabel by remember { mutableStateOf("") }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (state.error.isNotBlank()) item(key = "err") { Text(state.error, color = colors.error, fontSize = 12.sp) }
        if (state.notice.isNotBlank()) item(key = "notice") { DesktopNote(state.notice) }

        if (detail.isNotEmpty()) {
            item(key = "detail_back") {
                OutlinedButton(onClick = controller::dismissDetail) { Text("返回自动化列表") }
            }
            if (detail.string("kind") == "schedule") {
                val sched = detail["schedule"].objectValue()
                val runs = detail.objects("runs")
                item(key = "sched_detail") {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.bgLayer1,
                        border = BorderStroke(1.dp, colors.borderHair),
                    ) {
                        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(sched.string("name").ifBlank { sched.string("id") }, fontWeight = FontWeight.SemiBold, color = colors.labelPrimary)
                            Text("提示词：${sched.string("prompt")}", fontSize = 12.sp, color = colors.labelSecondary)
                            Text("状态：${sched.string("status")} · 下次运行：${sched.string("nextRunAt").ifBlank { "—" }}", fontSize = 12.sp, color = colors.labelTertiary)
                        }
                    }
                }
                if (runs.isEmpty()) {
                    item(key = "runs_empty") { DesktopNote("暂无运行日志") }
                } else {
                    items(runs, key = { it.string("id") }) { run ->
                        Surface(shape = RoundedCornerShape(10.dp), color = Color(0xFF1B1B1E)) {
                            Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    "${run.string("startedAt")} · ${run.string("status")}",
                                    color = Color(0xFFB4C5FF),
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                )
                                Text(
                                    run.string("error").ifBlank { run.string("output").ifBlank { "（无输出）" } },
                                    color = Color(0xFFF0F1F3),
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                )
                            }
                        }
                    }
                }
            } else {
                val loop = detail["loop"].objectValue()
                val entries = detail.objects("entries")
                item(key = "loop_detail") {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.bgLayer1,
                        border = BorderStroke(1.dp, colors.borderHair),
                    ) {
                        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(loop.string("name").ifBlank { loop.string("id") }, fontWeight = FontWeight.SemiBold, color = colors.labelPrimary)
                            Text("目标：${loop.string("prompt")}", fontSize = 12.sp, color = colors.labelSecondary)
                            Text("状态：${loop.string("status")} · 工作目录：${loop.string("cwd")}", fontSize = 12.sp, color = colors.labelTertiary)
                        }
                    }
                }
                if (entries.isEmpty()) {
                    item(key = "entries_empty") { DesktopNote("暂无循环日志") }
                } else {
                    itemsIndexed(entries.takeLast(40), key = { index, entry -> entry["seq"].number() ?: "entry-$index" }) { _, entry ->
                        Surface(shape = RoundedCornerShape(10.dp), color = Color(0xFF1B1B1E)) {
                            Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    "${entry.string("timestamp")} · ${entry.string("source")} · ${entry.string("level")}",
                                    color = Color(0xFF858387),
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                )
                                Text(
                                    entry.string("text"),
                                    color = if (entry.string("level") == "error") Color(0xFFFFDAD6) else Color(0xFFF0F1F3),
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                )
                            }
                        }
                    }
                }
            }
            return@LazyColumn
        }

        // Segmented switcher + Create button
        item(key = "auto_toolbar") {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    selected = segment == "schedules",
                    onClick = { segment = "schedules"; showCreate = false; confirmKind = "" },
                    label = { Text("定时任务 (${schedules.size})") },
                )
                FilterChip(
                    selected = segment == "loops",
                    onClick = { segment = "loops"; showCreate = false; confirmKind = "" },
                    label = { Text("自主循环 (${loops.size})") },
                )
                Spacer(Modifier.weight(1f))
                TextButton(onClick = { showCreate = !showCreate; confirmKind = "" }, enabled = available) {
                    Text(if (showCreate) "收起" else "+ 新建")
                }
            }
        }

        if (confirmKind.isNotBlank() && confirmId.isNotBlank()) {
            item(key = "auto_confirm") {
                Surface(shape = RoundedCornerShape(10.dp), color = Color(0x1ABA1A1A)) {
                    Row(
                        Modifier.fillMaxWidth().padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            if (confirmKind == "delete-schedule") "确认删除定时任务「$confirmLabel」？" else "确认立即停止自主循环「$confirmLabel」？",
                            Modifier.weight(1f),
                            fontSize = 12.sp,
                            color = colors.labelPrimary,
                        )
                        TextButton(onClick = { confirmKind = ""; confirmId = "" }) { Text("取消", fontSize = 12.sp) }
                        Button(
                            onClick = {
                                val id = confirmId
                                val kind = confirmKind
                                confirmKind = ""; confirmId = ""
                                if (kind == "delete-schedule") controller.deleteSchedule(id)
                                else controller.stopLoop(id)
                            },
                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFBA1A1A), contentColor = Color.White),
                        ) { Text(if (confirmKind == "delete-schedule") "确认删除" else "确认停止", fontSize = 12.sp) }
                    }
                }
            }
        }

        if (showCreate) {
            item(key = "auto_create") {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgLayer1,
                    border = BorderStroke(1.dp, colors.borderHair),
                ) {
                    Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(if (segment == "schedules") "新建定时任务" else "启动自主循环", fontWeight = FontWeight.SemiBold, color = colors.labelPrimary)
                        OutlinedTextField(value = createName, onValueChange = { createName = it }, singleLine = true, label = { Text("名称（可选）") }, modifier = Modifier.fillMaxWidth())
                        if (segment == "schedules") {
                            OutlinedTextField(value = createCadence, onValueChange = { createCadence = it }, singleLine = true, label = { Text("频率（如 15m / 1h / 0 9 * * *）") }, modifier = Modifier.fillMaxWidth())
                        }
                        OutlinedTextField(value = createPrompt, onValueChange = { createPrompt = it }, minLines = 2, label = { Text("提示词") }, modifier = Modifier.fillMaxWidth())
                        Button(
                            onClick = {
                                val n = createName; val c = createCadence; val p = createPrompt
                                showCreate = false; createName = ""; createPrompt = ""
                                if (segment == "schedules") controller.createSchedule(n, c, p)
                                else controller.runLoop(n, p)
                            },
                            enabled = available && createPrompt.isNotBlank(),
                        ) { Text(if (segment == "schedules") "创建定时任务" else "启动自主循环") }
                    }
                }
            }
        }

        if (segment == "schedules") {
            if (schedules.isEmpty()) {
                item(key = "sched_empty") { DesktopNote("暂无定时任务") }
            } else {
                items(schedules, key = { it.string("id") }) { item ->
                    ScheduleCard(
                        item = item,
                        available = available,
                        onPause = { controller.pauseSchedule(item.string("id")) },
                        onResume = { controller.resumeSchedule(item.string("id")) },
                        onRunOnce = { controller.runScheduleOnce(item.string("id")) },
                        onLogs = { controller.inspectSchedule(item.string("id")) },
                        onRequestDelete = {
                            confirmKind = "delete-schedule"
                            confirmId = item.string("id")
                            confirmLabel = item.string("name").ifBlank { item.string("id") }
                        },
                    )
                }
            }
        } else {
            if (loops.isEmpty()) {
                item(key = "loop_empty") { DesktopNote("暂无自主循环") }
            } else {
                items(loops, key = { it.string("id") }) { item ->
                    LoopCard(
                        item = item,
                        available = available,
                        onLogs = { controller.inspectLoop(item.string("id")) },
                        onRequestStop = {
                            confirmKind = "stop-loop"
                            confirmId = item.string("id")
                            confirmLabel = item.string("name").ifBlank { item.string("id") }
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun ScheduleCard(
    item: JsonObject,
    available: Boolean,
    onPause: () -> Unit,
    onResume: () -> Unit,
    onRunOnce: () -> Unit,
    onLogs: () -> Unit,
    onRequestDelete: () -> Unit,
) {
    val colors = dsh()
    val status = item.string("status")
    val isPaused = status == "paused"
    val title = item.string("name").ifBlank { item.string("prompt").take(42).ifBlank { item.string("id") } }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.bgLayer1,
        border = BorderStroke(1.dp, colors.borderHair),
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), fontWeight = FontWeight.SemiBold, color = colors.labelPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(status, fontSize = 11.sp, color = if (status == "active") Color(0xFF009844) else colors.labelSecondary)
            }
            Text("下次运行：${item.string("nextRunAt").ifBlank { "—" }}", fontSize = 12.sp, color = colors.labelTertiary)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                OutlinedButton(onClick = if (isPaused) onResume else onPause, enabled = available, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)) {
                    Text(if (isPaused) "恢复" else "暂停", fontSize = 12.sp)
                }
                OutlinedButton(onClick = onRunOnce, enabled = available, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)) {
                    Text("立即运行", fontSize = 12.sp)
                }
                OutlinedButton(onClick = onLogs, enabled = available, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)) {
                    Text("日志", fontSize = 12.sp)
                }
                OutlinedButton(
                    onClick = onRequestDelete,
                    enabled = available,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFBA1A1A)),
                ) { Text("删除", fontSize = 12.sp) }
            }
        }
    }
}

@Composable
private fun LoopCard(
    item: JsonObject,
    available: Boolean,
    onLogs: () -> Unit,
    onRequestStop: () -> Unit,
) {
    val colors = dsh()
    val status = item.string("status")
    val title = item.string("name").ifBlank { item.string("id") }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.bgLayer1,
        border = BorderStroke(1.dp, colors.borderHair),
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), fontWeight = FontWeight.SemiBold, color = colors.labelPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(status, fontSize = 11.sp, color = if (status == "running") Color(0xFF009844) else colors.labelSecondary)
            }
            Text("目录：${item.string("cwd")}", fontSize = 12.sp, color = colors.labelTertiary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                OutlinedButton(onClick = onLogs, enabled = available, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)) {
                    Text("详情与日志", fontSize = 12.sp)
                }
                if (status == "running") {
                    OutlinedButton(
                        onClick = onRequestStop,
                        enabled = available,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFBA1A1A)),
                    ) { Text("停止", fontSize = 12.sp) }
                }
            }
        }
    }
}
