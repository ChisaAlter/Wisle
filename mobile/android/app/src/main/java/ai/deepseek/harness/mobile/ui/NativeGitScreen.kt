package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.DshViewModel
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Checkbox
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import java.util.Locale

internal fun nativeGitText(chinese: String, english: String): String =
    nativeGitTextForLanguage(chinese, english, Locale.getDefault().language)

internal fun nativeGitTextForLanguage(chinese: String, english: String, language: String?): String =
    if (language == "en") english else chinese

@Composable
internal fun NativeGitScreen(
    vm: DshViewModel,
    onOpenFileDiff: (String) -> Unit,
) {
    val gitLanguage = LocalMobilePreferences.current?.language
    val gitText: (String, String) -> String = { zh, en -> if (gitLanguage == "en") en else zh }
    val colors = dsh()
    val status = vm.panelData["status"].objectValue()
    val branchData = vm.panelData["branches"]
    val branches = remember(branchData) {
        if (branchData is JsonArray) branchData.map { it.objectValue() } else branchData.objectValue().objects("branches")
    }
    val fileData = vm.panelData["entries"]
    val files = remember(fileData) { nativeGitEntries(fileData) }
    val allPaths = remember(files) { files.map { it.string("path") }.filter { it.isNotBlank() } }
    val cwd = vm.currentSession()?.cwd.orEmpty()
    var branch by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd) { mutableStateOf("") }
    var message by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd, vm.gitCommitRevision) { mutableStateOf("") }
    var remote by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd) { mutableStateOf("") }
    var repositoryName by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd) {
        mutableStateOf(cwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\'))
    }
    var featureBranch by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd, vm.gitCommitRevision) { mutableStateOf(false) }
    var selectedFiles by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd) { mutableStateOf(allPaths) }
    var seededFiles by rememberSaveable(vm.chat.epoch, vm.chat.sessionId, cwd) { mutableStateOf(allPaths.isNotEmpty()) }
    // A refreshed snapshot, changed selection or new session invalidates the confirmation.
    var confirmation by remember(vm.chat.epoch, vm.chat.sessionId, cwd, fileData, status, selectedFiles, message, featureBranch) {
        mutableStateOf<List<String>?>(null)
    }

    LaunchedEffect(allPaths) {
        selectedFiles = when {
            allPaths.isEmpty() -> emptyList()
            !seededFiles -> {
                seededFiles = true
                allPaths
            }
            else -> selectedFiles.filter { it in allPaths }
        }
    }

    val available = !vm.panelBusy && !vm.chat.offline && !vm.chat.loading
    val diverged = (status["aheadCount"].number() ?: 0) > 0 && (status["behindCount"].number() ?: 0) > 0
    val payload = obj("message" to message, "filePaths" to selectedFiles.toList(), "options" to obj("featureBranch" to featureBranch))
    fun execute(steps: List<String>) {
        if ("git-commit" in steps && selectedFiles.isEmpty()) {
            vm.report(gitText("请至少选择一个要提交的文件", "Select at least one file to commit."))
            return
        }
        if (needsGitConfirmation(status, steps)) {
            confirmation = steps
        } else {
            vm.gitAction(steps, payload)
        }
    }

    val filteredBranches = remember(branches, branch) {
        branches.filter { branch.isBlank() || it.string("name").contains(branch, ignoreCase = true) }
    }
    val quick = remember(status) { nativeGitQuick(status) }
    val repo = status["isRepo"].flag()
    // A legacy desktop may know origin but not report other remotes.
    val supportsRemote = (status["supportsRemoteActions"] as? JsonPrimitive)?.booleanOrNull != false
    val canSync = repo && supportsRemote && (status["hasRemote"] as? JsonPrimitive)?.booleanOrNull != false
    val canCommit = available && !vm.gitNeedsRefresh && selectedFiles.isNotEmpty() && selectedFiles.all { it in allPaths }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (vm.gitRemaining.isNotEmpty() && "git-commit" !in vm.gitRemaining && !vm.panelBusy) {
            item(key = "retry_banner") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        gitText("已完成：${vm.gitCompleted.joinToString().ifBlank { "无" }}", "Completed: ${vm.gitCompleted.joinToString().ifBlank { "none" }}"),
                        color = colors.labelSecondary,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                    )
                    GitActionButton(gitText("继续剩余操作：${vm.gitRemaining.joinToString()}", "Continue remaining actions: ${vm.gitRemaining.joinToString()}"), available) { vm.retryGit() }
                }
            }
        }

        item(key = "branch_summary") {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    if (!repo) gitText("此文件夹还没有 Git 仓库", "This folder is not a Git repository") else gitText("当前分支：${status.string("refName").ifBlank { "未处于任何分支" }}", "Current branch: ${status.string("refName").ifBlank { "Detached HEAD" }}"),
                    Modifier.weight(1f),
                    color = colors.labelPrimary,
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                    fontWeight = FontWeight.Medium,
                )
                if (files.isNotEmpty()) {
                    Text(
                        gitText("${files.size} 项变更", "${files.size} changed files"),
                        color = colors.labelSecondary,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                    )
                }
            }
        }

        item(key = "quick_action") {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (quick.hint.isBlank()) GitActionButton(
                    when {
                        "git-commit" !in quick.steps -> localizedGitQuickLabel(quick.label)
                        "git-push" in quick.steps -> gitText("核对提交并推送（${selectedFiles.size} 项）", "Review commit and push (${selectedFiles.size} files)")
                        else -> gitText("核对提交范围（${selectedFiles.size} 项）", "Review commit scope (${selectedFiles.size} files)")
                    },
                    available && ("git-commit" !in quick.steps || canCommit),
                ) {
                    when (quick.target) {
                        "pr" -> vm.viewPullRequest()
                        "publish" -> vm.report(gitText("填写下方仓库 URL 或名称后选择发布仓库", "Enter a repository URL or name below, then choose Publish repository."))
                        else -> execute(quick.steps)
                    }
                }
                if (quick.hint.isNotBlank()) {
                    Text(quick.hint, color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
                }
                if (canSync) {
                    GitActionButton(gitText("刷新远端状态", "Refresh remote status"), available) { vm.gitAction(listOf("git-fetch-status")) }
                } else if (repo && !supportsRemote) {
                    Text(gitText("仅支持本地提交，不支持推送与拉取。", "Only local commits are supported; push and pull are unavailable."), color = colors.labelSecondary, fontSize = 13.sp, lineHeight = 20.sp)
                } else if (repo) {
                    Text(gitText("尚未设置远程仓库，提交只保存在当前仓库。", "No remote is configured. Commits will remain in this repository."), color = colors.labelSecondary, fontSize = 13.sp)
                }
            }
        }

        if (!repo) return@LazyColumn

        item(key = "branch_search") {
            NativeField(branch, { branch = it }, gitText("搜索分支 / 新分支名称", "Search branches / new branch name"), enabled = !vm.panelBusy)
        }

        itemsIndexed(filteredBranches, key = { index, row -> "branch:${row.string("isRemote")}:${row.string("name")}:$index" }) { _, row ->
            val branchName = row.string("name")
            NativeChoiceRow(
                label = branchName,
                selected = branchName == status.string("refName"),
                enabled = available && row["switchable"]?.flag() != false,
                onClick = { vm.gitAction(listOf("git-switch-branch"), obj("ref" to branchName)) },
            )
        }

        item(key = "create_branch") {
            GitActionButton(gitText("创建并切换分支", "Create and switch branch"), available && branch.isNotBlank()) {
                vm.gitAction(listOf("git-create-branch"), obj("name" to branch.trim()))
            }
        }

        if (files.isNotEmpty()) item(key = "commit_message") {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                NativeField(message, { message = it }, gitText("提交说明（留空自动生成）", "Commit message (leave blank to generate automatically)"), enabled = !vm.panelBusy, minLines = 2)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .toggleable(
                            value = featureBranch,
                            enabled = !vm.panelBusy,
                            role = Role.Checkbox,
                            onValueChange = { featureBranch = it },
                        )
                        .semantics(mergeDescendants = true) {}
                        .padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    WisleCheckbox(checked = featureBranch, onCheckedChange = null, enabled = !vm.panelBusy, minTouchTarget = 32.dp)
                    Text(gitText("在新工作分支提交", "Commit on a new work branch"), color = colors.labelPrimary, fontSize = 14.sp, lineHeight = 22.sp)
                }
            }
        }

        if (files.isNotEmpty()) {
            item(key = "files_header") {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        gitText("变更文件（已选 ${selectedFiles.size}/${allPaths.size}）", "Changed files (${selectedFiles.size}/${allPaths.size} selected)"),
                        Modifier.weight(1f),
                        color = colors.labelSecondary,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Box(
                        Modifier
                            .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = available, role = Role.Button) {
                                selectedFiles = if (selectedFiles.size == allPaths.size) emptyList() else allPaths
                            }
                            .padding(horizontal = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            if (selectedFiles.size == allPaths.size) gitText("取消全选", "Deselect all") else gitText("全选", "Select all"),
                            color = colors.labelPrimary,
                            fontSize = 12.sp,
                        )
                    }
                    Box(
                        Modifier
                            .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = available, role = Role.Button) {
                                selectedFiles = allPaths.filter { it !in selectedFiles }
                            }
                            .padding(horizontal = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            gitText("反选", "Invert selection"),
                            color = colors.labelSecondary,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
            itemsIndexed(files, key = { index, file -> "file:${file.string("path")}:$index" }) { _, file ->
                val path = file.string("path")
                val rawStatus = file.string("xy").ifBlank { file.string("status") }.ifBlank { file.string("indexStatus") }
                val (badgeLabel, badgeColor) = localizedGitFileStatus(rawStatus, colors)
                val checked = path in selectedFiles
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.bgLayer1)
                        .border(1.dp, colors.borderHair, RoundedCornerShape(10.dp))
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    WisleCheckbox(
                        checked = checked,
                        enabled = available,
                        onCheckedChange = { next ->
                            selectedFiles = if (next) (selectedFiles + path).distinct() else selectedFiles - path
                        },
                        modifier = Modifier.semantics {
                             contentDescription = if (checked) gitText("取消选择文件 $path", "Deselect file $path") else gitText("选择文件 $path", "Select file $path")
                        },
                    )
                    Column(
                        Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = available, role = Role.Button) { onOpenFileDiff(path) }
                            .padding(vertical = 6.dp, horizontal = 4.dp),
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            path,
                            color = colors.labelPrimary,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (badgeLabel.isNotBlank()) {
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            color = badgeColor.copy(alpha = 0.14f),
                            modifier = Modifier.padding(end = 4.dp),
                        ) {
                            Text(
                                badgeLabel,
                                Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                color = colors.labelPrimary,
                                fontSize = 11.sp,
                                lineHeight = 15.sp,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                    Box(
                        Modifier
                            .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = available, role = Role.Button) { onOpenFileDiff(path) }
                            .semantics { contentDescription = gitText("查看 $path 的 Diff", "View diff for $path") }
                            .padding(horizontal = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            gitText("差异", "Diff"),
                            color = colors.labelPrimary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
        }

        item(key = "git_actions") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (files.isNotEmpty()) {
                    GitActionButton(if (canSync) gitText("仅提交", "Commit only") else gitText("提交", "Commit"), canCommit) { execute(listOf("git-commit")) }
                }
                if (canSync) {
                    if (files.isNotEmpty()) {
                        GitActionButton(gitText("提交并推送", "Commit and push"), canCommit) { execute(listOf("git-commit", "git-push")) }
                        GitActionButton(gitText("提交、推送并创建 PR", "Commit, push, and create PR"), canCommit) { execute(listOf("git-commit", "git-push", "git-create-change-request")) }
                    }
                    GitActionButton(gitText("推送", "Push"), available) { execute(listOf("git-push")) }
                    GitActionButton(gitText("推送并创建 PR", "Push and create PR"), available) { execute(listOf("git-push", "git-create-change-request")) }
                    if (diverged) {
                        Text(gitText("分支已分叉，请在桌面端合并或变基后同步。", "Branches have diverged. Merge or rebase on desktop before syncing."), color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
                    }
                    GitActionButton(gitText("拉取", "Pull"), available && !diverged) { vm.gitAction(listOf("git-pull")) }
                    GitActionButton(gitText("查看 PR", "View PR"), available) { vm.viewPullRequest() }
                }
                if (supportsRemote && !status["hasPrimaryRemote"].flag()) {
                    NativeField(remote, { remote = it }, gitText("发布到已有仓库 URL（留空创建私有仓库）", "Publish to existing repository URL (leave blank to create a private repository)"), enabled = !vm.panelBusy)
                    NativeField(repositoryName, { repositoryName = it }, gitText("新仓库名称", "New repository name"), enabled = !vm.panelBusy)
                    GitActionButton(gitText("发布仓库", "Publish repository"), available && (remote.isNotBlank() || repositoryName.isNotBlank())) {
                        vm.gitAction(listOf("git-publish"), obj("remoteUrl" to remote, "name" to repositoryName, "visibility" to "private"))
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    if (vm.gitReview) {
        var requestedDraft by remember(vm.gitReview) { mutableStateOf(false) }
        var baselineBanner by remember(vm.gitReview) { mutableStateOf(vm.chat.banner) }
        val reviewError = when {
            vm.chat.offline -> vm.chat.error.ifBlank { vm.chat.connLabel }.ifBlank { gitText("连接已断开，请重新连接后操作", "Connection lost. Reconnect before continuing.") }
            vm.panelError.isNotBlank() -> vm.panelError
            requestedDraft && !vm.panelBusy && vm.chat.banner != baselineBanner -> vm.chat.banner
            else -> ""
        }
        NativeDialog(
            gitText("确认 PR / MR", "Review PR / MR"),
            onDismiss = vm::cancelGitReview,
            feedback = reviewError,
            feedbackHint = gitText("确认后才会创建请求；已完成的提交和推送不会重复。", "The request is created only after confirmation. Completed commits and pushes will not be repeated."),
            actions = {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = vm::cancelGitReview) { Text(gitText("保留草稿", "Keep draft")) }
                    TextButton(
                        modifier = Modifier.heightIn(min = 48.dp),
                        onClick = vm::confirmGitReview,
                        enabled = available && vm.gitDraftTitle.isNotBlank(),
                    ) { Text(gitText("确认创建", "Confirm creation")) }
                }
            },
        ) {
            Text(gitText("工作区：${vm.currentSession()?.cwd.orEmpty()}", "Workspace: ${vm.currentSession()?.cwd.orEmpty()}"), Modifier.padding(horizontal = 12.dp), color = colors.labelTertiary, fontSize = 12.sp, lineHeight = 18.sp)
            NativeField(vm.gitDraftTitle, { vm.gitDraftTitle = it }, gitText("标题", "Title"), enabled = !vm.panelBusy)
            NativeField(vm.gitDraftBody, { vm.gitDraftBody = it }, gitText("正文（Markdown）", "Description (Markdown)"), enabled = !vm.panelBusy, minLines = 4)
            NativeChoiceRow(gitText("生成 / 重新生成草稿", "Generate / regenerate draft"), enabled = available, onClick = {
                baselineBanner = vm.chat.banner
                requestedDraft = true
                vm.generateGitDraft()
            })
            vm.gitDraftCandidate?.let { candidate ->
                SelectionContainer { Text(candidate.string("title") + "\n\n" + candidate.string("body"), color = colors.labelPrimary, fontSize = 14.sp, lineHeight = 22.sp) }
                NativeChoiceRow(gitText("应用生成的草稿", "Apply generated draft"), enabled = available, onClick = vm::applyGitDraft)
            }
        }
    }

    confirmation?.let { steps ->
        val commit = "git-commit" in steps
        val push = "git-push" in steps
        val defaultTarget = status["isDefaultRef"].flag() && !(commit && featureBranch)
        val label = when {
            commit && push -> gitText("提交并推送", "Commit and push")
            commit -> gitText("确认提交", "Confirm commit")
            push -> gitText("确认推送", "Confirm push")
            else -> gitText("继续", "Continue")
        }
        val enabled = if (commit) canCommit else available
        val offlineError = if (vm.chat.offline) vm.chat.error.ifBlank { gitText("连接已断开，请重新连接后操作", "Connection lost. Reconnect before continuing.") } else ""
        NativeDialog(
            if (commit) gitText("确认提交 ${selectedFiles.size} 个文件", "Commit ${selectedFiles.size} files?") else gitText("在默认分支继续？", "Continue on the default branch?"),
            onDismiss = { confirmation = null },
            feedback = offlineError.ifBlank { vm.panelError },
            actions = {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { confirmation = null }) { Text(gitText("返回", "Back")) }
                    TextButton(
                        modifier = Modifier.heightIn(min = 48.dp),
                        enabled = enabled,
                        onClick = { confirmation = null; vm.gitAction(steps, payload) },
                    ) { Text(label) }
                }
            },
        ) {
            val current = status.string("refName").ifBlank { gitText("当前分支", "current branch") }
            val target = when {
                commit && featureBranch -> gitText("从 $current 新建工作分支", "Create a new work branch from $current")
                defaultTarget -> gitText("默认分支：$current", "Default branch: $current")
                else -> gitText("分支：$current", "Branch: $current")
            }
            Text(target, color = colors.labelPrimary, fontSize = 15.sp, lineHeight = 22.sp, fontWeight = FontWeight.Medium)
            if (commit) {
                Text(
                    if (message.isBlank()) gitText("提交说明将自动生成。", "A commit message will be generated automatically.") else message,
                    color = colors.labelSecondary, fontSize = 14.sp, lineHeight = 21.sp,
                )
                val effect = if (push) gitText("提交后会推送到远端。", "The commit will then be pushed to the remote.") else gitText("本次不会推送。", "This action will not push.")
                Text(gitText("按工作区的完整文件提交，包含未暂存的改动。$effect", "Commits the selected files in full, including unstaged changes. $effect"), color = colors.labelSecondary, fontSize = 13.sp, lineHeight = 20.sp)
                SelectionContainer {
                    Text(selectedFiles.joinToString("\n"), color = colors.labelPrimary, fontSize = 14.sp, lineHeight = 22.sp)
                }
            }
            if ("git-create-change-request" in steps) {
                Text(gitText("创建 PR 前还会请你确认标题和正文。", "You will review the title and description before the PR is created."), color = colors.labelSecondary, fontSize = 13.sp, lineHeight = 20.sp)
            }
            if (defaultTarget && branch.isNotBlank()) {
                NativeChoiceRow(gitText("新建分支 ${branch.trim()} 并继续", "Create branch ${branch.trim()} and continue"), enabled = enabled, onClick = {
                    confirmation = null
                    vm.gitAction(listOf("git-create-branch") + steps, JsonObject(payload + ("name" to JsonPrimitive(branch.trim()))))
                })
            }
        }
    }
}

@Composable
private fun GitActionButton(label: String, enabled: Boolean = true, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        shape = RoundedCornerShape(18.dp),
        border = BorderStroke(1.dp, dsh().borderL2),
    ) { Text(label, fontSize = 14.sp, lineHeight = 22.sp) }
}

@Composable
private fun localizedGitQuickLabel(raw: String): String {
    val chinese = when (raw) {
        "Initialize Git" -> "初始化 Git"
        "Commit" -> "提交"
        "Commit & push" -> "提交并推送"
        "Commit, push & PR" -> "提交、推送并创建 PR"
        "View PR" -> "查看 PR"
        "Publish repository" -> "发布仓库"
        "Push" -> "推送"
        "Push & create PR" -> "推送并创建 PR"
        "Sync branch" -> "同步分支"
        "Pull" -> "拉取"
        "Create PR" -> "创建 PR"
        else -> raw
    }
    return nativeGitText(chinese, raw)
}

@Composable
private fun localizedGitFileStatus(status: String, colors: ai.deepseek.harness.mobile.ui.theme.DshPalette): Pair<String, androidx.compose.ui.graphics.Color> {
    val badge = nativeGitStatusBadge(status) ?: return "" to colors.labelTertiary
    val color = when (badge.tone) {
        NativeGitBadgeTone.Added -> colors.success
        NativeGitBadgeTone.Deleted -> colors.error
        NativeGitBadgeTone.Renamed -> colors.buttonInfoFill
        NativeGitBadgeTone.Untracked -> colors.labelTertiary
        NativeGitBadgeTone.Modified -> colors.warn
        NativeGitBadgeTone.Neutral -> colors.labelSecondary
    }
    val englishLabel = when (badge.tone) {
        NativeGitBadgeTone.Added -> "Added"
        NativeGitBadgeTone.Deleted -> "Deleted"
        NativeGitBadgeTone.Renamed -> "Renamed"
        NativeGitBadgeTone.Untracked -> "Untracked"
        NativeGitBadgeTone.Modified -> "Modified"
        NativeGitBadgeTone.Neutral -> badge.label
    }
    val localizedLabel: String = nativeGitText(badge.label, englishLabel)
    return localizedLabel to color
}
