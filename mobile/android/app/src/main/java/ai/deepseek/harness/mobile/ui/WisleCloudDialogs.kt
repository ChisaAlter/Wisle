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

private fun infoWisleAccount(copy: CloudScreenText) = copy.text(
    "登录 Wisle 账号后，无需扫码即可访问云端空间，以及同账号下在线共享电脑的会话、文件夹与大肥鱼。\n• Wisle 账号与 DeepSeek 模型账号相互独立\n• 退出登录不会影响已配对的本地电脑与本机设置",
    "Sign in to Wisle to access cloud spaces and sessions, folders, and bots on computers shared with the same account—no QR scan required.\n• Wisle and DeepSeek model accounts are separate.\n• Signing out does not affect paired local computers or local settings.",
)

@Composable
internal fun WisleCloudSpaceRow(
    vm: DshViewModel,
    session: CloudSessionRecord,
    onManage: () -> Unit,
) {
    val copy = CloudScreenText.current()
    val palette = dsh()
    val c = palette.connection
    val activeSpace = session.spaces.find { it.id == session.activeSpaceId }
    val spaceTitle = activeSpace?.name?.ifBlank { activeSpace.id }
        ?: session.activeSpaceId.ifBlank { copy.text("云端空间", "Cloud space") }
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
                    text = copy.text("取消", "Cancel"),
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
                    text = copy.text("管理", "Manage"),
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
    val copy = CloudScreenText.current()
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
        title = copy.text("登录云端空间", "Sign in to cloud space"),
        onDismiss = onDismiss,
        feedback = vm.cloudAuthError,
        feedbackHint = copy.text("官方云 · 自建服务器", "Official cloud · Self-hosted server"),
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
                            text = copy.text("检测服务器", "Check server"),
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
                                text = if (autoConnectOnSuccess) copy.text("登录并直连", "Sign in & connect") else copy.text("登录", "Sign in"),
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
        Text(copy.text("服务器类型", "Server type"), color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CloudModeTab(
                label = copy.text("官方云（${OFFICIAL_WISLE_CLOUD_URL.removePrefix("https://")}）", "Official cloud (${OFFICIAL_WISLE_CLOUD_URL.removePrefix("https://")})"),
                selected = useOfficial,
                enabled = !vm.cloudAuthBusy,
                modifier = Modifier.weight(1f),
                onClick = { useOfficial = true },
            )
            CloudModeTab(
                label = copy.text("自建服务器", "Self-hosted server"),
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
                label = copy.text("自建服务器地址（https://…）", "Self-hosted server URL (https://…)"),
                enabled = !vm.cloudAuthBusy,
            )
        }
        vm.cloudProbeInfo?.let { info ->
            Text(
                text = copy.text("已识别：${info.displayName}（${if (info.serverMode == "official") "官方云" else "自建服务器"} · ${info.authMethods.joinToString("/").ifBlank { "Bearer" }}）", "Detected: ${info.displayName} (${if (info.serverMode == "official") "Official cloud" else "Self-hosted server"} · ${info.authMethods.joinToString("/").ifBlank { "Bearer" }})"),
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(vertical = 2.dp),
            )
        }
        Spacer(Modifier.height(4.dp))
        Text(copy.text("登录方式", "Sign-in method"), color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CloudModeTab(
                label = copy.text("账号密码登录", "Username and password"),
                selected = authTab == "password",
                enabled = !vm.cloudAuthBusy,
                modifier = Modifier.weight(1f),
                onClick = { authTab = "password" },
            )
            CloudModeTab(
                label = copy.text("访问令牌", "Access token"),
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
                label = copy.text("Wisle 用户名或邮箱", "Wisle username or email"),
                enabled = !vm.cloudAuthBusy,
            )
            CloudPasswordField(
                value = password,
                onValueChange = { password = it },
                label = copy.text("登录密码", "Password"),
                enabled = !vm.cloudAuthBusy,
            )
        } else {
            NativeField(
                value = accessToken,
                onValueChange = { accessToken = it },
                label = copy.text("Wisle 访问令牌", "Wisle access token"),
                enabled = !vm.cloudAuthBusy,
                minLines = 2,
            )
            NativeField(
                value = spaceOverride,
                onValueChange = { spaceOverride = it },
                label = copy.text("默认空间 ID（可选）", "Default space ID (optional)"),
                enabled = !vm.cloudAuthBusy,
            )
        }
        when (val providers = vm.cloudProviders) {
            null -> Unit
            CloudProviders.Loading, CloudProviders.Unsupported -> Text(
                text = if (providers == CloudProviders.Loading) copy.text("正在加载第三方登录方式…", "Loading sign-in providers…") else copy.text("此服务器未提供第三方登录。", "This server does not provide third-party sign-in."),
                color = colors.labelTertiary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(top = 6.dp),
            )
            is CloudProviders.Failed -> NativeChoiceRow(
                label = copy.text("重试加载第三方登录", "Retry loading sign-in providers"),
                detail = providers.reason,
                enabled = !vm.cloudAuthBusy,
                onClick = { vm.refreshCloudAuthProviders(targetServerUrl) },
            )
            is CloudProviders.Ready -> if (providers.items.isNotEmpty()) {
                HorizontalDivider(color = colors.borderHair, modifier = Modifier.padding(vertical = 6.dp))
                Text(copy.text("第三方账号快捷登录", "Third-party sign-in"), color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
                for (provider in providers.items) {
                    NativeChoiceRow(
                        label = copy.text("使用 ${provider.name.ifBlank { provider.id }} 登录", "Sign in with ${provider.name.ifBlank { provider.id }}"),
                        detail = copy.text("浏览器安全授权", "Secure authorization in browser"),
                        enabled = !vm.cloudAuthBusy,
                        onClick = { vm.startExternalCloudAuth(targetServerUrl, provider.id) },
                    )
                }
            }
        }
        if (vm.cloudPendingAuthUrl.isNotBlank()) {
            NativeChoiceRow(
                label = copy.text("重新打开授权页面", "Reopen authorization page"),
                detail = copy.text("授权完成后请切回访问令牌登录并粘贴令牌。", "After authorization, return to access-token sign-in and paste the token."),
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
    val copy = CloudScreenText.current()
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
        title = copy.text("云端空间", "Cloud space"),
        onDismiss = onDismiss,
        feedback = manageError,
        feedbackHint = copy.text("选择要直连或切换的云端空间。", "Choose a cloud space to connect to or switch to."),
    ) {
        val userName = session.user?.displayName?.ifBlank { session.user?.username.orEmpty() }.orEmpty()
        Text(
            text = "${userName.ifBlank { copy.text("已登录账号", "Signed-in account") }} · ${session.serverDisplayName.ifBlank { session.serverOrigin }}",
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
                text = copy.text("当前账号暂无空间，将连接默认工作区。", "This account has no spaces. The default workspace will be connected."),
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
            label = if (vm.cloudAuthBusy) copy.text("正在刷新空间…", "Refreshing spaces…") else copy.text("刷新空间列表", "Refresh space list"),
            enabled = !vm.cloudAuthBusy,
            onClick = { vm.refreshCloudAccount() },
        )
        NativeChoiceRow(
            label = copy.text("切换服务器或账号", "Switch server or account"),
            onClick = onOpenLogin,
        )
        NativeChoiceRow(
            label = copy.text("退出 Wisle 账号", "Sign out of Wisle"),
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
    val copy = CloudScreenText.current()
    NativeDialog(
        title = copy.text("退出 Wisle 账号？", "Sign out of Wisle?"),
        onDismiss = onDismiss,
        actions = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { NativeChoiceRow(copy.text("取消", "Cancel"), onClick = onDismiss) }
                Box(Modifier.weight(1f)) { NativeChoiceRow(copy.text("退出", "Sign out"), danger = true, onClick = onConfirm) }
            }
        },
    ) {
        Text(
            text = copy.text("将断开云端空间并清除此设备的登录状态。已配对的电脑和本地设置不受影响。", "This disconnects the cloud space and clears this device's sign-in state. Paired computers and local settings are unaffected."),
            color = dsh().labelSecondary,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
    }
}

@Composable
internal fun WisleAccountSettingsSection(vm: DshViewModel) {
    val copy = CloudScreenText.current()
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
            copy.text("Wisle 账号与云空间", "Wisle account & cloud spaces"),
            color = colors.labelPrimary,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            fontWeight = FontWeight.Medium,
        )
        WisleInfoTip(copy.text("Wisle 账号与云空间", "Wisle account & cloud spaces"), infoWisleAccount(copy))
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
            Text(copy.text("未登录 Wisle 账号", "Not signed in to Wisle"), color = colors.labelPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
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
                    text = copy.text("登录 Wisle 账号", "Sign in to Wisle"),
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
            .ifBlank { copy.text("Wisle 用户", "Wisle user") }
        val userMeta = listOfNotNull(
            session.user?.username?.takeIf { it.isNotBlank() && it != userName }?.let { "@$it" },
            session.user?.email?.takeIf { it.isNotBlank() },
            session.user?.authProvider?.takeIf { it.isNotBlank() }?.let { if (it == "password") copy.text("账号密码登录", "Username and password") else it },
        ).joinToString(" · ")
        val cloudConnected = vm.isCloudConnected && !vm.chat.offline
        val cloudSyncing = vm.activeTargetKind == ActiveTargetKind.CLOUD && (vm.connecting || vm.chat.loading) && !vm.chat.offline
        val cloudErrored = vm.activeTargetKind == ActiveTargetKind.CLOUD && (vm.chat.offline || vm.chat.error.isNotBlank())
        val statusText = when {
            cloudSyncing -> copy.text("连接状态：${vm.connectionStatus.ifBlank { "正在同步云端空间…" }}", "Connection: ${vm.connectionStatus.ifBlank { "Syncing cloud space…" }}")
            cloudConnected -> if (session.serverOrigin.startsWith("http://")) copy.text("已连接云端空间 · 未加密", "Cloud connected · Unencrypted") else copy.text("已连接云端空间 · 已加密", "Cloud connected · Encrypted")
            cloudErrored -> {
                val reason = vm.chat.error.ifBlank { vm.chat.connLabel }.ifBlank { copy.text("请重试或检查空间权限", "Retry or check space permissions") }
                run {
                    wisleLogW("WisleCloud", "connection disconnected ($reason)")
                    copy.text("连接已断开，请重试或检查空间权限。", "Disconnected. Retry or check space permissions.")
                }
            }
            else -> copy.text("尚未直连，可在下方选择云端空间", "Not connected. Choose a cloud space below.")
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
            Text(copy.text("当前账号", "Account"), color = colors.labelTertiary, fontSize = 11.sp)
            Text(userName, color = colors.labelPrimary, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            if (userMeta.isNotBlank()) {
                Text(userMeta, color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
            }
            Spacer(Modifier.height(4.dp))
            Text(
                text = copy.text("服务器：${session.serverDisplayName.ifBlank { session.serverOrigin }}（${if (session.serverMode == "official") "官方云" else "自建服务器"} · ${session.serverOrigin}）", "Server: ${session.serverDisplayName.ifBlank { session.serverOrigin }} (${if (session.serverMode == "official") "Official cloud" else "Self-hosted server"} · ${session.serverOrigin})"),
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
                    text = copy.text("当前空间：${it.name.ifBlank { it.id }}（${localizedSpaceRole(it.role)}）", "Current space: ${it.name.ifBlank { it.id }} (${localizedSpaceRole(it.role, copy)})"),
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
            Text(copy.text("订阅算力与账号配额", "Subscription compute & account quota"), color = colors.labelTertiary, fontSize = 11.sp)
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
            Text(copy.text("云端空间", "Cloud spaces"), color = colors.labelSecondary, fontSize = 13.sp)
            if (session.spaces.isEmpty()) {
                Text(
                    text = copy.text("服务器未返回其他空间，将使用默认工作区。", "The server returned no other spaces. The default workspace will be used."),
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
                    label = copy.text("断开当前云端连接", "Disconnect cloud space"),
                    onClick = { vm.leaveComputer() },
                )
            } else {
                NativeChoiceRow(
                    label = copy.text("直连当前云端空间", "Connect to cloud space"),
                    onClick = {
                        vm.panel = ""
                        vm.connectCloudSpace(session.activeSpaceId)
                    },
                )
            }
            NativeChoiceRow(
                label = if (vm.cloudAuthBusy) copy.text("正在刷新空间…", "Refreshing spaces…") else copy.text("刷新账号与空间", "Refresh account & spaces"),
                enabled = !vm.cloudAuthBusy,
                onClick = { vm.refreshCloudAccount() },
            )
            NativeChoiceRow(
                label = copy.text("切换服务器或重新登录", "Switch server or sign in again"),
                onClick = {
                    vm.cloudAuthError = ""
                    showLoginDialog = true
                },
            )
            NativeChoiceRow(
                label = copy.text("退出 Wisle 账号", "Sign out of Wisle"),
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
    if (cents == null) return CloudScreenText.current().text("暂不可用", "Unavailable")
    val amount = String.format(java.util.Locale.US, "%.2f", cents / 100.0)
    val code = currency.trim().uppercase()
    return when (code) {
        "CNY", "RMB" -> "¥$amount"
        "USD", "" -> "$$amount"
        else -> "$amount $code"
    }
}

internal fun formatSubscriptionPlanTier(sub: CloudSubscriptionSummary): String = formatSubscriptionPlanTier(sub, CloudScreenText.current())

private fun formatSubscriptionPlanTier(sub: CloudSubscriptionSummary, copy: CloudScreenText): String = when (sub.planId.trim().lowercase()) {
    "free" -> if (sub.allowCloudSandbox) copy.text("免费公测版", "Free beta") else copy.text("免费版", "Free")
    "pro" -> "Pro"
    "max" -> "Max"
    else -> sub.planName.ifBlank { sub.planId }.ifBlank { copy.text("免费版", "Free") }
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

private fun subscriptionStatusLabel(status: String, copy: CloudScreenText): String = when (status.trim().lowercase()) {
    "active" -> copy.text("正常", "Active")
    "expired" -> copy.text("已过期", "Expired")
    "canceled", "cancelled" -> copy.text("已取消", "Canceled")
    "past_due" -> copy.text("待续费", "Past due")
    else -> status.ifBlank { copy.text("正常", "Active") }
}

internal fun localizedMachineSpec(machineSize: String): String = when (machineSize.trim()) {
    "m_2c4g" -> "2C/4G · 2x"
    "s_2c2g" -> "2C/2G · 1x"
    else -> "1C/2G · 1x"
}

private fun CloudSubscriptionSummary.hasPlanLimits() =
    enforcementEnabled || includedComputeMinutes > 0 || maxConcurrentSandboxes > 0 || remainingComputeMinutes > 0

internal fun cloudPlanBadge(sub: CloudSubscriptionSummary): String {
    val copy = CloudScreenText.current()
    val plan = formatSubscriptionPlanTier(sub, copy)
    return when {
        !sub.hasPlanLimits() -> copy.text("算力由云端管理", "Compute managed by cloud")
        !sub.allowCloudSandbox && sub.enforcementEnabled -> copy.text("$plan · 云沙箱 0 分钟", "$plan · 0 cloud sandbox minutes")
        sub.includedComputeMinutes > 0 || sub.remainingComputeMinutes > 0 -> copy.text("$plan · 剩余 ${sub.remainingComputeMinutes} 分钟", "$plan · ${sub.remainingComputeMinutes} minutes remaining")
        else -> plan
    }
}

internal fun formatBillingSummaryLine(billing: CloudBillingSummary, includePlan: Boolean = true): String {
    val copy = CloudScreenText.current()
    val acct = billing.account
    val balance = formatBillingCents(acct.balanceCents, acct.currency)
    val used = formatBillingCents(acct.usedThisPeriodCents, acct.currency)
    val quota = acct.quotaLimitCents?.let { formatBillingCents(it, acct.currency) } ?: if (billing.quotaReported) copy.text("不限额", "Unlimited") else copy.text("暂不可用", "Unavailable")
    val sub = acct.subscription
    val suffix = when {
        acct.status == "quota_exceeded" -> copy.text(" · 配额已超限", " · Quota exceeded")
        acct.status == "frozen" -> copy.text(" · 已冻结", " · Frozen")
        acct.status == "suspended" -> copy.text(" · 账号已暂停", " · Account suspended")
        acct.status == "exhausted" -> copy.text(" · 余额已用尽", " · Balance depleted")
        sub?.status == "expired" -> copy.text(" · 订阅已过期", " · Subscription expired")
        else -> ""
    }
    if (sub == null || !includePlan || !sub.hasPlanLimits()) {
        if (sub?.paidBillingEnabled == false) {
            return copy.text("测试阶段免费提供（每 30 天重置 ${sub.includedComputeMinutes} 分钟）$suffix", "Free during testing (${sub.includedComputeMinutes} minutes reset every 30 days)$suffix")
        }
        return copy.text("余额 $balance · 本期已用 $used / 配额 $quota$suffix", "Balance $balance · Used this period $used / quota $quota$suffix")
    }
    val plan = formatSubscriptionPlanTier(sub, copy)
    if (!sub.allowCloudSandbox && sub.enforcementEnabled) {
        return copy.text("$plan · 云沙箱 0 分钟（本地/自建免费） · 余额 $balance$suffix", "$plan · 0 cloud sandbox minutes (local/self-hosted is free) · Balance $balance$suffix")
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
            copy.text("$plan · 剩余 ${sub.remainingComputeMinutes} 分钟（$specHours） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}$suffix", "$plan · ${sub.remainingComputeMinutes} minutes remaining ($specHours) · Concurrent ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}$suffix")
        } else {
            copy.text("$plan · 剩余 ${sub.remainingComputeMinutes} 分钟（$specHours） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 $balance$suffix", "$plan · ${sub.remainingComputeMinutes} minutes remaining ($specHours) · Concurrent ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · Balance $balance$suffix")
        }
    }
    return if (!sub.paidBillingEnabled) {
        copy.text("$plan · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}$suffix", "$plan · Concurrent ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}$suffix")
    } else {
        copy.text("$plan · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · 余额 $balance · 本期已用 $used$suffix", "$plan · Concurrent ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes} · Balance $balance · Used this period $used$suffix")
    }
}

@Composable
private fun CloudBillingInlineSummary(vm: DshViewModel, spaceId: String) {
    val copy = CloudScreenText.current()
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
            text = copy.text("正在查询云端配额…", "Checking cloud quota…"),
            color = colors.labelTertiary,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        )
    } else if (billing != null) {
        val sub = billing.account.subscription
        val owner = billing.account.ownerUserId
        val ownerLabel = when {
            owner.isBlank() -> copy.text("云端未提供归属信息", "Ownership not provided by cloud")
            owner == vm.cloudSession?.user?.id -> copy.text("我的账号", "My account")
            else -> copy.text("空间所有者账号", "Space owner's account")
        }
        if (paidBilling) {
            Text(copy.text("账单归属：$ownerLabel", "Billing owner: $ownerLabel"), Modifier.padding(horizontal = 8.dp), color = colors.labelSecondary, fontSize = 13.sp)
        }
        if (sub != null && !sub.hasPlanLimits()) {
            Text(copy.text("未启用套餐限制，算力和并发由云端管理。", "Plan limits are disabled; compute and concurrency are managed by the cloud."), Modifier.padding(horizontal = 8.dp), color = colors.labelPrimary, fontSize = 13.sp)
        } else if (sub != null) {
            val planLabel = formatSubscriptionPlanTier(sub, copy)
            val statusLabel = subscriptionStatusLabel(sub.status, copy)
            val h1 = formatComputeHours(sub.remainingComputeMinutes, 60.0)
            val h2 = formatComputeHours(sub.remainingComputeMinutes, 120.0)
            val specSummary = if (sub.allowedMachineSizes == listOf("s_2c2g")) {
                "2C/2G ${h1}h"
            } else {
                "1C/2G ${h1}h · 2C/4G ${h2}h"
            }
            val computeDetail = when {
                !sub.allowCloudSandbox && sub.enforcementEnabled ->
                    copy.text("0 分钟（免费版仅限本地电脑与自建服务器）", "0 minutes (Free is limited to local computers and self-hosted servers)")
                sub.includedComputeMinutes > 0L || sub.remainingComputeMinutes > 0L -> {
                    val total = if (sub.includedComputeMinutes > 0L) "${sub.remainingComputeMinutes} / ${sub.includedComputeMinutes}" else sub.remainingComputeMinutes.toString()
                    copy.text("$total 分钟（$specSummary）", "$total minutes ($specSummary)")
                }
                sub.enforcementEnabled -> copy.text("0 分钟", "0 minutes")
                else -> copy.text("自建模式不限时长", "Unlimited in self-hosted mode")
            }
            Text(
                text = copy.text("当前方案：$planLabel（$statusLabel） · 并发 ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}", "Current plan: $planLabel ($statusLabel) · Concurrent ${sub.activeSandboxes}/${sub.maxConcurrentSandboxes}"),
                color = colors.labelPrimary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            )
            Text(
                text = copy.text("算力额度：$computeDetail", "Compute allowance: $computeDetail"),
                color = colors.labelSecondary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 1.dp),
            )
            val expiry = formatSubscriptionExpiry(sub.currentPeriodEndMs)
            if (expiry.isNotBlank()) {
                Text(
                    text = if (sub.paidBillingEnabled) copy.text("到期时间：$expiry", "Expires: $expiry") else copy.text("下次重置：$expiry", "Resets: $expiry"),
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
                    text = copy.text("账单明细：$label（$sign${formatBillingCents(item.amountCents, item.currency)}）", "Billing item: $label ($sign${formatBillingCents(item.amountCents, item.currency)})"),
                    color = colors.labelTertiary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    modifier = Modifier.padding(horizontal = 8.dp),
                )
            }
        }
    }
    NativeChoiceRow(
        label = if (vm.cloudBillingBusy) (if (paidBilling) copy.text("正在刷新余额与配额…", "Refreshing balance & quota…") else copy.text("正在刷新额度…", "Refreshing allowance…")) else (if (paidBilling) copy.text("刷新余额与配额", "Refresh balance & quota") else copy.text("刷新沙箱额度", "Refresh sandbox allowance")),
        enabled = !vm.cloudBillingBusy,
        onClick = { vm.refreshCloudBilling(spaceId) },
    )
}

@Composable
private fun CloudSubscriptionActionsBlock(vm: DshViewModel, session: CloudSessionRecord) {
    val sub = vm.cloudBillingSummary?.account?.subscription ?: return
    val colors = dsh()
    val copy = CloudScreenText.current()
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
                text = copy.text("测试阶段暂不收费，也不开放兑换码：每 30 天免费提供 600 分钟 2C/2G 云端算力，下周期自动恢复。", "Free during testing; redemption codes are unavailable. 600 minutes of 2C/2G cloud compute are provided every 30 days and reset automatically."),
                color = colors.labelSecondary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        } else {
            if (session.activeSpaceId.isNotBlank() && !vm.isOwnedCloudSpace(session, session.activeSpaceId)) {
                Text(
                    text = copy.text("共享空间：兑换码将激活到个人账号，不影响此空间配额。", "Shared space: the code applies to your personal account and does not affect this space's quota."),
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
                label = copy.text("订阅兑换码（激活 Pro / Max）", "Subscription code (activate Pro / Max)"),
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
                            text = copy.text("兑换激活中…", "Activating…"),
                            color = colors.labelPrimary,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                } else {
                    Text(
                        text = copy.text("兑换激活", "Redeem"),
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
            text = copy.text("当前空间算力规格${activeSpace?.let { "（${it.name.ifBlank { it.id }}）" }.orEmpty()}", "Compute size for this space${activeSpace?.let { " (${it.name.ifBlank { it.id }})" }.orEmpty()}"),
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
            isBlockedFree -> copy.text("当前方案仅支持本地与自建，激活兑换码后可调整。", "This plan only supports local and self-hosted use. Redeem a code to change it.")
            activeSpace == null -> copy.text("请先选择云端空间", "Select a cloud space first")
            !canConfigure -> copy.text("无权修改此空间算力规格", "You do not have permission to change this space's compute size")
            vm.cloudSandboxConfigBusy -> copy.text("正在更新算力规格…", "Updating compute size…")
            !sub.enforcementEnabled -> copy.text("未启用方案限制", "Plan limits are disabled")
            sub.allowedMachineSizes == listOf("s_2c2g") -> copy.text("公测免费提供 2C/2G（1x）算力，按时长 1 倍扣减额度。", "The beta provides free 2C/2G (1x) compute; allowance is deducted at 1x duration.")
            else -> copy.text("2C/4G 按 2 倍消耗算力时长", "2C/4G uses compute time at 2x")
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
    val copy = CloudScreenText.current()
    val description = "${localizedSpaceKind(space.kind, copy)} · ${localizedSpaceRole(space.role, copy)} · ${localizedMachineSpec(space.sandboxMachineSize)}"
    return if (spaces.any { it.name == space.name && it.id != space.id }) "$description · ${space.id}" else description
}

private fun localizedSpaceKind(kind: String, copy: CloudScreenText = CloudScreenText.current()): String = when (kind.lowercase()) {
    "personal" -> copy.text("个人空间", "Personal space")
    "team", "org", "organization" -> copy.text("团队空间", "Team space")
    else -> kind
}

private fun localizedSpaceRole(role: String, copy: CloudScreenText = CloudScreenText.current()): String = when (role.lowercase()) {
    "owner" -> copy.text("所有者", "Owner")
    "admin" -> copy.text("管理员", "Admin")
    "member", "editor" -> copy.text("成员", "Member")
    "viewer", "guest" -> copy.text("访客", "Guest")
    else -> role
}

@Composable
internal fun WisleOnlineSharedDevicesCard(
    vm: DshViewModel,
    showEmptyHint: Boolean = false,
    onEnterHub: () -> Unit,
) {
    val copy = CloudScreenText.current()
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
                text = if (devices.isNotEmpty()) copy.text("同账号在线共享设备（${devices.size}）", "Online shared devices (${devices.size})") else copy.text("同账号在线共享设备", "Online shared devices"),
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
                text = copy.text("暂无在线的共享电脑。请在桌面端「设置 → 账号」开启云端共享。", "No shared computers are online. Enable cloud sharing in desktop Settings → Account."),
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
                val detail = listOf(osLabel, copy.text("在线共享中 · 免扫码进入", "Shared online · No QR scan needed")).filter { it.isNotBlank() }.joinToString(" · ")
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
                            text = displayName.ifBlank { copy.text("在线电脑", "Online computer") },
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
    val copy = CloudScreenText.current()
    val devices = vm.onlineSharedDevices
    if (devices.isEmpty()) return
    val palette = dsh()
    val c = palette.connection
    val allDevices = vm.accountDevices.ifEmpty { devices }
    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(dividerColor))
        Text(
            text = copy.text("同账号在线共享设备", "Online shared devices"),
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
            val subtitle = listOf(osLabel, copy.text("在线共享 · 免扫码进入", "Shared online · No QR scan needed")).filter { it.isNotBlank() }.joinToString(" · ")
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
                        text = displayName.ifBlank { copy.text("在线电脑", "Online computer") },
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
                    text = copy.text("云端", "Cloud"),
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
            text = "切换运行环境",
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
