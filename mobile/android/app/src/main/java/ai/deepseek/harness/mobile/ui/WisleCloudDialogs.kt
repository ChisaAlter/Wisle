package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.ActiveTargetKind
import ai.deepseek.harness.mobile.CloudProviders
import ai.deepseek.harness.mobile.DshViewModel
import ai.deepseek.harness.mobile.Route
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.deepseek.harness.mobile.wisleLogW

private const val INFO_WISLE_ACCOUNT = "登录 Wisle 账号后，无需扫码即可访问云端空间，以及同账号下在线共享电脑的会话、文件夹与大肥鱼。\n• Wisle 账号与 DeepSeek 模型账号相互独立\n• 退出登录不会影响已配对的本地电脑与本机设置"

@Composable
internal fun WisleCloudSpaceRow(
    vm: DshViewModel,
    session: CloudSessionRecord,
    onManage: () -> Unit,
) {
    val palette = dsh()
    val c = palette.connection
    val activeSpace = session.spaces.find { it.id == session.activeSpaceId }
    val spaceTitle = activeSpace?.name?.ifBlank { activeSpace.id }
        ?: session.activeSpaceId.ifBlank { "云端空间" }
    val userTitle = session.user?.displayName?.ifBlank {
        session.user?.username?.ifBlank { session.user?.email.orEmpty() }.orEmpty()
    }.orEmpty()
    val serverHost = session.serverDisplayName.ifBlank {
        session.serverOrigin.trim()
            .removePrefix("https://")
            .removePrefix("http://")
            .substringBefore('/')
    }
    val subtitle = listOf(userTitle, serverHost)
        .filter { it.isNotBlank() }
        .joinToString(" · ")

    LaunchedEffect(session.serverOrigin, session.activeSpaceId) {
        if (!vm.cloudBillingBusy) {
            vm.refreshCloudBilling(session.activeSpaceId)
        }
        if (!vm.cloudLinkedServersBusy) {
            vm.refreshCloudLinkedServers()
        }
        if (!vm.cloudDevicesBusy) {
            vm.refreshCloudDevices()
        }
    }

    val billingAlert = if (vm.cloudBillingError.isNotBlank()) {
        vm.cloudBillingError
    } else {
        vm.cloudBillingSummary?.takeIf { it.account.status == "quota_exceeded" || it.account.status == "frozen" }?.let {
            formatBillingSummaryLine(it)
        }.orEmpty()
    }
    val planBadgeLine = if (billingAlert.isBlank()) {
        vm.cloudBillingSummary?.account?.subscription?.let(::cloudPlanBadge).orEmpty()
    } else {
        ""
    }
    val isCloudAutoConnecting = vm.connecting && vm.autoConnecting && vm.activeTargetKind == ActiveTargetKind.CLOUD
    val cloudHint = if (isCloudAutoConnecting) "" else vm.cloudConnectionHint
    val cloudConnected = vm.isCloudConnected && !vm.chat.offline
    val rowDotColor = when {
        vm.activeTargetKind == ActiveTargetKind.CLOUD && vm.chat.error.isNotBlank() -> palette.error
        cloudHint.isNotBlank() -> palette.error.copy(alpha = 0.72f)
        cloudConnected -> palette.buttonInfoFill
        else -> c.mark
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 52.dp)
                .clip(RoundedCornerShape(10.dp))
                .dshClickable(enabled = !isCloudAutoConnecting) {
                    if (vm.connecting && vm.autoConnecting) vm.leaveComputer()
                    vm.connectCloudSpace(session.activeSpaceId)
                }
                .padding(horizontal = 4.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(rowDotColor),
            )
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 10.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                ConnectionTargetTitleRow(
                    title = spaceTitle,
                    connecting = isCloudAutoConnecting,
                    statusHint = cloudHint,
                )
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        color = c.muted,
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (billingAlert.isNotBlank()) {
                    Text(
                        text = billingAlert,
                        color = palette.error,
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else if (planBadgeLine.isNotBlank()) {
                    Text(
                        text = planBadgeLine,
                        color = c.muted,
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        if (isCloudAutoConnecting) {
            Box(
                modifier = Modifier
                    .widthIn(min = 48.dp)
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .dshClickable(onClick = vm::cancelConnecting)
                    .padding(horizontal = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "取消",
                    color = c.muted,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        } else {
            Box(
                modifier = Modifier
                    .widthIn(min = 48.dp)
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .dshClickable(onClick = onManage)
                    .padding(horizontal = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "管理",
                    color = c.muted,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        }
    }
}

@Composable
private fun CloudPasswordField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    enabled: Boolean = true,
) {
    val colors = dsh()
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            enabled = enabled,
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            textStyle = TextStyle(color = colors.labelPrimary, fontSize = 16.sp, lineHeight = 24.sp),
            cursorBrush = SolidColor(colors.buttonInfoFill),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.bgBase)
                .border(1.dp, colors.borderL2, RoundedCornerShape(8.dp))
                .padding(12.dp)
                .semantics { contentDescription = label },
        )
    }
}

@Composable
private fun CloudModeTab(label: String, selected: Boolean, enabled: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val colors = dsh()
    Box(
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) colors.navActive else colors.bgBase)
            .border(1.dp, if (selected) colors.buttonInfoFill else colors.borderL2, RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) colors.labelPrimary else colors.labelSecondary,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun WisleCloudLoginDialog(
    vm: DshViewModel,
    autoConnectOnSuccess: Boolean = true,
    onDismiss: () -> Unit,
) {
    val colors = dsh()
    val existing = vm.cloudSession
    val pendingOrigin = vm.cloudPendingSwitchOrigin.trim()
    val initialServerOrigin = pendingOrigin.ifBlank { existing?.serverOrigin.orEmpty() }
    val isOfficialInitial = initialServerOrigin.isBlank() ||
        initialServerOrigin == OFFICIAL_WISLE_CLOUD_URL ||
        CloudGatewayClient.isLegacyOfficialServerUrl(initialServerOrigin)
    var useOfficial by rememberSaveable(pendingOrigin) {
        mutableStateOf(isOfficialInitial)
    }
    var customServerUrl by rememberSaveable(pendingOrigin) {
        mutableStateOf(if (isOfficialInitial) "" else initialServerOrigin)
    }
    var authTab by rememberSaveable(pendingOrigin) {
        mutableStateOf(if (pendingOrigin.isNotBlank() || vm.cloudPendingAuthUrl.isNotBlank()) "token" else "password")
    }
    var usernameOrEmail by rememberSaveable { mutableStateOf(existing?.user?.username.orEmpty()) }
    var password by rememberSaveable { mutableStateOf("") }
    var accessToken by rememberSaveable { mutableStateOf("") }
    var spaceOverride by rememberSaveable { mutableStateOf("") }
    var submitted by remember { mutableStateOf(false) }

    val targetServerUrl = if (useOfficial) OFFICIAL_WISLE_CLOUD_URL else customServerUrl.trim()

    LaunchedEffect(targetServerUrl) {
        vm.refreshCloudAuthProviders(targetServerUrl, editing = !useOfficial)
    }

    LaunchedEffect(vm.cloudAuthBusy, vm.cloudAuthError, vm.cloudSession) {
        if (submitted && !vm.cloudAuthBusy) {
            submitted = false
            if (vm.cloudAuthError.isBlank() && vm.cloudSession != null) {
                onDismiss()
            }
        }
    }

    NativeDialog(
        title = "登录云端空间",
        onDismiss = onDismiss,
        feedback = vm.cloudAuthError,
        feedbackHint = "官方云 · 自建服务器",
        actions = {
            val canProbe = !vm.cloudAuthBusy && targetServerUrl.isNotBlank()
            val canSubmit = !vm.cloudAuthBusy && targetServerUrl.isNotBlank() &&
                if (authTab == "password") usernameOrEmail.isNotBlank() && password.isNotBlank() else accessToken.isNotBlank()
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .border(1.dp, colors.borderL2, RoundedCornerShape(8.dp))
                            .clickable(enabled = canProbe, role = Role.Button) {
                                vm.probeCloudServer(targetServerUrl)
                            }
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "检测服务器",
                            color = if (canProbe) colors.labelPrimary else colors.labelCaption,
                            fontSize = 14.sp,
                            lineHeight = 20.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Box(Modifier.weight(1f)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (canSubmit) colors.buttonPrimaryFill else colors.bgModule)
                            .clickable(enabled = canSubmit, role = Role.Button) {
                                submitted = true
                                if (authTab == "password") {
                                    vm.signInCloudPassword(
                                        serverUrl = targetServerUrl,
                                        usernameOrEmail = usernameOrEmail,
                                        password = password,
                                        autoConnect = autoConnectOnSuccess,
                                    )
                                } else {
                                    vm.signInCloudToken(
                                        serverUrl = targetServerUrl,
                                        accessToken = accessToken,
                                        spaceId = spaceOverride,
                                        autoConnect = autoConnectOnSuccess,
                                    )
                                }
                            }
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (vm.cloudAuthBusy) {
                            CircularProgressIndicator(
                                Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = if (canSubmit) colors.labelPrimaryForeground else colors.labelPrimary,
                            )
                        } else {
                            Text(
                                text = if (autoConnectOnSuccess) "登录并直连" else "登录",
                                color = if (canSubmit) colors.labelPrimaryForeground else colors.labelCaption,
                                fontSize = 14.sp,
                                lineHeight = 20.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
        },
    ) {
        Text("服务器类型", color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CloudModeTab(
                label = "官方云（${OFFICIAL_WISLE_CLOUD_URL.removePrefix("https://")}）",
                selected = useOfficial,
                enabled = !vm.cloudAuthBusy,
                modifier = Modifier.weight(1f),
                onClick = { useOfficial = true },
            )
            CloudModeTab(
                label = "自建服务器",
                selected = !useOfficial,
                enabled = !vm.cloudAuthBusy,
                modifier = Modifier.weight(1f),
                onClick = { useOfficial = false },
            )
        }
        if (!useOfficial) {
            NativeField(
                value = customServerUrl,
                onValueChange = { customServerUrl = it },
                label = "自建服务器地址（https://…）",
                enabled = !vm.cloudAuthBusy,
            )
        }
        vm.cloudProbeInfo?.let { info ->
            Text(
                text = "已识别：${info.displayName}（${if (info.serverMode == "official") "官方云" else "自建服务器"} · ${info.authMethods.joinToString("/").ifBlank { "Bearer" }}）",
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(vertical = 2.dp),
            )
        }
        Spacer(Modifier.height(4.dp))
        Text("登录方式", color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CloudModeTab(
                label = "账号密码登录",
                selected = authTab == "password",
                enabled = !vm.cloudAuthBusy,
                modifier = Modifier.weight(1f),
                onClick = { authTab = "password" },
            )
            CloudModeTab(
                label = "访问令牌",
                selected = authTab == "token",
                enabled = !vm.cloudAuthBusy,
                modifier = Modifier.weight(1f),
                onClick = { authTab = "token" },
            )
        }
        Spacer(Modifier.height(4.dp))
        if (authTab == "password") {
            NativeField(
                value = usernameOrEmail,
                onValueChange = { usernameOrEmail = it },
                label = "Wisle 用户名或邮箱",
                enabled = !vm.cloudAuthBusy,
            )
            CloudPasswordField(
                value = password,
                onValueChange = { password = it },
                label = "登录密码",
                enabled = !vm.cloudAuthBusy,
            )
        } else {
            NativeField(
                value = accessToken,
                onValueChange = { accessToken = it },
                label = "Wisle 访问令牌",
                enabled = !vm.cloudAuthBusy,
                minLines = 2,
            )
            NativeField(
                value = spaceOverride,
                onValueChange = { spaceOverride = it },
                label = "默认空间 ID（可选）",
                enabled = !vm.cloudAuthBusy,
            )
        }
        when (val providers = vm.cloudProviders) {
            null -> Unit
            CloudProviders.Loading, CloudProviders.Unsupported -> Text(
                text = if (providers == CloudProviders.Loading) "正在加载第三方登录方式…" else "此服务器未提供第三方登录。",
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(top = 6.dp),
            )
            is CloudProviders.Failed -> NativeChoiceRow(
                label = "重试加载第三方登录",
                detail = providers.reason,
                enabled = !vm.cloudAuthBusy,
                onClick = { vm.refreshCloudAuthProviders(targetServerUrl) },
            )
            is CloudProviders.Ready -> if (providers.items.isNotEmpty()) {
                HorizontalDivider(color = colors.borderHair, modifier = Modifier.padding(vertical = 6.dp))
                Text("第三方账号快捷登录", color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
                for (provider in providers.items) {
                    NativeChoiceRow(
                        label = "使用 ${provider.name.ifBlank { provider.id }} 登录",
                        detail = "浏览器安全授权",
                        enabled = !vm.cloudAuthBusy,
                        onClick = { vm.startExternalCloudAuth(targetServerUrl, provider.id) },
                    )
                }
            }
        }
        if (vm.cloudPendingAuthUrl.isNotBlank()) {
            NativeChoiceRow(
                label = "重新打开授权页面",
                detail = "授权完成后将自动返回应用，也可切换访问令牌手动粘贴。",
                onClick = {
                    authTab = "token"
                    vm.openExternal(vm.cloudPendingAuthUrl)
                },
            )
        }
    }
}

@Composable
internal fun WisleCloudManageDialog(
    vm: DshViewModel,
    session: CloudSessionRecord,
    onOpenLogin: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = dsh()
    var confirmSignOut by remember { mutableStateOf(false) }

    LaunchedEffect(session.serverOrigin, session.activeSpaceId) {
        if (!vm.cloudBillingBusy) {
            vm.refreshCloudBilling(session.activeSpaceId)
        }
        if (!vm.cloudLinkedServersBusy) {
            vm.refreshCloudLinkedServers()
        }
        if (!vm.cloudDevicesBusy) {
            vm.refreshCloudDevices()
        }
    }

    val manageError = vm.cloudAuthError.ifBlank {
        if (vm.activeTargetKind == ActiveTargetKind.CLOUD) vm.chat.error else ""
    }
    NativeDialog(
        title = "云端空间",
        onDismiss = onDismiss,
        feedback = manageError,
        feedbackHint = "选择要直连或切换的云端空间。",
    ) {
        val userName = session.user?.displayName?.ifBlank { session.user?.username.orEmpty() }.orEmpty()
        Text(
            text = "${userName.ifBlank { "已登录账号" }} · ${session.serverDisplayName.ifBlank { session.serverOrigin }}",
            color = colors.labelSecondary,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
        CloudBillingInlineSummary(vm = vm, spaceId = session.activeSpaceId)
        CloudSubscriptionActionsBlock(vm = vm, session = session)
        WisleUnifiedTargetSwitcherCard(
            vm = vm,
            onOpenLogin = onOpenLogin,
            onSwitched = onDismiss,
        )
        WisleOnlineSharedDevicesCard(
            vm = vm,
            onEnterHub = {
                onDismiss()
                vm.connectCloudAccountHub()
            },
        )
        WisleLinkedServersCard(vm = vm, session = session, onOpenLogin = onOpenLogin)
        if (session.spaces.isEmpty()) {
            Text(
                text = "当前账号暂无空间，将连接默认工作区。",
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            )
        } else {
            for (space in session.spaces) {
                NativeChoiceRow(
                    label = space.name.ifBlank { space.id },
                    detail = spaceDescription(space, session.spaces),
                    selected = space.id == session.activeSpaceId,
                    onClick = {
                        onDismiss()
                        vm.connectCloudSpace(space.id)
                    },
                )
            }
        }
        HorizontalDivider(color = colors.borderHair, modifier = Modifier.padding(vertical = 4.dp))
        NativeChoiceRow(
            label = if (vm.cloudAuthBusy) "正在刷新空间…" else "刷新空间列表",
            enabled = !vm.cloudAuthBusy,
            onClick = { vm.refreshCloudAccount() },
        )
        NativeChoiceRow(
            label = "切换服务器或账号",
            onClick = onOpenLogin,
        )
        NativeChoiceRow(
            label = "退出 Wisle 账号",
            danger = true,
            onClick = { confirmSignOut = true },
        )
    }

    if (confirmSignOut) {
        CloudSignOutDialog(onDismiss = { confirmSignOut = false }) {
            confirmSignOut = false
            onDismiss()
            vm.signOutCloud()
        }
    }
}

@Composable
private fun CloudSignOutDialog(onDismiss: () -> Unit, onConfirm: () -> Unit) {
    NativeDialog(
        title = "退出 Wisle 账号？",
        onDismiss = onDismiss,
        actions = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { NativeChoiceRow("取消", onClick = onDismiss) }
                Box(Modifier.weight(1f)) { NativeChoiceRow("退出", danger = true, onClick = onConfirm) }
            }
        },
    ) {
        Text(
            text = "将断开云端空间并清除此设备的登录状态。已配对的电脑和本地设置不受影响。",
            color = dsh().labelSecondary,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
    }
}

@Composable
internal fun WisleAccountSettingsSection(vm: DshViewModel) {
    val colors = dsh()
    val session = vm.cloudSession
    var showLoginDialog by rememberSaveable { mutableStateOf(false) }
    var confirmSignOut by remember { mutableStateOf(false) }

    Row(
        Modifier.fillMaxWidth().padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            "Wisle 账号与云空间",
            color = colors.labelPrimary,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            fontWeight = FontWeight.Medium,
        )
        WisleInfoTip("Wisle 账号与云空间", INFO_WISLE_ACCOUNT)
    }

    val visibleError = vm.cloudAuthError.ifBlank {
        if (vm.activeTargetKind == ActiveTargetKind.CLOUD) vm.chat.error else ""
    }
    if (visibleError.isNotBlank()) {
        Text(
            text = visibleError,
            color = colors.error,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.error.copy(alpha = 0.08f))
                .padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }

    if (session == null) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.bgLayer2)
                .border(1.dp, colors.borderL2, RoundedCornerShape(12.dp))
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("未登录 Wisle 账号", color = colors.labelPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.buttonPrimaryFill)
                    .clickable(role = Role.Button) {
                        vm.cloudAuthError = ""
                        showLoginDialog = true
                    }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "登录 Wisle 账号",
                    color = colors.labelPrimaryForeground,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }
    } else {
        val activeSpace = session.spaces.find { it.id == session.activeSpaceId }
        val userName = session.user?.displayName?.ifBlank { session.user?.username.orEmpty() }.orEmpty()
            .ifBlank { "Wisle 用户" }
        val userMeta = listOfNotNull(
            session.user?.username?.takeIf { it.isNotBlank() && it != userName }?.let { "@$it" },
            session.user?.email?.takeIf { it.isNotBlank() },
            session.user?.authProvider?.takeIf { it.isNotBlank() }?.let { if (it == "password") "账号密码登录" else it },
        ).joinToString(" · ")
        val cloudConnected = vm.isCloudConnected && !vm.chat.offline
        val cloudSyncing = vm.activeTargetKind == ActiveTargetKind.CLOUD && (vm.connecting || vm.chat.loading) && !vm.chat.offline
        val cloudErrored = vm.activeTargetKind == ActiveTargetKind.CLOUD && (vm.chat.offline || vm.chat.error.isNotBlank())
        val statusText = when {
            cloudSyncing -> "连接状态：${vm.connectionStatus.ifBlank { "正在同步云端空间…" }}"
            cloudConnected -> if (session.serverOrigin.startsWith("http://")) "已连接云端空间 · 未加密" else "已连接云端空间 · 已加密"
            cloudErrored -> {
                val reason = vm.chat.error.ifBlank { vm.chat.connLabel }.ifBlank { "请重试或检查空间权限" }
                run {
                    wisleLogW("WisleCloud", "连接状态：已断开（$reason）")
                    "连接已断开，请重试或检查空间权限。"
                }
            }
            else -> "尚未直连，可在下方选择云端空间"
        }
        val statusColor = when {
            cloudConnected -> colors.buttonInfoFill
            cloudSyncing -> colors.warn
            cloudErrored -> colors.error
            else -> colors.labelTertiary
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.bgLayer2)
                .border(1.dp, colors.borderL2, RoundedCornerShape(12.dp))
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("当前账号", color = colors.labelTertiary, fontSize = 11.sp)
            Text(userName, color = colors.labelPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            if (userMeta.isNotBlank()) {
                Text(userMeta, color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
            }
            Spacer(Modifier.height(4.dp))
            Text(
                text = "服务器：${session.serverDisplayName.ifBlank { session.serverOrigin }}（${if (session.serverMode == "official") "官方云" else "自建服务器"} · ${session.serverOrigin}）",
                color = colors.labelSecondary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(statusColor))
                Text(
                    text = statusText,
                    color = statusColor,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
            activeSpace?.let {
                Text(
                    text = "当前空间：${it.name.ifBlank { it.id }}（${localizedSpaceRole(it.role)}）",
                    color = colors.labelSecondary,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        }

        LaunchedEffect(session.serverOrigin, session.activeSpaceId) {
            if (!vm.cloudBillingBusy) {
                vm.refreshCloudBilling(session.activeSpaceId)
            }
            if (!vm.cloudDevicesBusy) {
                vm.refreshCloudDevices()
            }
        }

        WisleOnlineSharedDevicesCard(
            vm = vm,
            showEmptyHint = true,
            onEnterHub = {
                vm.connectCloudAccountHub()
            },
        )

        WisleUnifiedTargetSwitcherCard(
            vm = vm,
            onOpenLogin = {
                vm.cloudAuthError = ""
                showLoginDialog = true
            },
            onSwitched = { vm.panel = "" },
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.bgLayer2)
                .border(1.dp, colors.borderL2, RoundedCornerShape(12.dp))
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("订阅算力与账号配额", color = colors.labelTertiary, fontSize = 11.sp)
            CloudBillingInlineSummary(vm = vm, spaceId = session.activeSpaceId)
            CloudSubscriptionActionsBlock(vm = vm, session = session)
        }

        WisleLinkedServersCard(
            vm = vm,
            session = session,
            onOpenLogin = {
                vm.cloudAuthError = ""
                showLoginDialog = true
            },
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.bgLayer2)
                .border(1.dp, colors.borderL2, RoundedCornerShape(12.dp))
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("云端空间", color = colors.labelSecondary, fontSize = 13.sp)
            if (session.spaces.isEmpty()) {
                Text(
                    text = "服务器未返回其他空间，将使用默认工作区。",
                    color = colors.labelTertiary,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier.padding(vertical = 4.dp),
                )
            } else {
                for (space in session.spaces) {
                    NativeChoiceRow(
                        label = space.name.ifBlank { space.id },
                        detail = spaceDescription(space, session.spaces),
                        selected = space.id == session.activeSpaceId,
                        enabled = !vm.selectingCloudSpace,
                        onClick = { vm.switchCloudSpace(space.id) },
                    )
                }
            }
            HorizontalDivider(color = colors.borderHair, modifier = Modifier.padding(vertical = 4.dp))
            if (cloudConnected) {
                NativeChoiceRow(
                    label = "断开当前云端连接",
                    onClick = { vm.leaveComputer() },
                )
            } else {
                NativeChoiceRow(
                    label = "直连当前云端空间",
                    onClick = {
                        vm.panel = ""
                        vm.connectCloudSpace(session.activeSpaceId)
                    },
                )
            }
            NativeChoiceRow(
                label = if (vm.cloudAuthBusy) "正在刷新空间…" else "刷新账号与空间",
                enabled = !vm.cloudAuthBusy,
                onClick = { vm.refreshCloudAccount() },
            )
            NativeChoiceRow(
                label = "切换服务器或重新登录",
                onClick = {
                    vm.cloudAuthError = ""
                    showLoginDialog = true
                },
            )
            NativeChoiceRow(
                label = "退出 Wisle 账号",
                danger = true,
                onClick = { confirmSignOut = true },
            )
        }
    }

    if (showLoginDialog) {
        val cloudConnected = vm.isCloudConnected && !vm.chat.offline
        WisleCloudLoginDialog(
            vm = vm,
            autoConnectOnSuccess = vm.activeTargetKind == ActiveTargetKind.CLOUD || (!cloudConnected && vm.route == Route.Connect),
            onDismiss = { showLoginDialog = false },
        )
    }

    if (confirmSignOut) {
        CloudSignOutDialog(onDismiss = { confirmSignOut = false }) {
            confirmSignOut = false
            vm.signOutCloud()
        }
    }
}

internal fun formatBillingCents(cents: Long?, currency: String = "USD"): String {
    if (cents == null) return "暂不可用"
    val amount = String.format(java.util.Locale.US, "%.2f", cents / 100.0)
    val code = currency.trim().uppercase()
    return when (code) {
        "CNY", "RMB" -> "¥$amount"
        "USD", "" -> "$$amount"
        else -> "$amount $code"
    }
}

internal fun formatSubscriptionPlanTier(sub: CloudSubscriptionSummary): String = when (sub.planId.trim().lowercase()) {
    "free" -> if (sub.allowCloudSandbox) "免费公测版" else "免费版"
    "pro" -> "Pro"
    "max" -> "Max"
    else -> sub.planName.ifBlank { sub.planId }.ifBlank { "免费版" }
}

private fun formatComputeHours(minutes: Long, divisor: Double): String {
    val safe = minutes.coerceAtLeast(0L)
    val hours = safe / divisor
    return if (hours % 1.0 == 0.0) {
        hours.toLong().toString()
    } else {
        String.format(java.util.Locale.US, "%.1f", hours)
    }
}

private fun formatSubscriptionExpiry(periodEndMs: Long?): String {
    if (periodEndMs == null) return ""
    return runCatching {
        java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.getDefault()).format(java.util.Date(periodEndMs))
    }.getOrDefault("")
}

private fun subscriptionStatusLabel(status: String): String = when (status.trim().lowercase()) {
    "active" -> "正常"
    "expired" -> "已过期"
    "canceled", "cancelled" -> "已取消"
    "past_due" -> "待续费"
    else -> status.ifBlank { "正常" }
}

internal fun localizedMachineSpec(machineSize: String): String = when (machineSize.trim()) {
    "m_2c4g" -> "2C/4G · 2x"
    "s_2c2g" -> "2C/2G · 1x"
    else -> "1C/2G · 1x"
}

private fun CloudSubscriptionSummary.hasPlanLimits() =
    enforcementEnabled || includedComputeMinutes > 0 || maxConcurrentSandboxes > 0 || remainingComputeMinutes > 0

internal fun cloudPlanBadge(sub: CloudSubscriptionSummary): String {
    val plan = formatSubscriptionPlanTier(sub)
    return when {
        !sub.hasPlanLimits() -> "算力由云端管理"
        !sub.allowCloudSandbox && sub.enforcementEnabled -> "$plan · 云沙箱 0 分钟"
        sub.includedComputeMinutes > 0 || sub.remainingComputeMinutes > 0 -> "$plan · 剩余 ${sub.remainingComputeMinutes} 分钟"
        else -> plan
    }
}

internal fun formatBillingSummaryLine(billing: CloudBillingSummary, includePlan: Boolean = true): String {
    val acct = billing.account
    val balance = formatBillingCents(acct.balanceCents, acct.currency)
    val used = formatBillingCents(acct.usedThisPeriodCents, acct.currency)
    val quota = acct.quotaLimitCents?.let { formatBillingCents(it, acct.currency) } ?: if (billing.quotaReported) "不限额" else "暂不可用"
    val sub = acct.subscription
    val suffix = when {
        acct.status == "quota_exceeded" -> " · 配额已超限"
        acct.status == "frozen" -> " · 已冻结"
        acct.status == "suspended" -> " · 账号已暂停"
        acct.status == "exhausted" -> " · 余额已用尽"
        sub?.status == "expired" -> " · 订阅已过期"
        else -> ""
    }
    if (sub == null || !includePlan || !sub.hasPlanLimits()) {
        if (sub?.paidBillingEnabled == false) {
            return "测试阶段免费提供（每 30 天重置 ${sub.includedComputeMinutes} 分钟）$suffix"
        }
        return "余额 $balance · 本期已用 $used / 配额 $quota$suffix"
    }
    val plan = formatSubscriptionPlanTier(sub)
    if (!sub.allowCloudSandbox && sub.enforcementEnabled) {
        return "$plan · 云沙箱 0 分钟（本地/自建免费） · 余额 $balance$suffix"
    }
    if (sub.includedComputeMinutes > 0L || sub.remainingComputeMinutes > 0L) {
        val h1 = formatComputeHours(sub.remainingComputeMinutes, 60.0)
        val h2 = formatComputeHours(sub.remainingComputeMinutes, 120.0)
        val specHours = if (sub.allowedMachineSizes == listOf("s_2c2g")) {
            "2C/2G ${h1}h"
        } else {
            "1C/2G ${h1}h · 2C/4G ${h2}h"
        }
        return if (!sub.paidBillingEnabled) {
            "$plan · 剩余 ${sub.remainingComputeMinutes} 分钟（$specHours） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}$suffix"
        } else {
            "$plan · 剩余 ${sub.remainingComputeMinutes} 分钟（$specHours） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 $balance$suffix"
        }
    }
    return if (!sub.paidBillingEnabled) {
        "$plan · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}$suffix"
    } else {
        "$plan · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 $balance · 本期已用 $used$suffix"
    }
}

@Composable
private fun CloudBillingInlineSummary(vm: DshViewModel, spaceId: String) {
    val colors = dsh()
    val billing = vm.cloudBillingSummary
    val paidBilling = billing?.account?.subscription?.paidBillingEnabled != false
    if (vm.cloudBillingError.isNotBlank()) {
        Text(
            text = vm.cloudBillingError,
            color = colors.error,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        )
    } else if (vm.cloudBillingBusy && billing == null) {
        Text(
            text = "正在查询云端配额…",
            color = colors.labelTertiary,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        )
    } else if (billing != null) {
        val sub = billing.account.subscription
        val owner = billing.account.ownerUserId
        val ownerLabel = when {
            owner.isBlank() -> "云端未提供归属信息"
            owner == vm.cloudSession?.user?.id -> "我的账号"
            else -> "空间所有者账号"
        }
        if (paidBilling) {
            Text("账单归属：$ownerLabel", Modifier.padding(horizontal = 8.dp), color = colors.labelSecondary, fontSize = 13.sp)
        }
        if (sub != null && !sub.hasPlanLimits()) {
            Text("未启用套餐限制，算力和并发由云端管理。", Modifier.padding(horizontal = 8.dp), color = colors.labelPrimary, fontSize = 13.sp)
        } else if (sub != null) {
            val planLabel = formatSubscriptionPlanTier(sub)
            val statusLabel = subscriptionStatusLabel(sub.status)
            val h1 = formatComputeHours(sub.remainingComputeMinutes, 60.0)
            val h2 = formatComputeHours(sub.remainingComputeMinutes, 120.0)
            val specSummary = if (sub.allowedMachineSizes == listOf("s_2c2g")) {
                "2C/2G ${h1}h"
            } else {
                "1C/2G ${h1}h · 2C/4G ${h2}h"
            }
            val computeDetail = when {
                !sub.allowCloudSandbox && sub.enforcementEnabled ->
                    "0 分钟（免费版仅限本地电脑与自建服务器）"
                sub.includedComputeMinutes > 0L || sub.remainingComputeMinutes > 0L -> {
                    val total = if (sub.includedComputeMinutes > 0L) "${sub.remainingComputeMinutes} / ${sub.includedComputeMinutes}" else sub.remainingComputeMinutes.toString()
                    "$total 分钟（$specSummary）"
                }
                sub.enforcementEnabled -> "0 分钟"
                else -> "自建模式不限时长"
            }
            Text(
                text = "当前方案：$planLabel（$statusLabel） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}",
                color = colors.labelPrimary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            )
            Text(
                text = "算力额度：$computeDetail",
                color = colors.labelSecondary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 1.dp),
            )
            val expiry = formatSubscriptionExpiry(sub.currentPeriodEndMs)
            if (expiry.isNotBlank()) {
                Text(
                    text = if (sub.paidBillingEnabled) "到期时间：$expiry" else "下次重置：$expiry",
                    color = colors.labelTertiary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    modifier = Modifier.padding(horizontal = 8.dp),
                )
            }
        }
        Text(
            text = formatBillingSummaryLine(billing, includePlan = false),
            color = if (billing.account.status == "quota_exceeded" || billing.account.status == "frozen") colors.error else colors.labelSecondary,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        )
        if (paidBilling) {
            for (item in billing.items.take(2)) {
                val sign = if ((item.amountCents ?: 0) > 0) "+" else ""
                val label = item.description.ifBlank { item.kind }
                Text(
                    text = "账单明细：$label（$sign${formatBillingCents(item.amountCents, item.currency)}）",
                    color = colors.labelTertiary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    modifier = Modifier.padding(horizontal = 8.dp),
                )
            }
        }
    }
    NativeChoiceRow(
        label = if (vm.cloudBillingBusy) (if (paidBilling) "正在刷新余额与配额…" else "正在刷新额度…") else (if (paidBilling) "刷新余额与配额" else "刷新沙箱额度"),
        enabled = !vm.cloudBillingBusy,
        onClick = { vm.refreshCloudBilling(spaceId) },
    )
}

@Composable
private fun CloudSubscriptionActionsBlock(vm: DshViewModel, session: CloudSessionRecord) {
    val sub = vm.cloudBillingSummary?.account?.subscription ?: return
    val colors = dsh()
    var redeemCode by rememberSaveable(session.serverOrigin, session.user?.id.orEmpty()) { mutableStateOf("") }
    var redeemSubmitted by remember { mutableStateOf(false) }

    LaunchedEffect(vm.cloudRedeemBusy, vm.cloudRedeemMessage, vm.cloudRedeemError) {
        if (redeemSubmitted && !vm.cloudRedeemBusy) {
            redeemSubmitted = false
            if (vm.cloudRedeemMessage.isNotBlank() && vm.cloudRedeemError.isBlank()) {
                redeemCode = ""
            }
        }
    }

    HorizontalDivider(color = colors.borderHair, modifier = Modifier.padding(vertical = 4.dp))
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 2.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!sub.paidBillingEnabled) {
            Text(
                text = "测试阶段暂不收费，也不开放兑换码：每 30 天免费提供 600 分钟 2C/2G 云端算力，下周期自动恢复。",
                color = colors.labelSecondary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        } else {
            if (session.activeSpaceId.isNotBlank() && !vm.isOwnedCloudSpace(session, session.activeSpaceId)) {
                Text(
                    text = "共享空间：兑换码将激活到个人账号，不影响此空间配额。",
                    color = colors.labelTertiary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                )
            }
            NativeField(
                value = redeemCode,
                onValueChange = {
                    redeemCode = it
                    vm.clearCloudRedeemFeedback()
                },
                label = "订阅兑换码（激活 Pro / Max）",
                enabled = !vm.cloudRedeemBusy,
            )
            val canRedeem = !vm.cloudRedeemBusy && redeemCode.isNotBlank()
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 44.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(if (canRedeem) colors.buttonPrimaryFill else colors.bgModule)
                    .clickable(enabled = canRedeem, role = Role.Button) {
                        redeemSubmitted = true
                        vm.redeemCloudSubscriptionCode(redeemCode, session.activeSpaceId)
                    }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                if (vm.cloudRedeemBusy) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = colors.labelPrimary,
                        )
                        Text(
                            text = "兑换激活中…",
                            color = colors.labelPrimary,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                } else {
                    Text(
                        text = "兑换激活",
                        color = if (canRedeem) colors.labelPrimaryForeground else colors.labelCaption,
                        fontSize = 13.sp,
                        lineHeight = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
            if (vm.cloudRedeemMessage.isNotBlank()) {
                Text(
                    text = vm.cloudRedeemMessage,
                    color = colors.buttonInfoFill,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
            if (vm.cloudRedeemError.isNotBlank()) {
                Text(
                    text = vm.cloudRedeemError,
                    color = colors.error,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        }

        val activeSpace = session.spaces.find { it.id == session.activeSpaceId }
        val fallbackSize = sub.defaultMachineSize?.takeIf { it.isNotBlank() }
            ?: sub.allowedMachineSizes.singleOrNull()
            ?: "s_1c2g"
        val rawSize = activeSpace?.sandboxMachineSize?.ifBlank { fallbackSize } ?: fallbackSize
        val currentSize = if (sub.enforcementEnabled && sub.allowedMachineSizes.isNotEmpty() && rawSize !in sub.allowedMachineSizes) {
            fallbackSize
        } else {
            rawSize
        }
        val role = activeSpace?.role.orEmpty().trim().lowercase()
        val isAdminOrOwner = role == "owner" || role == "admin"
        val canConfigure = activeSpace?.sandboxConfigAllowed ?: isAdminOrOwner
        val isBlockedFree = sub.enforcementEnabled && !sub.allowCloudSandbox
        val lockedSingleSpec = sub.enforcementEnabled && sub.allowedMachineSizes.size == 1 && currentSize == sub.allowedMachineSizes.first()
        val selectorEnabled = !vm.cloudSandboxConfigBusy && activeSpace != null && !isBlockedFree && canConfigure && !lockedSingleSpec

        Spacer(Modifier.height(2.dp))
        Text(
            text = "当前空间算力规格${activeSpace?.let { "（${it.name.ifBlank { it.id }}）" }.orEmpty()}",
            color = colors.labelSecondary,
            fontSize = 12.sp,
            lineHeight = 18.sp,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("s_1c2g" to "1C/2G · 1x", "s_2c2g" to "2C/2G · 1x", "m_2c4g" to "2C/4G · 2x").forEach { (sizeKey, sizeLabel) ->
                val sizeAllowed = !sub.enforcementEnabled ||
                    sub.allowedMachineSizes.isEmpty() ||
                    sizeKey in sub.allowedMachineSizes
                CloudModeTab(
                    label = sizeLabel,
                    selected = currentSize == sizeKey,
                    enabled = selectorEnabled && sizeAllowed,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        if (activeSpace != null && sizeKey != currentSize) {
                            vm.updateCloudSpaceSandboxConfig(sizeKey, activeSpace.id)
                        }
                    },
                )
            }
        }
        val specHint = when {
            isBlockedFree -> "当前方案仅支持本地与自建，激活兑换码后可调整。"
            activeSpace == null -> "请先选择云端空间"
            !canConfigure -> "无权修改此空间算力规格"
            vm.cloudSandboxConfigBusy -> "正在更新算力规格…"
            !sub.enforcementEnabled -> "未启用方案限制"
            sub.allowedMachineSizes == listOf("s_2c2g") -> "公测免费提供 2C/2G（1x）算力，按时长 1 倍扣减额度。"
            else -> "2C/4G 按 2 倍消耗算力时长"
        }
        Text(
            text = specHint,
            color = colors.labelTertiary,
            fontSize = 11.sp,
            lineHeight = 16.sp,
        )
        if (vm.cloudSandboxConfigMessage.isNotBlank()) {
            Text(
                text = vm.cloudSandboxConfigMessage,
                color = colors.buttonInfoFill,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        }
        if (vm.cloudSandboxConfigError.isNotBlank()) {
            Text(
                text = vm.cloudSandboxConfigError,
                color = colors.error,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        }
    }
}

private fun spaceDescription(space: CloudSpaceSummary, spaces: List<CloudSpaceSummary>): String {
    val description = "${localizedSpaceKind(space.kind)} · ${localizedSpaceRole(space.role)} · ${localizedMachineSpec(space.sandboxMachineSize)}"
    return if (spaces.any { it.name == space.name && it.id != space.id }) "$description · ${space.id}" else description
}

private fun localizedSpaceKind(kind: String): String = when (kind.lowercase()) {
    "personal" -> "个人空间"
    "team", "org", "organization" -> "团队空间"
    else -> kind
}

private fun localizedSpaceRole(role: String): String = when (role.lowercase()) {
    "owner" -> "所有者"
    "admin" -> "管理员"
    "member", "editor" -> "成员"
    "viewer", "guest" -> "访客"
    else -> role
}

@Composable
internal fun WisleOnlineSharedDevicesCard(
    vm: DshViewModel,
    showEmptyHint: Boolean = false,
    onEnterHub: () -> Unit,
) {
    val devices = vm.onlineSharedDevices
    if (devices.isEmpty() && !showEmptyHint) return
    val colors = dsh()
    val allDevices = vm.accountDevices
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
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = if (devices.isNotEmpty()) "同账号在线共享设备（${devices.size}）" else "同账号在线共享设备",
                color = colors.labelSecondary,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
            )
            if (vm.cloudDevicesBusy) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    color = colors.labelTertiary,
                    strokeWidth = 1.6.dp,
                )
            }
        }
        if (devices.isEmpty()) {
            Text(
                text = "暂无在线的共享电脑。请在桌面端「设置 → 账号」开启云端共享。",
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        } else {
            for (device in devices) {
                val displayName = formatDisambiguatedDeviceName(
                    rawName = device.rawDisplayName,
                    id = device.stableKey,
                    devices = allDevices.ifEmpty { devices },
                )
                val osLabel = formatCloudDevicePlatformLabel(device.platform)
                val detail = listOf(osLabel, "在线共享中 · 免扫码进入").filter { it.isNotBlank() }.joinToString(" · ")
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.bgLayer1)
                        .border(0.5.dp, colors.borderHair, RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button, onClick = onEnterHub)
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(colors.success),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = displayName.ifBlank { "在线电脑" },
                            color = colors.labelPrimary,
                            fontSize = 13.5.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = detail,
                            color = colors.labelTertiary,
                            fontSize = 11.5.sp,
                            lineHeight = 15.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    NativeIcon(NativeGlyph.ChevronRight, tint = colors.labelCaption, size = 14.dp)
                }
            }
        }
    }
}

@Composable
internal fun WisleOnlineSharedDevicesConnectBlock(
    vm: DshViewModel,
    dividerColor: Color,
) {
    val devices = vm.onlineSharedDevices
    if (devices.isEmpty()) return
    val palette = dsh()
    val c = palette.connection
    val allDevices = vm.accountDevices.ifEmpty { devices }
    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(dividerColor))
        Text(
            text = "同账号在线共享设备",
            color = c.muted,
            fontSize = 11.sp,
            lineHeight = 15.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.padding(start = 4.dp, top = 8.dp, bottom = 2.dp),
        )
        for (device in devices) {
            val displayName = formatDisambiguatedDeviceName(
                rawName = device.rawDisplayName,
                id = device.stableKey,
                devices = allDevices,
            )
            val osLabel = formatCloudDevicePlatformLabel(device.platform)
            val subtitle = listOf(osLabel, "在线共享 · 免扫码进入").filter { it.isNotBlank() }.joinToString(" · ")
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .dshClickable {
                        if (vm.connecting && vm.autoConnecting) vm.leaveComputer()
                        vm.connectCloudAccountHub()
                    }
                    .padding(horizontal = 4.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(palette.success),
                )
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = displayName.ifBlank { "在线电脑" },
                        color = c.ink,
                        fontSize = 13.5.sp,
                        lineHeight = 18.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = subtitle,
                        color = c.muted,
                        fontSize = 11.5.sp,
                        lineHeight = 15.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                CloudSourceBadge(
                    text = "云端",
                    maxWidth = 56.dp,
                )
            }
        }
    }
}

/**
 * Unified multi-origin Target & Server switcher (Paired Computers + Official Cloud Spaces + Linked Servers)
 * with live status indicators, inline reconnect, and >= 44dp touch targets.
 */
@Composable
internal fun WisleUnifiedTargetSwitcherCard(
    vm: DshViewModel,
    onOpenLogin: () -> Unit,
    onSwitched: () -> Unit = {},
) {
    val colors = dsh()
    val savedSessions = vm.savedCloudSessions
    val computers = vm.computers.sortedByDescending { it.savedAt }
    if (savedSessions.size <= 1 && computers.isEmpty()) return

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgLayer2)
            .border(1.dp, colors.borderL2, RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = "切换运行环境（保留各服务器登录态）",
            color = colors.labelSecondary,
            fontSize = 12.5.sp,
            lineHeight = 18.sp,
            fontWeight = FontWeight.Medium,
        )
        for (computer in computers) {
            val isCurrent = vm.isCurrentComputer(computer.serverId) && vm.route == Route.Chat
            val needsReconnect = isCurrent && vm.chat.offline
            val dotColor = when {
                needsReconnect -> colors.error
                isCurrent && vm.chat.loading -> colors.warn
                else -> colors.success
            }
            UnifiedTargetSwitcherRow(
                glyph = NativeGlyph.Monitor,
                glyphTint = colors.labelSecondary,
                title = computer.computerName.ifBlank { "已配对电脑" },
                subtitle = if (needsReconnect) "已配对电脑 · 已断开" else "已配对电脑",
                dotColor = dotColor,
                active = isCurrent,
                reconnectLabel = if (needsReconnect) "重连" else null,
                onClick = {
                    if (isCurrent) {
                        if (needsReconnect) vm.onForeground()
                    } else {
                        onSwitched()
                        vm.reopenComputer(computer.serverId)
                    }
                },
                onReconnect = { vm.onForeground() },
            )
        }
        for (saved in savedSessions) {
            val isOfficial = saved.serverMode == "official"
            val isCurrentOrigin = vm.cloudSession?.serverOrigin == saved.serverOrigin
            val isActiveCloud = isCurrentOrigin && vm.activeTargetKind == ActiveTargetKind.CLOUD && vm.route == Route.Chat
            val needsReconnect = isActiveCloud && vm.chat.offline
            val dotColor = when {
                needsReconnect -> colors.error
                isActiveCloud && (vm.connecting || vm.chat.loading) -> colors.warn
                isOfficial -> colors.buttonInfoFill
                else -> colors.success
            }
            val activeSpaceName = saved.spaces.find { it.id == saved.activeSpaceId }?.name?.ifBlank { saved.activeSpaceId }.orEmpty()
            val title = if (isOfficial) {
                activeSpaceName.ifBlank { saved.serverDisplayName.ifBlank { "Wisle 云端" } }
            } else {
                saved.serverDisplayName.ifBlank {
                    saved.serverOrigin.removePrefix("https://").removePrefix("http://").substringBefore('/')
                }
            }
            val groupLabel = if (isOfficial) "Wisle 云端" else "关联自建服务器"
            val subtitle = if (needsReconnect) "$groupLabel · 已断开" else "$groupLabel · 已登录"
            UnifiedTargetSwitcherRow(
                glyph = if (isOfficial) NativeGlyph.Cloud else NativeGlyph.Globe,
                glyphTint = if (isOfficial) colors.buttonInfoFill else colors.labelSecondary,
                title = title,
                subtitle = subtitle,
                dotColor = dotColor,
                active = isCurrentOrigin,
                reconnectLabel = if (needsReconnect) "重连" else null,
                onClick = {
                    if (isCurrentOrigin) {
                        if (needsReconnect) vm.onForeground()
                        else if (!isActiveCloud) {
                            onSwitched()
                            vm.connectCloudSpace(saved.resolvePreferredCloudSpaceId())
                        }
                    } else {
                        onSwitched()
                        if (!vm.switchSavedCloudOrigin(saved.serverOrigin, autoConnect = true)) {
                            onOpenLogin()
                        }
                    }
                },
                onReconnect = { vm.onForeground() },
            )
        }
    }
}

@Composable
private fun UnifiedTargetSwitcherRow(
    glyph: NativeGlyph,
    glyphTint: Color,
    title: String,
    subtitle: String,
    dotColor: Color,
    active: Boolean,
    reconnectLabel: String? = null,
    onClick: () -> Unit,
    onReconnect: (() -> Unit)? = null,
) {
    val colors = dsh()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (active) colors.accentSoft else colors.bgBase)
            .border(1.dp, if (active) colors.buttonInfoFill else colors.borderL2, RoundedCornerShape(10.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        NativeIcon(glyph, tint = glyphTint, size = 16.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = title,
                color = colors.labelPrimary,
                fontSize = 13.sp,
                lineHeight = 18.sp,
                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                color = colors.labelTertiary,
                fontSize = 11.sp,
                lineHeight = 15.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Box(Modifier.size(7.dp).clip(CircleShape).background(dotColor))
        if (!reconnectLabel.isNullOrBlank() && onReconnect != null) {
            Box(
                modifier = Modifier
                    .widthIn(min = 44.dp)
                    .heightIn(min = 44.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.bgLayer2)
                    .border(1.dp, colors.borderL2, RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button, onClick = onReconnect)
                    .padding(horizontal = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = reconnectLabel,
                    color = colors.labelPrimary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }
    }
}
