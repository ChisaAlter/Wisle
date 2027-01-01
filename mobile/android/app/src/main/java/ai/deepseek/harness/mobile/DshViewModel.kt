package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.store.DeviceStore
import ai.deepseek.harness.mobile.ui.*
import android.content.ComponentCallbacks2
import android.os.Build
import androidx.compose.runtime.*
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.*
import java.util.Base64
import java.util.UUID
import ai.deepseek.harness.mobile.wisleLogW

enum class Route { Connect, Permission, Scan, Chat }
enum class ActiveTargetKind { NONE, COMPUTER, CLOUD }

internal sealed interface CloudProviders {
    data object Loading : CloudProviders
    data object Unsupported : CloudProviders
    data class Failed(val reason: String) : CloudProviders
    data class Ready(val items: List<CloudAuthProvider>) : CloudProviders
}

private fun parseExtraIceServers(store: DeviceStore): List<IceServerConfig> =
    try { IceServerConfigCodec.parseUserInput(store.iceConfigJson) } catch (_: Exception) { emptyList() }

@Immutable
internal data class HostSettingNamespace(
    val ns: String,
    val revision: Long,
    val value: JsonObject,
    val base: JsonObject = obj(),
    val user: JsonObject = obj(),
    val schema: JsonObject = obj(),
    val secrets: List<JsonObject> = emptyList(),
)

@Immutable
internal data class HostCredentialState(
    val ref: String,
    val configured: Boolean,
    val source: String = "",
    val writable: Boolean = true,
)

class DshViewModel(
    internal val store: DeviceStore,
    internal val savedStateHandle: SavedStateHandle? = null,
    internal val deferInitialStoreLoad: Boolean = false,
    internal val attentionNotifier: AttentionNotifier = NoOpAttentionNotifier,
    internal val createClient: (Offer, SavedComputer?, String, (SavedComputer) -> Unit, (JsonObject) -> Unit, (String) -> Unit) -> RelayClient =
        { offer, saved, device, persist, mux, name ->
            RelayClient(offer, saved, device, persist, mux, name, extraIceServers = parseExtraIceServers(store))
        },
) : ViewModel() {
    constructor(
        deviceStore: DeviceStore,
        webRtcPeerFactory: WebRtcPeerFactory?,
        savedStateHandle: SavedStateHandle? = null,
        deferInitialStoreLoad: Boolean = false,
        attentionNotifier: AttentionNotifier = NoOpAttentionNotifier,
    ) : this(
        store = deviceStore,
        savedStateHandle = savedStateHandle,
        deferInitialStoreLoad = deferInitialStoreLoad,
        createClient = { offer, saved, device, persist, mux, name ->
            RelayClient(
                offer = offer,
                saved = saved,
                deviceName = device,
                persist = persist,
                onMux = mux,
                onComputerName = name,
                webRtcPeerFactory = webRtcPeerFactory,
                extraIceServers = parseExtraIceServers(deviceStore),
            )
        },
        attentionNotifier = attentionNotifier,
    )
    internal var routeState by mutableStateOf(Route.Connect)
    var route: Route
        get() = routeState
        set(value) {
            routeState = value
            savedStateHandle?.set(KEY_ROUTE, value.name)
        }
    var paste by mutableStateOf("")
    var error by mutableStateOf("")
    var connecting by mutableStateOf(false)
        internal set
    var autoConnecting by mutableStateOf(false)
        internal set
    var connectionStatus by mutableStateOf("")
        internal set
    var transportMode by mutableStateOf<TransportMode?>(null)
        internal set
    var computerConnectionHints by mutableStateOf<Map<String, String>>(emptyMap())
        internal set
    var cloudConnectionHint by mutableStateOf("")
        internal set
    var iceConfigJson by mutableStateOf(if (deferInitialStoreLoad) "" else store.iceConfigJson)
        internal set
    val canRetryConnection get() = route == Route.Connect && !connecting && (lastConnectionOffer != null || lastCloudSpaceId.isNotBlank()) && !authenticationRejected
    val selectedComputerId get() = selectedServer
    fun isCurrentComputer(serverId: String) = activeTargetKind == ActiveTargetKind.COMPUTER && selectedServer == serverId
    var activeTargetKind by mutableStateOf(ActiveTargetKind.NONE)
        internal set
    val isCloudConnected: Boolean
        get() = cloudSession != null &&
            activeTargetKind == ActiveTargetKind.CLOUD &&
            route == Route.Chat &&
            !chat.offline &&
            client?.connected == true
    internal val cloudViewer: Boolean
        get() {
            if (activeTargetKind != ActiveTargetKind.CLOUD) return false
            val live = (client as? CloudGatewayClient)?.lastHelloAck?.takeIf { it.spaceId == lastCloudSpaceId }
            val role = live?.role ?: cloudSession?.spaces?.find { it.id == lastCloudSpaceId }?.role
            return role == "viewer"
        }
    internal fun readOnlyReason(session: NativeSession?) = when {
        cloudViewer -> "你在这个空间只有查看权限，不能发送消息或审批。"
        session?.readOnly == true -> "只读会话"
        else -> ""
    }
    internal val storageJson = Json { ignoreUnknownKeys = true; coerceInputValues = true }
    internal val computerSerializer = ListSerializer(SavedComputer.serializer())
    var cloudSession by mutableStateOf(if (deferInitialStoreLoad) null else readCloudSession())
        internal set
    var savedCloudSessions by mutableStateOf(if (deferInitialStoreLoad) emptyList() else readSavedCloudSessions())
        internal set
    var cloudAuthBusy by mutableStateOf(false)
        internal set
    var cloudAuthError by mutableStateOf("")
    var cloudProbeInfo by mutableStateOf<CloudServerInfo?>(null)
        internal set
    internal var cloudProviders by mutableStateOf<CloudProviders?>(null)
        internal set
    internal var providerOrigin: String? = null
    internal var providerJob: Job? = null
    var cloudPendingAuthUrl by mutableStateOf("")
        internal set
    internal val pendingExternalOAuthByState = linkedMapOf<String, PendingExternalOAuthState>()
    internal val pendingExternalOAuth: PendingExternalOAuthState?
        get() = pendingExternalOAuthByState.values.lastOrNull()
    internal var nowMsProvider: () -> Long = { System.currentTimeMillis() }
    var cloudBillingSummary by mutableStateOf<CloudBillingSummary?>(null)
        internal set
    var cloudBillingBusy by mutableStateOf(false)
        internal set
    var cloudBillingError by mutableStateOf("")
        internal set
    var cloudRedeemBusy by mutableStateOf(false)
        internal set
    var cloudRedeemError by mutableStateOf("")
        internal set
    var cloudRedeemMessage by mutableStateOf("")
        internal set
    var cloudSandboxConfigBusy by mutableStateOf(false)
        internal set
    var cloudSandboxConfigError by mutableStateOf("")
        internal set
    var cloudSandboxConfigMessage by mutableStateOf("")
        internal set
    var cloudLinkedServers by mutableStateOf<List<CloudLinkedServer>>(emptyList())
        internal set
    var cloudLinkedServersEnabled by mutableStateOf(false)
        internal set
    var cloudLinkedServersCached by mutableStateOf(false)
        internal set
    var cloudLinkedServersIssuer by mutableStateOf("")
        internal set
    var cloudLinkedServersBusy by mutableStateOf(false)
        internal set
    var cloudLinkedServersError by mutableStateOf("")
        internal set
    var cloudLinkedServerMessage by mutableStateOf("")
        internal set
    var cloudLinkedServerSecret by mutableStateOf<CloudLinkedServerSecretResult?>(null)
        internal set
    var cloudPendingSwitchOrigin by mutableStateOf("")
        internal set
    var accountDevices by mutableStateOf<List<CloudSharedDevice>>(emptyList())
        internal set
    var onlineSharedDevices by mutableStateOf<List<CloudSharedDevice>>(emptyList())
        internal set
    var cloudDevicesBusy by mutableStateOf(false)
        internal set
    internal var cloudDevicesSeq = 0L
    internal val knownOnlinePeerNames = mutableMapOf<String, String>()
    internal val offlinePeerMachineIds = mutableSetOf<String>()
    internal var peerPresenceSeq = 0L
    internal val peerOfflineSeq = mutableMapOf<String, Long>()
    internal var botsState by mutableStateOf(NativeBotsUiState())
        internal set
    internal var botsRefreshJob: Job? = null
    internal var botsEventDebounceJob: Job? = null
    internal var botsEventUnsubscribe: (() -> Unit)? = null
    internal var cloudBillingSeq = 0L
    internal var cloudRedeemSeq = 0L
    internal var cloudSandboxConfigSeq = 0L
    internal var cloudAccountRefreshSeq = 0L
    internal var manualAccountRefreshSeq = 0L
    internal var cloudAccountEpoch = 0L
    internal val unnamedCloudLogin by lazy { UUID.randomUUID().toString() }
    internal var cloudLinkedServersSeq = 0L
    internal var cloudLinkedServersActionSeq = 0L
    internal data class PatchedSpaceFields(
        val sandboxMachineSize: String,
        val sandboxMachineSizeExplicit: Boolean?,
        val sandboxConfigAllowed: Boolean?,
    )
    internal val cloudSpacePatchSeq = mutableMapOf<String, Long>()
    internal val cloudSpacePatchedFields = mutableMapOf<String, PatchedSpaceFields>()
    internal val defaultCloudApi by lazy { OkHttpCloudGatewayApi() }
    internal var customCloudApi: CloudGatewayApi? = null
    internal var cloudApi: CloudGatewayApi
        get() = customCloudApi ?: defaultCloudApi
        set(value) { customCloudApi = value }
    internal val cloudAuthRefreshCoordinator = CloudAuthRefreshCoordinator(
        apiProvider = { cloudApi },
        readSession = { cloudSession ?: readCloudSession() },
        readEpoch = { cloudAccountEpoch },
        commitSession = { updated -> persistCloudSession(updated, activate = true) },
        readSessionForOrigin = { origin -> savedCloudSessionForOriginImpl(origin) },
        commitSessionForOrigin = { updated, activate -> persistCloudSession(updated, activate = activate) },
        onOriginAuthInvalid = { origin, revokedRefreshToken, expectedEpoch, err ->
            handleCloudRefreshAuthInvalid(origin, revokedRefreshToken, expectedEpoch, err)
        },
    )
    internal var createCloudClient: (CloudSessionRecord, (JsonObject) -> Unit, (CloudHelloAck) -> Unit) -> MobileSessionTransport = { session, mux, ack ->
        CloudGatewayClient(
            serverUrl = session.serverOrigin,
            accessToken = session.accessToken,
            spaceId = session.activeSpaceId,
            onMux = mux,
            onSpaceAck = ack,
            onProfileUpdated = { updatedUser, _ ->
                viewModelScope.launch {
                    val latest = cloudSession ?: return@launch
                    if (isSameCloudAccountSession(latest, session)) {
                        val mergedUser = mergeCloudUserSummary(latest.user, updatedUser)
                        if (mergedUser != latest.user) {
                            persistCloudSession(latest.copy(user = mergedUser, savedAt = System.currentTimeMillis()))
                        }
                    }
                }
            },
            onSubscriptionUpdated = { _ ->
                viewModelScope.launch {
                    val latest = cloudSession ?: return@launch
                    if (isSameCloudAccountSession(latest, session)) {
                        cloudBillingSummary = null
                        refreshCloudBilling(latest.activeSpaceId)
                    }
                }
            },
        )
    }
    internal var pasteExpandedState by mutableStateOf(savedStateHandle?.get<Boolean>(KEY_PASTE_EXPANDED) ?: false)
    var pasteExpanded: Boolean
        get() = pasteExpandedState
        internal set(value) {
            pasteExpandedState = value
            savedStateHandle?.set(KEY_PASTE_EXPANDED, value)
        }
    var pasteFocusRequestId by mutableLongStateOf(0L)
        internal set
    var scheme by mutableStateOf(if (deferInitialStoreLoad) "" else store.scheme)
    internal var externalUrl by mutableStateOf("")
    internal var chatState by mutableStateOf(NativeChatState())
    internal var chat: NativeChatState
        get() = chatState
        internal set(value) {
            chatState = value
            savedStateHandle?.set(KEY_SESSION_ID, value.sessionId)
        }
    internal var uiOwnerEpoch by mutableStateOf("0:0")
        internal set
    internal var spaceSwitchCounter = 0L
    internal var selectingCloudSpace by mutableStateOf(false)
        internal set
    internal var workspaces by mutableStateOf(emptyList<NativeWorkspace>())
        internal set
    internal var allSessions by mutableStateOf(emptyList<NativeSession>())
    internal var returnedSessionIds: Map<String, String> = emptyMap()
        internal set
    internal var catalogBlankSessions = emptyList<NativeSession>()
    internal var mentionFiles by mutableStateOf(emptyList<String>())
        internal set
    internal var mentionFilesSessionId = ""
    internal var mentionSessions by mutableStateOf(emptyList<NativeMentionSession>())
        internal set
    internal var mentionSessionsSessionId = ""
    internal var dynamicPermissionsServer = ""
    internal var dynamicPermissions = emptyList<NativePermissionOption>()
    internal var agentPresets by mutableStateOf(emptyList<NativeAgentPreset>())
        internal set
    internal var agentPresetUnavailable by mutableStateOf<Map<String, NativeAgentPreset>>(emptyMap())
        internal set
    internal var presetsLoading = false
    internal var hostSettingsLoadedServer = ""

    internal var subagentList by mutableStateOf(emptyList<NativeSession>())
        internal set
    internal val sessionGitCache = mutableMapOf<String, Pair<String, Int>>()
    internal var presetsLoadedServer = ""
    internal var presetsChatSettingLoadedServer = ""
    internal var selectedAgentPresetId by mutableStateOf("")
    internal var newDirectoryName by mutableStateOf("")
    internal var sessionRevision = 0L
    internal var panelRevision = 0L
    internal var panelValue by mutableStateOf("")
    internal var panel: String
        get() = panelValue
        set(value) {
            if (panelValue != value) { panelRevision++; panelError = "" }
            panelValue = value
            savedStateHandle?.set(KEY_PANEL, value)
        }
    internal var settingsSectionState by mutableStateOf(savedStateHandle?.get<String>(KEY_SETTINGS_SECTION).orEmpty())
    internal var settingsSection: String
        get() = settingsSectionState
        set(value) {
            settingsSectionState = value
            savedStateHandle?.set(KEY_SETTINGS_SECTION, value)
        }
    internal var desktopReturnPanel by mutableStateOf("")
    internal var hostSettingsNamespaces by mutableStateOf<List<HostSettingNamespace>>(emptyList())
        internal set
    internal var hostSettingsWritable by mutableStateOf(true)
        internal set
    internal var hostSettingsLoading by mutableStateOf(false)
        internal set
    internal var hostSettingsBusy by mutableStateOf(false)
        internal set
    internal var hostSettingsError by mutableStateOf("")
        internal set
    internal var hostSettingsNotice by mutableStateOf("")
        internal set
    internal var hostCredentials by mutableStateOf<Map<String, HostCredentialState>>(emptyMap())
        internal set
    internal var modelCatalogDirty = false
    internal var focusedInputKeyState by mutableStateOf(savedStateHandle?.get<String>(KEY_FOCUSED_INPUT).orEmpty())
    internal var focusedInputKey: String
        get() = focusedInputKeyState
        set(value) {
            focusedInputKeyState = value
            savedStateHandle?.set(KEY_FOCUSED_INPUT, value)
        }
    internal val _trimMemoryEvents = MutableSharedFlow<Int>(extraBufferCapacity = 8)
    val trimMemoryEvents: SharedFlow<Int> = _trimMemoryEvents.asSharedFlow()
    internal var memoryTrimTick by mutableIntStateOf(0)
        internal set
    internal var panelError by mutableStateOf("")
        internal set
    internal var panelData by mutableStateOf(obj())
        internal set
    internal var panelBusy by mutableStateOf(false)
    internal data class PendingArchiveConfirmation(
        val sessionId: String,
        val title: String,
        val activity: List<ArchiveActivityEntry>,
        val remainingIds: List<String> = emptyList(),
        val archivedCount: Int = 0,
        val notice: String = "",
    )
    internal var pendingArchiveConfirm by mutableStateOf<PendingArchiveConfirmation?>(null)
        internal set
    internal var gitRemaining by mutableStateOf(emptyList<String>())
        internal set
    internal var gitCompleted by mutableStateOf(emptyList<String>())
        internal set
    internal var gitNeedsRefresh by mutableStateOf(false)
        internal set
    internal var gitCommitRevision by mutableIntStateOf(0)
        internal set
    internal var gitReview by mutableStateOf(false)
        internal set
    internal var gitDraftTitle by mutableStateOf("")
    internal var gitDraftBody by mutableStateOf("")
    internal var gitDraftCandidate by mutableStateOf<JsonObject?>(null)
        internal set
    internal var gitReviewEpoch = -1L
    internal var gitReviewRevision = 0L
    internal var gitPayload = obj()
    internal var gitSession = ""
    internal var gitRunEpoch = -1L
    internal var gitRoot = ""
    var computers by mutableStateOf(if (deferInitialStoreLoad) emptyList() else readComputers())
        internal set
    val hasRememberedComputer get() = computers.isNotEmpty()
    internal var legacyMigrationRequired by mutableStateOf(
        if (deferInitialStoreLoad) false else (!store.nativeMigrationDone && store.webAppUrl.isNotEmpty()),
    )
    val needsLegacyMigration get() = legacyMigrationRequired
    internal var storeReady by mutableStateOf(!deferInitialStoreLoad)
    val storeInitialized: Boolean get() = storeReady
    internal var client: MobileSessionTransport? = null
    internal var _selectedServer by mutableStateOf(
        if (deferInitialStoreLoad) savedStateHandle?.get<String>(KEY_SELECTED_SERVER).orEmpty() else store.selectedComputer,
    )
    val selectedServer: String get() = _selectedServer
    internal fun updateSelectedServer(value: String) {
        _selectedServer = value
        savedStateHandle?.set(KEY_SELECTED_SERVER, value)
    }
    @Volatile internal var generation = 0L
    internal var connectionJob: Job? = null
    internal var observerJob: Job? = null
    internal var pollJob: Job? = null
    internal var networkProbeJob: Job? = null
    internal var probingClient: MobileSessionTransport? = null
    internal var lastProbeEpoch = -1L
    internal var lastProbeSuccessNs = 0L
    internal var foreground = true
    internal val foregroundFlow = MutableStateFlow(true)
    internal val retryWakeup = Channel<Unit>(Channel.CONFLATED)
    internal var reconnectEnabled = false
    internal var startupHandled = false
    internal var lastConnectionOffer: Offer? = null
    internal var lastCloudSpaceId: String = ""
    internal var authenticationRejected = false
    internal var catalogReady = false
    internal var catalogDirty = false
    internal var catalogSyncEpoch: Long? = null
    internal var refreshingHistory = false
    internal var historyDirty = false
    internal var recentMuxActivity = false
    internal var pendingRestoredRoute = savedStateHandle?.get<String>(KEY_ROUTE).orEmpty()
    internal var pendingRestoredPanel = savedStateHandle?.get<String>(KEY_PANEL).orEmpty()
    internal var pendingRestoredSessionId = savedStateHandle?.get<String>(KEY_SESSION_ID).orEmpty()
    internal var pendingRestoredServer = savedStateHandle?.get<String>(KEY_SELECTED_SERVER).orEmpty()
    internal var pendingNotificationSessionId = ""
    internal var pendingNotificationOwner = ""
    internal var draftSaveJob: Job? = null
    internal val imageDrafts = LinkedHashMap<String, List<NativeImage>>(MAX_IMAGE_DRAFTS, 0.75f, true)
    internal val fileDrafts = LinkedHashMap<String, List<NativeFileAttachment>>(MAX_IMAGE_DRAFTS, 0.75f, true)
    internal data class PendingPrompt(
        val requestId: String,
        val text: String,
        val images: List<NativeImage>,
        val files: List<NativeFileAttachment>,
        val mode: String,
        val editMessageSeq: Long? = null,
    )
    internal val unconfirmedPrompts = LinkedHashMap<String, PendingPrompt>(16, 0.75f, true)
    internal val historyImages = LinkedHashMap<String, NativeImage>(MAX_HISTORY_IMAGES, 0.75f, true)
    internal val historyImageReads = mutableMapOf<String, Deferred<Result<JsonObject>>>()
    internal var history: List<JsonObject> = emptyList()
    internal var beforeSeq: Long? = null
    internal val liveApprovals = linkedMapOf<Pair<String, String>, NativeApproval>()
    internal val resolvedApprovals = mutableSetOf<Pair<String, String>>()
    internal val liveQuestions = linkedMapOf<Pair<String, String>, NativeUserQuestion>()
    internal val resolvedQuestions = mutableSetOf<Pair<String, String>>()
    internal val results = SessionResults()
    // Until a timeline binds, the default foreground view follows the latest turn.
    internal var visibleTail: Boolean? = null
    internal val pendingReads = mutableMapOf<String, Long>()
    internal data class CachedNextPrompt(val sessionId: String, val seq: Long, val text: String, val sourceSeq: Long)
    internal val nextPromptCache = LinkedHashMap<String, CachedNextPrompt>(16, 0.75f, true)
    internal val settledNextPrompts = LinkedHashMap<Pair<String, Long>, Boolean>(32, 0.75f, true)
    internal var nextPromptJob: Job? = null
    internal var draftData = if (deferInitialStoreLoad) obj() else readDraftData()
    internal val desktop = NativeDesktopController(viewModelScope,
        owner = { "$uiOwnerEpoch/$sessionRevision/${chat.sessionId}" }, sessionId = { chat.sessionId }, cwd = { currentSession()?.cwd.orEmpty() },
        host = { method, payload ->
            check(!chat.offline && !chat.loading && catalogReady) { "连接已断开或正在同步，请重新连接或等待同步完成后重试。" }
            (client ?: error("请先连接电脑")).host(method, payload)
        }, git = { method, payload ->
            check(!chat.offline && !chat.loading && catalogReady) { "连接已断开或正在同步，请重新连接或等待同步完成后重试。" }
            val root = currentSession()?.cwd?.takeIf { it.isNotBlank() } ?: error("当前会话没有文件夹")
            (client ?: error("请先连接电脑")).git(method, root, payload)
        }, accountConnection = {
            val connection = client ?: error("请先连接电脑")
            val invoke: suspend (String, JsonObject) -> JsonElement = { method, payload -> connection.host(method, payload) }
            invoke
        }, onConfigChanged = {
            onDesktopConfigChanged()
        }, sessionRpc = { type, payload ->
            check(!chat.offline && !chat.loading && catalogReady) { "连接已断开或正在同步，请重新连接或等待同步完成后重试。" }
            (client ?: error("请先连接电脑")).sessionRpc(type, payload)
        }, sendSessionMessage = { message ->
            (client ?: error("连接已断开，命令未发送，请重连后重试。")).sendSessionMessage(message)
        }, sendBinaryFrame = { frame ->
            (client ?: error("连接已断开，命令未发送，请重连后重试。")).sendBinaryFrame(frame)
        }, registerTerminalFrameListener = { listener ->
            client?.addTerminalFrameListener(listener) ?: {}
        })
    internal fun openDesktop(section: String, initialPath: String = "", returnTo: String = "") {
        desktopReturnPanel = returnTo
        panel = "desktop"
        desktop.open(section, initialPath)
    }
    init {
        if (!deferInitialStoreLoad) {
            store.clearLegacyHttpCredentials()
            store.recoveryNotice.takeIf { it.isNotBlank() }?.let { error = it }
            hydrateCachedLinkedServers(cloudSession, readCachedLinkedServers())
            pendingExternalOAuthByState.putAll(readPersistedPendingExternalOAuth())
        }
        if (pendingRestoredRoute == Route.Chat.name && pendingRestoredPanel.isNotBlank()) {
            panelValue = pendingRestoredPanel
        }
    }
    internal val chatStateLock = Any()
    internal fun update(transform: NativeChatState.() -> NativeChatState) {
        synchronized(chatStateLock) {
            chat = chat.transform().copy(seq = chat.seq + 1)
        }
    }
    internal fun report(message: String, tone: FeedbackTone = FeedbackTone.Info) {
        update { copy(banner = message, bannerTone = tone) }
    }
    internal fun action(work: suspend (MobileSessionTransport, Long) -> Unit) {
        val connection = client ?: return
        val epoch = generation
        viewModelScope.launch {
            try { work(connection, epoch) } catch (failure: Throwable) {
                if ((failure !is CancellationException || failure is TimeoutCancellationException) && epoch == generation) {
                    if (!handlePossiblePeerOfflineError(failure)) {
                        report(formatRpcError(failure, "电脑没有响应，请确认桌面端在线后重试。"), FeedbackTone.Error)
                    }
                }
            }
        }
    }

    // ---- Cloud account, auth, billing, redeem, sandbox config ----
    internal fun isOwnedCloudSpace(session: CloudSessionRecord?, spaceId: String = session?.activeSpaceId.orEmpty()): Boolean = isOwnedCloudSpaceImpl(session, spaceId)
    fun savedCloudSessionForOrigin(origin: String): CloudSessionRecord? = savedCloudSessionForOriginImpl(origin)
    fun switchSavedCloudOrigin(origin: String, autoConnect: Boolean = true): Boolean = switchSavedCloudOriginImpl(origin, autoConnect)
    fun handleOAuthCallbackUri(uriString: String?): Boolean = handleOAuthCallbackUriImpl(uriString)
    fun handleDeepLink(action: String?, dataString: String?) {
        if (action == PairingIntent.ACTION_VIEW && handleOAuthCallbackUri(dataString)) return
        openPairingLink(action, dataString)
    }
    fun refreshCloudAuthProviders(serverUrl: String, editing: Boolean = false) = refreshCloudAuthProvidersImpl(serverUrl, editing)
    fun startExternalCloudAuth(serverUrl: String, providerId: String) = startExternalCloudAuthImpl(serverUrl, providerId)
    fun refreshCloudBilling(spaceId: String = cloudSession?.activeSpaceId.orEmpty()) = refreshCloudBillingImpl(spaceId)
    fun probeCloudServer(serverUrl: String) = probeCloudServerImpl(serverUrl)
    fun signInCloudPassword(serverUrl: String, usernameOrEmail: String, password: String, autoConnect: Boolean = true) = signInCloudPasswordImpl(serverUrl, usernameOrEmail, password, autoConnect)
    fun signInCloudToken(serverUrl: String, accessToken: String, spaceId: String = "", autoConnect: Boolean = true) = signInCloudTokenImpl(serverUrl, accessToken, spaceId, autoConnect)
    fun refreshCloudAccount() = refreshCloudAccountImpl()
    fun signOutCloud() = signOutCloudImpl()
    fun clearCloudRedeemFeedback() = clearCloudRedeemFeedbackImpl()
    fun clearCloudSandboxConfigFeedback() = clearCloudSandboxConfigFeedbackImpl()
    fun redeemCloudSubscriptionCode(code: String, spaceId: String = cloudSession?.activeSpaceId.orEmpty()) = redeemCloudSubscriptionCodeImpl(code, spaceId)
    fun updateCloudSpaceSandboxConfig(machineSize: String, spaceId: String = cloudSession?.activeSpaceId.orEmpty()) = updateCloudSpaceSandboxConfigImpl(machineSize, spaceId)

    // ---- Cloud linked servers, spaces, devices & peer presence ----
    fun refreshCloudLinkedServers() = refreshCloudLinkedServersImpl()
    fun createCloudLinkedServer(name: String, serverOrigin: String, allowAnyWisleUser: Boolean = false, oidcProviderId: String = "wisle") = createCloudLinkedServerImpl(name, serverOrigin, allowAnyWisleUser, oidcProviderId)
    fun updateCloudLinkedServer(id: String, name: String? = null, serverId: String? = null, allowAnyWisleUser: Boolean? = null) = updateCloudLinkedServerImpl(id, name, serverId, allowAnyWisleUser)
    fun rotateCloudLinkedServerSecret(id: String) = rotateCloudLinkedServerSecretImpl(id)
    fun deleteCloudLinkedServer(id: String) = deleteCloudLinkedServerImpl(id)
    fun dismissCloudLinkedServerSecret() = dismissCloudLinkedServerSecretImpl()
    fun switchToCloudLinkedServer(serverOrigin: String, oidcProviderId: String = "wisle") = switchToCloudLinkedServerImpl(serverOrigin, oidcProviderId)
    fun prepareSwitchToOfficialCloud() = prepareSwitchToOfficialCloudImpl()
    fun switchToOfficialCloud(): Boolean = switchToOfficialCloudImpl()
    fun switchCloudSpace(spaceId: String) = switchCloudSpaceImpl(spaceId)
    fun refreshCloudDevices() = refreshCloudDevicesImpl()
    internal fun resolveAccountHubSpaceId(session: CloudSessionRecord? = cloudSession): String = resolveAccountHubSpaceIdImpl(session)
    fun connectCloudAccountHub() = connectCloudAccountHubImpl()
    internal fun applyAccountDevicesSnapshot(nextDevices: List<CloudSharedDevice>, fromLiveGateway: Boolean) = applyAccountDevicesSnapshotImpl(nextDevices, fromLiveGateway)
    internal fun handlePeerOffline(machineId: String, explicitHostName: String = "") = handlePeerOfflineImpl(machineId, explicitHostName)

    // ---- Connection, pairing, relay, lifecycle & network recovery ----
    internal fun openExternal(url: String) = openExternalImpl(url)
    suspend fun loadDeferredInit(ioDispatcher: CoroutineDispatcher = Dispatchers.IO) = loadDeferredInitImpl(ioDispatcher)
    fun start() = startImpl()
    fun connectFromPaste() = connectFromPasteImpl()
    fun openSettings() = openSettingsImpl()
    fun beginPairing() = beginPairingImpl()
    fun cancelConnecting() = cancelConnectingImpl()
    fun retryConnection() = retryConnectionImpl()
    fun updatePasteExpanded(expanded: Boolean) = updatePasteExpandedImpl(expanded)
    fun openPasteEntry() = openPasteEntryImpl()
    fun onScanned(raw: String) = onScannedImpl(raw)
    fun pair(text: String) = pairImpl(text)
    fun openPairingLink(action: String?, dataString: String?) = openPairingLinkImpl(action, dataString)
    fun reopenComputer(serverId: String = selectedServer, automatic: Boolean = false) = reopenComputerImpl(serverId, automatic)
    fun leaveComputer() = leaveComputerImpl()
    fun forgetComputer(serverId: String) = forgetComputerImpl(serverId)
    fun connectCloudSpace(spaceId: String = "", preserveTasks: Boolean = false, automatic: Boolean = false) = connectCloudSpaceImpl(spaceId, preserveTasks, automatic)
    fun onForeground() = onForegroundImpl()
    fun onBackground() = onBackgroundImpl()
    fun onNetworkAvailable() = onNetworkAvailableImpl()
    fun onNetworkLost() = onNetworkLostImpl()
    fun onNetworkChanged() = onNetworkChangedImpl()
    fun onTrimMemory(level: Int) = onTrimMemoryImpl(level)
    fun persistScheme(value: String) = persistSchemeImpl(value)
    fun saveIceConfig(raw: String): String? = saveIceConfigImpl(raw)
    internal fun importLegacy(raw: String) = importLegacyImpl(raw)

    // ---- Host settings, provider profiles & agent presets ----
    internal fun loadHostSettings(force: Boolean = false) = loadHostSettingsImpl(force)
    internal fun clearHostSettingsFeedback() = clearHostSettingsFeedbackImpl()
    internal fun saveHostDefaultPermission(preset: String) = saveHostDefaultPermissionImpl(preset)
    internal fun saveHostCustomInstructions(text: String) = saveHostCustomInstructionsImpl(text)
    internal fun saveHostNextPrompt(enabled: Boolean) = saveHostNextPromptImpl(enabled)
    internal fun saveHostVisualReplies(enabled: Boolean) = saveHostVisualRepliesImpl(enabled)
    internal fun saveHostDefaultModel(provider: String, model: String, reasoningEffort: String = "") = saveHostDefaultModelImpl(provider, model, reasoningEffort)
    internal fun saveHostDefaultAgentPreset(presetId: String) = saveHostDefaultAgentPresetImpl(presetId)
    internal fun saveHostProviderProfile(routeId: String, api: String, baseUrl: String, displayName: String, apiKey: String, models: List<JsonObject>, clearApiKey: Boolean = false, onSaved: () -> Unit = {}) = saveHostProviderProfileImpl(routeId, api, baseUrl, displayName, apiKey, models, clearApiKey, onSaved)
    internal fun deleteHostProviderProfile(routeId: String, onDeleted: () -> Unit = {}) = deleteHostProviderProfileImpl(routeId, onDeleted)
    internal fun ensureAgentPresetsLoaded(force: Boolean = false) = ensureAgentPresetsLoadedImpl(force)

    // ---- Sessions, attachments, editing, next-prompt & history ----
    internal fun currentSession() = currentSessionImpl()
    fun flushDraftsSync() = flushDraftsSyncImpl()
    internal fun openSession(id: String, preservePanel: Boolean = false, fromNotification: Boolean = false) = openSessionImpl(id, preservePanel, fromNotification)
    internal suspend fun readTurn(target: NativeTurn): List<NativeRow> = readTurnImpl(target)
    internal fun openSessionFromNotification(sessionId: String, owner: String = "") = openSessionFromNotificationImpl(sessionId, owner)
    internal fun acceptNextPromptSuggestion(sessionId: String, text: String) = acceptNextPromptSuggestionImpl(sessionId, text)
    internal fun dismissNextPromptSuggestion(sessionId: String) = dismissNextPromptSuggestionImpl(sessionId)
    internal fun setTimelineVisible(sessionId: String, atTail: Boolean) = setTimelineVisibleImpl(sessionId, atTail)
    internal suspend fun sendCardPrompt(owner: String, id: String, text: String, mode: String) = sendCardPromptImpl(owner, id, text, mode)
    internal fun onChatAction(request: NativeChatAction) = onChatActionImpl(request)
    internal fun addImage(server: String, session: String, image: NativeImage) = addImageImpl(server, session, image)
    internal fun attachmentOwner() = attachmentOwnerImpl()
    internal fun removeImage(index: Int) = removeImageImpl(index)
    internal fun removeFileAttachment(index: Int) = removeFileAttachmentImpl(index)
    internal fun uploadFileAttachment(server: String, session: String, name: String, bytes: ByteArray) = uploadFileAttachmentImpl(server, session, name, bytes)
    internal fun answerUserQuestion(answers: List<JsonObject>, cancelled: Boolean = false) = answerUserQuestionImpl(answers, cancelled)
    internal fun startEditUserMessage(seq: Long, text: String) = startEditUserMessageImpl(seq, text)
    internal fun cancelEditUserMessage() = cancelEditUserMessageImpl()
    internal fun openNewSessionPanel() = openNewSessionPanelImpl()
    internal fun createSession(workspaceId: String? = null, agentPreset: String = selectedAgentPresetId) = createSessionImpl(workspaceId, agentPreset)
    internal fun pinSession(row: NativeSession, pin: Boolean) = pinSessionImpl(row, pin)
    internal fun openSubagentsPanel(parentId: String = chat.sessionId) = openSubagentsPanelImpl(parentId)
    internal fun returnToParentSession() = returnToParentSessionImpl()
    internal fun insertTextIntoDraft(snippet: String) = insertTextIntoDraftImpl(snippet)
    internal fun browse(path: String = "") = browseImpl(path)
    internal fun createDirectory(name: String) = createDirectoryImpl(name)
    internal fun registerDirectory(agentPreset: String = selectedAgentPresetId) = registerDirectoryImpl(agentPreset)
    internal fun sessionAction(method: String, row: NativeSession, title: String = "") = sessionActionImpl(method, row, title)
    internal fun moveSession(row: NativeSession, direction: Int) = moveSessionImpl(row, direction)
    internal fun workspaceAction(method: String, workspace: NativeWorkspace, title: String = "") = workspaceActionImpl(method, workspace, title)
    internal fun moveWorkspace(workspace: NativeWorkspace, direction: Int) = moveWorkspaceImpl(workspace, direction)
    internal fun dismissPendingArchive() = dismissPendingArchiveImpl()
    internal fun confirmPendingArchive() = confirmPendingArchiveImpl()
    internal fun archiveSessions(sessionIds: List<String>) = archiveSessionsImpl(sessionIds)
    internal fun loadMentionFiles(query: String = "", force: Boolean = false) = loadMentionFilesImpl(query, force)
    internal fun findSessions(query: String) = findSessionsImpl(query)

    // ---- Git panel & change requests ----
    internal fun openGit() = openGitImpl()
    internal fun viewPullRequest() = viewPullRequestImpl()
    internal fun gitAction(steps: List<String>, payload: JsonObject = obj(), completed: List<String> = emptyList(), reviewedPR: JsonObject? = null) = gitActionImpl(steps, payload, completed, reviewedPR)
    internal fun cancelGitReview() = cancelGitReviewImpl()
    internal fun generateGitDraft() = generateGitDraftImpl()
    internal fun applyGitDraft() = applyGitDraftImpl()
    internal fun confirmGitReview() = confirmGitReviewImpl()
    internal fun retryGit() = retryGitImpl()

    // ---- Bots panel ----
    internal fun openBotsPanel() = openBotsPanelImpl()
    internal fun selectBotTab(tab: String) = selectBotTabImpl(tab)
    internal fun closeBotGroup() = closeBotGroupImpl()
    internal fun closeBotItemDetail() = closeBotItemDetailImpl()
    internal fun stepBackBotsPanel(): Boolean = stepBackBotsPanelImpl()
    internal fun clearBotsFeedback() = clearBotsFeedbackImpl()
    internal fun refreshBotsOverview(silent: Boolean = false) = refreshBotsOverviewImpl(silent)
    internal fun openBotGroup(groupId: String, threadId: String = "") = openBotGroupImpl(groupId, threadId)
    internal fun openBotItemDetail(uid: String) = openBotItemDetailImpl(uid)
    internal fun sendBotGroupMessage(groupId: String, text: String, threadId: String = botsState.selectedThreadId) = sendBotGroupMessageImpl(groupId, text, threadId)
    internal fun approveBotGroupPlan(groupId: String, message: NativeBotGroupMessage) = approveBotGroupPlanImpl(groupId, message)
    internal fun replyBotItem(item: NativeBotItem, text: String) = replyBotItemImpl(item, text)
    internal fun reviewBotItem(item: NativeBotItem, action: String, reason: String = "") = reviewBotItemImpl(item, action, reason)
    internal fun snoozeBotItem(uid: String, durationMs: Long = 3_600_000L) = snoozeBotItemImpl(uid, durationMs)
    internal fun decideBotAccess(requestId: String, decision: String) = decideBotAccessImpl(requestId, decision)
    internal fun openBotDirectChat(bot: NativeBotSummary) = openBotDirectChatImpl(bot)
    override fun onCleared() {
        if (draftSaveJob?.isActive == true) flushDrafts()
        networkProbeJob?.cancel()
        resetBotsState()
        retireDesktopLogin()
        desktop.reset()
        client?.close()
        super.onCleared()
    }

    companion object {
        internal const val KEY_ROUTE = "dsh_route"
        internal const val KEY_PANEL = "dsh_panel"
        internal const val KEY_SETTINGS_SECTION = "dsh_settings_section"
        internal const val KEY_SESSION_ID = "dsh_session_id"
        internal const val KEY_FOCUSED_INPUT = "dsh_focused_input"
        internal const val KEY_SELECTED_SERVER = "dsh_selected_server"
        internal const val KEY_PASTE_EXPANDED = "dsh_paste_expanded"
        internal const val MAX_HISTORY_ENTRIES = 600
        internal const val TRIMMED_HISTORY_ENTRIES = 150
        internal const val MAX_HISTORY_IMAGES = 32
        internal const val MAX_IMAGE_DRAFTS = 16
        internal const val MAX_UNCONFIRMED_PROMPTS = 16
        internal const val NETWORK_PROBE_TIMEOUT_MS = 2_500L
        internal const val AUTO_CONNECT_COMPUTER_TIMEOUT_MS = 12_000L
        internal val RETAINED_TASK_PANELS = setOf("work", "new", "settings", "sessions", "browse", "desktop", "bots")
        internal val TERMINAL_OR_INTERACTIVE_SESSION_EVENTS = setOf(
            "turn/end", "turn/completed", "turn/error", "turn/interrupt",
            "approval/asked", "approval/decided", "approval/requested", "approval/resolved",
            "question/asked", "question/decided", "question/requested", "question/resolved",
        )
        internal val PROVIDER_ROUTE_REGEX = Regex("^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
        internal val CREDENTIAL_REF_REGEX = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
        internal val PERMISSIONS = listOf(
            NativePermissionOption("read-only", "仅可查看", "仅读取文件与信息，不修改工作区或执行写入命令"),
            NativePermissionOption("workspace-write", "工作区内修改", "允许在当前工作区读写文件，工作区外操作需审批"),
            NativePermissionOption("danger-full-access", "完全权限", "跳过审批直接执行文件修改与命令，请谨慎使用"),
        )
        internal val PERMISSIONS_BY_ID = (PERMISSIONS + NativePermissionOption(
            "auto",
            "自动审查",
            "由模型审查工具调用（消耗额外 Token），被拒操作需你确认",
        )).associateBy { it.id }
    }
}
