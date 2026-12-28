package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.DshViewModel
import ai.deepseek.harness.mobile.remote.CloudSessionRecord
import ai.deepseek.harness.mobile.remote.CloudLinkedServer
import ai.deepseek.harness.mobile.remote.OFFICIAL_WISLE_CLOUD_URL
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private enum class LinkedServerConfirmKind { Rotate, Delete }

private data class LinkedServerConfirmation(
    val server: CloudLinkedServer,
    val kind: LinkedServerConfirmKind,
)

private const val INFO_LINKED_SERVERS = "将自建 Wisle 服务器关联到官方 Wisle 账号后，可用同一账号一键登录和切换。\n• 添加、改策略、重置密钥与移除仅在连接官方云时可用\n• 新建或重置密钥后会生成一次性 .env 配置，仅显示一次，请妥善保存"

@Composable
internal fun WisleLinkedServersCard(
    vm: DshViewModel,
    session: CloudSessionRecord,
    onOpenLogin: () -> Unit,
) {
    val colors = dsh()
    val clipboard = LocalClipboardManager.current
    val isSelfHosted = session.serverMode != "official"
    var newName by rememberSaveable(session.serverOrigin, session.user?.id.orEmpty()) { mutableStateOf("") }
    var newOrigin by rememberSaveable(session.serverOrigin, session.user?.id.orEmpty()) { mutableStateOf("") }
    var allowAny by rememberSaveable(session.serverOrigin, session.user?.id.orEmpty()) { mutableStateOf(false) }
    var copiedSnippet by remember { mutableStateOf(false) }
    var createSubmitted by remember { mutableStateOf(false) }
    var pendingConfirm by remember { mutableStateOf<LinkedServerConfirmation?>(null) }

    LaunchedEffect(vm.cloudLinkedServerSecret) {
        copiedSnippet = false
    }

    LaunchedEffect(session.serverOrigin, session.user?.id.orEmpty()) {
        pendingConfirm = null
    }

    LaunchedEffect(vm.cloudLinkedServersBusy, vm.cloudAuthBusy) {
        if (vm.cloudLinkedServersBusy || vm.cloudAuthBusy) {
            pendingConfirm = null
        }
    }

    LaunchedEffect(vm.cloudLinkedServersBusy, vm.cloudLinkedServerSecret, vm.cloudLinkedServersError) {
        if (createSubmitted && !vm.cloudLinkedServersBusy) {
            createSubmitted = false
            if (vm.cloudLinkedServersError.isBlank() && vm.cloudLinkedServerSecret != null) {
                newName = ""
                newOrigin = ""
                allowAny = false
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgLayer2)
            .border(1.dp, colors.borderL2, RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text("关联的自建服务器", color = colors.labelSecondary, fontSize = 13.sp)
            WisleInfoTip("关联的自建服务器", INFO_LINKED_SERVERS)
        }
        if (isSelfHosted) {
            Text(
                text = "当前为自建服务器，关联服务器请在官方账号中管理。",
                color = colors.labelPrimary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.Medium,
            )
        }

        if (isSelfHosted) {
            val hasOfficialSaved = vm.savedCloudSessionForOrigin(OFFICIAL_WISLE_CLOUD_URL) != null
            NativeChoiceRow(
                label = if (hasOfficialSaved) "切回官方云（已保存登录）" else "切回官方云",
                detail = if (hasOfficialSaved) "不覆盖当前自建服务器凭据" else "管理自建服务器",
                glyph = NativeGlyph.Cloud,
                iconTint = colors.buttonInfoFill,
                enabled = !vm.cloudLinkedServersBusy && !vm.cloudAuthBusy,
                onClick = {
                    if (!vm.switchToOfficialCloud()) {
                        onOpenLogin()
                    }
                },
            )
            if (vm.cloudLinkedServersCached) {
                Text(
                    text = "以下是上次保存的服务器列表。",
                    color = colors.labelTertiary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                )
            }
        } else {
            NativeChoiceRow(
                label = if (vm.cloudLinkedServersBusy) "同步中…" else "刷新列表",
                enabled = !vm.cloudLinkedServersBusy,
                onClick = { vm.refreshCloudLinkedServers() },
            )
        }

        vm.cloudLinkedServerSecret?.let { receipt ->
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.bgBase)
                    .border(1.dp, colors.buttonInfoFill.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "「${receipt.server.name}」一次性 .env 配置（仅本次显示）",
                    color = colors.labelPrimary,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    fontWeight = FontWeight.Medium,
                )
                Text(
                    text = receipt.oidcEnvSnippet,
                    color = colors.labelSecondary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    fontFamily = FontFamily.Monospace,
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 40.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.buttonPrimaryFill)
                            .clickable(role = Role.Button) {
                                clipboard.setText(AnnotatedString(receipt.oidcEnvSnippet))
                                copiedSnippet = true
                            }
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (copiedSnippet) "已复制 .env" else "复制 .env 配置",
                            color = colors.labelPrimaryForeground,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 40.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .border(1.dp, colors.borderL2, RoundedCornerShape(8.dp))
                            .clickable(role = Role.Button) {
                                copiedSnippet = false
                                vm.dismissCloudLinkedServerSecret()
                            }
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = "已复制，关闭",
                            color = colors.labelPrimary,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }

        if (vm.cloudPendingAuthUrl.isNotBlank() && vm.cloudPendingSwitchOrigin.isNotBlank()) {
            NativeChoiceRow(
                label = "打开登录窗口（${vm.cloudPendingSwitchOrigin}）",
                detail = "授权后自动回跳，也可手动粘贴凭据",
                onClick = onOpenLogin,
            )
            NativeChoiceRow(
                label = "重新打开授权页",
                onClick = { vm.openExternal(vm.cloudPendingAuthUrl) },
            )
        }

        if (vm.cloudLinkedServers.isEmpty()) {
            Text(
                text = "暂无已关联的自建服务器。",
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        } else {
            for (srv in vm.cloudLinkedServers) {
                val hasSaved = vm.savedCloudSessionForOrigin(srv.serverOrigin) != null
                LinkedServerItemBlock(
                    server = srv,
                    isCurrent = session.serverOrigin == srv.serverOrigin,
                    hasSavedSession = hasSaved,
                    canManage = !isSelfHosted && vm.cloudLinkedServersEnabled,
                    busy = vm.cloudLinkedServersBusy || vm.cloudAuthBusy,
                    onConnect = { vm.switchToCloudLinkedServer(srv.serverOrigin, srv.oidcProviderId) },
                    onTogglePolicy = {
                        vm.updateCloudLinkedServer(id = srv.id, allowAnyWisleUser = !srv.allowAnyWisleUser)
                    },
                    onRotateSecret = {
                        if (!vm.cloudLinkedServersBusy && !vm.cloudAuthBusy) {
                            pendingConfirm = LinkedServerConfirmation(srv, LinkedServerConfirmKind.Rotate)
                        }
                    },
                    onDelete = {
                        if (!vm.cloudLinkedServersBusy && !vm.cloudAuthBusy) {
                            pendingConfirm = LinkedServerConfirmation(srv, LinkedServerConfirmKind.Delete)
                        }
                    },
                )
            }
        }

        if (vm.cloudLinkedServerMessage.isNotBlank()) {
            Text(vm.cloudLinkedServerMessage, color = colors.buttonInfoFill, fontSize = 12.sp, lineHeight = 18.sp)
        }
        if (vm.cloudLinkedServersError.isNotBlank()) {
            Text(vm.cloudLinkedServersError, color = colors.error, fontSize = 12.sp, lineHeight = 18.sp)
        }

        pendingConfirm?.let { confirmation ->
            if (!vm.cloudLinkedServersBusy && !vm.cloudAuthBusy) {
                val server = confirmation.server
                when (confirmation.kind) {
                    LinkedServerConfirmKind.Rotate -> LinkedServerConfirmDialog(
                        title = "重置密钥？",
                        body = "重置「${server.name}」的 OIDC 密钥后，旧密钥将立即失效。你需要将新生成的 .env 配置更新到该自建服务器。",
                        confirmLabel = "重置密钥",
                        onDismiss = { pendingConfirm = null },
                        onConfirm = {
                            pendingConfirm = null
                            copiedSnippet = false
                            vm.rotateCloudLinkedServerSecret(server.id)
                        },
                    )
                    LinkedServerConfirmKind.Delete -> LinkedServerConfirmDialog(
                        title = "移除自建服务器？",
                        body = "移除「${server.name}」后，将无法再通过此列表快捷切换登录该服务器。",
                        confirmLabel = "移除",
                        onDismiss = { pendingConfirm = null },
                        onConfirm = {
                            pendingConfirm = null
                            vm.deleteCloudLinkedServer(server.id)
                        },
                    )
                }
            }
        }

        if (!isSelfHosted && vm.cloudLinkedServersEnabled) {
            HorizontalDivider(color = colors.borderHair, modifier = Modifier.padding(vertical = 4.dp))
            Text("添加自建服务器", color = colors.labelSecondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            NativeField(
                value = newName,
                onValueChange = { newName = it },
                label = "服务器名称（例如 Tokyo VPS）",
                enabled = !vm.cloudLinkedServersBusy,
            )
            NativeField(
                value = newOrigin,
                onValueChange = { newOrigin = it },
                label = "服务器地址（https://…）",
                enabled = !vm.cloudLinkedServersBusy,
            )
            NativeChoiceRow(
                label = if (allowAny) "访问策略：所有 Wisle 用户" else "访问策略：仅本人账号",
                selected = allowAny,
                enabled = !vm.cloudLinkedServersBusy,
                onClick = { allowAny = !allowAny },
            )
            val canAdd = !vm.cloudLinkedServersBusy && newName.isNotBlank() && newOrigin.isNotBlank()
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 44.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(if (canAdd) colors.buttonPrimaryFill else colors.bgModule)
                    .clickable(enabled = canAdd, role = Role.Button) {
                        copiedSnippet = false
                        createSubmitted = true
                        vm.createCloudLinkedServer(
                            name = newName.trim(),
                            serverOrigin = newOrigin.trim(),
                            allowAnyWisleUser = allowAny,
                        )
                    }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = if (vm.cloudLinkedServersBusy) "提交中…" else "添加并生成 OIDC 凭据",
                    color = if (canAdd) colors.labelPrimaryForeground else colors.labelCaption,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
    }
}

@Composable
private fun LinkedServerConfirmDialog(
    title: String,
    body: String,
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    NativeDialog(
        title = title,
        onDismiss = onDismiss,
        actions = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { NativeChoiceRow("取消", onClick = onDismiss) }
                Box(Modifier.weight(1f)) { NativeChoiceRow(confirmLabel, danger = true, onClick = onConfirm) }
            }
        },
    ) {
        Text(
            text = body,
            color = dsh().labelSecondary,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
    }
}

@Composable
private fun LinkedServerItemBlock(
    server: CloudLinkedServer,
    isCurrent: Boolean,
    hasSavedSession: Boolean,
    canManage: Boolean,
    busy: Boolean,
    onConnect: () -> Unit,
    onTogglePolicy: () -> Unit,
    onRotateSecret: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = dsh()
    val dotColor = when {
        isCurrent -> colors.buttonInfoFill
        hasSavedSession -> colors.success
        else -> colors.labelTertiary
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.bgBase)
            .border(1.dp, if (isCurrent) colors.buttonInfoFill else colors.borderL2, RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            NativeIcon(NativeGlyph.Globe, tint = colors.labelSecondary, size = 14.dp)
            Text(
                text = when {
                    isCurrent -> "${server.name}（当前连接）"
                    hasSavedSession -> "${server.name}（已登录）"
                    else -> server.name
                },
                modifier = Modifier.weight(1f),
                color = colors.labelPrimary,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Box(Modifier.size(7.dp).clip(CircleShape).background(dotColor))
        }
        Text(
            text = "${server.serverOrigin} · ${if (server.allowAnyWisleUser) "允许所有 Wisle 用户" else "仅本人账号"}",
            color = colors.labelSecondary,
            fontSize = 11.sp,
            lineHeight = 16.sp,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (!isCurrent) {
            NativeChoiceRow(
                label = if (hasSavedSession) "直接切换到此服务器" else "授权并连接此服务器",
                detail = if (hasSavedSession) "保留其他服务器登录态" else "",
                enabled = !busy,
                onClick = onConnect,
            )
        }
        if (canManage) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                CompactActionChip("策略", enabled = !busy, danger = false, modifier = Modifier.weight(1f), onClick = onTogglePolicy)
                CompactActionChip("重置密钥", enabled = !busy, danger = false, modifier = Modifier.weight(1f), onClick = onRotateSecret)
                CompactActionChip("移除", enabled = !busy, danger = true, modifier = Modifier.weight(1f), onClick = onDelete)
            }
        }
    }
}

@Composable
private fun CompactActionChip(
    label: String,
    enabled: Boolean,
    danger: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val colors = dsh()
    Box(
        modifier = modifier
            .heightIn(min = 44.dp)
            .clip(RoundedCornerShape(8.dp))
            .border(1.dp, if (danger) colors.error.copy(alpha = 0.45f) else colors.borderL2, RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = when {
                !enabled -> colors.labelCaption
                danger -> colors.error
                else -> colors.labelSecondary
            },
            fontSize = 11.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
