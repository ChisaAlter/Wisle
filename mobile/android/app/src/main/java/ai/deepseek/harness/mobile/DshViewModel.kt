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
    private val store: DeviceStore,
    private val savedStateHandle: SavedStateHandle? = null,
    private val deferInitialStoreLoad: Boolean = false,
    private val attentionNotifier: AttentionNotifier = NoOpAttentionNotifier,
    private val createClient: (Offer, SavedComputer?, String, (SavedComputer) -> Unit, (JsonObject) -> Unit, (String) -> Unit) -> RelayClient =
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
    private var routeState by mutableStateOf(Route.Connect)
    var route: Route
        get() = routeState
        set(value) {
            routeState = value
            savedStateHandle?.set(KEY_ROUTE, value.name)
        }
    var paste by mutableStateOf("")
    var error by mutableStateOf("")
    var connecting by mutableStateOf(false)
        private set
    var autoConnecting by mutableStateOf(false)
        private set
    var connectionStatus by mutableStateOf("")
        private set
    var transportMode by mutableStateOf<TransportMode?>(null)
        private set
    var computerConnectionHints by mutableStateOf<Map<String, String>>(emptyMap())
        private set
    var cloudConnectionHint by mutableStateOf("")
        private set
    var iceConfigJson by mutableStateOf(if (deferInitialStoreLoad) "" else store.iceConfigJson)
        private set
    val canRetryConnection get() = route == Route.Connect && !connecting && (lastConnectionOffer != null || lastCloudSpaceId.isNotBlank()) && !authenticationRejected
    val selectedComputerId get() = selectedServer
    fun isCurrentComputer(serverId: String) = activeTargetKind == ActiveTargetKind.COMPUTER && selectedServer == serverId
    var activeTargetKind by mutableStateOf(ActiveTargetKind.NONE)
        private set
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
    private fun readOnlyReason(session: NativeSession?) = when {
        cloudViewer -> "你在这个空间只有查看权限，不能发送消息或审批。"
        session?.readOnly == true -> "只读会话"
        else -> ""
    }
    private val storageJson = Json { ignoreUnknownKeys = true; coerceInputValues = true }
    private val computerSerializer = ListSerializer(SavedComputer.serializer())
    var cloudSession by mutableStateOf(if (deferInitialStoreLoad) null else readCloudSession())
        private set
    var cloudAuthBusy by mutableStateOf(false)
        private set
    var cloudAuthError by mutableStateOf("")
    var cloudProbeInfo by mutableStateOf<CloudServerInfo?>(null)
        private set
    internal var cloudProviders by mutableStateOf<CloudProviders?>(null)
        private set
    private var providerOrigin: String? = null
    private var providerJob: Job? = null
    var cloudPendingAuthUrl by mutableStateOf("")
        private set
    var cloudBillingSummary by mutableStateOf<CloudBillingSummary?>(null)
        private set
    var cloudBillingBusy by mutableStateOf(false)
        private set
    var cloudBillingError by mutableStateOf("")
        private set
    var cloudRedeemBusy by mutableStateOf(false)
        private set
    var cloudRedeemError by mutableStateOf("")
        private set
    var cloudRedeemMessage by mutableStateOf("")
        private set
    var cloudSandboxConfigBusy by mutableStateOf(false)
        private set
    var cloudSandboxConfigError by mutableStateOf("")
        private set
    var cloudSandboxConfigMessage by mutableStateOf("")
        private set
    var cloudLinkedServers by mutableStateOf<List<CloudLinkedServer>>(emptyList())
        private set
    var cloudLinkedServersEnabled by mutableStateOf(false)
        private set
    var cloudLinkedServersCached by mutableStateOf(false)
        private set
    var cloudLinkedServersIssuer by mutableStateOf("")
        private set
    var cloudLinkedServersBusy by mutableStateOf(false)
        private set
    var cloudLinkedServersError by mutableStateOf("")
        private set
    var cloudLinkedServerMessage by mutableStateOf("")
        private set
    var cloudLinkedServerSecret by mutableStateOf<CloudLinkedServerSecretResult?>(null)
        private set
    var cloudPendingSwitchOrigin by mutableStateOf("")
        private set
    var accountDevices by mutableStateOf<List<CloudSharedDevice>>(emptyList())
        private set
    var onlineSharedDevices by mutableStateOf<List<CloudSharedDevice>>(emptyList())
        private set
    var cloudDevicesBusy by mutableStateOf(false)
        private set
    private var cloudDevicesSeq = 0L
    private val knownOnlinePeerNames = mutableMapOf<String, String>()
    private val offlinePeerMachineIds = mutableSetOf<String>()
    private var peerPresenceSeq = 0L
    private val peerOfflineSeq = mutableMapOf<String, Long>()
    internal var botsState by mutableStateOf(NativeBotsUiState())
        private set
    private var botsRefreshJob: Job? = null
    private var botsEventDebounceJob: Job? = null
    private var botsEventUnsubscribe: (() -> Unit)? = null
    private var cloudBillingSeq = 0L
    private var cloudRedeemSeq = 0L
    private var cloudSandboxConfigSeq = 0L
    private var cloudAccountRefreshSeq = 0L
    private var manualAccountRefreshSeq = 0L
    private var cloudAccountEpoch = 0L
    private val unnamedCloudLogin by lazy { UUID.randomUUID().toString() }
    private var cloudLinkedServersSeq = 0L
    private var cloudLinkedServersActionSeq = 0L
    private data class PatchedSpaceFields(
        val sandboxMachineSize: String,
        val sandboxMachineSizeExplicit: Boolean?,
        val sandboxConfigAllowed: Boolean?,
    )
    private val cloudSpacePatchSeq = mutableMapOf<String, Long>()
    private val cloudSpacePatchedFields = mutableMapOf<String, PatchedSpaceFields>()
    private fun sameCloudSession(a: CloudSessionRecord?, b: CloudSessionRecord?): Boolean =
        isSameCloudAccountSession(a, b)
    private fun invalidateCloudOperations(accountChanged: Boolean = false) {
        if (accountChanged) {
            resetCloudDiscovery(null)
            cloudAccountEpoch++
            cloudAuthRefreshCoordinator.clear()
            cloudAccountRefreshSeq++
            cloudSpacePatchSeq.clear()
            cloudSpacePatchedFields.clear()
            cloudLinkedServersSeq++
            cloudLinkedServersActionSeq++
            cloudLinkedServersEnabled = false
            cloudLinkedServersCached = false
            cloudLinkedServersIssuer = ""
            cloudLinkedServersBusy = false
            cloudLinkedServerSecret = null
            cloudLinkedServersError = ""
            cloudLinkedServerMessage = ""
            cloudDevicesSeq++
            cloudDevicesBusy = false
            accountDevices = emptyList()
            onlineSharedDevices = emptyList()
            knownOnlinePeerNames.clear()
            offlinePeerMachineIds.clear()
            peerOfflineSeq.clear()
        }
        manualAccountRefreshSeq++
        cloudBillingSeq++
        cloudRedeemSeq++
        cloudSandboxConfigSeq++
        cloudBillingBusy = false
        cloudRedeemBusy = false
        cloudSandboxConfigBusy = false
        cloudAuthBusy = false
    }
    private fun mergeRefreshedCloudSpaces(
        refreshedSpaces: List<CloudSpaceSummary>,
        patchSnapshot: Map<String, Long>,
    ): List<CloudSpaceSummary> = refreshedSpaces.map { incoming ->
        val currentSeq = cloudSpacePatchSeq[incoming.id] ?: 0L
        val snapSeq = patchSnapshot[incoming.id] ?: 0L
        val patched = if (currentSeq > snapSeq) cloudSpacePatchedFields[incoming.id] else null
        if (patched == null) {
            incoming
        } else {
            incoming.copy(
                sandboxMachineSize = patched.sandboxMachineSize.ifBlank { incoming.sandboxMachineSize },
                sandboxMachineSizeExplicit = patched.sandboxMachineSizeExplicit ?: incoming.sandboxMachineSizeExplicit,
                sandboxConfigAllowed = patched.sandboxConfigAllowed ?: incoming.sandboxConfigAllowed,
            )
        }
    }
    private fun prepareCloudSpaceSwitch(spaceId: String): CloudSessionRecord? {
        val current = cloudSession ?: return null
        val target = spaceId.trim()
        if (target.isBlank()) return null
        val updated = current.copy(activeSpaceId = target, savedAt = System.currentTimeMillis())
        persistCloudSession(updated)
        invalidateCloudOperations(accountChanged = false)
        cloudBillingSummary = null
        cloudBillingError = ""
        cloudRedeemError = ""
        cloudRedeemMessage = ""
        cloudSandboxConfigError = ""
        cloudSandboxConfigMessage = ""
        refreshCloudBilling(target)
        return updated
    }
    internal fun isOwnedCloudSpace(session: CloudSessionRecord?, spaceId: String = session?.activeSpaceId.orEmpty()): Boolean {
        val current = session ?: return false
        val userId = current.user?.id.orEmpty().trim()
        val cleanSpace = spaceId.trim().ifBlank { current.activeSpaceId.trim() }
        if (userId.isBlank() || cleanSpace.isBlank()) return false
        val target = current.spaces.find { it.id == cleanSpace } ?: return false
        return target.ownerUserId.trim() == userId
    }
    private fun resolveOwnedRedeemSpaceId(session: CloudSessionRecord, spaceId: String): String {
        val cleanSpace = spaceId.trim().ifBlank { session.activeSpaceId.trim() }
        return if (isOwnedCloudSpace(session, cleanSpace)) cleanSpace else ""
    }
    private val defaultCloudApi by lazy { OkHttpCloudGatewayApi() }
    private var customCloudApi: CloudGatewayApi? = null
    internal var cloudApi: CloudGatewayApi
        get() = customCloudApi ?: defaultCloudApi
        set(value) { customCloudApi = value }
    private val cloudAuthRefreshCoordinator = CloudAuthRefreshCoordinator(
        apiProvider = { cloudApi },
        readSession = { cloudSession ?: readCloudSession() },
        readEpoch = { cloudAccountEpoch },
        commitSession = { updated -> persistCloudSession(updated) },
        onAuthInvalid = { expectedEpoch, err ->
            handleCloudRefreshAuthInvalid(expectedEpoch, err)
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
    private var pasteExpandedState by mutableStateOf(savedStateHandle?.get<Boolean>(KEY_PASTE_EXPANDED) ?: false)
    var pasteExpanded: Boolean
        get() = pasteExpandedState
        private set(value) {
            pasteExpandedState = value
            savedStateHandle?.set(KEY_PASTE_EXPANDED, value)
        }
    var pasteFocusRequestId by mutableLongStateOf(0L)
        private set
    var scheme by mutableStateOf(if (deferInitialStoreLoad) "" else store.scheme)
    internal var externalUrl by mutableStateOf("")
    private var chatState by mutableStateOf(NativeChatState())
    internal var chat: NativeChatState
        get() = chatState
        private set(value) {
            chatState = value
            savedStateHandle?.set(KEY_SESSION_ID, value.sessionId)
        }
    internal var uiOwnerEpoch by mutableStateOf("0:0")
        private set
    private var spaceSwitchCounter = 0L
    internal var selectingCloudSpace by mutableStateOf(false)
        private set
    internal var workspaces by mutableStateOf(emptyList<NativeWorkspace>())
        private set
    internal var allSessions by mutableStateOf(emptyList<NativeSession>())
        private set
    private var catalogBlankSessions = emptyList<NativeSession>()
    internal var mentionFiles by mutableStateOf(emptyList<String>())
        private set
    private var mentionFilesSessionId = ""
    internal var mentionSessions by mutableStateOf(emptyList<NativeMentionSession>())
        private set
    private var mentionSessionsSessionId = ""
    private var dynamicPermissionsServer = ""
    private var dynamicPermissions = emptyList<NativePermissionOption>()
    internal var agentPresets by mutableStateOf(emptyList<NativeAgentPreset>())
        private set
    internal var subagentList by mutableStateOf(emptyList<NativeSession>())
        private set
    private val sessionGitCache = mutableMapOf<String, Pair<String, Int>>()
    private var presetsLoadedServer = ""
    internal var selectedAgentPresetId by mutableStateOf("")
    internal var newDirectoryName by mutableStateOf("")
    private var sessionRevision = 0L
    private var panelRevision = 0L
    private var panelValue by mutableStateOf("")
    internal var panel: String
        get() = panelValue
        set(value) {
            if (panelValue != value) { panelRevision++; panelError = "" }
            panelValue = value
            savedStateHandle?.set(KEY_PANEL, value)
        }
    private var settingsSectionState by mutableStateOf(savedStateHandle?.get<String>(KEY_SETTINGS_SECTION).orEmpty())
    internal var settingsSection: String
        get() = settingsSectionState
        set(value) {
            settingsSectionState = value
            savedStateHandle?.set(KEY_SETTINGS_SECTION, value)
        }
    internal var desktopReturnPanel by mutableStateOf("")
    internal var hostSettingsNamespaces by mutableStateOf<List<HostSettingNamespace>>(emptyList())
        private set
    internal var hostSettingsWritable by mutableStateOf(true)
        private set
    internal var hostSettingsLoading by mutableStateOf(false)
        private set
    internal var hostSettingsBusy by mutableStateOf(false)
        private set
    internal var hostSettingsError by mutableStateOf("")
        private set
    internal var hostSettingsNotice by mutableStateOf("")
        private set
    internal var hostCredentials by mutableStateOf<Map<String, HostCredentialState>>(emptyMap())
        private set
    private var modelCatalogDirty = false
    private var focusedInputKeyState by mutableStateOf(savedStateHandle?.get<String>(KEY_FOCUSED_INPUT).orEmpty())
    internal var focusedInputKey: String
        get() = focusedInputKeyState
        set(value) {
            focusedInputKeyState = value
            savedStateHandle?.set(KEY_FOCUSED_INPUT, value)
        }
    private val _trimMemoryEvents = MutableSharedFlow<Int>(extraBufferCapacity = 8)
    val trimMemoryEvents: SharedFlow<Int> = _trimMemoryEvents.asSharedFlow()
    internal var memoryTrimTick by mutableIntStateOf(0)
        private set
    internal var panelError by mutableStateOf("")
        private set
    internal var panelData by mutableStateOf(obj())
        private set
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
        private set
    internal var gitRemaining by mutableStateOf(emptyList<String>())
        private set
    internal var gitCompleted by mutableStateOf(emptyList<String>())
        private set
    internal var gitNeedsRefresh by mutableStateOf(false)
        private set
    internal var gitCommitRevision by mutableIntStateOf(0)
        private set
    internal var gitReview by mutableStateOf(false)
        private set
    internal var gitDraftTitle by mutableStateOf("")
    internal var gitDraftBody by mutableStateOf("")
    internal var gitDraftCandidate by mutableStateOf<JsonObject?>(null)
        private set
    private var gitReviewEpoch = -1L
    private var gitReviewRevision = 0L
    private var gitPayload = obj()
    private var gitSession = ""
    private var gitRunEpoch = -1L
    private var gitRoot = ""
    var computers by mutableStateOf(if (deferInitialStoreLoad) emptyList() else readComputers())
        private set
    val hasRememberedComputer get() = computers.isNotEmpty()
    private var legacyMigrationRequired by mutableStateOf(
        if (deferInitialStoreLoad) false else (!store.nativeMigrationDone && store.webAppUrl.isNotEmpty()),
    )
    val needsLegacyMigration get() = legacyMigrationRequired
    private var storeReady by mutableStateOf(!deferInitialStoreLoad)
    val storeInitialized: Boolean get() = storeReady
    private var client: MobileSessionTransport? = null
    private var _selectedServer by mutableStateOf(
        if (deferInitialStoreLoad) savedStateHandle?.get<String>(KEY_SELECTED_SERVER).orEmpty() else store.selectedComputer,
    )
    val selectedServer: String get() = _selectedServer
    private fun updateSelectedServer(value: String) {
        _selectedServer = value
        savedStateHandle?.set(KEY_SELECTED_SERVER, value)
    }
    @Volatile private var generation = 0L
    private var connectionJob: Job? = null
    private var observerJob: Job? = null
    private var pollJob: Job? = null
    private var networkProbeJob: Job? = null
    private var probingClient: MobileSessionTransport? = null
    private var lastProbeEpoch = -1L
    private var lastProbeSuccessNs = 0L
    private var foreground = true
    private val foregroundFlow = MutableStateFlow(true)
    private val retryWakeup = Channel<Unit>(Channel.CONFLATED)
    private var reconnectEnabled = false
    private var startupHandled = false
    private var lastConnectionOffer: Offer? = null
    private var lastCloudSpaceId: String = ""
    private var authenticationRejected = false
    private var catalogReady = false
    private var catalogDirty = false
    private var catalogSyncEpoch: Long? = null
    private var refreshingHistory = false
    private var historyDirty = false
    private var recentMuxActivity = false
    private var pendingRestoredRoute = savedStateHandle?.get<String>(KEY_ROUTE).orEmpty()
    private var pendingRestoredPanel = savedStateHandle?.get<String>(KEY_PANEL).orEmpty()
    private var pendingRestoredSessionId = savedStateHandle?.get<String>(KEY_SESSION_ID).orEmpty()
    private var pendingRestoredServer = savedStateHandle?.get<String>(KEY_SELECTED_SERVER).orEmpty()
    private var pendingNotificationSessionId = ""
    private var pendingNotificationOwner = ""
    private var draftSaveJob: Job? = null
    private val imageDrafts = LinkedHashMap<String, List<NativeImage>>(MAX_IMAGE_DRAFTS, 0.75f, true)
    private val fileDrafts = LinkedHashMap<String, List<NativeFileAttachment>>(MAX_IMAGE_DRAFTS, 0.75f, true)
    private data class PendingPrompt(
        val requestId: String,
        val text: String,
        val images: List<NativeImage>,
        val files: List<NativeFileAttachment>,
        val mode: String,
        val editMessageSeq: Long? = null,
    )
    private val unconfirmedPrompts = LinkedHashMap<String, PendingPrompt>(16, 0.75f, true)
    private val historyImages = LinkedHashMap<String, NativeImage>(MAX_HISTORY_IMAGES, 0.75f, true)
    private val historyImageReads = mutableMapOf<String, Deferred<Result<JsonObject>>>()
    private var history: List<JsonObject> = emptyList()
    private var beforeSeq: Long? = null
    private val liveApprovals = linkedMapOf<Pair<String, String>, NativeApproval>()
    private val resolvedApprovals = mutableSetOf<Pair<String, String>>()
    private val liveQuestions = linkedMapOf<Pair<String, String>, NativeUserQuestion>()
    private val resolvedQuestions = mutableSetOf<Pair<String, String>>()
    private val results = SessionResults()
    // Until a timeline binds, the default foreground view follows the latest turn.
    private var visibleTail: Boolean? = null
    private val pendingReads = mutableMapOf<String, Long>()
    private data class CachedNextPrompt(val sessionId: String, val seq: Long, val text: String, val sourceSeq: Long)
    private val nextPromptCache = LinkedHashMap<String, CachedNextPrompt>(16, 0.75f, true)
    private val settledNextPrompts = LinkedHashMap<Pair<String, Long>, Boolean>(32, 0.75f, true)
    private var nextPromptJob: Job? = null
    private var draftData = if (deferInitialStoreLoad) obj() else readDraftData()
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
    internal fun openExternal(url: String) {
        try {
            externalUrl = CloudGatewayClient.validateSafeExternalHttpUrl(url)
        } catch (_: Exception) {
            report("链接不是可打开的网页")
        }
    }

    private fun readCloudSession(): CloudSessionRecord? =
        synchronized(store) {
            val loaded = store.cloudSessionJson.takeIf { it.isNotBlank() }?.let { raw ->
                runCatching { storageJson.decodeFromString(CloudSessionRecord.serializer(), raw) }
                    .getOrNull()
                    ?.takeIf { it.serverOrigin.isNotBlank() && it.accessToken.isNotBlank() }
            } ?: return@synchronized null
            if (CloudGatewayClient.isLegacyOfficialServerUrl(loaded.serverOrigin)) {
                val migrated = loaded.copy(serverOrigin = OFFICIAL_WISLE_CLOUD_URL, serverMode = "official")
                store.cloudSessionJson = storageJson.encodeToString(CloudSessionRecord.serializer(), migrated)
                migrated
            } else {
                loaded
            }
        }
    private fun persistCloudSession(record: CloudSessionRecord?) {
        cloudSession = record
        synchronized(store) {
            store.cloudSessionJson = record?.let { storageJson.encodeToString(CloudSessionRecord.serializer(), it) }.orEmpty()
        }
    }
    private fun readCachedLinkedServers(): CloudLinkedServersCachePayload? =
        synchronized(store) {
            store.cloudLinkedServersJson.takeIf { it.isNotBlank() }?.let { raw ->
                runCatching { storageJson.decodeFromString(CloudLinkedServersCachePayload.serializer(), raw) }.getOrNull()
            }
        }
    private fun saveCachedLinkedServers(officialOrigin: String, officialUserId: String, servers: List<CloudLinkedServer>) {
        val sanitized = servers.map { item ->
            item.copy(
                id = item.id.trim(),
                name = item.name.trim(),
                serverOrigin = runCatching { CloudGatewayClient.validateLinkedServerOrigin(item.serverOrigin) }
                    .getOrDefault(item.serverOrigin),
                oidcProviderId = item.oidcProviderId.trim().ifBlank { "wisle" },
            )
        }
        val payload = CloudLinkedServersCachePayload(
            officialOrigin = officialOrigin.trim(),
            officialUserId = officialUserId.trim(),
            updatedAtMs = System.currentTimeMillis(),
            servers = sanitized,
        )
        synchronized(store) {
            store.cloudLinkedServersJson = storageJson.encodeToString(CloudLinkedServersCachePayload.serializer(), payload)
        }
    }
    private fun clearCachedLinkedServers() {
        synchronized(store) { store.cloudLinkedServersJson = "" }
    }
    private fun hydrateCachedLinkedServers(session: CloudSessionRecord?, cached: CloudLinkedServersCachePayload?) {
        if (session == null || cached == null) return
        val uid = session.user?.id.orEmpty().trim()
        if (session.serverMode == "official" && cached.officialUserId.isNotBlank() && uid.isNotBlank() && cached.officialUserId != uid) {
            clearCachedLinkedServers()
            return
        }
        cloudLinkedServers = cached.servers
        cloudLinkedServersCached = cached.servers.isNotEmpty() && session.serverMode != "official"
        cloudLinkedServersIssuer = cached.officialOrigin
    }
    private fun prepareCloudServerKey(session: CloudSessionRecord, spaceId: String): String {
        // Two members can open exactly the same team conversation. The Space
        // owner is not necessarily the person typing on this device.
        val actor = session.user?.id.orEmpty().trim()
        val scope = obj(
            "origin" to session.serverOrigin,
            "node" to session.serverId,
            "member" to actor.ifBlank { "login:$unnamedCloudLogin:$cloudAccountEpoch" },
            "space" to spaceId,
        )
        val key = "cloud:$scope"
        val space = session.spaces.find { it.id == spaceId }
        if (actor.isNotBlank() && space?.kind == "personal" && space.ownerUserId == actor) {
            // Legacy team drafts have no author. Leave them untouched rather
            // than assigning them to whichever member happens to log in first.
            val legacy = "cloud:${session.serverId.ifBlank { session.serverOrigin }}:$spaceId/"
            val old = draftData.filterKeys { it.startsWith(legacy) }
            if (old.isNotEmpty()) {
                val moved = old.mapKeys { (id, _) -> "$key/${id.removePrefix(legacy)}" }
                draftData = JsonObject(moved + (draftData - old.keys))
                flushDrafts()
            }
        }
        return key
    }
    private fun cloudSpaceTitle(session: CloudSessionRecord, spaceId: String): String =
        session.spaces.find { it.id == spaceId }?.name?.ifBlank { spaceId }
            ?: session.serverDisplayName.ifBlank { "Wisle 云端空间" }
    private fun readDraftData(): JsonObject =
        synchronized(store) {
            runCatching { storageJson.parseToJsonElement(store.draftsJson.ifBlank { "{}" }).objectValue() }.getOrDefault(obj())
        }
    private fun readComputers(): List<SavedComputer> =
        synchronized(store) {
            val decoded = runCatching {
                storageJson.decodeFromString(computerSerializer, store.computersJson.ifBlank { "[]" })
            }.getOrDefault(emptyList())
            var changed = false
            val migrated = decoded.map { item ->
                val next = item.migrateRetiredRelay()
                if (next !== item) changed = true
                next
            }
            if (changed) {
                store.computersJson = storageJson.encodeToString(computerSerializer, migrated)
            }
            migrated
        }
    private data class InitialStoreSnapshot(
        val iceConfigJson: String,
        val scheme: String,
        val selectedComputer: String,
        val computers: List<SavedComputer>,
        val cloudSession: CloudSessionRecord?,
        val cachedLinkedServers: CloudLinkedServersCachePayload?,
        val drafts: JsonObject,
        val needsLegacyMigration: Boolean,
        val recoveryNotice: String,
    )
    suspend fun loadDeferredInit(ioDispatcher: CoroutineDispatcher = Dispatchers.IO) {
        if (storeReady) return
        val snapshot = withContext(ioDispatcher) {
            store.warmUp()
            store.clearLegacyHttpCredentials()
            InitialStoreSnapshot(
                iceConfigJson = store.iceConfigJson,
                scheme = store.scheme,
                selectedComputer = store.selectedComputer,
                computers = readComputers(),
                cloudSession = readCloudSession(),
                cachedLinkedServers = readCachedLinkedServers(),
                drafts = readDraftData(),
                needsLegacyMigration = !store.nativeMigrationDone && store.webAppUrl.isNotEmpty(),
                recoveryNotice = store.recoveryNotice,
            )
        }
        if (iceConfigJson.isEmpty()) iceConfigJson = snapshot.iceConfigJson
        if (scheme.isEmpty()) scheme = snapshot.scheme
        if (_selectedServer.isEmpty()) updateSelectedServer(snapshot.selectedComputer)
        if (computers.isEmpty()) computers = snapshot.computers
        if (cloudSession == null) cloudSession = snapshot.cloudSession
        if (cloudLinkedServers.isEmpty()) hydrateCachedLinkedServers(cloudSession, snapshot.cachedLinkedServers)
        draftData = JsonObject(snapshot.drafts + draftData)
        legacyMigrationRequired = snapshot.needsLegacyMigration
        if (error.isEmpty() && snapshot.recoveryNotice.isNotBlank()) error = snapshot.recoveryNotice
        storeReady = true
    }
    init {
        if (!deferInitialStoreLoad) {
            store.clearLegacyHttpCredentials()
            store.recoveryNotice.takeIf { it.isNotBlank() }?.let { error = it }
            hydrateCachedLinkedServers(cloudSession, readCachedLinkedServers())
        }
        if (pendingRestoredRoute == Route.Chat.name && pendingRestoredPanel.isNotBlank()) {
            panelValue = pendingRestoredPanel
        }
    }
    fun start() {
        if (startupHandled) return
        if (!storeReady) {
            viewModelScope.launch {
                loadDeferredInit()
                start()
            }
            return
        }
        startupHandled = true
        if (!needsLegacyMigration && client == null) {
            val latestComputer = computers.maxByOrNull { it.savedAt }
            val cloud = cloudSession
            val preferRestoredCloud = pendingRestoredRoute == Route.Chat.name && pendingRestoredServer.startsWith("cloud:") && cloud != null
            val preferRestoredComputer = pendingRestoredRoute == Route.Chat.name && pendingRestoredServer.isNotBlank() &&
                computers.any { it.serverId == pendingRestoredServer }
            when {
                preferRestoredCloud -> connectCloudSpace(cloud!!.activeSpaceId, automatic = true)
                preferRestoredComputer -> reopenComputer(pendingRestoredServer, automatic = true)
                cloud != null && (latestComputer == null || cloud.savedAt > latestComputer.savedAt) ->
                    connectCloudSpace(cloud.activeSpaceId, automatic = true)
                hasRememberedComputer -> reopenComputer(automatic = true)
            }
        }
    }
    private fun formatConnectionError(failure: Throwable, targetKind: ActiveTargetKind): String =
        if (targetKind == ActiveTargetKind.CLOUD && (failure is java.net.ConnectException || failure is java.net.UnknownHostException)) {
            "无法连接云端服务器，请检查网络或服务器地址"
        } else if (failure is TimeoutCancellationException) {
            if (targetKind == ActiveTargetKind.CLOUD) "连接云端超时，请稍后重试"
            else "连接电脑超时，请确认桌面端已开启远程连接"
        } else {
            failure.message?.takeIf { it.isNotBlank() } ?: "连接失败，请检查网络后重试。"
        }

    private fun formatTargetConnectionHint(failure: Throwable): String = when (failure) {
        is RelayAuthenticationException -> "授权已失效"
        is CloudGatewayAuthException -> "登录已失效"
        is CloudGatewayForbiddenException -> "无权访问"
        else -> "无法连接"
    }

    private fun formatRpcError(
        failure: Throwable,
        fallback: String,
        timeoutMessage: String = "请求超时，请稍后重试",
    ): String =
        if (failure is TimeoutCancellationException) timeoutMessage
        else failure.message?.takeIf { it.isNotBlank() } ?: fallback

    private fun clearTargetHint(targetKind: ActiveTargetKind, serverKey: String) {
        if (targetKind == ActiveTargetKind.CLOUD) cloudConnectionHint = ""
        else if (serverKey in computerConnectionHints) computerConnectionHints = computerConnectionHints - serverKey
    }

    private fun recordTargetHint(targetKind: ActiveTargetKind, serverKey: String, failure: Throwable) {
        val hint = formatTargetConnectionHint(failure)
        if (targetKind == ActiveTargetKind.CLOUD) {
            if (cloudSession != null) cloudConnectionHint = hint
        } else if (computers.any { it.serverId == serverKey }) {
            computerConnectionHints = computerConnectionHints + (serverKey to hint)
        }
    }
    fun connectFromPaste() = pair(paste)
    fun openSettings() { desktopReturnPanel = ""; hostSettingsNotice = ""; hostSettingsError = ""; panel = "settings" }
    fun beginPairing() { leaveComputer(); error = "" }
    fun cancelConnecting() {
        val target = lastConnectionOffer
        val targetSpace = lastCloudSpaceId
        val targetKind = activeTargetKind
        leaveComputer()
        if (targetKind == ActiveTargetKind.CLOUD) lastCloudSpaceId = targetSpace else lastConnectionOffer = target
        error = ""; connectionStatus = "已取消连接"
    }
    fun retryConnection() {
        if (!canRetryConnection) return
        if (lastCloudSpaceId.isNotBlank() && cloudSession != null) {
            connectCloudSpace(lastCloudSpaceId)
            return
        }
        val offer = lastConnectionOffer ?: return
        val saved = readComputers().find { it.serverId == offer.serverId }
        connect(saved?.offer() ?: offer, saved)
    }
    fun updatePasteExpanded(expanded: Boolean) { pasteExpanded = expanded; if (expanded) pasteFocusRequestId++ }
    fun openPasteEntry() { updatePasteExpanded(true); route = Route.Connect }
    fun onScanned(raw: String) = pair(raw)
    fun pair(text: String) {
        val link = OfferCodec.parsePairingLink(text)
        if (link == null) {
            if (connecting) return
            beginPairing()
            error = "无效的配对链接，请粘贴桌面端生成的完整链接"
            pasteExpanded = true; return
        }
        val migratedOffer = link.offer.migrateRetiredRelay()
        connect(migratedOffer, readComputers().find { it.serverId == migratedOffer.serverId })
    }
    fun openPairingLink(action: String?, dataString: String?) {
        if (PairingIntent.fromViewIntent(action, dataString) != null) pair(dataString.orEmpty())
        else if (action == PairingIntent.ACTION_VIEW && dataString != null) error = "该链接缺少配对密钥，请扫描桌面端远程连接窗口中的二维码"
    }
    fun reopenComputer(serverId: String = selectedServer, automatic: Boolean = false) {
        if (connecting) return
        val saved = computers.find { it.serverId == serverId } ?: computers.maxByOrNull { it.savedAt } ?: return
        connect(saved.offer(), saved, preserveTasks = route == Route.Chat && selectedServer == saved.serverId, automatic = automatic)
    }
    private fun retireDesktopLogin(): Boolean {
        val attempt = desktop.pendingLoginAttempt().takeIf { it.isNotBlank() } ?: return false
        val connection = client ?: return false
        if (!connection.connected) return false
        viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                withTimeoutOrNull(200L) {
                    connection.host("account.cancelSignIn", obj("args" to obj("attemptId" to attempt)))
                }
            } catch (_: Exception) {
                /* A retired connection cannot cancel a server attempt; its original callback expires normally. */
            } finally {
                runCatching { connection.close() }
            }
        }
        return true
    }
    fun leaveComputer() = leaveComputerInternal(skipDraftSave = false)
    private fun leaveComputerInternal(skipDraftSave: Boolean) {
        val prevServer = selectedServer
        if (skipDraftSave) {
            draftSaveJob?.cancel()
            draftSaveJob = null
        } else if (draftSaveJob?.isActive == true) {
            flushDrafts()
        }
        val closeDeferred = retireDesktopLogin()
        if (!skipDraftSave) saveImageDraft()
        cancelGitReview()
        WhaleUiStateMemory.clearForServer(prevServer)
        generation++
        spaceSwitchCounter = 0L
        uiOwnerEpoch = "$generation:$spaceSwitchCounter"
        reconnectEnabled = false; catalogReady = false; catalogDirty = false; modelCatalogDirty = false
        networkProbeJob?.cancel(); networkProbeJob = null; probingClient = null
        startupHandled = true; connecting = false; autoConnecting = false; error = ""; connectionStatus = ""; transportMode = null; lastConnectionOffer = null; lastCloudSpaceId = ""; activeTargetKind = ActiveTargetKind.NONE; catalogSyncEpoch = null
        connectionJob?.cancel(); observerJob?.cancel(); pollJob?.cancel()
        resetBotsState()
        offlinePeerMachineIds.clear()
        peerOfflineSeq.clear()
        if (!closeDeferred) client?.close()
        client = null
        workspaces = emptyList(); allSessions = emptyList(); catalogBlankSessions = emptyList(); agentPresets = emptyList(); subagentList = emptyList(); sessionGitCache.clear(); presetsLoadedServer = ""
        selectedAgentPresetId = ""; newDirectoryName = ""
        unconfirmedPrompts.clear()
        history = emptyList(); beforeSeq = null
        clearAttention()
        clearSessionResults()
        pendingNotificationSessionId = ""
        pendingNotificationOwner = ""
        clearNextPromptState()
        dynamicPermissionsServer = ""; dynamicPermissions = emptyList()
        mentionFiles = emptyList(); mentionFilesSessionId = ""
        mentionSessions = emptyList(); mentionSessionsSessionId = ""
        historyImages.clear(); historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear(); refreshingHistory = false; historyDirty = false; recentMuxActivity = false
        pendingRestoredRoute = ""; pendingRestoredPanel = ""; pendingRestoredSessionId = ""; pendingRestoredServer = ""
        settingsSection = ""; focusedInputKey = ""; desktopReturnPanel = ""
        resetHostSettingsState()
        desktop.reset()
        chat = NativeChatState(); panel = ""; panelData = obj(); panelBusy = false; route = Route.Connect
    }
    fun forgetComputer(serverId: String) {
        computerConnectionHints = computerConnectionHints - serverId
        if ((activeTargetKind == ActiveTargetKind.COMPUTER && selectedServer == serverId) || lastConnectionOffer?.serverId == serverId) {
            leaveComputer()
        }
        WhaleUiStateMemory.clearForServer(serverId)
        val prefix = "$serverId/"
        synchronized(store) {
            val remaining = readComputers().filterNot { it.serverId == serverId }
            computers = remaining
            store.computersJson = storageJson.encodeToString(computerSerializer, remaining)
            val cleanedDrafts = JsonObject(draftData.filterKeys { !it.startsWith(prefix) })
            if (cleanedDrafts.size != draftData.size) {
                draftData = cleanedDrafts
                store.draftsJson = draftData.toString()
            }
            imageDrafts.keys.removeAll { it.startsWith(prefix) }
            unconfirmedPrompts.keys.removeAll { it.startsWith(prefix) }
            val catalog = readCatalogCache()
            if (serverId in catalog) {
                store.catalogCacheJson = JsonObject(catalog - serverId).toString()
            }
        }
    }
    private fun persist(saved: SavedComputer, replaceEndpoints: Boolean = false) {
        val normalized = saved.migrateRetiredRelay()
        synchronized(store) {
            val existingList = readComputers()
            val previous = existingList.find { it.serverId == normalized.serverId }
            val merged = if (!replaceEndpoints && previous != null && previous.daemonPublicKeyB64 == normalized.daemonPublicKeyB64) {
                normalized.copy(
                    relayEndpoint = normalized.relayEndpoint.ifBlank { previous.relayEndpoint },
                    relayUseTls = if (normalized.relayEndpoint.isNotBlank()) normalized.relayUseTls else previous.relayUseTls,
                    lanEndpoints = normalized.lanEndpoints.ifEmpty { previous.lanEndpoints },
                    lanUseTls = if (normalized.lanEndpoints.isNotEmpty()) normalized.lanUseTls else previous.lanUseTls,
                    iceServers = normalized.iceServers.ifEmpty { previous.iceServers },
                )
            } else {
                normalized
            }
            store.computersJson = storageJson.encodeToString(
                computerSerializer,
                existingList.filterNot { it.serverId == normalized.serverId } + merged,
            )
        }
        viewModelScope.launch { computers = readComputers() }
    }
    private fun resetCloudDiscovery(origin: String?) {
        providerJob?.cancel()
        providerOrigin = origin
        cloudProviders = null
        cloudProbeInfo = null
        cloudPendingAuthUrl = ""
    }
    fun refreshCloudAuthProviders(serverUrl: String, editing: Boolean = false) {
        val origin = runCatching { CloudGatewayClient.normalizeServerUrl(serverUrl) }.getOrNull()
        if (origin != providerOrigin) resetCloudDiscovery(origin)
        if (origin == null || providerJob?.isActive == true) return
        providerJob = viewModelScope.launch {
            if (editing) delay(350)
            cloudProviders = CloudProviders.Loading
            val result = try {
                CloudProviders.Ready(cloudApi.fetchAuthProviders(origin))
            } catch (failure: Exception) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (failure is CloudApiException && (failure.status == 404 || failure.status == 501)) CloudProviders.Unsupported
                else CloudProviders.Failed(formatRpcError(failure, "无法加载第三方登录入口，请重试。"))
            }
            if (isActive) cloudProviders = result
        }
    }
    fun startExternalCloudAuth(serverUrl: String, providerId: String) {
        if (cloudAuthBusy) return
        cloudAuthBusy = true
        cloudAuthError = ""
        cloudPendingAuthUrl = ""
        viewModelScope.launch {
            try {
                val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
                if (origin != providerOrigin) resetCloudDiscovery(origin)
                val started = cloudApi.startExternalAuth(
                    serverUrl = origin,
                    provider = providerId,
                    clientId = "wisle-mobile-android",
                )
                val safeUrl = CloudGatewayClient.validateSafeExternalHttpUrl(started.authorizeUrl)
                if (providerOrigin != origin) return@launch
                cloudPendingAuthUrl = safeUrl
                openExternal(safeUrl)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                cloudAuthError = formatRpcError(failure, "无法发起第三方登录，请重试。")
            } finally {
                cloudAuthBusy = false
            }
        }
    }
    fun refreshCloudBilling(spaceId: String = cloudSession?.activeSpaceId.orEmpty()) {
        val current = cloudSession ?: return
        val targetSpace = spaceId.trim().ifBlank { current.activeSpaceId }
        val seq = ++cloudBillingSeq
        val accountEpoch = cloudAccountEpoch
        cloudBillingBusy = true
        cloudBillingError = ""
        viewModelScope.launch {
            try {
                val summary = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.fetchBillingSummary(
                        serverUrl = active.serverOrigin,
                        accessToken = active.accessToken,
                        spaceId = targetSpace,
                    )
                }
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && seq == cloudBillingSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                    if (summary.spaceId.isNotBlank() && summary.spaceId != targetSpace) {
                        cloudBillingSummary = null
                        cloudBillingError = "当前空间与账单所属空间不一致，请切换空间后重试。"
                    } else {
                        cloudBillingSummary = summary
                    }
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && seq == cloudBillingSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                    cloudBillingSummary = null
                    cloudBillingError = if (failure is CloudApiException && failure.status == 404) "当前服务未提供账单功能"
                        else formatRpcError(failure, "无法获取云端余额与配额，请稍后重试。")
                }
            } finally {
                if (seq == cloudBillingSeq) {
                    cloudBillingBusy = false
                }
            }
        }
    }
    fun probeCloudServer(serverUrl: String) {
        if (cloudAuthBusy) return
        cloudAuthBusy = true
        cloudAuthError = ""
        viewModelScope.launch {
            try {
                refreshCloudAuthProviders(serverUrl)
                val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
                val info = cloudApi.fetchServerInfo(origin)
                if (providerOrigin == origin) cloudProbeInfo = info
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                cloudAuthError = formatRpcError(failure, "无法连接 Wisle 服务器，请检查地址或网络后重试。")
            } finally {
                cloudAuthBusy = false
            }
        }
    }
    private fun purgeCloudPersistedState(wipeDrafts: Boolean, wipeCatalogCache: Boolean) {
        if (wipeDrafts) {
            draftSaveJob?.cancel()
            draftSaveJob = null
        }
        WhaleUiStateMemory.clearForScopePrefix("cloud:")
        imageDrafts.keys.removeAll { it.startsWith("cloud:") }
        fileDrafts.keys.removeAll { it.startsWith("cloud:") }
        unconfirmedPrompts.keys.removeAll { it.startsWith("cloud:") }
        if (pendingRestoredServer.startsWith("cloud:")) {
            pendingRestoredRoute = ""
            pendingRestoredPanel = ""
            pendingRestoredSessionId = ""
            pendingRestoredServer = ""
        }
        if (pendingNotificationOwner.startsWith("cloud:")) {
            pendingNotificationSessionId = ""
            pendingNotificationOwner = ""
        }
        synchronized(store) {
            if (wipeDrafts) {
                val cleanedDrafts = JsonObject(draftData.filterKeys { !it.startsWith("cloud:") })
                if (cleanedDrafts.size != draftData.size || store.draftsJson.contains("\"cloud:")) {
                    draftData = cleanedDrafts
                    store.draftsJson = draftData.toString()
                }
            }
            if (wipeCatalogCache) {
                val catalog = readCatalogCache()
                val cleanedCatalog = JsonObject(catalog.filterKeys { !it.startsWith("cloud:") })
                if (cleanedCatalog.size != catalog.size) {
                    store.catalogCacheJson = cleanedCatalog.toString()
                }
            }
            if (store.selectedComputer.startsWith("cloud:")) {
                store.selectedComputer = ""
            }
        }
    }
    private fun teardownPriorCloudBindingBeforeSignIn(prevSession: CloudSessionRecord?, nextSession: CloudSessionRecord) {
        val accountChanged = prevSession != null && !sameCloudSession(prevSession, nextSession)
        val hasLiveCloudConnection = activeTargetKind == ActiveTargetKind.CLOUD || client is CloudGatewayClient
        val hasPriorCloudBinding = hasLiveCloudConnection ||
            selectedServer.startsWith("cloud:") ||
            lastCloudSpaceId.isNotBlank() ||
            accountChanged
        if (hasLiveCloudConnection) {
            leaveComputerInternal(skipDraftSave = false)
        }
        if (hasPriorCloudBinding) {
            lastCloudSpaceId = ""
            if (selectedServer.startsWith("cloud:")) {
                updateSelectedServer("")
            }
            purgeCloudPersistedState(wipeDrafts = false, wipeCatalogCache = accountChanged)
        }
    }
    fun signInCloudPassword(serverUrl: String, usernameOrEmail: String, password: String, autoConnect: Boolean = true) {
        if (cloudAuthBusy) return
        cloudAuthBusy = true
        cloudAuthError = ""
        viewModelScope.launch {
            try {
                val info = cloudApi.fetchServerInfo(serverUrl)
                cloudProbeInfo = info
                val record = cloudApi.loginWithPassword(serverUrl, usernameOrEmail, password, info)
                teardownPriorCloudBindingBeforeSignIn(cloudSession, record)
                persistCloudSession(record)
                invalidateCloudOperations(accountChanged = true)
                cloudBillingSummary = null
                cloudRedeemError = ""
                cloudRedeemMessage = ""
                cloudSandboxConfigError = ""
                cloudSandboxConfigMessage = ""
                cloudPendingSwitchOrigin = ""
                cloudAuthBusy = false
                refreshCloudBilling(record.activeSpaceId)
                refreshCloudLinkedServers()
                refreshCloudDevices()
                if (autoConnect) connectCloudSpace(record.resolvePreferredCloudSpaceId())
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                cloudAuthBusy = false
                cloudAuthError = formatRpcError(failure, "Wisle 云端登录失败，请重试。")
            }
        }
    }
    fun signInCloudToken(serverUrl: String, accessToken: String, spaceId: String = "", autoConnect: Boolean = true) {
        if (cloudAuthBusy) return
        cloudAuthBusy = true
        cloudAuthError = ""
        viewModelScope.launch {
            try {
                val info = cloudApi.fetchServerInfo(serverUrl)
                cloudProbeInfo = info
                val record = cloudApi.loginWithToken(serverUrl, accessToken, spaceId, info)
                teardownPriorCloudBindingBeforeSignIn(cloudSession, record)
                persistCloudSession(record)
                invalidateCloudOperations(accountChanged = true)
                cloudBillingSummary = null
                cloudRedeemError = ""
                cloudRedeemMessage = ""
                cloudSandboxConfigError = ""
                cloudSandboxConfigMessage = ""
                cloudPendingSwitchOrigin = ""
                cloudAuthBusy = false
                refreshCloudBilling(record.activeSpaceId)
                refreshCloudLinkedServers()
                refreshCloudDevices()
                if (autoConnect) connectCloudSpace(spaceId.ifBlank { record.resolvePreferredCloudSpaceId() })
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                cloudAuthBusy = false
                cloudAuthError = formatRpcError(failure, "Wisle Token 登录失败，请检查后重试。")
            }
        }
    }
    fun refreshCloudAccount() {
        val current = cloudSession ?: return
        if (cloudAuthBusy) return
        val accountSeq = ++cloudAccountRefreshSeq
        val manualSeq = ++manualAccountRefreshSeq
        val accountEpoch = cloudAccountEpoch
        val patchSnapshot = cloudSpacePatchSeq.toMap()
        cloudAuthBusy = true
        cloudAuthError = ""
        viewModelScope.launch {
            try {
                val refreshed = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.loginWithToken(active.serverOrigin, active.accessToken, active.activeSpaceId)
                }
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && accountSeq == cloudAccountRefreshSeq && sameCloudSession(latest, current)) {
                    val mergedSpaces = mergeRefreshedCloudSpaces(refreshed.spaces, patchSnapshot)
                    val latestActive = latest!!.activeSpaceId.trim()
                    val preservedSpaceId = if (
                        latestActive.isNotBlank() &&
                        mergedSpaces.any { it.id == latestActive }
                    ) {
                        latestActive
                    } else {
                        refreshed.activeSpaceId
                    }
                    persistCloudSession(
                        latest.copy(
                            serverMode = refreshed.serverMode.ifBlank { latest.serverMode },
                            serverDisplayName = refreshed.serverDisplayName.ifBlank { latest.serverDisplayName },
                            serverId = refreshed.serverId.ifBlank { latest.serverId },
                            user = mergeCloudUserSummary(latest.user, refreshed.user),
                            spaces = mergedSpaces,
                            activeSpaceId = preservedSpaceId,
                            accountHubSpaceId = refreshed.accountHubSpaceId.ifBlank { latest.accountHubSpaceId },
                            savedAt = System.currentTimeMillis(),
                        ),
                    )
                    refreshCloudBilling(preservedSpaceId)
                    refreshCloudLinkedServers()
                    refreshCloudDevices()
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (
                    accountEpoch == cloudAccountEpoch &&
                    accountSeq == cloudAccountRefreshSeq &&
                    manualSeq == manualAccountRefreshSeq &&
                    sameCloudSession(cloudSession, current)
                ) {
                    cloudAuthError = formatRpcError(failure, "无法刷新 Wisle 空间，请稍后重试。")
                }
            } finally {
                if (manualSeq == manualAccountRefreshSeq) {
                    cloudAuthBusy = false
                }
            }
        }
    }
    private fun clearLocalCloudState(authError: String = "") {
        val shouldLeaveCloud = activeTargetKind == ActiveTargetKind.CLOUD || client is CloudGatewayClient
        draftSaveJob?.cancel()
        draftSaveJob = null
        persistCloudSession(null)
        clearCachedLinkedServers()
        invalidateCloudOperations(accountChanged = true)
        cloudConnectionHint = ""
        cloudAuthError = authError
        cloudBillingSummary = null
        cloudBillingError = ""
        cloudRedeemError = ""
        cloudRedeemMessage = ""
        cloudSandboxConfigError = ""
        cloudSandboxConfigMessage = ""
        cloudLinkedServers = emptyList()
        cloudLinkedServersEnabled = false
        cloudLinkedServersCached = false
        cloudLinkedServersIssuer = ""
        cloudPendingSwitchOrigin = ""
        if (shouldLeaveCloud) {
            leaveComputerInternal(skipDraftSave = true)
        }
        lastCloudSpaceId = ""
        if (selectedServer.startsWith("cloud:")) {
            updateSelectedServer("")
        }
        purgeCloudPersistedState(wipeDrafts = true, wipeCatalogCache = true)
    }
    private suspend fun handleCloudRefreshAuthInvalid(expectedEpoch: Long, err: Throwable) {
        withContext(NonCancellable + viewModelScope.coroutineContext.minusKey(Job)) {
            if (expectedEpoch != cloudAccountEpoch) return@withContext
            val msg = formatRpcError(err, "云端登录状态已失效，请重新登录")
            clearLocalCloudState(authError = msg)
        }
    }
    fun signOutCloud() {
        val current = cloudSession
        if (current != null) {
            viewModelScope.launch {
                runCatching { cloudApi.logout(current.serverOrigin, current.accessToken, current.refreshToken) }
            }
        }
        clearLocalCloudState()
    }
    fun clearCloudRedeemFeedback() {
        cloudRedeemError = ""
        cloudRedeemMessage = ""
    }
    fun clearCloudSandboxConfigFeedback() {
        cloudSandboxConfigError = ""
        cloudSandboxConfigMessage = ""
    }
    fun redeemCloudSubscriptionCode(code: String, spaceId: String = cloudSession?.activeSpaceId.orEmpty()) {
        val current = cloudSession ?: return
        if (cloudRedeemBusy) return
        val cleanCode = code.trim()
        if (cleanCode.isBlank()) {
            cloudRedeemError = "请输入订阅兑换码"
            cloudRedeemMessage = ""
            return
        }
        val targetSpace = spaceId.trim().ifBlank { current.activeSpaceId }
        val redeemSpaceId = resolveOwnedRedeemSpaceId(current, targetSpace)
        val updateDisplayedBilling = targetSpace.isBlank() || (redeemSpaceId.isNotBlank() && redeemSpaceId == targetSpace)
        val seq = ++cloudRedeemSeq
        val accountEpoch = cloudAccountEpoch
        cloudRedeemBusy = true
        cloudRedeemError = ""
        cloudRedeemMessage = ""
        viewModelScope.launch {
            try {
                val result = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.redeemSubscriptionCode(
                        serverUrl = active.serverOrigin,
                        accessToken = active.accessToken,
                        code = cleanCode,
                        spaceId = redeemSpaceId,
                    )
                }
                val latest = cloudSession
                if (accountEpoch != cloudAccountEpoch || !sameCloudSession(latest, current)) return@launch
                if (seq == cloudRedeemSeq && latest?.activeSpaceId == targetSpace) {
                    val sub = result.subscription
                    val planLabel = sub?.let {
                        when (it.planId.lowercase()) {
                            "pro" -> "Pro"
                            "max" -> "Max"
                            "free" -> "免费版"
                            else -> it.planName.ifBlank { it.planId }
                        }
                    } ?: "订阅"
                    cloudRedeemMessage = if (updateDisplayedBilling) {
                        "兑换成功，已激活 $planLabel"
                    } else {
                        "兑换成功，已激活个人账号 $planLabel（当前共享空间配额不变）"
                    }
                    if (updateDisplayedBilling && sub != null) {
                        cloudBillingSeq++
                        val existing = cloudBillingSummary
                        if (existing != null) {
                            cloudBillingSummary = existing.copy(account = existing.account.copy(subscription = sub))
                        }
                    }
                }
                val accountSeq = ++cloudAccountRefreshSeq
                val patchSnapshot = cloudSpacePatchSeq.toMap()
                val spaceQueryHint = latest!!.activeSpaceId.ifBlank { targetSpace }
                runCatching {
                    val refreshedMe = cloudAuthRefreshCoordinator.executeWithAuth(latest, accountEpoch) { active ->
                        cloudApi.loginWithToken(active.serverOrigin, active.accessToken, spaceQueryHint)
                    }
                    val afterMe = cloudSession
                    if (accountEpoch == cloudAccountEpoch && accountSeq == cloudAccountRefreshSeq && sameCloudSession(afterMe, current)) {
                        val mergedSpaces = mergeRefreshedCloudSpaces(refreshedMe.spaces, patchSnapshot)
                        val currentActive = afterMe!!.activeSpaceId.trim()
                        val preservedSpace = if (
                            currentActive.isNotBlank() &&
                            mergedSpaces.any { it.id == currentActive }
                        ) {
                            currentActive
                        } else {
                            refreshedMe.activeSpaceId
                        }
                        persistCloudSession(
                            afterMe.copy(
                                user = mergeCloudUserSummary(afterMe.user, refreshedMe.user),
                                spaces = mergedSpaces.ifEmpty { afterMe.spaces },
                                activeSpaceId = preservedSpace,
                                accountHubSpaceId = refreshedMe.accountHubSpaceId.ifBlank { afterMe.accountHubSpaceId },
                            ),
                        )
                    }
                }
                val afterRefreshMe = cloudSession
                if (accountEpoch == cloudAccountEpoch && sameCloudSession(afterRefreshMe, current)) {
                    val refreshSpace = afterRefreshMe!!.activeSpaceId.trim().ifBlank { targetSpace }
                    val billingSeq = ++cloudBillingSeq
                    cloudBillingBusy = true
                    cloudBillingError = ""
                    try {
                        val refreshed = cloudAuthRefreshCoordinator.executeWithAuth(afterRefreshMe, accountEpoch) { active ->
                            cloudApi.fetchBillingSummary(
                                serverUrl = active.serverOrigin,
                                accessToken = active.accessToken,
                                spaceId = refreshSpace,
                            )
                        }
                        val after = cloudSession
                        if (accountEpoch == cloudAccountEpoch && billingSeq == cloudBillingSeq && sameCloudSession(after, current) && after?.activeSpaceId == refreshSpace) {
                            if (refreshed.spaceId.isBlank() || refreshed.spaceId == refreshSpace) {
                                cloudBillingSummary = refreshed
                            } else {
                                cloudBillingSummary = null
                                cloudBillingError = "当前空间与账单所属空间不一致，请切换空间后重试。"
                            }
                        }
                    } catch (_: Throwable) {
                        // Best-effort refresh after confirmed redeem; keep redeemMessage intact.
                    } finally {
                        if (billingSeq == cloudBillingSeq) {
                            cloudBillingBusy = false
                        }
                    }
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && seq == cloudRedeemSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                    cloudRedeemError = formatRpcError(failure, "无法兑换订阅码，请检查后重试。")
                }
            } finally {
                if (seq == cloudRedeemSeq) {
                    cloudRedeemBusy = false
                }
            }
        }
    }
    fun updateCloudSpaceSandboxConfig(machineSize: String, spaceId: String = cloudSession?.activeSpaceId.orEmpty()) {
        val current = cloudSession ?: return
        if (cloudSandboxConfigBusy) return
        val targetSpace = spaceId.trim().ifBlank { current.activeSpaceId }
        if (targetSpace.isBlank()) {
            cloudSandboxConfigError = "未选择目标云端空间，请先选择空间后重试。"
            cloudSandboxConfigMessage = ""
            return
        }
        val cleanSize = machineSize.trim()
        val seq = ++cloudSandboxConfigSeq
        val accountEpoch = cloudAccountEpoch
        cloudSandboxConfigBusy = true
        cloudSandboxConfigError = ""
        cloudSandboxConfigMessage = ""
        viewModelScope.launch {
            try {
                val updatedSpace = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.updateSpaceSandboxConfig(
                        serverUrl = active.serverOrigin,
                        accessToken = active.accessToken,
                        spaceId = targetSpace,
                        machineSize = cleanSize,
                    )
                }
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && seq == cloudSandboxConfigSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                    var found = false
                    val nextSpaces = latest.spaces.map { existing ->
                        if (existing.id == updatedSpace.id) {
                            found = true
                            updatedSpace.copy(
                                name = updatedSpace.name.ifBlank { existing.name },
                                role = updatedSpace.role.ifBlank { existing.role },
                                ownerUserId = updatedSpace.ownerUserId.ifBlank { existing.ownerUserId },
                                sandboxMachineSize = updatedSpace.sandboxMachineSize.ifBlank { cleanSize },
                                sandboxMachineSizeExplicit = updatedSpace.sandboxMachineSizeExplicit ?: existing.sandboxMachineSizeExplicit,
                                sandboxConfigAllowed = updatedSpace.sandboxConfigAllowed ?: existing.sandboxConfigAllowed,
                            )
                        } else {
                            existing
                        }
                    }
                    val mergedSpaces = if (found) nextSpaces else (nextSpaces + updatedSpace)
                    val resolvedSize = updatedSpace.sandboxMachineSize.ifBlank { cleanSize }
                    cloudSpacePatchSeq[updatedSpace.id] = (cloudSpacePatchSeq[updatedSpace.id] ?: 0L) + 1L
                    cloudSpacePatchedFields[updatedSpace.id] = PatchedSpaceFields(
                        sandboxMachineSize = resolvedSize,
                        sandboxMachineSizeExplicit = updatedSpace.sandboxMachineSizeExplicit,
                        sandboxConfigAllowed = updatedSpace.sandboxConfigAllowed,
                    )
                    persistCloudSession(latest.copy(spaces = mergedSpaces))
                    val specLabel = when (resolvedSize) {
                        "m_2c4g" -> "2C/4G · 2x"
                        "s_2c2g" -> "2C/2G · 1x"
                        else -> "1C/2G · 1x"
                    }
                    cloudSandboxConfigMessage = "当前空间算力规格已切换为 $specLabel"
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (seq == cloudSandboxConfigSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                    cloudSandboxConfigError = formatRpcError(failure, "无法更新云端沙箱规格，请稍后重试。")
                }
            } finally {
                if (seq == cloudSandboxConfigSeq) {
                    cloudSandboxConfigBusy = false
                }
            }
        }
    }
    fun refreshCloudLinkedServers() {
        val current = cloudSession ?: return
        val cached = readCachedLinkedServers()
        val uid = current.user?.id.orEmpty().trim()
        if (current.serverMode != "official") {
            val servers = cached?.servers.orEmpty()
            cloudLinkedServers = servers
            cloudLinkedServersEnabled = false
            cloudLinkedServersCached = servers.isNotEmpty()
            cloudLinkedServersIssuer = cached?.officialOrigin.orEmpty()
            cloudLinkedServersError = ""
            return
        }
        if (cached != null && cached.officialUserId.isNotBlank() && uid.isNotBlank() && cached.officialUserId != uid) {
            clearCachedLinkedServers()
            cloudLinkedServers = emptyList()
            cloudLinkedServersCached = false
            cloudLinkedServersIssuer = ""
        }
        val seq = ++cloudLinkedServersSeq
        val accountEpoch = cloudAccountEpoch
        cloudLinkedServersBusy = true
        cloudLinkedServersError = ""
        viewModelScope.launch {
            try {
                val res = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.fetchLinkedServers(active.serverOrigin, active.accessToken)
                }
                val latest = cloudSession
                if (accountEpoch != cloudAccountEpoch || seq != cloudLinkedServersSeq || !sameCloudSession(latest, current)) {
                    return@launch
                }
                if (res.enabled) {
                    val issuer = res.issuer?.ifBlank { current.serverOrigin } ?: current.serverOrigin
                    cloudLinkedServers = res.servers
                    cloudLinkedServersEnabled = true
                    cloudLinkedServersCached = false
                    cloudLinkedServersIssuer = issuer
                    saveCachedLinkedServers(issuer, uid, res.servers)
                } else {
                    val fallback = readCachedLinkedServers()
                    val servers = fallback?.servers.orEmpty()
                    cloudLinkedServers = servers
                    cloudLinkedServersEnabled = false
                    cloudLinkedServersCached = servers.isNotEmpty()
                    cloudLinkedServersIssuer = res.issuer?.ifBlank { fallback?.officialOrigin.orEmpty() }
                        ?: fallback?.officialOrigin.orEmpty()
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && seq == cloudLinkedServersSeq && sameCloudSession(latest, current)) {
                    cloudLinkedServersError = formatRpcError(failure, "无法获取自建服务器列表，请稍后重试。")
                }
            } finally {
                if (accountEpoch == cloudAccountEpoch && seq == cloudLinkedServersSeq) {
                    cloudLinkedServersBusy = false
                }
            }
        }
    }
    fun createCloudLinkedServer(
        name: String,
        serverOrigin: String,
        allowAnyWisleUser: Boolean = false,
        oidcProviderId: String = "wisle",
    ) {
        val current = cloudSession ?: return
        if (current.serverMode != "official") {
            cloudLinkedServersError = "请先切回官方云再新增自建服务器"
            return
        }
        if (cloudLinkedServersBusy) return
        val actionSeq = ++cloudLinkedServersActionSeq
        val accountEpoch = cloudAccountEpoch
        cloudLinkedServersSeq++
        cloudLinkedServersBusy = true
        cloudLinkedServersError = ""
        cloudLinkedServerMessage = ""
        viewModelScope.launch {
            try {
                val receipt = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.createLinkedServer(
                        serverUrl = active.serverOrigin,
                        accessToken = active.accessToken,
                        name = name,
                        serverOrigin = serverOrigin,
                        oidcProviderId = oidcProviderId,
                        allowAnyWisleUser = allowAnyWisleUser,
                    )
                }
                val latest = cloudSession
                if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                    return@launch
                }
                cloudLinkedServersSeq++
                val nextServers = cloudLinkedServers.filterNot { it.id == receipt.server.id } + receipt.server
                val issuer = receipt.oidcIssuer?.ifBlank { current.serverOrigin } ?: current.serverOrigin
                cloudLinkedServers = nextServers
                cloudLinkedServersIssuer = issuer
                cloudLinkedServerSecret = receipt
                cloudLinkedServerMessage = "已添加自建服务器「${receipt.server.name}」，请立即复制下方 .env 配置"
                saveCachedLinkedServers(issuer, latest?.user?.id.orEmpty(), nextServers)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                    cloudLinkedServersError = formatRpcError(failure, "无法添加自建服务器，请重试。")
                }
            } finally {
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                    cloudLinkedServersBusy = false
                }
            }
        }
    }
    fun updateCloudLinkedServer(
        id: String,
        name: String? = null,
        serverId: String? = null,
        allowAnyWisleUser: Boolean? = null,
    ) {
        val current = cloudSession ?: return
        if (current.serverMode != "official" || cloudLinkedServersBusy) return
        val actionSeq = ++cloudLinkedServersActionSeq
        val accountEpoch = cloudAccountEpoch
        cloudLinkedServersSeq++
        cloudLinkedServersBusy = true
        cloudLinkedServersError = ""
        cloudLinkedServerMessage = ""
        viewModelScope.launch {
            try {
                val updated = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.updateLinkedServer(
                        serverUrl = active.serverOrigin,
                        accessToken = active.accessToken,
                        id = id,
                        name = name,
                        serverId = serverId,
                        allowAnyWisleUser = allowAnyWisleUser,
                    )
                }
                val latest = cloudSession
                if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                    return@launch
                }
                cloudLinkedServersSeq++
                val nextServers = cloudLinkedServers.map { if (it.id == updated.id) updated else it }
                cloudLinkedServers = nextServers
                cloudLinkedServerMessage = "已切换「${updated.name}」为${if (updated.allowAnyWisleUser) "允许所有 Wisle 用户" else "仅本人账号"}"
                saveCachedLinkedServers(cloudLinkedServersIssuer.ifBlank { current.serverOrigin }, latest?.user?.id.orEmpty(), nextServers)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                    cloudLinkedServersError = formatRpcError(failure, "无法更新自建服务器，请重试。")
                }
            } finally {
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                    cloudLinkedServersBusy = false
                }
            }
        }
    }
    fun rotateCloudLinkedServerSecret(id: String) {
        val current = cloudSession ?: return
        if (current.serverMode != "official" || cloudLinkedServersBusy) return
        val actionSeq = ++cloudLinkedServersActionSeq
        val accountEpoch = cloudAccountEpoch
        cloudLinkedServersSeq++
        cloudLinkedServersBusy = true
        cloudLinkedServersError = ""
        cloudLinkedServerMessage = ""
        viewModelScope.launch {
            try {
                val receipt = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.rotateLinkedServerSecret(active.serverOrigin, active.accessToken, id)
                }
                val latest = cloudSession
                if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                    return@launch
                }
                cloudLinkedServersSeq++
                val nextServers = cloudLinkedServers.map { if (it.id == receipt.server.id) receipt.server else it }
                val issuer = receipt.oidcIssuer?.ifBlank { cloudLinkedServersIssuer.ifBlank { current.serverOrigin } }
                    ?: current.serverOrigin
                cloudLinkedServers = nextServers
                cloudLinkedServersIssuer = issuer
                cloudLinkedServerSecret = receipt
                cloudLinkedServerMessage = "已重置「${receipt.server.name}」密钥，请更新自建服务器 .env"
                saveCachedLinkedServers(issuer, latest?.user?.id.orEmpty(), nextServers)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                    cloudLinkedServersError = formatRpcError(failure, "无法重置服务器密钥，请重试。")
                }
            } finally {
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                    cloudLinkedServersBusy = false
                }
            }
        }
    }
    fun deleteCloudLinkedServer(id: String) {
        val current = cloudSession ?: return
        if (current.serverMode != "official" || cloudLinkedServersBusy) return
        val cleanId = id.trim()
        val actionSeq = ++cloudLinkedServersActionSeq
        val accountEpoch = cloudAccountEpoch
        cloudLinkedServersSeq++
        cloudLinkedServersBusy = true
        cloudLinkedServersError = ""
        cloudLinkedServerMessage = ""
        viewModelScope.launch {
            try {
                cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.deleteLinkedServer(active.serverOrigin, active.accessToken, cleanId)
                }
                val latest = cloudSession
                if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                    return@launch
                }
                cloudLinkedServersSeq++
                val nextServers = cloudLinkedServers.filterNot { it.id == cleanId }
                cloudLinkedServers = nextServers
                if (cloudLinkedServerSecret?.server?.id == cleanId) cloudLinkedServerSecret = null
                cloudLinkedServerMessage = "已移除该自建服务器"
                saveCachedLinkedServers(cloudLinkedServersIssuer.ifBlank { current.serverOrigin }, latest?.user?.id.orEmpty(), nextServers)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                    cloudLinkedServersError = formatRpcError(failure, "无法移除自建服务器，请重试。")
                }
            } finally {
                if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                    cloudLinkedServersBusy = false
                }
            }
        }
    }
    fun dismissCloudLinkedServerSecret() {
        cloudLinkedServerSecret = null
    }
    fun switchToCloudLinkedServer(serverOrigin: String, oidcProviderId: String = "wisle") {
        cloudLinkedServerSecret = null
        cloudLinkedServersError = ""
        val cleanOrigin = runCatching { CloudGatewayClient.validateLinkedServerOrigin(serverOrigin) }
            .getOrElse { failure ->
                cloudLinkedServersError = failure.message ?: "服务器地址格式无效，请检查后重试。"
                return
            }
        val cleanProvider = oidcProviderId.trim().ifBlank { "wisle" }
        cloudPendingSwitchOrigin = cleanOrigin
        startExternalCloudAuth(cleanOrigin, cleanProvider)
    }
    fun prepareSwitchToOfficialCloud() {
        cloudLinkedServerSecret = null
        cloudLinkedServersError = ""
        cloudPendingSwitchOrigin = OFFICIAL_WISLE_CLOUD_URL
    }
    fun switchCloudSpace(spaceId: String) {
        val target = spaceId.trim()
        val current = cloudSession ?: return
        if (target.isBlank() || target == current.activeSpaceId || selectingCloudSpace) return
        if (activeTargetKind == ActiveTargetKind.CLOUD && route == Route.Chat) {
            val active = client
            val epoch = generation
            if (isCloudConnected && active is CloudGatewayClient && active.connected) {
                val prevKey = selectedServer
                selectingCloudSpace = true
                viewModelScope.launch {
                    try {
                        val ack = active.selectSpace(target)
                        if (epoch != generation || client !== active) return@launch
                        check(ack.spaceId == target) { "无法确认是否已切换空间，请刷新后查看。" }
                        val updated = prepareCloudSpaceSwitch(target) ?: return@launch
                        val nextKey = prepareCloudServerKey(updated, target)
                        val nextName = cloudSpaceTitle(updated, target)
                        saveImageDraft()
                        val switchEpoch = ++spaceSwitchCounter
                        uiOwnerEpoch = "$epoch:$switchEpoch"
                        sessionRevision++
                        panelRevision++
                        cancelGitReview()
                        retireDesktopLogin()
                        historyImageReads.values.forEach { it.cancel() }
                        historyImageReads.clear()
                        historyImages.clear()
                        sessionGitCache.clear()
                        clearSessionResults()
                        clearNextPromptState()
                        dynamicPermissionsServer = ""
                        dynamicPermissions = emptyList()
                        mentionFiles = emptyList(); mentionFilesSessionId = ""
                        mentionSessions = emptyList(); mentionSessionsSessionId = ""
                        workspaces = emptyList(); allSessions = emptyList(); catalogBlankSessions = emptyList()
                        agentPresets = emptyList()
                        presetsLoadedServer = ""
                        selectedAgentPresetId = ""
                        newDirectoryName = ""
                        subagentList = emptyList()
                        unconfirmedPrompts.clear()
                        WhaleUiStateMemory.clearForServer(prevKey)
                        desktopReturnPanel = ""
                        modelCatalogDirty = false
                        resetHostSettingsState()
                        desktop.reset()
                        botsRefreshJob?.cancel()
                        botsEventDebounceJob?.cancel()
                        botsState = NativeBotsUiState()
                        offlinePeerMachineIds.clear()
                        peerOfflineSeq.clear()
                        updateSelectedServer(nextKey)
                        lastCloudSpaceId = target
                        history = emptyList(); beforeSeq = null
                        clearAttention()
                        refreshingHistory = false; historyDirty = false
                        panel = ""; panelData = obj(); panelBusy = false
                        update {
                            NativeChatState(
                                epoch = uiOwnerEpoch, route = route, connected = connected,
                                hostName = nextName, connLabel = connLabel, transportLabel = transportLabel,
                                offline = offline, loading = true,
                            )
                        }
                        refreshCatalog(active, epoch)
                        if (epoch != generation || spaceSwitchCounter != switchEpoch) return@launch
                        val targetSession = catalogStartSession()
                        if (targetSession.isNotBlank()) openSession(targetSession) else update { copy(loading = false) }
                    } catch (failure: Throwable) {
                        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                        if (epoch == generation && client === active) {
                            if (selectedServer != prevKey) update { copy(loading = false) }
                            report(formatRpcError(failure, if (selectedServer == prevKey) "切换云端空间失败，请重试。" else "无法读取新空间会话，请刷新后重试。"))
                        }
                    } finally {
                        selectingCloudSpace = false
                    }
                }
            } else {
                connectCloudSpace(target)
            }
        } else {
            prepareCloudSpaceSwitch(target)
        }
    }
    fun refreshCloudDevices() {
        val current = cloudSession ?: return
        val seq = ++cloudDevicesSeq
        val accountEpoch = cloudAccountEpoch
        cloudDevicesBusy = true
        viewModelScope.launch {
            try {
                val devices = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                    cloudApi.fetchDevices(
                        serverUrl = active.serverOrigin,
                        accessToken = active.accessToken,
                        spaceId = active.resolveAccountHubTargetSpaceId().orEmpty(),
                    )
                }
                val latest = cloudSession
                if (accountEpoch == cloudAccountEpoch && seq == cloudDevicesSeq && sameCloudSession(latest, current)) {
                    applyAccountDevicesSnapshot(devices, fromLiveGateway = false)
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            } finally {
                if (accountEpoch == cloudAccountEpoch && seq == cloudDevicesSeq) {
                    cloudDevicesBusy = false
                }
            }
        }
    }

    internal fun resolveAccountHubSpaceId(session: CloudSessionRecord? = cloudSession): String =
        session?.resolveAccountHubTargetSpaceId().orEmpty()

    fun connectCloudAccountHub() {
        val session = cloudSession ?: run {
            error = "请先登录 Wisle 账号"
            return
        }
        val hubSpaceId = session.resolveAccountHubTargetSpaceId().orEmpty()
        if (activeTargetKind == ActiveTargetKind.CLOUD && route == Route.Chat && isCloudConnected) {
            panel = ""
            if (hubSpaceId.isNotBlank() && hubSpaceId != lastCloudSpaceId) {
                switchCloudSpace(hubSpaceId)
            } else {
                onForeground()
            }
            return
        }
        panel = ""
        connectCloudSpace(hubSpaceId)
    }

    fun connectCloudSpace(
        spaceId: String = "",
        preserveTasks: Boolean = false,
        automatic: Boolean = false,
    ) {
        if (connecting && !preserveTasks) return
        val session = cloudSession ?: run {
            error = "请先登录 Wisle 账号"
            return
        }
        val targetSpaceId = session.resolvePreferredCloudSpaceId(spaceId)
        val updatedSession = if (targetSpaceId.isNotBlank() && targetSpaceId != session.activeSpaceId) {
            prepareCloudSpaceSwitch(targetSpaceId) ?: session
        } else {
            session
        }
        val serverKey = prepareCloudServerKey(updatedSession, targetSpaceId)
        val displayTitle = cloudSpaceTitle(updatedSession, targetSpaceId)
        lastConnectionOffer = null
        lastCloudSpaceId = targetSpaceId
        startConnectionLoop(
            targetKind = ActiveTargetKind.CLOUD,
            serverKey = serverKey,
            initialHostName = displayTitle,
            preserveTasks = preserveTasks,
            automatic = automatic,
            persistSelectedComputer = false,
            connectStatusText = "正在连接 Wisle 云端空间…",
            syncStatusText = "正在同步云端会话…",
            reconnectStatusText = "正在重新连接云端空间…",
            buildTransport = { epoch ->
                // The loop outlives a hot Space switch. Reconnect the last
                // acknowledged Space, not the one used to build the first socket.
                val current = (readCloudSession() ?: updatedSession).copy(activeSpaceId = lastCloudSpaceId)
                createCloudClient(
                    current,
                    { payload -> viewModelScope.launch { if (epoch == generation) onMux(payload) } },
                    { ack ->
                        viewModelScope.launch {
                            if (epoch == generation && ack.spaceId.isNotBlank() && ack.spaceId == lastCloudSpaceId) {
                                val latest = readCloudSession()
                                if (latest != null) {
                                    val resolvedName = cloudSpaceTitle(latest, ack.spaceId)
                                    update { copy(hostName = resolvedName) }
                                }
                            }
                        }
                    },
                )
            },
            onAuthFailureRefresh = {
                val current = readCloudSession() ?: return@startConnectionLoop false
                if (current.refreshToken.isBlank()) return@startConnectionLoop false
                try {
                    cloudAuthRefreshCoordinator.refreshOnce(
                        expectedSession = current,
                        expectedEpoch = cloudAccountEpoch,
                        failedAccessToken = current.accessToken,
                    ) != null
                } catch (err: Throwable) {
                    if (err is CancellationException && err !is TimeoutCancellationException) throw err
                    false
                }
            },
            canReconnect = { readCloudSession() != null },
        )
    }
    private fun connect(
        offer: Offer,
        saved: SavedComputer?,
        preserveTasks: Boolean = false,
        automatic: Boolean = false,
    ) {
        lastCloudSpaceId = ""
        lastConnectionOffer = offer
        var nextOffer = offer
        var nextSaved = saved
        startConnectionLoop(
            targetKind = ActiveTargetKind.COMPUTER,
            serverKey = offer.serverId,
            initialHostName = saved?.computerName.orEmpty(),
            preserveTasks = preserveTasks,
            automatic = automatic,
            persistSelectedComputer = true,
            connectStatusText = "正在连接电脑…",
            syncStatusText = "正在同步电脑上的会话…",
            reconnectStatusText = "正在重新连接电脑…",
            buildTransport = { epoch ->
                val replaceEndpoints = nextOffer.authBootstrap != null
                createClient(
                    nextOffer,
                    nextSaved,
                    "${Build.MANUFACTURER} ${Build.MODEL}",
                    { record -> if (epoch == generation) persist(record, replaceEndpoints = replaceEndpoints) },
                    { payload -> viewModelScope.launch { if (epoch == generation) onMux(payload) } },
                    { name -> viewModelScope.launch { if (epoch == generation) update { copy(hostName = name) } } },
                )
            },
            onBeforeRetry = {
                val credential = readComputers().find { it.serverId == selectedServer } ?: return@startConnectionLoop false
                nextSaved = credential
                nextOffer = credential.offer()
                true
            },
            canReconnect = { readComputers().any { it.serverId == selectedServer } },
        )
    }
    private fun startConnectionLoop(
        targetKind: ActiveTargetKind,
        serverKey: String,
        initialHostName: String,
        preserveTasks: Boolean,
        automatic: Boolean = false,
        persistSelectedComputer: Boolean,
        connectStatusText: String,
        syncStatusText: String,
        reconnectStatusText: String,
        buildTransport: (Long) -> MobileSessionTransport,
        onAuthFailureRefresh: suspend () -> Boolean = { false },
        onBeforeRetry: () -> Boolean = { true },
        canReconnect: () -> Boolean,
    ) {
        if (draftSaveJob?.isActive == true) flushDrafts()
        val sameTarget = activeTargetKind == targetKind && selectedServer == serverKey
        val keepTasks = preserveTasks && sameTarget
        val restoredFromState = pendingRestoredSessionId.takeIf {
            pendingRestoredRoute == Route.Chat.name && (pendingRestoredServer.isBlank() || pendingRestoredServer == serverKey)
        }.orEmpty()
        val restoredSession = chat.sessionId.takeIf { sameTarget }.orEmpty().ifBlank { restoredFromState }
        val existingModels = chat.modelOptions.takeIf { sameTarget }.orEmpty()
        val existingCommands = chat.slashCommands.takeIf { sameTarget }.orEmpty()
        startupHandled = true
        saveImageDraft()
        cancelGitReview()
        val loginClosedByRetire = if (!keepTasks) retireDesktopLogin() else false
        generation++
        if (!keepTasks) {
            spaceSwitchCounter = 0L
            uiOwnerEpoch = "$generation:$spaceSwitchCounter"
            desktopReturnPanel = ""
            modelCatalogDirty = false
            resetHostSettingsState()
            desktop.reset()
        }
        networkProbeJob?.cancel(); networkProbeJob = null; probingClient = null
        connectionJob?.cancel(); observerJob?.cancel(); pollJob?.cancel()
        if (!loginClosedByRetire) client?.close()
        client = null
        reconnectEnabled = keepTasks; authenticationRejected = false; catalogReady = false; catalogDirty = false; catalogSyncEpoch = null
        activeTargetKind = targetKind
        updateSelectedServer(serverKey)
        if (persistSelectedComputer) store.selectedComputer = serverKey
        if (!keepTasks) {
            workspaces = emptyList(); allSessions = emptyList(); catalogBlankSessions = emptyList(); agentPresets = emptyList(); subagentList = emptyList(); presetsLoadedServer = ""
            selectedAgentPresetId = ""; newDirectoryName = ""; unconfirmedPrompts.clear()
        }
        if (sameTarget.not()) {
            sessionGitCache.clear()
            clearSessionResults()
            clearNextPromptState()
            dynamicPermissionsServer = ""
            dynamicPermissions = emptyList()
            fileDrafts.clear()
            mentionFiles = emptyList(); mentionFilesSessionId = ""
            mentionSessions = emptyList(); mentionSessionsSessionId = ""
        }
        history = emptyList(); beforeSeq = null
        clearAttention(keepResults = sameTarget)
        pendingReads.clear()
        historyImages.clear(); historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear()
        val shouldRetainRestoredPanel = pendingRestoredRoute == Route.Chat.name && pendingRestoredPanel.isNotBlank() &&
            (pendingRestoredServer.isBlank() || pendingRestoredServer == serverKey)
        if (!shouldRetainRestoredPanel && (!keepTasks || panel !in RETAINED_TASK_PANELS)) { panel = ""; panelData = obj() }
        panelBusy = false; refreshingHistory = false; historyDirty = false; recentMuxActivity = false
        val seededModels = existingModels.ifEmpty { cachedModels(serverKey) }
        val seededCommands = existingCommands.ifEmpty { cachedSlashCommands(serverKey) }
        chat = NativeChatState(epoch = uiOwnerEpoch, route = "chat", offline = true, loading = true, connLabel = connectStatusText, hostName = initialHostName,
            sessionId = restoredSession, sessions = if (keepTasks) chat.sessions else emptyList(), draft = draftData.string(draftKey(restoredSession)),
            attachments = imageDrafts[draftKey(restoredSession)].orEmpty(), fileAttachments = fileDrafts[draftKey(restoredSession)].orEmpty(),
            modelOptions = seededModels, slashCommands = seededCommands)
        clearTargetHint(targetKind, serverKey)
        error = ""; connecting = !keepTasks; autoConnecting = automatic && !keepTasks; connectionStatus = connectStatusText; transportMode = null
        route = if (keepTasks) Route.Chat else Route.Connect
        connectionJob = viewModelScope.launch {
            var retryDelay = 1_000L
            var restoringTasks = keepTasks
            var authRefreshedThisRound = false
            while (isActive) {
                val epoch = generation
                val connection = try {
                    buildTransport(epoch)
                } catch (failure: Exception) {
                    if (epoch == generation) {
                        val message = formatConnectionError(failure, targetKind)
                        if (route == Route.Chat) update { copy(connected = false, loading = true, offline = true, error = message, connLabel = message) }
                        else {
                            connecting = false
                            autoConnecting = false
                            recordTargetHint(targetKind, serverKey, failure)
                            connectionStatus = if (automatic) "" else "连接失败，请检查网络后重试。"
                            error = if (automatic) "" else message
                            route = Route.Connect
                        }
                    }
                    return@launch
                }
                client = connection
                val observer = launch(start = CoroutineStart.UNDISPATCHED) {
                    launch(start = CoroutineStart.UNDISPATCHED) {
                        connection.status.collect { status ->
                            if (epoch == generation) {
                                if (connecting && !connection.connected) connectionStatus = status
                                update { copy(connLabel = status, offline = !connection.connected) }
                            }
                        }
                    }
                    launch(start = CoroutineStart.UNDISPATCHED) {
                        connection.transportMode.collect { mode ->
                            if (epoch == generation) {
                                transportMode = mode
                                update { copy(transportLabel = mode?.displayLabel.orEmpty()) }
                            }
                        }
                    }
                    if (connection is CloudGatewayClient) {
                        launch(start = CoroutineStart.UNDISPATCHED) {
                            connection.devicesUpdateSeq.collect { seq ->
                                if (epoch == generation && seq > 0L) {
                                    applyAccountDevicesSnapshot(connection.accountDevices.value, fromLiveGateway = true)
                                }
                            }
                        }
                    }
                }
                observerJob = observer
                val failure = try {
                    if (automatic && targetKind == ActiveTargetKind.COMPUTER) {
                        withTimeout(AUTO_CONNECT_COMPUTER_TIMEOUT_MS) { connection.connect() }
                    } else {
                        connection.connect()
                    }
                    if (epoch != generation) return@launch
                    authRefreshedThisRound = false
                    retryDelay = 1_000L
                    val currentMode = connection.transportMode.value ?: transportMode
                    transportMode = currentMode
                    update { copy(connected = true, offline = false, loading = true, error = "", transportLabel = currentMode?.displayLabel.orEmpty()) }
                    if (connecting) connectionStatus = syncStatusText
                    connection.subscribe()
                    botsEventUnsubscribe?.invoke()
                    botsEventUnsubscribe = connection.addBotsEventListener { event ->
                        viewModelScope.launch {
                            if (epoch == generation) {
                                val evSpace = event.string("spaceId").trim()
                                val evPeer = event.string("originMachineId")
                                    .ifBlank { event.string("machineId") }
                                    .ifBlank { parsePeerRawId(event.string("botId"))?.machineId.orEmpty() }
                                    .ifBlank { parsePeerRawId(event.string("groupId"))?.machineId.orEmpty() }
                                    .ifBlank { parsePeerRawId(event.string("uid"))?.machineId.orEmpty() }
                                val isPeer = !isCloudSandboxShareSource(event.string("shareSource"), event.string("hostKind")) && evPeer.isNotBlank()
                                if (isAllowedCloudSpaceId(evSpace, isVerifiedLivePeer = isPeer, peerMachineId = evPeer)) {
                                    onBotsEventReceived(epoch)
                                }
                            }
                        }
                    }
                    val enteringChat = route != Route.Chat
                    syncCatalog(connection, epoch, restoringTasks, failConnection = enteringChat)
                    if (epoch != generation) return@launch
                    if (enteringChat) {
                        check(catalogReady && !chat.loading) { "会话尚未同步完成，请重试连接" }
                        val resolvedMode = connection.transportMode.value ?: transportMode
                        transportMode = resolvedMode
                        val restorePanel = pendingRestoredPanel.takeIf {
                            pendingRestoredRoute == Route.Chat.name && it.isNotBlank() &&
                                (pendingRestoredServer.isBlank() || pendingRestoredServer == serverKey)
                        }.orEmpty()
                        pendingRestoredPanel = ""
                        pendingRestoredRoute = ""
                        pendingRestoredServer = ""
                        panel = if (restorePanel == "git") "" else restorePanel
                        update { copy(transportLabel = resolvedMode?.displayLabel.orEmpty()) }
                        clearTargetHint(targetKind, serverKey)
                        route = Route.Chat; connecting = false; autoConnecting = false; connectionStatus = "已连接"; error = ""
                        if (restorePanel == "git" && currentSession()?.cwd?.isNotBlank() == true) {
                            openGit()
                        } else if (restorePanel == "desktop") {
                            desktop.open(desktop.state.section.ifBlank { "account" }, desktop.state.path)
                        } else if (restorePanel == "bots") {
                            refreshBotsOverview()
                        }
                    } else if (panel == "desktop" && desktop.state.section == "terminal") {
                        desktop.resubscribeActiveTerminal()
                    } else if (panel == "bots") {
                        refreshBotsOverview(silent = true)
                    }
                    reconnectEnabled = true
                    acknowledgeVisibleResult()
                    startPoll()
                    connection.awaitDisconnect()
                } catch (failure: Throwable) {
                    if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                    failure
                } finally {
                    botsEventUnsubscribe?.invoke()
                    botsEventUnsubscribe = null
                    observer.cancel()
                    connection.close()
                }
                if (epoch != generation) return@launch
                pollJob?.cancel()
                transportMode = null
                val message = formatConnectionError(failure, targetKind)
                val isForbiddenFailure = failure is CloudGatewayForbiddenException
                val isAuthFailure = failure is RelayAuthenticationException || failure is CloudGatewayAuthException
                if (isForbiddenFailure) {
                    reconnectEnabled = false
                    authenticationRejected = true
                    if (activeTargetKind == ActiveTargetKind.CLOUD) cloudAuthError = message
                    generation++
                    spaceSwitchCounter = 0L
                    uiOwnerEpoch = "$generation:$spaceSwitchCounter"
                    catalogReady = false
                    client = null
                    connecting = false
                    autoConnecting = false
                    recordTargetHint(targetKind, serverKey, failure)
                    val stayInChat = route == Route.Chat
                    connectionStatus = if (automatic && !stayInChat) "" else "无权访问"
                    if (!stayInChat) {
                        error = if (automatic) "" else message
                        route = Route.Connect
                    }
                    update { copy(connected = false, offline = true, loading = false, error = if (stayInChat) message else "", connLabel = message, transportLabel = "") }
                    return@launch
                }
                if (isAuthFailure) {
                    if (failure is CloudGatewayAuthException && !authRefreshedThisRound && onAuthFailureRefresh()) {
                        authRefreshedThisRound = true
                        restoringTasks = restoringTasks || route == Route.Chat
                        catalogReady = false
                        generation++
                        if (connecting) connectionStatus = "正在刷新凭据并重连…"
                        if (route == Route.Chat) {
                            update { copy(epoch = generation.toString(), connected = false, offline = true, loading = true, error = "", connLabel = "正在刷新凭据并重连…", transportLabel = "") }
                        } else {
                            spaceSwitchCounter = 0L
                            uiOwnerEpoch = "$generation:$spaceSwitchCounter"
                        }
                        continue
                    } else {
                        if (epoch != generation) return@launch
                        reconnectEnabled = false
                        authenticationRejected = true
                        if (activeTargetKind == ActiveTargetKind.CLOUD && cloudAuthError.isBlank()) {
                            cloudAuthError = message
                        }
                        client = null
                    }
                }
                if (route != Route.Chat) {
                    generation++
                    spaceSwitchCounter = 0L
                    uiOwnerEpoch = "$generation:$spaceSwitchCounter"
                    reconnectEnabled = false; catalogReady = false; client = null
                    connecting = false; autoConnecting = false
                    recordTargetHint(targetKind, serverKey, failure)
                    connectionStatus = if (automatic) "" else "连接失败，请检查网络后重试。"
                    error = if (automatic) "" else message
                    route = Route.Connect
                    update { copy(connected = false, offline = true, loading = false, error = "", connLabel = message, transportLabel = "") }
                    return@launch
                }
                update { copy(connected = if (isAuthFailure) false else chat.connected, offline = true, connLabel = message, error = message, transportLabel = "") }
                if (!reconnectEnabled || !canReconnect()) {
                    client = null
                    update { copy(connected = false, offline = true, loading = false, connLabel = message, error = message, transportLabel = "") }
                    return@launch
                }
                // Retire callbacks before waiting; every retry uses the persisted credential.
                generation++
                val recoveryEpoch = generation
                clearAttention(keepResults = true)
                pendingReads.clear()
                dynamicPermissionsServer = ""
                history = emptyList(); beforeSeq = null; refreshingHistory = false; historyDirty = false; catalogDirty = false
                historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear(); historyImages.clear()
                if (panel !in RETAINED_TASK_PANELS) { panel = ""; panelData = obj() }
                panelBusy = false; cancelGitReview(); restoringTasks = true; catalogReady = false
                update { copy(epoch = recoveryEpoch.toString(), approval = null, question = null, pendingApprovals = emptyList(), pendingQuestions = emptyList(), busy = false, olderLoading = false, loading = true, connLabel = reconnectStatusText) }
                if (!foregroundFlow.value) {
                    update { copy(connLabel = "已暂停自动重连，回到前台后继续") }
                    foregroundFlow.first { it }
                    if (recoveryEpoch != generation) return@launch
                }
                withTimeoutOrNull(retryDelay) { retryWakeup.receive() }
                if (!foregroundFlow.value) {
                    update { copy(connLabel = "已暂停自动重连，回到前台后继续") }
                    foregroundFlow.first { it }
                }
                if (recoveryEpoch != generation) return@launch
                retryDelay = (retryDelay * 2).coerceAtMost(15_000L)
                if (!onBeforeRetry()) return@launch
            }
        }
    }
    private suspend fun syncCatalog(connection: MobileSessionTransport, epoch: Long, preserveTasks: Boolean = false, failConnection: Boolean = false) {
        val restoredSession = chat.sessionId
        if (epoch != generation || catalogSyncEpoch == epoch) return
        catalogSyncEpoch = epoch
        update { copy(loading = true, error = "") }
        try {
            refreshCatalog(connection, epoch, keepSessionId = restoredSession)
            if (epoch != generation) return
            catalogReady = true
            pendingRestoredSessionId = ""
            if (chat.sessionId != restoredSession) return
            val targetFromNotification = pendingNotificationSessionId.takeIf { id ->
                (pendingNotificationOwner.isBlank() || pendingNotificationOwner == selectedServer) &&
                    id.isNotBlank() && chat.sessions.any { it.id == id }
            }.orEmpty()
            pendingNotificationSessionId = ""
            pendingNotificationOwner = ""
            val session = targetFromNotification.ifBlank {
                restoredSession.takeIf { id -> chat.sessions.any { it.id == id } } ?: catalogStartSession()
            }
            if (session.isBlank()) update { copy(sessionId = "", loading = false) }
            else {
                if (connecting) connectionStatus = "正在加载会话…"
                val opened = prepareSession(session, preserveTasks, fromNotification = targetFromNotification.isNotBlank()) ?: return
                loadSession(connection, epoch, session, opened.first, opened.second)
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation) {
                catalogReady = false
                if (failConnection) throw failure
                update { copy(loading = false, error = formatRpcError(failure, "无法同步电脑上的会话，请重试。")) }
            }
        } finally {
            if (catalogSyncEpoch == epoch) catalogSyncEpoch = null
        }
    }
    private val chatStateLock = Any()
    internal fun update(transform: NativeChatState.() -> NativeChatState) {
        synchronized(chatStateLock) {
            chat = chat.transform().copy(seq = chat.seq + 1)
        }
    }
    internal fun report(message: String) { update { copy(banner = message) } }
    private fun action(work: suspend (MobileSessionTransport, Long) -> Unit) {
        val connection = client ?: return
        val epoch = generation
        viewModelScope.launch {
            try { work(connection, epoch) } catch (failure: Throwable) {
                if ((failure !is CancellationException || failure is TimeoutCancellationException) && epoch == generation) {
                    if (!handlePossiblePeerOfflineError(failure)) {
                        report(formatRpcError(failure, "电脑没有响应，请确认桌面端在线后重试。"))
                    }
                }
            }
        }
    }
    private fun activeCloudSpaceId(): String =
        lastCloudSpaceId.trim().ifBlank { cloudSession?.activeSpaceId.orEmpty().trim() }

    private fun isAllowedCloudSpaceId(
        rawSpaceId: String,
        isVerifiedLivePeer: Boolean = false,
        peerMachineId: String = "",
    ): Boolean {
        if (activeTargetKind != ActiveTargetKind.CLOUD) return true
        val incoming = rawSpaceId.trim()
        if (incoming.isEmpty()) return true
        val active = activeCloudSpaceId()
        if (active.isEmpty()) return true
        if (incoming == active) return true
        if (isVerifiedLivePeer) {
            val hubSpaceId = cloudSession?.verifiedAccountHubSpaceId().orEmpty().trim()
            if (hubSpaceId.isNotEmpty() && incoming == hubSpaceId) {
                val cleanMachine = peerMachineId.trim()
                val knownOnlinePeer = cleanMachine.isNotEmpty() && accountDevices.any {
                    it.machineId.trim() == cleanMachine && it.isOnlineShared
                }
                if (knownOnlinePeer) return true
            }
        }
        return false
    }

    private suspend fun refreshCatalog(connection: MobileSessionTransport, epoch: Long, keepSessionId: String = "") {
        val owner = uiOwnerEpoch
        val refreshStartSeq = peerPresenceSeq
        val sessions = connection.host("session.list").objectValue().objects("items")
        if (epoch != generation || owner != uiOwnerEpoch) return
        val data = connection.host("workspace.list").objectValue()
        if (epoch != generation || owner != uiOwnerEpoch) return
        val items = data.objects("items")
        val rawSessionsById = sessions.associateBy { it.string("sessionId") }
        val projectDirectories = sessions.mapNotNullTo(mutableSetOf()) { row ->
            if (sessionPresentationOwner(row) == "project") sessionPresentationWorkingDirectory(row).takeIf { it.isNotBlank() } else null
        }
        val archived = data["archivedSessionIds"].arrayValue().map { it.text() }.toSet()
        val pinnedIds = data["pinnedSessionIds"].arrayValue().map { it.text() }
        val pinnedSet = pinnedIds.toSet()
        val pinnedRank = pinnedIds.withIndex().associate { it.value to it.index }
        val bySession = mutableMapOf<String, JsonObject>()
        items.forEach { ws -> ws["sessionIds"].arrayValue().forEach { bySession[it.text()] = ws } }
        val order = items.flatMap { it["sessionIds"].arrayValue().map { id -> id.text() } }.withIndex().associate { it.value to it.index }
        val preservedId = keepSessionId.ifBlank { chat.sessionId }
        val currentDevices = accountDevices
        val blockedOfflinePeers = offlinePeerMachineIds.filterTo(mutableSetOf()) { mid ->
            val offlineAt = peerOfflineSeq[mid] ?: 0L
            offlineAt > refreshStartSeq ||
                currentDevices.any { it.machineId.trim() == mid && !it.isOnlineShared }
        }
        workspaces = items.mapNotNull { wsItem ->
            val wsId = wsItem.string("workspaceId")
            val wsPath = wsItem.string("path")
            val wsSessionIds = wsItem["sessionIds"].arrayValue().map { it.text() }
            val projectDir = wsPath.isNotBlank() && wsPath in projectDirectories
            val sidebarVisible = if (wsSessionIds.isEmpty()) {
                !projectDir
            } else {
                !wsSessionIds.all { sid ->
                    val raw = rawSessionsById[sid] ?: return@all false
                    (raw.string("origin") == "dshbot" || hasPluginPresentation(raw)) ||
                        (projectDir && isEffectiveBlankSession(raw) && sid != preservedId)
                }
            }
            val parsedPeer = parsePeerRawId(wsId)
            val originMachineId = wsItem.string("originMachineId").trim()
                .ifBlank { parsedPeer?.machineId.orEmpty() }
            val wsHostKind = wsItem.string("hostKind").trim()
            val shareSource = wsItem.string("shareSource").trim()
                .ifBlank {
                    when {
                        wsHostKind.equals("cloud-sandbox", ignoreCase = true) || wsHostKind.equals("sandbox", ignoreCase = true) -> "cloud-sandbox"
                        wsHostKind.equals("device-shared", ignoreCase = true) -> "device-shared"
                        parsedPeer != null -> "live-peer"
                        else -> ""
                    }
                }
            val isWsSandbox = isCloudSandboxShareSource(shareSource, wsHostKind)
            val wsPeerMachine = if (isWsSandbox) "" else originMachineId
            val wsSpaceId = wsItem.string("spaceId").trim()
            if (!isAllowedCloudSpaceId(wsSpaceId, isVerifiedLivePeer = wsPeerMachine.isNotEmpty(), peerMachineId = wsPeerMachine)) {
                return@mapNotNull null
            }
            if (wsPeerMachine.isNotEmpty() && wsPeerMachine in blockedOfflinePeers) {
                return@mapNotNull null
            }
            val matchedDev = lookupCloudDevice(wsPeerMachine, currentDevices)
            val originHostName = wsItem.string("originHostName")
                .ifBlank { wsItem.string("originDeviceName") }
                .trim()
                .ifBlank { matchedDev?.rawDisplayName.orEmpty() }
            val originPlatform = wsItem.string("originPlatform")
                .trim()
                .ifBlank { matchedDev?.platform.orEmpty() }
            if (wsPeerMachine.isNotBlank() && originHostName.isNotBlank()) {
                knownOnlinePeerNames[wsPeerMachine] = originHostName
            }
            NativeWorkspace(
                id = wsId,
                title = wsItem.string("title"),
                path = wsPath,
                sidebarVisible = sidebarVisible,
                shareSource = shareSource,
                originMachineId = originMachineId,
                originHostName = originHostName,
                originPlatform = originPlatform,
            )
        }
        val scratchCwd = data.string("scratchCwd")
        val remoteScratchCwds = buildSet {
            data["remoteScratchCwds"].arrayValue().forEach { elem ->
                val p = elem.text().trim()
                if (p.isNotEmpty()) add(p)
            }
            data["scratchCwds"].arrayValue().forEach { elem ->
                val p = elem.text().trim()
                if (p.isNotEmpty()) add(p)
            }
        }
        val reusableBlanks = mutableListOf<NativeSession>()
        val rejectedSessionIds = mutableSetOf<String>()
        allSessions = sessions.mapNotNull { row ->
            val origin = row.string("origin")
            if (origin == "dshbot" || hasPluginPresentation(row)) return@mapNotNull null
            val projectionValues = row["projections"].objectValue()["values"].objectValue()
            val listMeta = projectionValues["sessionListMetadata"].objectValue()
            val sessionId = row.string("sessionId")
            val ws = bySession[sessionId]
            val rowCwd = row.string("cwd")
            val parsedPeer = parsePeerRawId(sessionId)
            val originMachineId = row.string("originMachineId")
                .ifBlank { listMeta.string("originMachineId") }
                .ifBlank { ws?.string("originMachineId").orEmpty() }
                .trim()
                .ifBlank { parsedPeer?.machineId.orEmpty() }
            val rowHostKind = row.string("hostKind")
                .ifBlank { listMeta.string("hostKind") }
                .ifBlank { ws?.string("hostKind").orEmpty() }
                .trim()
            val shareSource = row.string("shareSource")
                .ifBlank { listMeta.string("shareSource") }
                .ifBlank { ws?.string("shareSource").orEmpty() }
                .trim()
                .ifBlank {
                    when {
                        rowHostKind.equals("cloud-sandbox", ignoreCase = true) || rowHostKind.equals("sandbox", ignoreCase = true) -> "cloud-sandbox"
                        rowHostKind.equals("device-shared", ignoreCase = true) -> "device-shared"
                        parsedPeer != null -> "live-peer"
                        else -> ""
                    }
                }
            val isRowSandbox = isCloudSandboxShareSource(shareSource, rowHostKind)
            val rowPeerMachine = if (isRowSandbox) "" else originMachineId
            val rowSpaceId = row.string("spaceId")
                .ifBlank { listMeta.string("spaceId") }
                .ifBlank { ws?.string("spaceId").orEmpty() }
                .trim()
            if (!isAllowedCloudSpaceId(rowSpaceId, isVerifiedLivePeer = rowPeerMachine.isNotEmpty(), peerMachineId = rowPeerMachine)) {
                rejectedSessionIds.add(sessionId)
                return@mapNotNull null
            }
            if (rowPeerMachine.isNotEmpty() && rowPeerMachine in blockedOfflinePeers) {
                rejectedSessionIds.add(sessionId)
                return@mapNotNull null
            }
            val matchedDev = lookupCloudDevice(rowPeerMachine, currentDevices)
            val originHostName = row.string("originHostName")
                .ifBlank { row.string("originDeviceName") }
                .ifBlank { listMeta.string("originHostName") }
                .ifBlank { ws?.string("originHostName").orEmpty() }
                .trim()
                .ifBlank { matchedDev?.rawDisplayName.orEmpty() }
            val originPlatform = row.string("originPlatform")
                .ifBlank { listMeta.string("originPlatform") }
                .ifBlank { ws?.string("originPlatform").orEmpty() }
                .trim()
                .ifBlank { matchedDev?.platform.orEmpty() }
            if (rowPeerMachine.isNotBlank() && originHostName.isNotBlank()) {
                knownOnlinePeerNames[rowPeerMachine] = originHostName
            }
            val isScratchFlag = row["isScratch"].flag() ||
                listMeta["isScratch"].flag() ||
                (scratchCwd.isNotBlank() && rowCwd == scratchCwd) ||
                (rowCwd.isNotBlank() && rowCwd in remoteScratchCwds)
            val inScratch = isScratchFlag
            val allowCloudUngrouped = activeTargetKind == ActiveTargetKind.CLOUD && (
                rowSpaceId.isNotBlank() ||
                    isScratchFlag ||
                    parsedPeer != null ||
                    (items.isEmpty() && scratchCwd.isBlank())
                )
            if (sessionId != preservedId && !allowCloudUngrouped && ws == null && origin != "subagent" && !inScratch && sessionId !in archived) return@mapNotNull null
            val effectiveBlank = isEffectiveBlankSession(row)
            val title = projectionValues.string("title")
            val workspaceLabel = ws?.string("title").orEmpty().ifBlank { if (ws == null && inScratch) "通用对话" else "" }
            val sessionItem = NativeSession(
                id = sessionId,
                title = title.ifBlank { "新会话" },
                workspace = workspaceLabel,
                running = row["running"].flag(),
                readOnly = origin == "subagent" || sessionId in archived,
                cwd = rowCwd.ifBlank { ws?.string("path").orEmpty() },
                workspaceId = ws?.string("workspaceId").orEmpty(),
                archived = sessionId in archived,
                origin = origin,
                parentSessionId = row.string("parentSessionId"),
                updatedAtMs = parseSessionTimestampMs(row),
                blank = effectiveBlank,
                pinned = sessionId !in archived && sessionId in pinnedSet,
                unread = sessionId !in archived && sessionId in results.unread,
                managedComposer = sessionPresentationComposer(row) == "managed",
                shareSource = shareSource,
                originMachineId = originMachineId,
                originHostName = originHostName,
                originPlatform = originPlatform,
                isScratch = isScratchFlag,
            )
            if (effectiveBlank && sessionId !in archived && origin != "subagent") {
                reusableBlanks += sessionItem
            }
            if (effectiveBlank && sessionId != preservedId && sessionId !in archived) return@mapNotNull null
            sessionItem
        }.sortedWith(
            compareBy<NativeSession>(
                { !(it.blank && it.id == preservedId) },
                { if (it.pinned) pinnedRank[it.id] ?: Int.MAX_VALUE else Int.MAX_VALUE },
                { -it.updatedAtMs },
                { order[it.id] ?: Int.MAX_VALUE },
                { it.id },
            ),
        ) + archived.filter { id ->
            id !in rejectedSessionIds &&
                parsePeerRawId(id)?.machineId?.let { it in blockedOfflinePeers } != true &&
                sessions.none { it.string("sessionId") == id }
        }.map { NativeSession(it, "缺失会话", "", false, true, archived = true) }
        catalogBlankSessions = reusableBlanks.sortedByDescending { it.updatedAtMs }
        val current = currentSession()
        val offlineBannerMid = chat.offlinePeerBanner?.machineId.orEmpty()
        val currentPeerMid = current?.resolvedOriginMachineId().orEmpty()
        val recoveredActiveFromCatalog = offlineBannerMid.isNotBlank() &&
            current != null &&
            !current.archived &&
            currentPeerMid == offlineBannerMid &&
            offlineBannerMid !in blockedOfflinePeers
        if (recoveredActiveFromCatalog) {
            offlinePeerMachineIds.remove(offlineBannerMid)
            peerOfflineSeq.remove(offlineBannerMid)
        }
        update { copy(sessions = allSessions.filterNot { it.archived }, title = current?.title ?: title,
            running = current?.running ?: running, readOnly = readOnlyReason(current),
            cloudViewer = this@DshViewModel.cloudViewer, error = if (catalogReady) "" else error,
            offlinePeerBanner = if (recoveredActiveFromCatalog) null else offlinePeerBanner) }
    }
    internal fun currentSession() = allSessions.find { it.id == chat.sessionId }
    private fun draftKey(sessionId: String) = "$selectedServer/$sessionId"
    private fun <K, V> putBounded(map: LinkedHashMap<K, V>, key: K, value: V, maxSize: Int) {
        map[key] = value
        trimLinkedMap(map, maxSize)
    }
    private fun <K, V> trimLinkedMap(map: LinkedHashMap<K, V>, maxSize: Int) {
        if (map.size <= maxSize) return
        val iter = map.entries.iterator()
        while (map.size > maxSize && iter.hasNext()) {
            iter.next()
            iter.remove()
        }
    }
    private fun flushDrafts() {
        draftSaveJob?.cancel()
        draftSaveJob = null
        if (!storeReady) return
        synchronized(store) {
            store.draftsJson = draftData.toString()
        }
    }
    fun flushDraftsSync() {
        draftSaveJob?.cancel()
        draftSaveJob = null
        if (!storeReady) return
        synchronized(store) {
            store.flushDraftsSync(draftData.toString())
        }
    }
    private fun saveDraft(sessionId: String, value: String, immediate: Boolean = false) {
        val key = draftKey(sessionId)
        draftData = JsonObject(if (value.isEmpty()) draftData - key else draftData + (key to JsonPrimitive(value)))
        if (chat.sessionId == sessionId) {
            val restored = if (value.isBlank()) visibleCachedNextPrompt(sessionId) else null
            update {
                copy(
                    draft = value,
                    nextPromptSuggestion = restored?.text.orEmpty(),
                    nextPromptSeq = restored?.seq,
                )
            }
        }
        if (immediate) {
            flushDrafts()
        } else {
            draftSaveJob?.cancel()
            draftSaveJob = viewModelScope.launch {
                delay(300)
                draftSaveJob = null
                if (!storeReady) return@launch
                synchronized(store) {
                    store.draftsJson = draftData.toString()
                }
            }
        }
    }
    private fun saveImageDraft() {
        if (chat.sessionId.isNotBlank()) {
            val key = draftKey(chat.sessionId)
            if (chat.attachments.isEmpty()) imageDrafts.remove(key)
            else putBounded(imageDrafts, key, chat.attachments, MAX_IMAGE_DRAFTS)
            if (chat.fileAttachments.none { it.receiptId.isNotBlank() && !it.uploading }) fileDrafts.remove(key)
            else putBounded(fileDrafts, key, chat.fileAttachments.filter { it.receiptId.isNotBlank() && !it.uploading }, MAX_IMAGE_DRAFTS)
        }
    }
    private fun readCatalogCache(): JsonObject =
        synchronized(store) {
            runCatching { storageJson.parseToJsonElement(store.catalogCacheJson.ifBlank { "{}" }).objectValue() }.getOrElse { obj() }
        }
    // A cold launch may have no SavedStateHandle. Only restore an ordinary
    // session that is still visible in this computer's or cloud member's catalog.
    private fun catalogStartSession(): String {
        val visible = chat.sessions
        if (visible.isEmpty()) return ""
        val recent = readCatalogCache()[selectedServer].objectValue().string("recentSessionId")
        return visible.firstOrNull { it.id == recent && it.origin != "subagent" }?.id ?: visible.first().id
    }
    private fun cachedModels(serverId: String = selectedServer): List<NativeModelOption> {
        if (serverId.isBlank()) return emptyList()
        return readCatalogCache()[serverId].objectValue().objects("models").mapNotNull { item ->
            val id = item.string("id").ifBlank { item.string("value") }
            if (id.isBlank()) return@mapNotNull null
            val provider = item.string("provider")
            NativeModelOption(
                provider = provider,
                id = id,
                label = item.string("label").ifBlank { id },
                efforts = item["efforts"].arrayValue().mapNotNull { effort ->
                    val obj = effort as? JsonObject
                    val effortId = obj?.string("id")?.ifBlank { obj.string("value") } ?: effort.text()
                    if (effortId.isBlank()) null else NativeModelEffort(effortId, obj?.string("label")?.ifBlank { effortId } ?: effortId)
                },
                supportsImages = (item["supportsImages"] as? JsonPrimitive)?.booleanOrNull,
                providerLabel = item.string("providerLabel").ifBlank { provider },
                description = item.string("description"),
                contextWindow = item["contextWindow"].number(),
                maxTokens = item["maxTokens"].number(),
                configured = (item["configured"] as? JsonPrimitive)?.booleanOrNull ?: true,
                defaultEffort = item.string("defaultEffort"),
            )
        }
    }
    private fun cachedSelectedModel(serverId: String = selectedServer): JsonObject =
        if (serverId.isBlank()) obj() else readCatalogCache()[serverId].objectValue()["selected"].objectValue()
    private fun cachedSlashCommands(serverId: String = selectedServer): List<NativeSlashCommand> {
        if (serverId.isBlank()) return emptyList()
        return readCatalogCache()[serverId].objectValue()["slashCommands"].arrayValue().mapNotNull { item ->
            val obj = item as? JsonObject
            val name = obj?.string("name") ?: item.text()
            if (name.isBlank()) null else NativeSlashCommand(name, obj?.string("description").orEmpty(), obj?.string("hint").orEmpty())
        }
    }
    private fun writeCatalogCache(
        serverId: String = selectedServer,
        models: List<NativeModelOption>? = null,
        selected: JsonObject? = null,
        commands: List<NativeSlashCommand>? = null,
        recentSessionId: String? = null,
    ) {
        if (serverId.isBlank()) return
        synchronized(store) {
            val root = readCatalogCache()
            val cached = root[serverId].objectValue()
            val updated = cached.toMutableMap()
            if (recentSessionId != null) updated["recentSessionId"] = JsonPrimitive(recentSessionId)
            if (models != null) {
                updated["models"] = JsonArray(models.map { model ->
                    val map = mutableMapOf<String, JsonElement>(
                        "provider" to JsonPrimitive(model.provider),
                        "id" to JsonPrimitive(model.id),
                        "value" to JsonPrimitive(model.id),
                        "label" to JsonPrimitive(model.label),
                        "efforts" to JsonArray(model.efforts.map { obj("id" to it.id, "label" to it.label) }),
                        "providerLabel" to JsonPrimitive(model.providerLabel),
                        "description" to JsonPrimitive(model.description),
                        "configured" to JsonPrimitive(model.configured),
                        "defaultEffort" to JsonPrimitive(model.defaultEffort),
                    )
                    model.supportsImages?.let { map["supportsImages"] = JsonPrimitive(it) }
                    model.contextWindow?.let { map["contextWindow"] = JsonPrimitive(it) }
                    model.maxTokens?.let { map["maxTokens"] = JsonPrimitive(it) }
                    JsonObject(map)
                })
            }
            if (selected != null && selected.isNotEmpty()) updated["selected"] = selected
            if (commands != null) {
                updated["slashCommands"] = JsonArray(commands.map { obj("name" to it.name, "description" to it.description, "hint" to it.hint) })
            }
            if (updated != cached) store.catalogCacheJson = JsonObject(root + (serverId to JsonObject(updated))).toString()
        }
    }
    internal fun openSession(id: String, preservePanel: Boolean = false, fromNotification: Boolean = false) {
        if (connecting) return
        val opened = prepareSession(id, preservePanel, fromNotification) ?: return
        action { connection, epoch ->
            try { loadSession(connection, epoch, id, opened.first, opened.second) }
            catch (failure: Throwable) {
                if ((failure !is CancellationException || failure is TimeoutCancellationException) && epoch == generation && chat.sessionId == id && sessionRevision == opened.second) {
                    if (handlePossiblePeerOfflineError(failure, id)) {
                        update { copy(loading = false, modelCatalogLoading = false) }
                    } else {
                        update { copy(loading = false, modelCatalogLoading = false, error = formatRpcError(failure, "无法加载会话，请重试。")) }
                    }
                }
            }
        }
    }
    private fun prepareSession(id: String, preservePanel: Boolean, fromNotification: Boolean): Pair<NativeSession?, Long>? {
        if (chat.busy || chat.offline || !catalogReady) return null
        if (draftSaveJob?.isActive == true) flushDrafts()
        val keepPanel = !fromNotification && preservePanel && chat.sessionId == id && panel in RETAINED_TASK_PANELS
        saveImageDraft()
        cancelGitReview()
        if (!keepPanel) { retireDesktopLogin(); panel = ""; desktop.reset() }
        sessionRevision++
        val revision = sessionRevision
        historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear(); historyImages.clear()
        history = emptyList(); beforeSeq = null
        val session = (allSessions + subagentList).find { it.id == id }
        val isSubagent = session?.origin == "subagent"
        val seededModels = if (isSubagent) emptyList() else chat.modelOptions.ifEmpty { cachedModels() }
        val seededCommands = if (isSubagent) emptyList() else chat.slashCommands.ifEmpty { cachedSlashCommands() }
        val cachedGit = sessionGitCache[id]
        // A previously visited session can restore a scroll position far above its latest turn.
        if (visibleTail != null && chat.sessionId != id) visibleTail = false
        update { copy(sessionId = id, title = session?.title ?: "新会话", rows = emptyList(), overview = NativeSessionOverview(), queue = emptyList(), usage = null,
            openAtLatest = fromNotification,
            approval = pendingApproval(id), question = pendingQuestion(id, null),
            pendingApprovals = allPendingApprovals(), pendingQuestions = allPendingQuestions(),
            hasOlder = false, loading = true, readOnly = readOnlyReason(session), cloudViewer = this@DshViewModel.cloudViewer,
            running = session?.running == true, draft = draftData.string(draftKey(id)),
            attachments = imageDrafts[draftKey(id)].orEmpty(), fileAttachments = fileDrafts[draftKey(id)].orEmpty(), error = "",
            editingMessageSeq = null, editingOriginalText = "", nextPromptSuggestion = "", nextPromptSeq = null,
            managedComposer = session?.managedComposer == true,
            model = "", modelOptions = seededModels, slashCommands = seededCommands, modelCurrentId = "", modelCurrentProvider = "", modelCurrentEffort = "",
            modelCatalogLoading = !isSubagent, modelCatalogLoaded = isSubagent, modelCatalogError = "", modelCatalogFailures = emptyList(),
            permission = "", permissionCurrent = "", permissionOptions = emptyList(), planOn = false, banner = "",
            isSubagentView = isSubagent, parentSessionId = session?.parentSessionId.orEmpty(),
            gitBranchSummary = cachedGit?.first.orEmpty(), gitChangeCount = cachedGit?.second ?: 0,
            offlinePeerBanner = null) }
        return session to revision
    }
    private suspend fun loadSession(connection: MobileSessionTransport, epoch: Long, id: String, session: NativeSession?, revision: Long) {
        loadHistory(connection, epoch, id)
        if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
        if (session?.origin == "subagent") {
            update { copy(loading = false, modelCatalogLoading = false, modelCatalogLoaded = true) }
            return
        }
        if (session != null && !session.archived) writeCatalogCache(recentSessionId = id)
        update {
            copy(
                loading = false,
                modelOptions = modelOptions.ifEmpty { cachedModels() },
                slashCommands = slashCommands.ifEmpty { cachedSlashCommands() },
            )
        }
        acknowledgeVisibleResult()
        fetchModelCatalog(connection, epoch, id, revision)
        ensurePermissionCatalog(connection, epoch)
        val commandsResult = runCatching {
            connection.host("commands/list", obj("args" to obj("agentId" to id))).arrayValue().map { command ->
                val item = command.objectValue()
                NativeSlashCommand(item.string("name"), item.string("description"), item["input"].objectValue().string("hint"))
            }
        }.onFailure { failure ->
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        }
        if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
        commandsResult.onSuccess { commands ->
            writeCatalogCache(commands = commands)
            update { copy(slashCommands = commands) }
        }.onFailure {
            update { copy(slashCommands = slashCommands.ifEmpty { cachedSlashCommands() }) }
        }
    }
    private fun refreshModelCatalogAsync(id: String) {
        if (id.isBlank() || id != chat.sessionId || connecting || chat.offline || chat.offlinePeerBanner != null || !catalogReady || currentSession()?.origin == "subagent") return
        if (chat.modelCatalogLoading) return
        val revision = sessionRevision
        action { connection, epoch ->
            fetchModelCatalog(connection, epoch, id, revision)
        }
    }
    private suspend fun fetchModelCatalog(
        connection: MobileSessionTransport,
        epoch: Long,
        id: String,
        revision: Long? = null,
    ) {
        val sameOwner = { epoch == generation && chat.sessionId == id && (revision == null || sessionRevision == revision) }
        if (!sameOwner()) return
        update { copy(modelCatalogLoading = true, modelCatalogError = "") }
        modelCatalogDirty = false
        val modelsResult = runCatching {
            connection.host("session.models", obj("sessionId" to id)).objectValue()
        }.onFailure { failure ->
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        }
        if (!sameOwner()) return
        modelsResult.onSuccess { catalog ->
            val routable = catalog["routableProviders"]?.arrayValue()?.map { it.text() }?.toSet()
            val models = catalog.objects("groups").flatMap { group ->
                val groupId = group.string("id")
                val isConfigured = routable == null || groupId in routable
                group.objects("models").map { model ->
                    val reasoningObj = model["reasoning"].objectValue()
                    val efforts = reasoningObj.objects("efforts").map {
                        NativeModelEffort(it.string("id"), it.string("name").ifBlank { it.string("id") })
                    }
                    val defaultEffort = reasoningObj.string("defaultEffort")
                        .ifBlank { reasoningObj.string("default") }
                        .ifBlank { model.string("defaultEffort") }
                        .ifBlank { efforts.firstOrNull { it.id == "medium" }?.id ?: efforts.firstOrNull()?.id.orEmpty() }
                    NativeModelOption(
                        provider = groupId,
                        id = model.string("id"),
                        label = model.string("name").ifBlank { model.string("id") },
                        efforts = efforts,
                        supportsImages = (model["inputModalities"] as? JsonArray)?.any { it.text() == "image" },
                        providerLabel = group.string("name").ifBlank { groupId },
                        description = model.string("description"),
                        contextWindow = model["contextWindow"].number(),
                        maxTokens = model["maxTokens"].number(),
                        configured = isConfigured,
                        defaultEffort = defaultEffort,
                    )
                }
            }
            val failures = catalog.objects("failures").mapNotNull { item ->
                val failureId = item.string("id").ifBlank { item.string("provider") }
                val message = item.string("message").ifBlank { item.string("error") }
                val name = item.string("name").ifBlank { failureId }
                if (failureId.isBlank() && message.isBlank()) null
                else NativeModelFailure(failureId, name, message)
            }
            val selectedFromCatalog = (catalog["current"] ?: catalog["default"]).objectValue()
            val keepCurrentSelection = chat.modelCurrentId.isNotBlank() &&
                (models.isEmpty() || models.any { it.provider == chat.modelCurrentProvider && it.id == chat.modelCurrentId })
            val selected = if (keepCurrentSelection) {
                obj("provider" to chat.modelCurrentProvider, "model" to chat.modelCurrentId, "reasoningEffort" to chat.modelCurrentEffort)
            } else {
                selectedFromCatalog
            }
            writeCatalogCache(models = models, selected = selected)
            update {
                copy(
                    modelOptions = models,
                    modelCurrentProvider = selected.string("provider"),
                    modelCurrentId = selected.string("model"),
                    modelCurrentEffort = selected.string("reasoningEffort"),
                    model = selected.string("model"),
                    modelCatalogLoading = false,
                    modelCatalogLoaded = true,
                    modelCatalogError = "",
                    modelCatalogFailures = failures,
                )
            }
        }.onFailure { failure ->
            val fallbackModels = chat.modelOptions.ifEmpty { cachedModels() }
            val cachedSel = cachedSelectedModel()
            val resolvedProvider = chat.modelCurrentProvider.ifBlank { cachedSel.string("provider").ifBlank { fallbackModels.firstOrNull()?.provider.orEmpty() } }
            val resolvedModelId = chat.modelCurrentId.ifBlank { cachedSel.string("model").ifBlank { fallbackModels.firstOrNull()?.id.orEmpty() } }
            val resolvedEffort = if (chat.modelCurrentId.isNotBlank()) chat.modelCurrentEffort else cachedSel.string("reasoningEffort")
            update {
                copy(
                    modelOptions = fallbackModels,
                    modelCurrentProvider = resolvedProvider,
                    modelCurrentId = resolvedModelId,
                    modelCurrentEffort = resolvedEffort,
                    model = resolvedModelId,
                    modelCatalogLoading = false,
                    modelCatalogLoaded = true,
                    modelCatalogError = formatRpcError(failure, "无法获取模型列表，请重试。"),
                    modelCatalogFailures = emptyList(),
                )
            }
        }
    }
    private fun historyPayload(id: String, before: Long?): JsonObject {
        val payload = obj("sessionId" to id, "maxMessages" to 50).toMutableMap()
        (allSessions + subagentList).find { it.id == id && it.origin == "subagent" }?.let { child ->
            require(child.parentSessionId.isNotBlank()) { "子智能体未关联有效会话，请刷新会话列表" }
            payload["address"] = obj(
                "kind" to "subagent",
                "parentSessionId" to child.parentSessionId,
                "childSessionId" to id,
                "mode" to child.subagentMode.ifBlank { "unknown" },
            )
        }
        if (before != null) payload["beforeSeq"] = jsonValue(before)
        return JsonObject(payload)
    }

    internal suspend fun readTurn(target: NativeTurn): List<NativeRow> {
        val connection = checkNotNull(client) { "连接已断开" }
        val id = chat.sessionId
        val revision = sessionRevision
        val epoch = generation
        fun checkOwner() {
            check(epoch == generation && revision == sessionRevision && client === connection && chat.sessionId == id) {
                "会话已切换，请重新打开"
            }
        }
        val rows = readHistoricalTurn(target) { before ->
            checkOwner()
            val page = connection.host("session.history", historyPayload(id, before)).objectValue()
            checkOwner()
            page
        }
        return resolveHistoryImagesWithRef(rows) { image ->
            checkOwner()
            val response = readImage(connection, id, image)
            checkOwner()
            response
        }
    }

    private suspend fun loadHistory(connection: MobileSessionTransport, epoch: Long, id: String, older: Boolean = false) {
        val revision = sessionRevision
        val result = connection.host("session.history", historyPayload(id, if (older) beforeSeq else null)).objectValue()
        val projections = connection.host("session.projections", obj("sessionId" to id)).objectValue()
        if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
        val events = result.objects("events")
        val committedHistory = history.filter { historySeq(it) != null }
        val mergedHistory = if (older) mergeHistory(events, committedHistory) else mergeHistory(committedHistory, events).sortedBy { historySeq(it) ?: Long.MAX_VALUE }
        history = when {
            mergedHistory.size <= MAX_HISTORY_ENTRIES -> mergedHistory
            older -> mergedHistory.take(MAX_HISTORY_ENTRIES)
            else -> mergedHistory.takeLast(MAX_HISTORY_ENTRIES)
        }
        history.forEach { entry ->
            val event = historyEvent(entry)
            if (event.string("type") == "approval/decided") {
                val key = id to event["data"].objectValue().string("id")
                liveApprovals.remove(key); resolvedApprovals.add(key)
            }
        }
        val minSeq = history.mapNotNull(::historySeq).minOrNull() ?: events.mapNotNull(::historySeq).minOrNull()
        if (older || beforeSeq == null) beforeSeq = minSeq
        val values = projections["values"].objectValue()
        val selection = values["modelSelection"].objectValue()
        val currentModel = listOf("next", "pending", "lastUsed").firstNotNullOfOrNull { selection[it] as? JsonObject } ?: obj()
        val permissions = values["permissions"].objectValue().string("currentValue")
        val plan = values["plan"].objectValue()
        val projectedQuestion = parseProjectedContinuedQuestion(id, values)
        val permCatalog = effectivePermissions()
        val lastTurn = history.lastOrNull { historyEvent(it).string("type") in setOf("turn/start", "turn/end") }
        val isRunningNow = lastTurn?.let { historyEvent(it).string("type") == "turn/start" } ?: chat.running
        val hasPresentationValue = "presentation" in values || "presentation" in values["sessionListMetadata"].objectValue()
        val isManagedNow = if (hasPresentationValue) {
            isManagedComposerValues(values)
        } else {
            currentSession()?.managedComposer == true || chat.managedComposer
        }
        val turnSeq = historyTurnSeq()
        val nextRows = nativeHistoryRows()
        if (isRunningNow || isManagedNow) {
            nextPromptJob?.cancel()
            nextPromptJob = null
            nextPromptCache.remove(id)
        } else {
            val existing = nextPromptCache[id]
            if (existing != null && existing.sourceSeq != turnSeq) {
                nextPromptCache.remove(id)
            }
        }
        val cachedForTurn = if (!isRunningNow && !isManagedNow) {
            nextPromptCache[id]?.takeIf { it.sourceSeq == turnSeq }
        } else {
            null
        }
        val immediateSuggestion = cachedForTurn?.takeIf {
            it.text.isNotEmpty() &&
                hostNextPromptEnabled() &&
                chat.draft.isBlank() &&
                chat.editingMessageSeq == null &&
                chat.readOnly.isBlank() &&
                currentSession()?.origin != "subagent" &&
                (id to it.seq) !in settledNextPrompts
        }
        update { copy(rows = nextRows, overview = nativeSessionOverview(values, history), queue = nativeQueuedMessages(values), usage = nativeSessionUsage(values), olderLoading = false, error = if (catalogReady) "" else error,
            title = values.string("title").ifBlank { title },
            running = isRunningNow,
            managedComposer = isManagedNow,
            hasOlder = if (older || beforeSeq == minSeq) result["hasMore"].flag() && minSeq != null else hasOlder,
            approval = pendingApproval(id), question = pendingQuestion(id, projectedQuestion),
            pendingApprovals = allPendingApprovals(), pendingQuestions = allPendingQuestions(),
            permission = permCatalog.find { it.id == permissions }?.label ?: permissions.ifBlank { permission },
            permissionCurrent = permissions.ifBlank { permissionCurrent }, permissionOptions = permCatalog,
            planOn = if (plan.isNotEmpty()) if (plan["pending"].flag()) !plan["active"].flag() else plan["active"].flag() else planOn,
            modelCurrentProvider = currentModel.string("provider").ifBlank { modelCurrentProvider },
            modelCurrentId = currentModel.string("model").ifBlank { modelCurrentId },
            modelCurrentEffort = if (currentModel.isNotEmpty()) currentModel.string("reasoningEffort") else modelCurrentEffort,
            model = currentModel.string("model").ifBlank { model },
            nextPromptSuggestion = immediateSuggestion?.text.orEmpty(),
            nextPromptSeq = immediateSuggestion?.seq) }
        if (!older) acknowledgeVisibleResult()
        if (!older && !isRunningNow && !isManagedNow && cachedForTurn == null && hostNextPromptEnabled() && nextRows.isNotEmpty() && chat.readOnly.isBlank() && currentSession()?.origin != "subagent") {
            fetchNextPromptSuggestionAsync(connection, epoch, id, revision, turnSeq)
        }
        val sourceRows = chat.rows
        fun ownsImages() = epoch == generation && chat.sessionId == id && sessionRevision == revision
        if (sourceRows.none { row -> row.images.any { (it.attachmentId.isNotBlank() || it.attachmentJson.isNotBlank()) && it.data.isEmpty() && it.error.isEmpty() } }) return
        viewModelScope.launch {
            resolveHistoryImagesWithRef(sourceRows, onResolved = { image ->
                if (!ownsImages()) throw CancellationException("会话已切换")
                val cacheKey = image.attachmentId.ifBlank { image.attachmentJson }
                if (cacheKey.isNotBlank()) putBounded(historyImages, cacheKey, image, MAX_HISTORY_IMAGES)
                update { copy(rows = nativeHistoryRows()) }
                if (image.error.isNotEmpty()) {
                    wisleLogW("WisleImages", "历史图片读取失败：${image.error}")
                    report("部分历史图片无法加载，请重新打开会话后重试。")
                }
            }) { image ->
                if (!ownsImages()) throw CancellationException("会话已切换")
                val cacheKey = image.attachmentId.ifBlank { image.attachmentJson }
                val cached = historyImages[cacheKey]
                if (cached != null) {
                    if (cached.error.isNotEmpty()) throw IllegalStateException(cached.error)
                    obj(
                        "attachment" to obj("attachmentId" to image.attachmentId, "mediaType" to cached.mediaType),
                        "data" to cached.data,
                    )
                } else {
                    val reading = historyImageReads.getOrPut(cacheKey) { viewModelScope.async {
                        try {
                            Result.success(readImage(connection, id, image))
                        } catch (failure: Exception) {
                            currentCoroutineContext().ensureActive()
                            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                            Result.failure(failure)
                        }
                    } }
                    try {
                        val value = reading.await().getOrThrow()
                        if (!ownsImages()) throw CancellationException("会话已切换")
                        value
                    } finally { if (historyImageReads[cacheKey] === reading) historyImageReads.remove(cacheKey) }
                }
            }
        }
    }
    private suspend fun readImage(connection: MobileSessionTransport, id: String, image: NativeImage): JsonObject {
        val reference = image.attachmentJson.takeIf { it.isNotBlank() }?.let { raw ->
            runCatching { storageJson.parseToJsonElement(raw).objectValue() }.getOrNull()
        }?.takeIf { it.isNotEmpty() }
        val payload = if (reference != null) obj("sessionId" to id, "attachment" to reference)
            else obj("sessionId" to id, "attachmentId" to image.attachmentId)
        return connection.host("session.attachment", payload).objectValue()
    }
    private fun nativeHistoryRows() = foldNativeHistory(history).map { row -> row.copy(images = row.images.map { image ->
        val cacheKey = image.attachmentId.ifBlank { image.attachmentJson }
        historyImages[cacheKey] ?: image
    }) }
    private fun pendingApproval(id: String): NativeApproval? {
        val pending = historyApprovals(history).firstOrNull { (id to it.id) !in resolvedApprovals }?.let { liveApprovals[id to it.id] ?: it.copy(sessionId = id) }
            ?: liveApprovals.entries.firstOrNull { it.key.first == id && it.key !in resolvedApprovals }?.value
        return pending?.let { if (it.rpcId.isBlank()) it.copy(error = "正在同步审批连接，稍后重试") else it }
    }
    private fun pendingQuestion(id: String, projected: NativeUserQuestion? = chat.question?.takeIf { it.sessionId == id && it.continued }): NativeUserQuestion? {
        val live = liveQuestions.entries.firstOrNull { it.key.first == id && it.key !in resolvedQuestions }?.value
        if (live != null) return live
        return projected?.takeIf { (id to it.requestId) !in resolvedQuestions }
    }
    private fun allPendingApprovals(): List<NativeApproval> =
        liveApprovals.entries
            .filter { it.key !in resolvedApprovals }
            .map { (_, item) -> if (item.rpcId.isBlank()) item.copy(error = "正在同步审批连接，稍后重试") else item }
    private fun allPendingQuestions(): List<NativeUserQuestion> =
        liveQuestions.entries
            .filter { it.key !in resolvedQuestions }
            .map { it.value }
    private fun sessionTitleFor(sessionId: String): String =
        (allSessions + subagentList + chat.sessions).find { it.id == sessionId }?.title?.takeIf { it.isNotBlank() }
            ?: if (chat.sessionId == sessionId && chat.title.isNotBlank()) chat.title else sessionId
    internal fun openSessionFromNotification(sessionId: String, owner: String = "") {
        if (sessionId.isBlank()) return
        if (owner.isNotEmpty() && route == Route.Chat && owner != selectedServer) return
        if (catalogReady && !connecting && !chat.offline && (allSessions + chat.sessions).any { it.id == sessionId }) {
            pendingNotificationSessionId = ""
            pendingNotificationOwner = ""
            openSession(sessionId, fromNotification = true)
        } else {
            pendingNotificationSessionId = sessionId
            pendingNotificationOwner = owner
        }
    }
    private fun effectivePermissions(): List<NativePermissionOption> = dynamicPermissions.ifEmpty { PERMISSIONS }
    private suspend fun ensurePermissionCatalog(connection: MobileSessionTransport, epoch: Long) {
        if (epoch != generation || selectedServer.isBlank() || dynamicPermissionsServer == selectedServer) return
        val catalog = runCatching { connection.host("permissionPresets.catalog", obj()).objectValue() }.getOrNull() ?: return
        if (epoch != generation) return
        val options = catalog.objects("options").mapNotNull { entry ->
            val id = entry.string("name").ifBlank { entry.string("id") }
            if (id.isBlank()) null else {
                val base = PERMISSIONS_BY_ID[id]
                NativePermissionOption(
                    id = id,
                    label = base?.label ?: entry.string("label").ifBlank { id },
                    description = entry.string("description").ifBlank { base?.description.orEmpty() },
                )
            }
        }
        if (options.isNotEmpty()) {
            dynamicPermissions = options
            dynamicPermissionsServer = selectedServer
            val current = chat.permissionCurrent
            update {
                copy(
                    permissionOptions = options,
                    permission = options.find { it.id == current }?.label ?: permission,
                )
            }
        }
    }
    private fun clearNextPromptState() {
        nextPromptJob?.cancel()
        nextPromptJob = null
        nextPromptCache.clear()
        settledNextPrompts.clear()
    }
    private fun hostNextPromptEnabled(): Boolean {
        val convNs = hostSettingsNamespaces.find { it.ns == "ui-conversation" } ?: return true
        return (convNs.value["nextPrompt"] as? JsonPrimitive)?.booleanOrNull ?: true
    }
    private fun historyTurnSeq(): Long {
        val turnTypes = setOf("turn/start", "turn/end", "user/message", "assistant/message")
        var fallback = 0L
        for (i in history.lastIndex downTo 0) {
            val ev = historyEvent(history[i])
            val type = ev.string("type")
            if (type == "conversation/next-prompt-request") continue
            val seq = historySeq(history[i])
            if (seq != null && type in turnTypes) return seq
            if (seq != null && fallback == 0L) fallback = seq
        }
        return fallback.takeIf { it > 0L } ?: history.size.toLong()
    }
    private fun visibleCachedNextPrompt(sessionId: String): CachedNextPrompt? {
        val cached = nextPromptCache[sessionId] ?: return null
        if (cached.text.isBlank()) return null
        if (chat.running || chat.managedComposer || chat.editingMessageSeq != null || chat.readOnly.isNotBlank()) return null
        if (!hostNextPromptEnabled() || currentSession()?.origin == "subagent") return null
        if ((sessionId to cached.seq) in settledNextPrompts) return null
        return cached
    }
    internal fun acceptNextPromptSuggestion(sessionId: String, text: String) {
        if (sessionId.isBlank() || sessionId != chat.sessionId || chat.readOnly.isNotBlank()) return
        val seq = chat.nextPromptSeq ?: nextPromptCache[sessionId]?.seq ?: historyTurnSeq()
        putBounded(settledNextPrompts, sessionId to seq, true, 128)
        saveDraft(sessionId, text)
    }
    internal fun dismissNextPromptSuggestion(sessionId: String) {
        if (sessionId.isBlank() || sessionId != chat.sessionId) return
        val seq = chat.nextPromptSeq ?: nextPromptCache[sessionId]?.seq ?: historyTurnSeq()
        putBounded(settledNextPrompts, sessionId to seq, true, 128)
        update { copy(nextPromptSuggestion = "", nextPromptSeq = null) }
    }
    private fun fetchNextPromptSuggestionAsync(
        connection: MobileSessionTransport,
        epoch: Long,
        id: String,
        revision: Long,
        sourceSeq: Long,
    ) {
        nextPromptJob?.cancel()
        nextPromptJob = viewModelScope.launch {
            val result = runCatching {
                connection.host("conversation.next-prompt", obj("sessionId" to id)).objectValue()
            }.getOrNull() ?: return@launch
            if (epoch == generation && chat.sessionId == id && sessionRevision == revision && !chat.running && !chat.managedComposer) {
                val text = result.string("text").trim()
                val seq = result["seq"].number() ?: sourceSeq
                putBounded(nextPromptCache, id, CachedNextPrompt(id, seq, text, sourceSeq), 64)
                if (
                    text.isNotEmpty() &&
                    hostNextPromptEnabled() &&
                    chat.draft.isBlank() &&
                    chat.editingMessageSeq == null &&
                    (id to seq) !in settledNextPrompts
                ) {
                    update { copy(nextPromptSuggestion = text, nextPromptSeq = seq) }
                }
            }
        }
    }
    private fun syncUnreadFlagsToState() {
        allSessions = allSessions.map { it.copy(unread = !it.archived && it.id in results.unread) }
        update { copy(sessions = allSessions.filterNot { it.archived }) }
    }
    private fun clearAttention(keepResults: Boolean = false) {
        if (keepResults) {
            for ((session, id) in liveApprovals.keys) attentionNotifier.cancel(session, "approval:$id")
            for ((session, id) in liveQuestions.keys) attentionNotifier.cancel(session, "question:$id")
        } else attentionNotifier.cancelAll()
        liveApprovals.clear(); resolvedApprovals.clear()
        liveQuestions.clear(); resolvedQuestions.clear()
    }
    private fun clearSessionResults() {
        results.reset()
        pendingReads.clear()
        visibleTail = null
    }
    internal fun setTimelineVisible(sessionId: String, atTail: Boolean) {
        if (chat.sessionId != sessionId) return
        visibleTail = atTail
        if (atTail) {
            if (chat.openAtLatest) update { copy(openAtLatest = false) }
            acknowledgeVisibleResult()
        }
    }
    private fun viewingResult(id: String) = foreground && route == Route.Chat &&
        panel.isBlank() && visibleTail != false && !chat.openAtLatest && id == chat.sessionId &&
        !chat.loading && !chat.offline && chat.error.isBlank()

    private fun updateResults(event: JsonObject) {
        results.apply(event) { id, label ->
            if (label == null) attentionNotifier.cancel(id, "result")
            else if (!viewingResult(id)) {
                val row = allSessions.find { it.id == id }
                if (row?.archived != true && row?.origin != "subagent") {
                    attentionNotifier.notifyResult(selectedServer, id, row?.title ?: "后台会话", label)
                }
            }
        }
        syncUnreadFlagsToState()
        acknowledgeVisibleResult()
    }
    private fun acknowledgeVisibleResult() {
        val sessionId = chat.sessionId
        if (!viewingResult(sessionId)) return
        val throughTurn = results.acknowledgeableTurn(sessionId) ?: return
        val connection = client ?: return
        val epoch = generation
        val owner = uiOwnerEpoch
        if (pendingReads[sessionId] == throughTurn) return
        pendingReads[sessionId] = throughTurn
        viewModelScope.launch {
            try {
                if (!viewingResult(sessionId) || owner != uiOwnerEpoch || epoch != generation) return@launch
                connection.host(
                    "sessionStatus.mark",
                    obj("args" to obj("sessionId" to sessionId, "action" to obj("type" to "acknowledge", "throughTurn" to throughTurn))),
                )
                if (epoch == generation && owner == uiOwnerEpoch && results.acknowledgeableTurn(sessionId) == throughTurn) {
                    attentionNotifier.cancel(sessionId, "result")
                    results.unread.remove(sessionId)
                    syncUnreadFlagsToState()
                }
            } catch (failure: Exception) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                // Keep the reminder until the host confirms a read.
            } finally {
                if (epoch == generation && owner == uiOwnerEpoch && pendingReads[sessionId] == throughTurn) {
                    pendingReads.remove(sessionId)
                }
            }
        }
    }
    private fun normalizeStreamEvent(message: JsonObject): JsonObject {
        val type = message.string("type")
        val data = message["data"].objectValue()
        return when (type) {
            "assistant/delta", "thinking/delta" -> {
                val chunk = data["chunk"] ?: obj(
                    "type" to if (type == "thinking/delta") "reasoning-delta" else "text-delta",
                    "text" to data.string("text").ifBlank { data.string("delta").ifBlank { message.string("text").ifBlank { message.string("delta") } } },
                )
                JsonObject(message + ("type" to JsonPrimitive("assistant/chunk")) + ("data" to JsonObject(data + ("chunk" to chunk))))
            }
            "tool/result" -> {
                if (data["message"] is JsonObject) message
                else {
                    val callId = data.string("callId").ifBlank { message.string("callId").ifBlank { data.string("id") } }
                    val name = data.string("name").ifBlank { message.string("name").ifBlank { "tool" } }
                    val text = data.string("text").ifBlank { data.string("output").ifBlank { message.string("text") } }
                    val content = (data["content"] as? JsonArray) ?: JsonArray(listOf(obj("type" to "text", "text" to text)))
                    val synth = obj("source" to obj("callId" to callId, "name" to name), "content" to content)
                    JsonObject(message + ("data" to JsonObject(data + ("callId" to JsonPrimitive(callId)) + ("message" to synth))))
                }
            }
            else -> message
        }
    }
    private fun onMux(payload: JsonObject) {
        recentMuxActivity = true
        val envelope = payload["envelope"].objectValue()
        val event = (envelope["payload"] ?: envelope).objectValue()
        val frameSpaceId = event.string("spaceId")
            .ifBlank { envelope.string("spaceId") }
            .ifBlank { payload.string("spaceId") }
            .trim()
        if (frameSpaceId.isNotEmpty()) {
            val eventPeerMachine = event.string("originMachineId")
                .ifBlank { event.string("machineId") }
                .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
                .ifBlank { parsePeerRawId(event.string("workspaceId"))?.machineId.orEmpty() }
            val isPeerFrame = !isCloudSandboxShareSource(event.string("shareSource"), event.string("hostKind")) &&
                eventPeerMachine.isNotBlank()
            if (!isAllowedCloudSpaceId(frameSpaceId, isVerifiedLivePeer = isPeerFrame, peerMachineId = eventPeerMachine)) {
                return
            }
        }
        val type = event.string("type")
        val errObj = event["error"].objectValue()
        val errCode = event.string("code").ifBlank { errObj.string("code") }
        if (
            type == "peer/offline" ||
            type == "host/peer-offline" ||
            errCode.equals("peer/offline", ignoreCase = true) ||
            errCode.equals("PEER_OFFLINE", ignoreCase = true)
        ) {
            val details = event["details"].objectValue().takeIf { it.isNotEmpty() }
                ?: errObj["details"].objectValue()
            val machineId = event.string("originMachineId")
                .ifBlank { event.string("machineId") }
                .ifBlank { details.string("originMachineId") }
                .ifBlank { details.string("machineId") }
                .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
                .ifBlank { parsePeerRawId(chat.sessionId)?.machineId.orEmpty() }
            val hostName = event.string("originHostName")
                .ifBlank { details.string("originHostName") }
                .ifBlank { details.string("hostName") }
            if (machineId.isNotBlank()) {
                handlePeerOffline(machineId, explicitHostName = hostName)
            }
            return
        }
        if (type == "peer/online" || type == "host/peer-online") {
            val details = event["details"].objectValue()
            val machineId = event.string("originMachineId")
                .ifBlank { event.string("machineId") }
                .ifBlank { details.string("originMachineId") }
                .ifBlank { details.string("machineId") }
                .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
                .ifBlank { parsePeerRawId(event.string("workspaceId"))?.machineId.orEmpty() }
                .ifBlank { chat.offlinePeerBanner?.machineId.orEmpty() }
            val hostName = event.string("originHostName")
                .ifBlank { details.string("originHostName") }
                .ifBlank { details.string("hostName") }
            if (machineId.isNotBlank()) {
                if (hostName.isNotBlank()) knownOnlinePeerNames[machineId.trim()] = hostName.trim()
                handlePeerRecovered(machineId)
            }
            return
        }
        if (type == "host/session-added") {
            val addedMachine = event.string("originMachineId")
                .ifBlank { event.string("machineId") }
                .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
                .trim()
            if (addedMachine.isNotBlank() && addedMachine in offlinePeerMachineIds) {
                val knownOfflineInDevices = accountDevices.any { it.machineId.trim() == addedMachine && !it.isOnlineShared }
                if (!knownOfflineInDevices) {
                    handlePeerRecovered(addedMachine)
                    return
                }
            }
        }
        if (type in setOf("host/session-added", "host/session-removed", "host/session-status", "host/workspace-changed",
                "host/workspace-removed", "host/workspace-order-changed", "host/archived-sessions-changed", "host/pinned-sessions-changed") ||
            type == "session/projection" && event.string("key") in setOf("title", "sessionListMetadata")) {
            if (foreground) action { connection, epoch -> refreshCatalog(connection, epoch) }
            else catalogDirty = true
        }
        if (type in setOf("llm/adapters-updated", "llm/models-updated", "settings/document-updated",
                "credentials/record-updated", "credentials/reference-updated", "authorization/settled")) {
            if (foreground && catalogReady) {
                refreshModelCatalogAsync(chat.sessionId)
                if (hostSettingsNamespaces.isNotEmpty() || panel == "settings") {
                    action { connection, epoch -> fetchHostSettings(connection, epoch) }
                }
            } else {
                modelCatalogDirty = true
            }
        }
        if (type == "permission-presets/catalog-changed") {
            dynamicPermissionsServer = ""
            client?.let { conn ->
                val ep = generation
                viewModelScope.launch { ensurePermissionCatalog(conn, ep) }
            }
            return
        }
        if (type == "host/session-status-baseline" || type == "host/session-unread-changed") {
            if (type == "host/session-status-baseline") clearNextPromptState()
            updateResults(event)
            return
        }
        val owner = event.string("sessionId")
        if (type == "approval/requested") {
            val ownerPeerMid = parsePeerRawId(owner)?.machineId.orEmpty()
            if (ownerPeerMid.isNotEmpty() && ownerPeerMid in offlinePeerMachineIds) return
            val id = event.string("approvalId")
            val rpcId = payload.string("rpcId").ifBlank { envelope.string("rpcId") }
            if (id.isNotBlank() && owner.isNotBlank() && rpcId.isNotBlank()) {
                resolvedApprovals.remove(owner to id)
                val approvalItem = liveApproval(event, rpcId)
                liveApprovals[owner to id] = approvalItem
                update {
                    copy(
                        approval = if (owner == sessionId) pendingApproval(owner) else approval,
                        pendingApprovals = allPendingApprovals(),
                    )
                }
                if (owner != chat.sessionId || !foreground) {
                    attentionNotifier.notifyApproval(owner, id, sessionTitleFor(owner), approvalItem.title, event.string("reason"))
                }
            }
            return
        }
        if (type == "approval/resolved") {
            val approvalId = event.string("approvalId")
            val key = owner to approvalId
            liveApprovals.remove(key); resolvedApprovals.add(key)
            if (owner.isNotBlank() && approvalId.isNotBlank()) {
                attentionNotifier.cancel(owner, "approval:$approvalId")
            }
            update {
                copy(
                    approval = if (owner == sessionId) pendingApproval(owner) else approval,
                    pendingApprovals = allPendingApprovals(),
                )
            }
            if (owner == chat.sessionId) refreshHistory()
            return
        }
        if (type == "question/requested") {
            val ownerPeerMid = parsePeerRawId(owner)?.machineId.orEmpty()
            if (ownerPeerMid.isNotEmpty() && ownerPeerMid in offlinePeerMachineIds) return
            val requestId = event.string("requestId").ifBlank { event.string("id") }
            val callId = event.string("callId")
            val rpcId = payload.string("rpcId").ifBlank { envelope.string("rpcId") }
            val items = parseUserQuestionItems(event["questions"].arrayValue())
            if (requestId.isNotBlank() && owner.isNotBlank() && rpcId.isNotBlank() && items.isNotEmpty()) {
                resolvedQuestions.remove(owner to requestId)
                val questionItem = NativeUserQuestion(
                    requestId = requestId,
                    callId = callId,
                    rpcId = rpcId,
                    sessionId = owner,
                    continued = false,
                    questions = items,
                )
                liveQuestions[owner to requestId] = questionItem
                update {
                    copy(
                        question = if (owner == sessionId) pendingQuestion(owner) else question,
                        pendingQuestions = allPendingQuestions(),
                    )
                }
                if (owner != chat.sessionId || !foreground) {
                    val promptText = items.firstOrNull()?.let { it.header.ifBlank { it.question } }.orEmpty()
                    attentionNotifier.notifyQuestion(owner, requestId, sessionTitleFor(owner), promptText)
                }
            }
            return
        }
        if (type == "question/resolved") {
            val requestId = event.string("requestId").ifBlank { event.string("id") }
            val key = owner to requestId
            liveQuestions.remove(key); resolvedQuestions.add(key)
            if (owner.isNotBlank() && requestId.isNotBlank()) {
                attentionNotifier.cancel(owner, "question:$requestId")
            }
            update {
                copy(
                    question = if (owner == sessionId) pendingQuestion(owner, null) else question,
                    pendingQuestions = allPendingQuestions(),
                )
            }
            if (owner == chat.sessionId) refreshHistory()
            return
        }
        if (owner != chat.sessionId) return
        when (type) {
            "host/session-status", "session/running" -> {
                val runningNow = event["running"].flag()
                if (runningNow) {
                    nextPromptJob?.cancel()
                    nextPromptJob = null
                    nextPromptCache.remove(owner)
                }
                update {
                    copy(
                        running = runningNow,
                        nextPromptSuggestion = if (runningNow) "" else nextPromptSuggestion,
                        nextPromptSeq = if (runningNow) null else nextPromptSeq,
                    )
                }
                refreshHistory()
            }
            "session/projection" -> {
                if (event.string("key") == "presentation") {
                    val managedNow = event["value"].objectValue().string("composer").trim() == "managed"
                    if (managedNow) {
                        nextPromptJob?.cancel()
                        nextPromptJob = null
                        nextPromptCache.remove(owner)
                    }
                    update {
                        copy(
                            managedComposer = managedNow,
                            nextPromptSuggestion = if (managedNow) "" else nextPromptSuggestion,
                            nextPromptSeq = if (managedNow) null else nextPromptSeq,
                        )
                    }
                }
                refreshHistory()
            }
            "session/event" -> {
                val rawMessage = event["event"] as? JsonObject
                if (rawMessage == null || rawMessage.isEmpty()) {
                    refreshHistory()
                    return
                }
                val eventType = rawMessage.string("type")
                val message = normalizeStreamEvent(rawMessage)
                val msgType = message.string("type")
                val entry = obj("event" to message)
                val seq = historySeq(entry)
                if (seq == null || history.none { historySeq(it) == seq }) {
                    val nextHistory = history + entry
                    history = if (nextHistory.size > MAX_HISTORY_ENTRIES) nextHistory.takeLast(MAX_HISTORY_ENTRIES) else nextHistory
                    val nextRunning = when (eventType) {
                        "turn/start", "turn/started" -> true
                        "turn/end", "turn/completed", "turn/error", "turn/interrupt" -> false
                        else -> chat.running
                    }
                    if (nextRunning) {
                        nextPromptJob?.cancel()
                        nextPromptJob = null
                        nextPromptCache.remove(owner)
                    }
                    val incrementalRows = if (msgType == "assistant/chunk") {
                        applyIncrementalStreamChunk(chat.rows, message["data"].objectValue(), seq)
                    } else null
                    update {
                        copy(
                            rows = incrementalRows ?: nativeHistoryRows(),
                            approval = pendingApproval(owner),
                            running = nextRunning,
                            nextPromptSuggestion = if (nextRunning) "" else nextPromptSuggestion,
                            nextPromptSeq = if (nextRunning) null else nextPromptSeq,
                        )
                    }
                }
                if (eventType in TERMINAL_OR_INTERACTIVE_SESSION_EVENTS) refreshHistory()
            }
            else -> refreshHistory()
        }
    }

    private fun applyIncrementalStreamChunk(
        currentRows: List<NativeRow>,
        data: JsonObject,
        seq: Long?,
    ): List<NativeRow>? {
        val chunk = data["chunk"]
        val delta = chunk.objectValue()
        val deltaType = delta.string("type")
        if (deltaType !in setOf("block-start", "", "text", "text-delta", "reasoning", "reasoning-delta")) {
            return currentRows
        }
        val role = if (deltaType == "reasoning-delta" || deltaType == "reasoning" || delta.string("blockType") == "reasoning") {
            "reasoning"
        } else {
            "assistant"
        }
        val index = delta["index"].number()?.toInt() ?: if (role == "reasoning") -1 else 0
        val deltaText = if (deltaType == "block-start") "" else if (chunk is JsonPrimitive) chunk.text() else delta.string("text").ifBlank { data.string("text") }

        // Find contiguous stream-* tail rows matching this turn's unfinalized blocks.
        var tailStart = currentRows.size
        while (tailStart > 0 && currentRows[tailStart - 1].id.startsWith("stream-")) {
            tailStart--
        }
        val tail = currentRows.subList(tailStart, currentRows.size)
        val existingOffset = tail.indexOfFirst { it.role == role && streamRowIndex(it.id) == index }
        if (existingOffset >= 0) {
            if (deltaText.isEmpty()) return currentRows
            val targetIdx = tailStart + existingOffset
            val updated = currentRows.toMutableList()
            val prev = updated[targetIdx]
            updated[targetIdx] = prev.copy(
                text = prev.text + deltaText,
                running = targetIdx == updated.lastIndex,
            )
            return updated
        }
        // Only append O(1) when arriving in ascending index order; out-of-order block fallback folds safely.
        val lastTailIndex = tail.lastOrNull()?.id?.let(::streamRowIndex)
        if (lastTailIndex != null && index < lastTailIndex) return null
        if (deltaText.isEmpty()) return currentRows
        val updated = currentRows.toMutableList()
        if (updated.isNotEmpty() && updated.last().running && updated.last().role in setOf("assistant", "reasoning")) {
            updated[updated.lastIndex] = updated.last().copy(running = false)
        }
        updated += NativeRow(
            id = "stream-${seq ?: currentRows.size}-$index",
            role = role,
            text = deltaText,
            running = true,
        )
        return updated
    }

    private fun streamRowIndex(id: String): Int? {
        val tail = id.removePrefix("stream-")
        val firstDash = tail.indexOf('-')
        if (firstDash < 0 || firstDash >= tail.lastIndex) return null
        return tail.substring(firstDash + 1).toIntOrNull()
    }
    private fun refreshHistory() {
        if (chat.sessionId.isBlank() || client == null) return
        if (!foreground) { historyDirty = true; return }
        if (refreshingHistory) { historyDirty = true; return }
        refreshingHistory = true
        val id = chat.sessionId
        action { connection, epoch -> try { loadHistory(connection, epoch, id) } finally {
            if (epoch == generation) {
                refreshingHistory = false
                if (historyDirty && foreground) { historyDirty = false; refreshHistory() }
            }
        } }
    }
    private fun startPoll() {
        pollJob?.cancel(); if (!foreground) return
        pollJob = viewModelScope.launch {
            while (isActive && foreground) {
                delay(4_000)
                if (!foreground) break
                if (recentMuxActivity) {
                    recentMuxActivity = false
                    continue
                }
                if (client?.connected == true && (chat.running || chat.approval != null || chat.queue.isNotEmpty())) refreshHistory()
            }
        }
    }
    fun onForeground() {
        val wasBackground = !foreground
        foreground = true
        foregroundFlow.value = true
        retryWakeup.trySend(Unit)
        if (route != Route.Chat) return
        if (client?.connected != true) {
            if (authenticationRejected || connectionJob?.isActive == true) return
            when {
                activeTargetKind == ActiveTargetKind.CLOUD && cloudSession != null -> connectCloudSpace(lastCloudSpaceId, preserveTasks = true)
                computers.any { it.serverId == selectedServer } -> reopenComputer(selectedServer)
                else -> { error = "配对尚未完成，请在桌面端刷新二维码后重新扫描"; route = Route.Connect }
            }
            return
        }
        action { connection, epoch ->
            try {
                if (!catalogReady) {
                    if (wasBackground) withTimeout(NETWORK_PROBE_TIMEOUT_MS) { syncCatalog(connection, epoch, preserveTasks = true) }
                    else syncCatalog(connection, epoch, preserveTasks = true)
                } else {
                    if (wasBackground) withTimeout(NETWORK_PROBE_TIMEOUT_MS) { refreshCatalog(connection, epoch) }
                    else refreshCatalog(connection, epoch)
                    catalogDirty = false
                    if (epoch != generation) return@action
                    historyDirty = false
                    refreshHistory()
                    if (modelCatalogDirty) {
                        modelCatalogDirty = false
                        val sid = chat.sessionId
                        if (sid.isNotBlank() && currentSession()?.origin != "subagent") {
                            fetchModelCatalog(connection, epoch, sid)
                        }
                    }
                }
                if (epoch == generation) startPoll()
            } catch (failure: TimeoutCancellationException) {
                if (epoch == generation && client === connection) {
                    connection.abortOnNetworkDrop("唤醒连接超时，正在重连")
                }
            }
        }
    }
    fun onBackground() {
        if (draftSaveJob?.isActive == true) flushDrafts()
        foreground = false
        foregroundFlow.value = false
        pollJob?.cancel()
        networkProbeJob?.cancel(); networkProbeJob = null; probingClient = null
    }
    fun onNetworkAvailable() {
        if (foreground && reconnectEnabled && route == Route.Chat) {
            retryWakeup.trySend(Unit)
            if (connectionJob?.isActive != true && client?.connected != true) onForeground()
        }
    }
    fun onNetworkLost() {
        if (route != Route.Chat || !reconnectEnabled) return
        val active = client ?: return
        if (!active.connected) return
        if (!foreground) {
            active.abortOnNetworkDrop("后台期间网络断开")
            return
        }
        probeActiveTransport(active, allowDebounce = false)
    }
    fun onNetworkChanged() {
        if (route != Route.Chat || !reconnectEnabled) return
        val active = client
        if (active != null && active.connected) {
            if (!foreground) return
            probeActiveTransport(active, allowDebounce = true)
        } else {
            onNetworkAvailable()
        }
    }
    private fun probeActiveTransport(active: MobileSessionTransport, allowDebounce: Boolean) {
        if (networkProbeJob?.isActive == true && probingClient === active) return
        if (allowDebounce && lastProbeEpoch == generation && System.nanoTime() - lastProbeSuccessNs < 500_000_000L) return
        networkProbeJob?.cancel()
        probingClient = active
        val epoch = generation
        networkProbeJob = viewModelScope.launch {
            try {
                active.probeConnection(NETWORK_PROBE_TIMEOUT_MS)
                if (epoch == generation && client === active) {
                    lastProbeEpoch = epoch
                    lastProbeSuccessNs = System.nanoTime()
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && client === active) {
                    active.abortOnNetworkDrop("网络连接变化或已断开，正在重连…")
                }
            } finally {
                if (probingClient === active) probingClient = null
            }
        }
    }
    @Suppress("DEPRECATION")
    fun onTrimMemory(level: Int) {
        WhaleUiStateMemory.trimMemory(level)
        NativeImageCache.trimMemory(level)
        when {
            level >= ComponentCallbacks2.TRIM_MEMORY_MODERATE || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> {
                historyImages.clear()
                val activeDraftKey = draftKey(chat.sessionId)
                imageDrafts.keys.removeAll { it != activeDraftKey }
                if (history.size > TRIMMED_HISTORY_ENTRIES) {
                    history = history.takeLast(TRIMMED_HISTORY_ENTRIES)
                    beforeSeq = history.mapNotNull(::historySeq).minOrNull()
                    update { copy(rows = nativeHistoryRows()) }
                }
            }
            level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW -> {
                trimLinkedMap(historyImages, 8)
                trimLinkedMap(imageDrafts, 8)
            }
            level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE -> {
                trimLinkedMap(historyImages, 16)
            }
        }
        _trimMemoryEvents.tryEmit(level)
        memoryTrimTick++
    }
    /** An old cloud gateway may only confirm that it stored a user event, not that a run began. */
    private fun promptDispatched(receipt: JsonObject): Boolean {
        if (receipt["accepted"].flag()) return true
        check("accepted" !in receipt && receipt.string("id").isNotBlank() && receipt.string("type") == "user/message") {
            "未能确认消息是否已发送，请刷新会话后重试。"
        }
        return false
    }
    /** Card actions are standalone prompts, not submissions of the open composer. */
    internal suspend fun sendCardPrompt(owner: String, id: String, text: String, mode: String) {
        val connection = client ?: error("连接已断开")
        val epoch = generation
        check(owner == uiOwnerEpoch && id.isNotBlank() && id == chat.sessionId) { "会话已切换，请重新打开卡片。" }
        check(!connecting && !chat.offline && catalogReady) { "连接已断开" }
        check(chat.offlinePeerBanner == null) { chat.offlinePeerBanner?.message ?: "源设备已离线" }
        check(!chat.busy && !chat.loading) { "当前会话正在处理其他请求" }
        check(chat.readOnly.isBlank()) { chat.readOnly }
        check(chat.approval == null && chat.question == null) { "请先处理当前会话的审批或问题" }
        update { copy(busy = true, banner = "") }
        try {
            val receipt = connection.host("session.prompt", cardPromptPayload(id, text, chat.running, mode)).objectValue()
            val dispatched = promptDispatched(receipt)
            if (epoch == generation && owner == uiOwnerEpoch && chat.sessionId == id) {
                if (dispatched) update { copy(running = true) }
                action { active, current -> loadHistory(active, current, id) }
            }
        } finally {
            if (epoch == generation && owner == uiOwnerEpoch && chat.sessionId == id) update { copy(busy = false) }
        }
    }

    internal fun onChatAction(request: NativeChatAction) {
        if (request.type == "draft") { if (request.sessionId == chat.sessionId && chat.readOnly.isBlank()) saveDraft(request.sessionId, request.text); return }
        if (request.type == "acceptNextPrompt") { acceptNextPromptSuggestion(request.sessionId, request.text); return }
        if (request.type == "dismissNextPrompt") { dismissNextPromptSuggestion(request.sessionId); return }
        if (request.type == "refresh") { modelCatalogDirty = true; onForeground(); return }
        if (request.type == "refreshModels") { refreshModelCatalogAsync(request.sessionId.ifBlank { chat.sessionId }); return }
        if (cloudViewer && request.type !in setOf("open", "older")) {
            report("你在这个空间只有查看权限。")
            return
        }
        if (request.type == "new") { panel = "new"; return }
        if (request.type == "open") { openSession(request.sessionId); return }
        val isCrossSessionApproval = request.type == "approve" && request.sessionId.isNotBlank() && request.sessionId != chat.sessionId
        if (!isCrossSessionApproval && request.sessionId != chat.sessionId) return
        if (request.type == "retry") { if (chat.offline || !catalogReady) onForeground() else openSession(request.sessionId); return }
        if (chat.offlinePeerBanner != null && !isCrossSessionApproval) return
        val targetPeerMachine = parsePeerRawId(request.sessionId)?.machineId.orEmpty()
        if (targetPeerMachine.isNotEmpty() && targetPeerMachine in offlinePeerMachineIds) return
        if (connecting || chat.offline || !catalogReady || chat.busy || chat.loading || (!isCrossSessionApproval && chat.readOnly.isNotBlank() && request.type != "older")) return
        val id = request.sessionId
        val submitted = request.text
        update { copy(busy = true, banner = "") }
        action { connection, epoch ->
            try {
                when (request.type) {
                    "older" -> { update { copy(olderLoading = true) }; loadHistory(connection, epoch, id, true) }
                    "send" -> {
                        val readyFiles = chat.fileAttachments.filter { !it.uploading && it.error.isBlank() && it.receiptId.isNotBlank() }
                        require(chat.fileAttachments.none { it.uploading }) { "文件仍在上传中，请稍候发送" }
                        if (chat.approval != null || chat.question != null || (submitted.isBlank() && chat.attachments.isEmpty() && readyFiles.isEmpty())) return@action
                        val attachments = chat.attachments
                        require(attachments.isEmpty() || chat.modelOptions.find { it.provider == chat.modelCurrentProvider && it.id == chat.modelCurrentId }?.supportsImages != false) {
                            "当前模型不支持图片，请切换模型或移除图片后发送"
                        }
                        require(request.mode in setOf("queue", "steer")) { "未知发送方式" }
                        var dispatched = false
                        if (submitted.trim().startsWith('/')) command(connection, id, submitted.trim(), attachments)
                        else {
                            val owner = draftKey(id)
                            val editSeq = chat.editingMessageSeq?.takeIf { !chat.running }
                            val mode = if (chat.running) request.mode else "queue"
                            val pending = unconfirmedPrompts[owner]?.takeIf {
                                it.text == submitted && it.images == attachments && it.files == readyFiles && it.mode == mode && it.editMessageSeq == editSeq
                            } ?: PendingPrompt(UUID.randomUUID().toString(), submitted, attachments.toList(), readyFiles.toList(), mode, editSeq).also {
                                putBounded(unconfirmedPrompts, owner, it, MAX_UNCONFIRMED_PROMPTS)
                            }
                            val parts = listOfNotNull(submitted.takeIf { it.isNotBlank() }?.let { obj("type" to "text", "text" to it) }) +
                                attachments.map { obj("type" to "image", "mediaType" to it.mediaType, "data" to it.data) } +
                                readyFiles.map { obj("type" to "file", "receiptId" to it.receiptId) }
                            val promptArgs = obj("sessionId" to id, "requestId" to pending.requestId, "mode" to pending.mode, "content" to parts).toMutableMap()
                            if (pending.editMessageSeq != null) promptArgs["editMessageSeq"] = JsonPrimitive(pending.editMessageSeq)
                            val receipt = connection.host("session.prompt", JsonObject(promptArgs)).objectValue()
                            dispatched = promptDispatched(receipt)
                            if (unconfirmedPrompts[owner] === pending) unconfirmedPrompts.remove(owner)
                        }
                        if (epoch == generation && chat.sessionId == id) {
                            if (chat.draft == submitted) saveDraft(id, "", immediate = true)
                            imageDrafts.remove(draftKey(id))
                            fileDrafts.remove(draftKey(id))
                            update {
                                copy(
                                    attachments = emptyList(),
                                    fileAttachments = emptyList(),
                                    editingMessageSeq = null,
                                    editingOriginalText = "",
                                    nextPromptSuggestion = "",
                                    nextPromptSeq = null,
                                    running = dispatched || running,
                                )
                            }
                            loadHistory(connection, epoch, id)
                        }
                    }
                    "queue" -> {
                        val item = chat.queue.find { it.id == request.id } ?: error("这条消息已不在待发送列表，请等待同步。")
                        require(request.line in setOf("edit", "remove", "steer")) { "无法完成此操作，请刷新后重试。" }
                        val mutation = obj("kind" to request.line).toMutableMap()
                        when (request.line) {
                            "edit" -> {
                                require(item.editable && !item.hasAttachments && submitted.isNotBlank()) { "只能编辑非空的纯文本待发送消息" }
                                mutation["content"] = JsonArray(listOf(obj("type" to "text", "text" to submitted)))
                            }
                            "steer" -> require(item.target == "next-turn" && chat.running) { "当前回复已结束，无法转入这条消息" }
                        }
                        val result = connection.host("session.updateQueue", obj("sessionId" to id, "itemId" to item.id, "action" to JsonObject(mutation))).objectValue()
                        check(result["accepted"].flag()) { "未能确认操作结果，请刷新待发送消息后查看。" }
                        if (epoch == generation && chat.sessionId == id) loadHistory(connection, epoch, id)
                    }
                    "cancel" -> connection.host("session.cancel", obj("sessionId" to id))
                    "model" -> {
                        val chosen = chat.modelOptions.find { it.provider == request.provider && it.id == request.model }
                        require(chosen != null && chosen.configured) { "该模型尚未在桌面端配置" }
                        val value = obj("sessionId" to id, "provider" to request.provider, "model" to request.model, "saveAsDefault" to false).toMutableMap()
                        if (request.reasoningEffort.isNotEmpty()) value["reasoningEffort"] = JsonPrimitive(request.reasoningEffort)
                        connection.host("session.selectModel", JsonObject(value))
                        if (epoch == generation && chat.sessionId == id) update { copy(model = request.model, modelCurrentProvider = request.provider,
                            modelCurrentId = request.model, modelCurrentEffort = request.reasoningEffort) }
                    }
                    "permission" -> {
                        require(effectivePermissions().any { it.id == request.id })
                        try {
                            connection.host("permissionPresets.set", obj("sessionId" to id, "preset" to request.id))
                        } catch (failure: Exception) {
                            if (!failure.isMissingHostMethod("permissionPresets.set") || PERMISSIONS.none { it.id == request.id }) throw failure
                            command(connection, id, "/permission ${request.id}")
                        }
                    }
                    "plan" -> command(connection, id, "/plan")
                    "planOff" -> command(connection, id, "/plan off")
                    "slash" -> command(connection, id, request.line)
                    "approve" -> {
                        val approval = liveApprovals[id to request.approvalId]
                            ?: chat.approval?.takeIf { it.sessionId == id && it.id == request.approvalId }
                            ?: return@action
                        require(approval.id == request.approvalId && approval.actions.any { it.id == request.actionId })
                        require(approval.sessionId == id && approval.rpcId.isNotBlank()) { "审批连接尚未同步，请稍后重试" }
                        val reply = connection.host("respond", obj("rpcId" to approval.rpcId, "value" to
                            obj("sessionId" to id, "approvalId" to approval.id, "outcome" to request.actionId))).objectValue()
                        check(reply.string("status") != "not-pending") { "此审批已过期或已取消。" }
                        check(reply.string("status") != "already-resolved" || reply.string("outcome") == request.actionId) {
                            "此请求已有其他决定，请查看最新结果。"
                        }
                        if (epoch == generation && liveApprovals[id to approval.id]?.rpcId == approval.rpcId) {
                            liveApprovals.remove(id to approval.id); resolvedApprovals.add(id to approval.id)
                            attentionNotifier.cancel(id, "approval:${approval.id}")
                            update {
                                copy(
                                    approval = if (sessionId == id) pendingApproval(id) else this.approval,
                                    pendingApprovals = allPendingApprovals(),
                                )
                            }
                        }
                    }
                }
                if (epoch == generation && chat.sessionId == id && request.type !in setOf("older", "send", "model", "queue")) loadHistory(connection, epoch, id)
            } finally { if (epoch == generation) update { copy(busy = false, olderLoading = false) } }
        }
    }
    private suspend fun command(connection: MobileSessionTransport, id: String, line: String, images: List<NativeImage> = emptyList()) {
        val result = connection.host("commands/execute", obj("args" to obj("agentId" to id, "line" to line,
            "submittedAttachments" to images.map { obj("type" to "image", "mediaType" to it.mediaType, "data" to it.data) }))).objectValue()
        require(result.string("commandId").isNotBlank()) { "未知命令：$line" }
        val value = result["result"].objectValue(); require(value.string("kind") != "error") { value.string("text") }
    }
    internal fun addImage(server: String, session: String, image: NativeImage) {
        if (selectedServer == server && session == chat.sessionId && chat.readOnly.isBlank()) update { copy(attachments = attachments + image) }
    }
    internal fun attachmentOwner() = selectedServer to chat.sessionId
    internal fun removeImage(index: Int) { update { copy(attachments = attachments.filterIndexed { i, _ -> i != index }) } }
    internal fun removeFileAttachment(index: Int) {
        update { copy(fileAttachments = fileAttachments.filterIndexed { i, _ -> i != index }) }
    }
    internal fun uploadFileAttachment(server: String, session: String, name: String, bytes: ByteArray) {
        if (selectedServer != server || session != chat.sessionId || chat.readOnly.isNotBlank() || chat.offline || chat.offlinePeerBanner != null) return
        val connection = client ?: return
        val epoch = generation
        val revision = sessionRevision
        val cleanName = name.ifBlank { "attachment" }
        val localKey = "pending-${UUID.randomUUID()}"
        val placeholder = NativeFileAttachment(receiptId = localKey, name = cleanName, sizeBytes = bytes.size.toLong(), uploading = true)
        update { copy(fileAttachments = fileAttachments + placeholder) }
        viewModelScope.launch {
            try {
                val encoded = withContext(Dispatchers.Default) { Base64.getEncoder().encodeToString(bytes) }
                val res = connection.host(
                    "fileUploads.upload",
                    obj("args" to obj("agentId" to session, "request" to obj("data" to encoded, "name" to cleanName))),
                ).objectValue()
                val receiptId = res.string("receiptId")
                require(receiptId.isNotBlank()) { "桌面端未确认文件上传，请重试。" }
                if (epoch == generation && selectedServer == server && chat.sessionId == session && sessionRevision == revision) {
                    update {
                        copy(
                            fileAttachments = fileAttachments.map { item ->
                                if (item.receiptId == localKey) item.copy(receiptId = receiptId, uploading = false, error = "") else item
                            },
                        )
                    }
                    report("已添加文件 $cleanName")
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && selectedServer == server && chat.sessionId == session) {
                    update { copy(fileAttachments = fileAttachments.filterNot { it.receiptId == localKey }) }
                    report(formatRpcError(failure, "无法上传文件 $cleanName，请重试。"))
                }
            }
        }
    }
    internal fun answerUserQuestion(answers: List<JsonObject>, cancelled: Boolean = false) {
        val q = chat.question ?: return
        val id = chat.sessionId
        if (cloudViewer || id.isBlank() || chat.offline || chat.offlinePeerBanner != null || chat.busy || q.sessionId != id) return
        update { copy(busy = true, banner = "") }
        action { connection, epoch ->
            try {
                if (q.continued) {
                    require(!cancelled && q.callId.isNotBlank()) { "当前问题已转入后台等待，请选择回答后提交" }
                    connection.host(
                        "userQuestions.answer",
                        obj("args" to obj("agentId" to id, "callId" to q.callId, "answer" to obj("answers" to answers))),
                    )
                } else {
                    require(q.rpcId.isNotBlank()) { "问题尚未加载完成，请刷新后重试。" }
                    val reply = if (cancelled) obj("cancelled" to true) else obj("answers" to answers)
                    val value = JsonObject(reply + obj("sessionId" to id, "requestId" to q.requestId))
                    connection.host("respond", obj("rpcId" to q.rpcId, "value" to value))
                }
                if (epoch == generation && chat.sessionId == id) {
                    liveQuestions.remove(id to q.requestId)
                    resolvedQuestions.add(id to q.requestId)
                    attentionNotifier.cancel(id, "question:${q.requestId}")
                    update { copy(question = pendingQuestion(id, null), pendingQuestions = allPendingQuestions()) }
                    loadHistory(connection, epoch, id)
                }
            } finally {
                if (epoch == generation) update { copy(busy = false) }
            }
        }
    }
    internal fun startEditUserMessage(seq: Long, text: String) {
        if (chat.running || chat.offline || chat.offlinePeerBanner != null || chat.readOnly.isNotBlank() || chat.sessionId.isBlank()) return
        val prev = chat.draft
        saveDraft(chat.sessionId, text, immediate = true)
        update { copy(editingMessageSeq = seq, editingOriginalText = prev, nextPromptSuggestion = "", nextPromptSeq = null) }
    }
    internal fun cancelEditUserMessage() {
        val original = chat.editingOriginalText
        val sid = chat.sessionId
        update { copy(editingMessageSeq = null, editingOriginalText = "") }
        if (sid.isNotBlank()) saveDraft(sid, original, immediate = true)
    }
    private fun resetHostSettingsState() {
        hostSettingsNamespaces = emptyList()
        hostSettingsWritable = true
        hostSettingsLoading = false
        hostSettingsBusy = false
        hostSettingsError = ""
        hostSettingsNotice = ""
        hostCredentials = emptyMap()
    }
    private fun onDesktopConfigChanged() {
        val sid = chat.sessionId
        if (!foreground || chat.offline || !catalogReady) return
        refreshModelCatalogAsync(sid)
        if (hostSettingsNamespaces.isNotEmpty() || panel == "settings") {
            action { connection, epoch -> fetchHostSettings(connection, epoch) }
        }
    }
    private fun parseHostSettingNamespace(raw: JsonObject): HostSettingNamespace? {
        val ns = raw.string("ns")
        if (ns.isBlank()) return null
        return HostSettingNamespace(
            ns = ns,
            revision = raw["revision"].number()?.toLong() ?: 0L,
            value = raw["value"].objectValue(),
            base = raw["base"].objectValue(),
            user = raw["user"].objectValue(),
            schema = raw["schema"].objectValue(),
            secrets = raw.objects("secrets"),
        )
    }
    private fun hostLlmProvidersKey(ns: HostSettingNamespace?): String {
        if (ns == null) return "providers"
        val hasProviders = "providers" in ns.value || "providers" in ns.user || "providers" in ns.base
        val hasProfiles = "profiles" in ns.value || "profiles" in ns.user || "profiles" in ns.base
        return if (!hasProviders && hasProfiles) "profiles" else "providers"
    }
    private fun collectHostCredentialRefs(namespaces: List<HostSettingNamespace>): List<String> {
        val refs = linkedSetOf<String>()
        namespaces.forEach { ns ->
            ns.secrets.forEach { secret ->
                val ref = secret.string("ref").trim()
                if (CREDENTIAL_REF_REGEX.matches(ref)) refs += ref
            }
            if (ns.ns == "llm-pi-ai") {
                val dictKey = hostLlmProvidersKey(ns)
                listOf(ns.value[dictKey].objectValue(), ns.user[dictKey].objectValue(), ns.base[dictKey].objectValue()).forEach { map ->
                    map.entries.forEach { (route, entry) ->
                        val ref = entry.objectValue().string("apiKeyEnv").trim()
                        if (CREDENTIAL_REF_REGEX.matches(ref)) refs += ref
                        val derived = "${route.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY"
                        if (route.isNotBlank() && CREDENTIAL_REF_REGEX.matches(derived)) refs += derived
                    }
                }
            }
        }
        chat.modelCatalogFailures.forEach { failure ->
            if (failure.id.isNotBlank()) {
                val derived = "${failure.id.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY"
                if (CREDENTIAL_REF_REGEX.matches(derived)) refs += derived
            }
        }
        return refs.take(64)
    }
    private suspend fun fetchHostSettings(connection: MobileSessionTransport, epoch: Long) {
        val described = connection.host("settings.describe", obj("args" to obj())).objectValue()
        if (epoch != generation) return
        val writable = (described["writable"] as? JsonPrimitive)?.booleanOrNull ?: true
        val namespaces = described.objects("namespaces").mapNotNull(::parseHostSettingNamespace)
        val refs = collectHostCredentialRefs(namespaces)
        val credMap = if (refs.isEmpty()) {
            emptyMap()
        } else {
            runCatching {
                connection.host("credentials.describe", obj("args" to obj("refs" to refs))).objectValue()
            }.onFailure { failure ->
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            }.getOrNull()?.entries?.associate { (ref, rawState) ->
                val entry = rawState.objectValue()
                val credWritable = (entry["writable"] as? JsonPrimitive)?.booleanOrNull ?: true
                ref to HostCredentialState(
                    ref = ref,
                    configured = entry["configured"].flag(),
                    source = entry.string("source"),
                    writable = credWritable,
                )
            } ?: emptyMap()
        }
        if (epoch != generation) return
        hostSettingsWritable = writable
        hostSettingsNamespaces = namespaces
        hostCredentials = credMap
        hostSettingsError = ""
    }
    internal fun loadHostSettings(force: Boolean = false) {
        if (chat.offline || !catalogReady || client == null) return
        if (!force && hostSettingsNamespaces.isNotEmpty()) return
        if (hostSettingsLoading) return
        hostSettingsLoading = true
        hostSettingsError = ""
        action { connection, epoch ->
            try {
                fetchHostSettings(connection, epoch)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法读取桌面端设置，请重试。")
            } finally {
                if (epoch == generation) hostSettingsLoading = false
            }
        }
    }
    internal fun clearHostSettingsFeedback() {
        hostSettingsError = ""
        hostSettingsNotice = ""
    }
    private fun mutateHostSetting(
        ns: String,
        ops: List<JsonObject>,
        notice: String,
        refreshModels: Boolean = false,
    ) {
        if (hostSettingsBusy || chat.offline || !catalogReady || client == null) return
        val target = hostSettingsNamespaces.find { it.ns == ns }
        if (target == null) {
            hostSettingsError = "设置项尚未加载，请先刷新"
            return
        }
        hostSettingsBusy = true
        hostSettingsError = ""
        hostSettingsNotice = ""
        action { connection, epoch ->
            try {
                val updated = connection.host(
                    "settings.mutate",
                    obj(
                        "args" to obj(
                            "ns" to ns,
                            "expectedRevision" to target.revision,
                            "ops" to ops,
                        ),
                    ),
                ).objectValue()
                if (epoch != generation) return@action
                val parsed = parseHostSettingNamespace(updated)
                if (parsed != null) {
                    hostSettingsNamespaces = hostSettingsNamespaces.map { if (it.ns == parsed.ns) parsed else it }
                } else {
                    fetchHostSettings(connection, epoch)
                }
                if (epoch != generation) return@action
                hostSettingsNotice = notice
                if (refreshModels) {
                    val sid = chat.sessionId
                    if (sid.isNotBlank() && currentSession()?.origin != "subagent") fetchModelCatalog(connection, epoch, sid)
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法保存桌面端设置，请重试。")
            } finally {
                if (epoch == generation) hostSettingsBusy = false
            }
        }
    }
    internal fun saveHostDefaultPermission(preset: String) {
        require(PERMISSIONS.any { it.id == preset })
        mutateHostSetting(
            ns = "permission",
            ops = listOf(obj("op" to "set", "path" to listOf("defaultPreset"), "value" to preset)),
            notice = "已更新桌面端默认权限",
        )
    }
    internal fun saveHostCustomInstructions(text: String) {
        val trimmed = text.trim().take(1500)
        val op = if (trimmed.isEmpty()) {
            obj("op" to "unset", "path" to listOf("customInstructions"))
        } else {
            obj("op" to "set", "path" to listOf("customInstructions"), "value" to trimmed)
        }
        mutateHostSetting(
            ns = "ui-conversation",
            ops = listOf(op),
            notice = if (trimmed.isEmpty()) "已清空自定义指令" else "已保存自定义指令",
        )
    }
    internal fun saveHostNextPrompt(enabled: Boolean) {
        if (!enabled) {
            nextPromptJob?.cancel()
            nextPromptJob = null
            update { copy(nextPromptSuggestion = "", nextPromptSeq = null) }
        }
        mutateHostSetting(
            ns = "ui-conversation",
            ops = listOf(obj("op" to "set", "path" to listOf("nextPrompt"), "value" to enabled)),
            notice = "已更新智能后续提示设置",
        )
    }
    internal fun saveHostVisualReplies(enabled: Boolean) {
        mutateHostSetting(
            ns = "visual-replies",
            ops = listOf(obj("op" to "set", "path" to listOf("enabled"), "value" to enabled)),
            notice = "已更新图文卡片设置",
        )
    }
    internal fun saveHostDefaultModel(provider: String, model: String, reasoningEffort: String = "") {
        val p = provider.trim()
        val m = model.trim()
        val e = reasoningEffort.trim()
        val ops = if (p.isBlank() || m.isBlank()) {
            listOf(
                obj("op" to "unset", "path" to listOf("provider")),
                obj("op" to "unset", "path" to listOf("model")),
                obj("op" to "unset", "path" to listOf("reasoningEffort")),
            )
        } else {
            buildList {
                add(obj("op" to "set", "path" to listOf("provider"), "value" to p))
                add(obj("op" to "set", "path" to listOf("model"), "value" to m))
                if (e.isNotBlank()) add(obj("op" to "set", "path" to listOf("reasoningEffort"), "value" to e))
                else add(obj("op" to "unset", "path" to listOf("reasoningEffort")))
            }
        }
        mutateHostSetting(
            ns = "agent-default-model",
            ops = ops,
            notice = if (p.isBlank() || m.isBlank()) "已恢复默认模型设置" else "已更新桌面端默认模型",
            refreshModels = true,
        )
    }
    internal fun saveHostDefaultAgentPreset(presetId: String) {
        val clean = presetId.trim()
        val op = if (clean.isEmpty()) {
            obj("op" to "unset", "path" to listOf("selectedDefault"))
        } else {
            obj("op" to "set", "path" to listOf("selectedDefault"), "value" to clean)
        }
        mutateHostSetting(
            ns = "agent-preset-registry",
            ops = listOf(op),
            notice = if (clean.isEmpty()) "已取消默认智能体预设" else "已设为桌面端默认预设",
        )
    }
    internal fun saveHostProviderProfile(
        routeId: String,
        api: String,
        baseUrl: String,
        displayName: String,
        apiKey: String,
        models: List<JsonObject>,
        clearApiKey: Boolean = false,
        onSaved: () -> Unit = {},
    ) {
        if (hostSettingsBusy || chat.offline || !catalogReady || client == null) return
        val cleanRoute = routeId.trim()
        val nsObj = hostSettingsNamespaces.find { it.ns == "llm-pi-ai" }
        if (nsObj == null) {
            hostSettingsError = "尚未加载模型提供商设置，请先刷新"
            return
        }
        val dictKey = hostLlmProvidersKey(nsObj)
        val existingValue = nsObj.value[dictKey].objectValue()[cleanRoute].objectValue()
        val existingUser = nsObj.user[dictKey].objectValue()[cleanRoute].objectValue()
        val isNewRoute = existingValue.isEmpty() && existingUser.isEmpty()
        if (cleanRoute.isBlank()) {
            hostSettingsError = "请输入提供商 ID"
            return
        }
        if (isNewRoute && !PROVIDER_ROUTE_REGEX.matches(cleanRoute)) {
            hostSettingsError = "提供商标识须以小写字母开头，仅含小写字母、数字和连字符 -"
            return
        }
        val cleanApi = api.trim()
        val cleanBaseUrl = baseUrl.trim()
        if (isNewRoute && cleanBaseUrl.isBlank()) {
            hostSettingsError = "请输入接口地址"
            return
        }
        if (cleanBaseUrl.isNotBlank() && !cleanBaseUrl.startsWith("http://") && !cleanBaseUrl.startsWith("https://")) {
            hostSettingsError = "接口地址必须以 http:// 或 https:// 开头"
            return
        }
        val keyRef = existingUser.string("apiKeyEnv")
            .ifBlank { existingValue.string("apiKeyEnv") }
            .ifBlank { "${cleanRoute.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY" }
        val cleanKey = apiKey.trim()
        val merged = existingUser.toMutableMap()
        val cleanDisplayName = displayName.trim()
        if (cleanDisplayName.isNotBlank()) merged["displayName"] = JsonPrimitive(cleanDisplayName)
        else merged.remove("displayName")
        if (cleanApi.isNotBlank()) merged["api"] = JsonPrimitive(cleanApi)
        if (cleanBaseUrl.isNotBlank()) merged["baseURL"] = JsonPrimitive(cleanBaseUrl)
        if (models.isNotEmpty()) merged["models"] = JsonArray(models)
        val existingCredConfigured = hostCredentials[keyRef]?.configured == true
        if (clearApiKey) {
            if (existingValue.string("apiKeyEnv").isBlank()) merged.remove("apiKeyEnv")
        } else if (cleanKey.isNotBlank() || existingUser.string("apiKeyEnv").isNotBlank() || existingValue.string("apiKeyEnv").isNotBlank() || existingCredConfigured) {
            merged["apiKeyEnv"] = JsonPrimitive(keyRef)
        }
        if (merged.isEmpty()) {
            hostSettingsError = "请至少填写接口协议、模型或 API Key"
            return
        }
        hostSettingsBusy = true
        hostSettingsError = ""
        hostSettingsNotice = ""
        action { connection, epoch ->
            try {
                connection.host(
                    "settings.mutate",
                    obj(
                        "args" to obj(
                            "ns" to "llm-pi-ai",
                            "expectedRevision" to nsObj.revision,
                            "ops" to listOf(
                                obj(
                                    "op" to "set",
                                    "path" to listOf(dictKey, cleanRoute),
                                    "value" to JsonObject(merged),
                                ),
                            ),
                        ),
                    ),
                )
                if (clearApiKey) {
                    connection.host("credentials.unset", obj("args" to obj("ref" to keyRef)))
                } else if (cleanKey.isNotBlank()) {
                    connection.host("credentials.set", obj("args" to obj("ref" to keyRef, "value" to cleanKey)))
                }
                fetchHostSettings(connection, epoch)
                if (epoch != generation) return@action
                hostSettingsNotice = "已保存模型提供商 $cleanRoute"
                val sid = chat.sessionId
                if (sid.isNotBlank() && currentSession()?.origin != "subagent") fetchModelCatalog(connection, epoch, sid)
                onSaved()
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法保存模型提供商，请重试。")
            } finally {
                if (epoch == generation) hostSettingsBusy = false
            }
        }
    }
    internal fun deleteHostProviderProfile(routeId: String, onDeleted: () -> Unit = {}) {
        if (hostSettingsBusy || chat.offline || !catalogReady || client == null) return
        val cleanRoute = routeId.trim()
        val nsObj = hostSettingsNamespaces.find { it.ns == "llm-pi-ai" } ?: return
        val dictKey = hostLlmProvidersKey(nsObj)
        hostSettingsBusy = true
        hostSettingsError = ""
        hostSettingsNotice = ""
        action { connection, epoch ->
            try {
                connection.host(
                    "settings.mutate",
                    obj(
                        "args" to obj(
                            "ns" to "llm-pi-ai",
                            "expectedRevision" to nsObj.revision,
                            "ops" to listOf(obj("op" to "unset", "path" to listOf(dictKey, cleanRoute))),
                        ),
                    ),
                )
                fetchHostSettings(connection, epoch)
                if (epoch != generation) return@action
                hostSettingsNotice = "已移除自定义提供商配置 $cleanRoute"
                val sid = chat.sessionId
                if (sid.isNotBlank() && currentSession()?.origin != "subagent") fetchModelCatalog(connection, epoch, sid)
                onDeleted()
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法移除提供商配置，请重试。")
            } finally {
                if (epoch == generation) hostSettingsBusy = false
            }
        }
    }
    internal fun ensureAgentPresetsLoaded(force: Boolean = false) {
        val targetServer = selectedServer
        val connection = client ?: return
        if (!foreground || targetServer.isBlank() || (!force && presetsLoadedServer == targetServer) || chat.offline || !catalogReady) return
        val epoch = generation
        viewModelScope.launch {
            val listed = runCatching {
                connection.host("agentPreset.list", obj()).objectValue()
            }.onFailure { failure ->
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            }.getOrNull() ?: return@launch
            if (epoch != generation || selectedServer != targetServer) return@launch
            val parsed = listed.objects("presets").mapNotNull { item ->
                if (item["broken"].flag()) return@mapNotNull null
                val id = item.string("id").ifBlank { item.string("agentPreset") }
                if (id.isBlank()) return@mapNotNull null
                val name = item.string("name").ifBlank { item.string("title") }.ifBlank { id }
                NativeAgentPreset(id = id, name = name, description = item.string("description"))
            }
            agentPresets = parsed
            presetsLoadedServer = targetServer
        }
    }
    internal fun openNewSessionPanel() {
        panel = "new"
        ensureAgentPresetsLoaded()
    }
    internal fun createSession(workspaceId: String? = null, agentPreset: String = selectedAgentPresetId) = panelAction { connection, epoch ->
        check(!cloudViewer) { "你在这个空间只有查看权限，不能新建会话。" }
        if (agentPreset.isBlank()) {
            val targetWsId = workspaceId ?: currentSession()?.workspaceId.orEmpty()
            val reusableCandidate = catalogBlankSessions.firstOrNull {
                !it.archived && it.origin != "subagent" && (workspaceId == null || it.workspaceId == workspaceId) &&
                    (workspaceId != null || targetWsId.isBlank() || it.workspaceId == targetWsId)
            } ?: catalogBlankSessions.firstOrNull {
                !it.archived && it.origin != "subagent" && workspaceId == null
            }
            if (reusableCandidate != null) {
                val reuse = runCatching {
                    connection.host("session.blankReuse", obj("sessionId" to reusableCandidate.id)).objectValue()
                }.getOrNull()
                if (reuse?.get("reusable")?.flag() == true) {
                    if (epoch != generation) return@panelAction
                    refreshCatalog(connection, epoch, keepSessionId = reusableCandidate.id)
                    if (epoch != generation) return@panelAction
                    panel = ""
                    openSession(reusableCandidate.id)
                    return@panelAction
                }
            }
        }
        val payload = mutableMapOf<String, JsonElement>()
        if (workspaceId != null) payload["workspaceId"] = JsonPrimitive(workspaceId)
        if (agentPreset.isNotBlank()) payload["agentPreset"] = JsonPrimitive(agentPreset)
        val result = connection.host("session.create", JsonObject(payload)).objectValue()
        if (epoch != generation) return@panelAction
        val id = result.string("sessionId"); require(id.isNotBlank()) { "未能创建会话，请重试。" }
        refreshCatalog(connection, epoch, keepSessionId = id)
        if (epoch != generation) return@panelAction
        panel = ""; openSession(id)
    }
    internal fun pinSession(row: NativeSession, pin: Boolean) = panelAction { connection, epoch ->
        require(!row.archived) { "已归档会话不能置顶" }
        connection.host(
            if (pin) "workspace.pinSession" else "workspace.unpinSession",
            obj("sessionId" to row.id),
        )
        if (epoch == generation) {
            refreshCatalog(connection, epoch)
            report(if (pin) "已置顶会话" else "已取消置顶")
        }
    }
    internal fun openSubagentsPanel(parentId: String = chat.sessionId) {
        val resolvedParent = parentId.ifBlank { chat.sessionId }
        if (resolvedParent.isBlank()) return
        panel = "subagents"
        subagentList = allSessions.filter { it.origin == "subagent" && it.parentSessionId == resolvedParent }
        if (chat.offline || !catalogReady) return
        val connection = client ?: return
        val epoch = generation
        val revision = panelRevision
        viewModelScope.launch {
            runCatching {
                refreshCatalog(connection, epoch)
            }.onFailure { failure ->
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            }
            if (epoch != generation || panel != "subagents" || panelRevision != revision) return@launch
            subagentList = allSessions.filter { it.origin == "subagent" && it.parentSessionId == resolvedParent }
        }
    }
    internal fun returnToParentSession() {
        val parentId = chat.parentSessionId.ifBlank { currentSession()?.parentSessionId.orEmpty() }
        if (parentId.isNotBlank()) openSession(parentId)
    }
    internal fun insertTextIntoDraft(snippet: String) {
        val clean = snippet.trim()
        if (clean.isBlank() || chat.sessionId.isBlank() || chat.readOnly.isNotBlank()) return
        val current = chat.draft
        val next = when {
            current.isBlank() -> clean
            current.endsWith(" ") || current.endsWith("\n") -> "$current$clean"
            else -> "$current $clean"
        }
        saveDraft(chat.sessionId, next, immediate = true)
    }
    internal fun browse(path: String = "") = panelAction { connection, epoch ->
        val revision = panelRevision
        val opened = sessionRevision
        val owner = chat.sessionId
        val data = connection.host("host.listDirectory", if (path.isBlank()) obj() else obj("path" to path)).objectValue()
        if (epoch == generation && chat.sessionId == owner && sessionRevision == opened && panelRevision == revision) { panelData = data; panel = "browse" }
    }
    internal fun createDirectory(name: String) = panelAction { connection, epoch ->
        val path = panelData.string("path")
        connection.host("host.createDirectory", obj("path" to path, "name" to name))
        val data = connection.host("host.listDirectory", obj("path" to path)).objectValue()
        if (epoch == generation) {
            panelData = data
            newDirectoryName = ""
        }
    }
    internal fun registerDirectory(agentPreset: String = selectedAgentPresetId) = panelAction { connection, epoch ->
        val existing = workspaces.find { it.path == panelData.string("path") }
        val created = if (existing == null) connection.host("workspace.create", obj("path" to panelData.string("path"))).objectValue() else obj()
        val id = existing?.id ?: created["workspace"].objectValue().string("workspaceId")
        require(id.isNotBlank()) { "无法创建工作区，请重试。" }
        val createPayload = mutableMapOf<String, JsonElement>("workspaceId" to JsonPrimitive(id))
        if (agentPreset.isNotBlank()) createPayload["agentPreset"] = JsonPrimitive(agentPreset)
        val session = connection.host("session.create", JsonObject(createPayload)).objectValue().string("sessionId")
        require(session.isNotBlank()) { "未能创建会话，请重试。" }
        if (epoch != generation) return@panelAction
        refreshCatalog(connection, epoch, keepSessionId = session)
        if (epoch == generation) {
            newDirectoryName = ""
            panel = ""
            openSession(session)
        }
    }
    private fun blockLivePeerSourceOnlyDelete(entityLabel: String) {
        wisleLogW("WisleSession", "LIVE_PEER_DELETE_SOURCE_ONLY: shared${entityLabel} from another online device")
        val message = "来自其他在线设备的共享$entityLabel，请前往来源设备删除。"
        panelError = message
        report(message)
    }
    internal fun sessionAction(method: String, row: NativeSession, title: String = "") {
        if (method == "workspace.archiveSession") {
            archiveSessions(listOf(row.id))
            return
        }
        if (method == "session.delete" && activeTargetKind == ActiveTargetKind.CLOUD && row.isLivePeer()) {
            blockLivePeerSourceOnlyDelete("会话")
            return
        }
        panelAction { connection, epoch ->
            val payload = obj("sessionId" to row.id).toMutableMap()
            if (method == "session.rename") payload["title"] = JsonPrimitive(title)
            val result = connection.host(method, JsonObject(payload)).objectValue()
            if (epoch == generation) {
                refreshCatalog(connection, epoch)
                if (method == "session.fork" && result.string("sessionId").isNotEmpty()) openSession(result.string("sessionId"))
                if (method == "session.delete" && chat.sessionId == row.id) update { copy(sessionId = "", rows = emptyList(), draft = "") }
            }
        }
    }
    internal fun moveSession(row: NativeSession, direction: Int) = panelAction { connection, epoch ->
        val siblings = allSessions.filter { it.workspaceId == row.workspaceId && !it.archived && it.origin != "subagent" }
        val index = siblings.indexOfFirst { it.id == row.id }
        if (row.workspaceId.isBlank() || index + direction !in siblings.indices) return@panelAction
        val payload = if (direction < 0) obj("workspaceId" to row.workspaceId, "sessionId" to row.id, "beforeSessionId" to siblings[index - 1].id)
            else obj("workspaceId" to row.workspaceId, "sessionId" to siblings[index + 1].id, "beforeSessionId" to row.id)
        connection.host("workspace.insertSessionBefore", payload)
        if (epoch == generation) refreshCatalog(connection, epoch)
    }
    internal fun workspaceAction(method: String, workspace: NativeWorkspace, title: String = "") {
        if (method == "workspace.delete" && activeTargetKind == ActiveTargetKind.CLOUD && workspace.isLivePeer()) {
            blockLivePeerSourceOnlyDelete("工作区")
            return
        }
        panelAction { connection, epoch ->
            val payload = obj("workspaceId" to workspace.id).toMutableMap()
            if (method == "workspace.rename") payload["title"] = JsonPrimitive(title)
            connection.host(method, JsonObject(payload))
            if (epoch == generation) refreshCatalog(connection, epoch)
        }
    }
    internal fun moveWorkspace(workspace: NativeWorkspace, direction: Int) = panelAction { connection, epoch ->
        val siblings = workspaces.filter { it.sidebarVisible }
        val index = siblings.indexOfFirst { it.id == workspace.id }
        if (index < 0 || index + direction !in siblings.indices) return@panelAction
        val beforeId = when {
            direction < 0 -> siblings[index - 1].id
            index + 2 < siblings.size -> siblings[index + 2].id
            else -> null
        }
        val payload = if (beforeId != null) {
            obj("workspaceId" to workspace.id, "beforeWorkspaceId" to beforeId)
        } else {
            obj("workspaceId" to workspace.id)
        }
        connection.host("workspace.insertBefore", payload)
        if (epoch == generation) {
            refreshCatalog(connection, epoch)
            report("已更新工作区顺序")
        }
    }
    private fun archiveSessionTitle(sessionId: String): String =
        allSessions.firstOrNull { it.id == sessionId }?.title?.ifBlank { sessionId } ?: sessionId

    private suspend fun finishArchiveBatch(
        connection: MobileSessionTransport,
        epoch: Long,
        archivedIds: List<String>,
        totalArchived: Int,
    ) {
        if (epoch != generation) return
        refreshCatalog(connection, epoch)
        if (chat.sessionId in archivedIds) {
            val next = allSessions.firstOrNull { !it.archived && it.origin != "subagent" && it.id !in archivedIds }
            if (next != null) openSession(next.id)
        }
        report(if (totalArchived == 1) "已归档" else "已归档 $totalArchived 条会话")
    }

    internal fun dismissPendingArchive() {
        if (panelBusy) return
        pendingArchiveConfirm = null
    }

    internal fun confirmPendingArchive() = panelAction { connection, epoch ->
        val pending = pendingArchiveConfirm ?: return@panelAction
        try {
            connection.host(
                "workspace.archiveSession",
                archiveSessionPayload(pending.sessionId, pending.activity),
            )
        } catch (error: Throwable) {
            val refusal = error.parseArchiveActiveRefusal()
            if (refusal != null) {
                if (epoch == generation) {
                    if (!refusal.pausesSchedules) {
                        pendingArchiveConfirm = null
                        val message = if (refusal.hasSchedule) {
                            LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR
                        } else {
                            LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR
                        }
                        panelError = message
                        report(message)
                    } else {
                        pendingArchiveConfirm = pending.copy(
                            activity = refusal.activity,
                            notice = "会话新增了进行中的工作或定时任务，请重新确认。",
                        )
                    }
                }
                return@panelAction
            }
            throw error
        }
        if (epoch != generation) return@panelAction
        pendingArchiveConfirm = null
        val doneCount = pending.archivedCount + 1
        if (pending.remainingIds.isEmpty()) {
            finishArchiveBatch(connection, epoch, listOf(pending.sessionId), doneCount)
        } else {
            archiveSessionsRemaining(connection, epoch, pending.remainingIds, doneCount, listOf(pending.sessionId))
        }
    }

    private suspend fun archiveSessionsRemaining(
        connection: MobileSessionTransport,
        epoch: Long,
        ids: List<String>,
        archivedSoFar: Int,
        archivedIdsSoFar: List<String>,
    ) {
        var count = archivedSoFar
        val archivedIds = archivedIdsSoFar.toMutableList()
        for ((index, id) in ids.withIndex()) {
            try {
                connection.host("workspace.archiveSession", archiveSessionPayload(id))
                count++
                archivedIds += id
            } catch (error: Throwable) {
                val refusal = error.parseArchiveActiveRefusal()
                if (refusal != null) {
                    if (epoch == generation) {
                        if (archivedIds.isNotEmpty()) refreshCatalog(connection, epoch)
                        if (!refusal.pausesSchedules) {
                            val message = if (refusal.hasSchedule) {
                                LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR
                            } else {
                                LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR
                            }
                            panelError = message
                            report(message)
                        } else {
                            pendingArchiveConfirm = PendingArchiveConfirmation(
                                sessionId = id,
                                title = archiveSessionTitle(id),
                                activity = refusal.activity,
                                remainingIds = ids.drop(index + 1),
                                archivedCount = count,
                            )
                        }
                    }
                    return
                }
                throw error
            }
        }
        finishArchiveBatch(connection, epoch, archivedIds, count)
    }

    internal fun archiveSessions(sessionIds: List<String>) = panelAction { connection, epoch ->
        val ids = sessionIds.distinct().filter { it.isNotBlank() }
        if (ids.isEmpty()) return@panelAction
        archiveSessionsRemaining(connection, epoch, ids, archivedSoFar = 0, archivedIdsSoFar = emptyList())
    }
    internal fun loadMentionFiles(query: String = "", force: Boolean = false) {
        val sid = chat.sessionId
        if (sid.isBlank() || chat.offline || chat.offlinePeerBanner != null || chat.loading) return
        if (!force && query.isBlank() && mentionFilesSessionId == sid && mentionFiles.isNotEmpty() && mentionSessionsSessionId == sid) return
        val connection = client ?: return
        val epoch = generation
        viewModelScope.launch {
            val fileEntries = runCatching {
                val res = connection.host(
                    "fileReferences.list",
                    obj("args" to obj("agentId" to sid, "query" to query)),
                )
                val items = when (res) {
                    is JsonArray -> res.mapNotNull { it as? JsonObject }
                    is JsonObject -> res.objects("items").ifEmpty { res.objects("candidates") }
                    else -> emptyList()
                }
                items.mapNotNull { entry ->
                    val path = entry.string("path").ifBlank { entry.string("name") }
                    if (path.isBlank()) null
                    else if (entry.string("kind") == "directory" || entry.string("type") == "directory") {
                        if (path.endsWith("/")) path else "$path/"
                    } else path
                }
            }.recoverCatching {
                val res = connection.host(
                    "workspaceFiles.list",
                    obj("args" to obj("workspaceFileScopeId" to sid, "path" to ".")),
                ).objectValue()
                res.objects("entries").mapNotNull { entry ->
                    val name = entry.string("name")
                    if (name.isBlank()) null
                    else if (entry.string("type") == "directory") "$name/" else name
                }
            }.getOrDefault(emptyList())
            val sessionCandidates = runCatching {
                val res = connection.host(
                    "sessionReferenceResolver.candidates",
                    obj("args" to obj("agentId" to sid, "query" to query)),
                )
                val items = when (res) {
                    is JsonArray -> res.mapNotNull { it as? JsonObject }
                    is JsonObject -> res.objects("items").ifEmpty { res.objects("candidates") }
                    else -> emptyList()
                }
                items.mapNotNull { entry ->
                    val targetId = entry.string("sessionId")
                    if (targetId.isBlank()) null else NativeMentionSession(
                        sessionId = targetId,
                        label = entry.string("label").ifBlank { targetId },
                        displayTitle = entry.string("displayTitle"),
                        cwd = entry.string("cwd"),
                        sameWorkspace = entry["sameWorkspace"].flag(),
                        mention = entry.string("mention"),
                    )
                }
            }.getOrNull()
            if (epoch == generation && chat.sessionId == sid) {
                mentionFilesSessionId = sid
                mentionFiles = fileEntries
                if (sessionCandidates != null) {
                    mentionSessionsSessionId = sid
                    mentionSessions = sessionCandidates
                }
            }
        }
    }
    internal fun findSessions(query: String) = panelAction { connection, epoch ->
        val revision = panelRevision
        val opened = sessionRevision
        val owner = chat.sessionId
        val data = connection.host("session.search", obj("query" to query)).objectValue()
        if (epoch == generation && chat.sessionId == owner && sessionRevision == opened && panelRevision == revision) panelData = data
    }
    private suspend fun fetchAndPublishGitPanel(
        connection: MobileSessionTransport,
        epoch: Long,
        owner: String,
        cwd: String,
        openedSessionRev: Long,
        expectedPanelRev: Long,
    ): Boolean {
        fun ownsRequest() =
            epoch == generation &&
                chat.sessionId == owner &&
                sessionRevision == openedSessionRev &&
                currentSession()?.cwd == cwd &&
                panelRevision == expectedPanelRev
        val status = connection.git("git-status", cwd).objectValue()
        if (!ownsRequest()) return false
        require(status["isRepo"]?.let { it is JsonPrimitive && it.booleanOrNull != null } == true) { "Git 状态不可用，请确认桌面端的工作区权限" }
        val branches = if (status["isRepo"].flag()) connection.git("git-branch-list", cwd) else obj()
        if (!ownsRequest()) return false
        val entries = if (status["isRepo"].flag()) connection.git("git-status-entries", cwd, obj("includeReview" to true)) else obj()
        if (!ownsRequest()) return false
        val branch = status.string("refName").ifBlank { status.string("branch") }
        val review = entries.objectValue()["review"] as? JsonObject
        require(review == null || review.string("branch").isBlank() || review.string("branch") == branch) {
            "读取变更期间分支已切换，请刷新变更。"
        }
        val wtFilesCount = status["workingTree"].objectValue().objects("files").size
        val entryCount = nativeGitEntries(entries).size
        val legacyStatusCount = (status["stagedCount"].number()?.toInt() ?: 0) +
            (status["unstagedCount"].number()?.toInt() ?: 0) +
            (status["untrackedCount"].number()?.toInt() ?: 0)
        val changeCount = when {
            entryCount > 0 -> entryCount
            wtFilesCount > 0 -> wtFilesCount
            else -> legacyStatusCount
        }
        sessionGitCache[owner] = branch to changeCount
        update { copy(gitBranchSummary = branch, gitChangeCount = changeCount) }
        panelData = obj("status" to status, "branches" to branches, "entries" to entries)
        gitNeedsRefresh = false
        return true
    }
    internal fun openGit() = panelAction { connection, epoch ->
        val owner = chat.sessionId
        val revision = panelRevision
        val opened = sessionRevision
        val cwd = currentSession()?.cwd?.takeIf { it.isNotBlank() } ?: error("当前会话没有文件夹")
        if (fetchAndPublishGitPanel(connection, epoch, owner, cwd, opened, revision)) {
            cancelGitReview(); gitRemaining = emptyList(); gitCompleted = emptyList()
            panel = "git"
        }
    }
    internal fun viewPullRequest() = panelAction { connection, epoch ->
        val owner = chat.sessionId
        val revision = panelRevision
        val cwd = currentSession()?.cwd ?: throw IllegalStateException("当前会话没有文件夹")
        val result = connection.git("git-pull-request", cwd).objectValue()
        val pr = (result["pr"] ?: result["value"].objectValue()["pr"]).objectValue()
        val url = pr.string("url")
        require(url.startsWith("https://") || url.startsWith("http://")) { "当前分支没有可查看的 PR" }
        if (epoch == generation && chat.sessionId == owner && currentSession()?.cwd == cwd && panelRevision == revision) externalUrl = url
    }
    internal fun gitAction(steps: List<String>, payload: JsonObject = obj(), completed: List<String> = emptyList(), reviewedPR: JsonObject? = null) = panelAction { connection, epoch ->
        check(!cloudViewer) { "你在这个空间只有查看权限，不能修改 Git 仓库。" }
        requireNativeGitSelection(steps, payload)
        if ("git-commit" in steps) check(!gitNeedsRefresh) { "请刷新变更后重新确认提交内容。" }
        val revision = panelRevision
        val cwd = currentSession()?.cwd ?: error("当前会话没有文件夹")
        val owner = chat.sessionId
        val opened = sessionRevision
        if (gitSession != owner || gitReviewEpoch != epoch || gitRoot != cwd) { gitDraftTitle = ""; gitDraftBody = "" }
        gitPayload = if ("git-commit" in steps) nativeCommitPayload(payload, panelData["entries"]) else payload
        gitSession = owner; gitRunEpoch = epoch; gitRoot = cwd; gitRemaining = steps; gitCompleted = completed
        fun stillCurrent() = epoch == generation && sessionRevision == opened && chat.sessionId == owner &&
            currentSession()?.cwd == cwd && panelRevision == revision
        for (step in steps) {
            if (!stillCurrent()) return@panelAction
            if (step == "git-create-change-request" && reviewedPR == null) {
                gitReviewEpoch = epoch
                gitReviewRevision++
                gitDraftCandidate = null
                gitReview = true
                return@panelAction
            }
            val request = when (step) {
                "git-create-change-request" -> obj("input" to reviewedPR)
                "git-commit" -> gitPayload
                "git-create-branch" -> obj("name" to payload.string("name"))
                "git-push" -> obj()
                else -> payload
            }
            // Never repeat a commit on a consumed snapshot, even if a later push or status read fails.
            if (step == "git-commit") gitNeedsRefresh = true
            val result = connection.git(step, cwd, request).objectValue()
            if (!stillCurrent()) return@panelAction
            require(result.string("status") != "confirmation_required") { "请先创建并切换工作分支，再执行此操作" }
            if (step == "git-create-branch" && "git-commit" in steps) gitPayload = commitOnCreatedBranch(gitPayload, result)
            if (step == "git-commit") {
                requireNativeCommitReceipt(result)
                gitCommitRevision++
            }
            gitCompleted = gitCompleted + step
            gitRemaining = gitRemaining.drop(1)
        }
        if (!stillCurrent()) return@panelAction
        sessionGitCache.remove(owner)
        panel = "git"
        val resultPanel = panelRevision
        try {
            if (fetchAndPublishGitPanel(connection, epoch, owner, cwd, opened, resultPanel)) report("Git 操作完成")
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && sessionRevision == opened && panelRevision == resultPanel && currentSession()?.cwd == cwd) {
                gitNeedsRefresh = true
                update { copy(gitBranchSummary = "", gitChangeCount = 0) }
                panelError = "Git 操作已完成，但未能重新读取状态。请刷新变更。"
            }
        }
    }
    internal fun cancelGitReview() {
        if (desktopReturnPanel == "git") desktopReturnPanel = ""
        gitReview = false
        gitReviewRevision++
        gitDraftCandidate = null
    }
    private fun ownsGitReview() = gitReview && gitReviewEpoch == generation && chat.sessionId == gitSession && currentSession()?.cwd == gitRoot
    internal fun generateGitDraft() = panelAction { connection, epoch ->
        require(ownsGitReview()) { "电脑或会话已切换，请重新打开 Git" }
        val revision = gitReviewRevision
        val cwd = currentSession()?.cwd ?: error("当前会话没有文件夹")
        try {
            val result = connection.git("git-generate-change-request-draft", cwd, obj()).objectValue()
            if (epoch == generation && ownsGitReview() && revision == gitReviewRevision) gitDraftCandidate = result
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val unsupported = failure.message?.trim() == "Unsupported git action: git-generate-change-request-draft"
            val msg = if (unsupported) {
                "当前桌面端不支持仅生成 PR 草稿"
            } else {
                formatRpcError(failure, "无法生成 PR 草稿，请重试。")
            }
            if (epoch == generation && ownsGitReview() && revision == gitReviewRevision) {
                panelError = msg
                report(msg)
            }
        }
    }
    internal fun applyGitDraft() {
        if (!ownsGitReview() || panelBusy) return
        val candidate = gitDraftCandidate ?: return
        gitDraftTitle = candidate.string("title")
        gitDraftBody = candidate.string("body")
        gitDraftCandidate = null
    }
    internal fun confirmGitReview() {
        if (panelBusy || chat.offline) return
        if (!ownsGitReview()) { cancelGitReview(); report("电脑或会话已切换，请重新打开 Git"); return }
        if (gitDraftTitle.isBlank()) return
        val reviewed = obj("title" to gitDraftTitle.trim(), "body" to gitDraftBody, "preserveProvided" to true)
        cancelGitReview()
        gitAction(gitRemaining, gitPayload, gitCompleted, reviewed)
    }
    internal fun retryGit() {
        if (gitRunEpoch != generation || chat.sessionId != gitSession || currentSession()?.cwd != gitRoot) { report("电脑或工作区已切换，请重新打开 Git"); return }
        val completed = gitCompleted
        val remaining = gitRemaining
        gitAction(remaining, gitPayload, completed)
    }
    private fun panelAction(work: suspend (MobileSessionTransport, Long) -> Unit) {
        if (connecting || panelBusy || chat.offline || chat.loading || !catalogReady || client == null) return
        val originPanel = panel
        val originPanelRevision = panelRevision
        val originSessionRevision = sessionRevision
        val originSession = chat.sessionId
        panelError = ""
        panelBusy = true
        action { connection, epoch ->
            try {
                if (epoch == generation && chat.sessionId == originSession && sessionRevision == originSessionRevision && panelRevision == originPanelRevision) work(connection, epoch)
            }
            catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && chat.sessionId == originSession && panel == originPanel && panelRevision == originPanelRevision) {
                    val message = formatRpcError(failure, "电脑没有响应，请确认桌面端在线后重试。")
                    if (originPanel in setOf("new", "work", "git")) panelError = message else report(message)
                }
            } finally { if (epoch == generation) panelBusy = false }
        }
    }
    fun persistScheme(value: String) { scheme = value; store.scheme = value }
    fun saveIceConfig(raw: String): String? {
        return try {
            val parsed = IceServerConfigCodec.parseUserInput(raw)
            val encoded = IceServerConfigCodec.encodeJson(parsed)
            store.iceConfigJson = encoded
            iceConfigJson = encoded
            null
        } catch (e: IllegalArgumentException) {
            e.message ?: "中继服务器配置格式无效，请检查后重试。"
        }
    }
    internal fun importLegacy(raw: String) {
        val data = runCatching { storageJson.parseToJsonElement(raw).objectValue() }.getOrElse { obj() }
        val legacy = runCatching { storageJson.parseToJsonElement(data.string("computers").ifBlank { "{}" }).objectValue() }.getOrElse { obj() }
        val imported = legacy.mapNotNull { (id, entry) ->
            runCatching {
                val record = entry.objectValue()
                SavedComputer(
                    id,
                    record.string("deviceId"),
                    record.string("deviceSecret"),
                    record.string("daemonPublicKeyB64"),
                    record.string("relayEndpoint"),
                    record["useTls"].flag(),
                    record.string("computerName").ifBlank { "我的电脑" },
                    record["savedAt"].number() ?: 0,
                ).migrateRetiredRelay()
            }.getOrNull()
        }.filter { it.deviceId.isNotBlank() && it.deviceSecret.isNotBlank() && it.relayEndpoint.isNotBlank() && it.daemonPublicKeyB64.isNotBlank() }
        for (record in imported) {
            if (readComputers().none { it.serverId == record.serverId }) persist(record)
        }
        val migrated = mutableMapOf<String, JsonElement>()
        for ((server, value) in data["drafts"].objectValue()) {
            runCatching {
                val drafts = storageJson.parseToJsonElement(value.text()).objectValue()
                for ((session, text) in drafts) migrated["$server/$session"] = text
            }
        }
        synchronized(store) {
            draftData = JsonObject(migrated + draftData)
            store.draftsJson = draftData.toString()
            store.nativeMigrationDone = true
        }
        legacyMigrationRequired = false
        computers = readComputers()
        if (route == Route.Connect && computers.isNotEmpty()) reopenComputer(automatic = true)
    }
    override fun onCleared() {
        if (draftSaveJob?.isActive == true) flushDrafts()
        networkProbeJob?.cancel()
        resetBotsState()
        retireDesktopLogin()
        desktop.reset()
        client?.close()
        super.onCleared()
    }

    private fun hasMountedPeerEntity(machineId: String): Boolean {
        val clean = machineId.trim()
        if (clean.isEmpty()) return false
        val current = currentSession()
        val activeMatchesPeer = if (current != null) {
            current.isLivePeer() && current.resolvedOriginMachineId() == clean
        } else {
            parsePeerRawId(chat.sessionId)?.machineId == clean
        }
        return workspaces.any { it.resolvedOriginMachineId() == clean } ||
            allSessions.any { it.resolvedOriginMachineId() == clean } ||
            chat.sessions.any { it.resolvedOriginMachineId() == clean } ||
            activeMatchesPeer ||
            botsState.bots.any { it.resolvedOriginMachineId() == clean } ||
            botsState.groups.any { it.resolvedOriginMachineId() == clean } ||
            botsState.items.any { it.resolvedOriginMachineId() == clean }
    }

    internal fun applyAccountDevicesSnapshot(
        nextDevices: List<CloudSharedDevice>,
        fromLiveGateway: Boolean,
    ) {
        val prevOnlineIds = onlineSharedDevices
            .mapNotNull { it.machineId.trim().takeIf { id -> id.isNotEmpty() } }
            .toSet()
        for (dev in nextDevices) {
            val mid = dev.machineId.trim()
            if (mid.isNotEmpty()) {
                val label = formatDisambiguatedDeviceName(dev.rawDisplayName, mid, nextDevices)
                if (label.isNotBlank()) knownOnlinePeerNames[mid] = label
            }
        }
        accountDevices = nextDevices
        val nextOnline = nextDevices.filter { it.isOnlineShared }
        onlineSharedDevices = nextOnline

        if (!fromLiveGateway || activeTargetKind != ActiveTargetKind.CLOUD) return

        val nextOnlineIds = nextOnline
            .mapNotNull { it.machineId.trim().takeIf { id -> id.isNotEmpty() } }
            .toSet()

        val wentOffline = linkedSetOf<String>()
        for (mid in prevOnlineIds) {
            if (mid !in nextOnlineIds) wentOffline.add(mid)
        }
        for (dev in nextDevices) {
            val mid = dev.machineId.trim()
            if (mid.isNotEmpty() && !dev.isOnlineShared && hasMountedPeerEntity(mid)) {
                wentOffline.add(mid)
            }
        }
        for (mid in wentOffline) {
            handlePeerOffline(mid)
        }

        val recovered = nextOnlineIds.filter { mid ->
            mid in offlinePeerMachineIds || chat.offlinePeerBanner?.machineId == mid
        }
        for (mid in recovered) {
            handlePeerRecovered(mid)
        }

        val newlyAppeared = nextOnlineIds.any { mid -> mid !in prevOnlineIds && mid !in recovered }
        if (newlyAppeared && route == Route.Chat && catalogReady && client?.connected == true) {
            action { connection, epoch -> refreshCatalog(connection, epoch) }
        }
    }

    internal fun handlePeerOffline(machineId: String, explicitHostName: String = "") {
        val cleanMachine = machineId.trim()
        if (cleanMachine.isEmpty()) return
        val offlineSeq = ++peerPresenceSeq
        offlinePeerMachineIds.add(cleanMachine)
        peerOfflineSeq[cleanMachine] = offlineSeq

        val prevCurrent = currentSession()
        val prunedSessionIds = allSessions
            .filter { it.resolvedOriginMachineId() == cleanMachine }
            .mapTo(mutableSetOf()) { it.id }
        val prevWsName = workspaces.firstOrNull { it.resolvedOriginMachineId() == cleanMachine }?.originHostName.orEmpty()
        val prevSessionName = prevCurrent?.takeIf { it.resolvedOriginMachineId() == cleanMachine }?.originHostName.orEmpty()
            .ifBlank { allSessions.firstOrNull { it.resolvedOriginMachineId() == cleanMachine }?.originHostName.orEmpty() }
        val resolvedName = resolveCloudPeerDisplayName(
            machineId = cleanMachine,
            originHostName = explicitHostName
                .ifBlank { knownOnlinePeerNames[cleanMachine].orEmpty() }
                .ifBlank { prevSessionName }
                .ifBlank { prevWsName },
            devices = accountDevices,
        ).ifBlank { cleanMachine }
        knownOnlinePeerNames[cleanMachine] = resolvedName

        workspaces = workspaces.filterNot { it.resolvedOriginMachineId() == cleanMachine }
        allSessions = allSessions.filterNot { it.resolvedOriginMachineId() == cleanMachine }
        catalogBlankSessions = catalogBlankSessions.filterNot { it.resolvedOriginMachineId() == cleanMachine }
        if (botsState.hasLoaded || botsState.selectedGroupId.isNotBlank() || botsState.selectedItemUid.isNotBlank()) {
            botsState = botsState.withoutPeer(cleanMachine, resolvedName)
        }

        fun isOfflinePeerSessionId(sid: String): Boolean {
            if (sid.isBlank()) return false
            if (sid in prunedSessionIds) return true
            if (prevCurrent != null && sid == prevCurrent.id) {
                return prevCurrent.isLivePeer() && prevCurrent.resolvedOriginMachineId() == cleanMachine
            }
            return parsePeerRawId(sid)?.machineId == cleanMachine
        }

        val staleApprovals = liveApprovals.keys.filter { (sid, _) -> isOfflinePeerSessionId(sid) }
        for (key in staleApprovals) {
            liveApprovals.remove(key)
            attentionNotifier.cancel(key.first, "approval:${key.second}")
        }
        val staleQuestions = liveQuestions.keys.filter { (sid, _) -> isOfflinePeerSessionId(sid) }
        for (key in staleQuestions) {
            liveQuestions.remove(key)
            attentionNotifier.cancel(key.first, "question:${key.second}")
        }

        val activeIsOfflinePeer = chat.sessionId.isNotBlank() && isOfflinePeerSessionId(chat.sessionId)
        if (activeIsOfflinePeer) {
            val banner = NativeOfflinePeerBanner(
                machineId = cleanMachine,
                hostName = resolvedName,
                message = "设备 $resolvedName 已离线，上线后自动恢复",
            )
            update {
                copy(
                    sessions = allSessions.filterNot { it.archived },
                    running = false,
                    busy = false,
                    approval = null,
                    question = null,
                    pendingApprovals = allPendingApprovals(),
                    pendingQuestions = allPendingQuestions(),
                    offlinePeerBanner = banner,
                )
            }
        } else {
            update {
                copy(
                    sessions = allSessions.filterNot { it.archived },
                    approval = if (approval != null && isOfflinePeerSessionId(approval.sessionId)) null else approval,
                    question = if (question != null && isOfflinePeerSessionId(question.sessionId)) null else question,
                    pendingApprovals = allPendingApprovals(),
                    pendingQuestions = allPendingQuestions(),
                )
            }
        }
    }

    private fun handlePeerRecovered(machineId: String) {
        val cleanMachine = machineId.trim()
        if (cleanMachine.isEmpty()) return
        peerPresenceSeq++
        offlinePeerMachineIds.remove(cleanMachine)
        peerOfflineSeq.remove(cleanMachine)
        val wasShowingBanner = chat.offlinePeerBanner?.machineId == cleanMachine
        if (wasShowingBanner) {
            update { copy(offlinePeerBanner = null) }
        }
        if (botsState.notice.contains("已离线")) {
            botsState = botsState.copy(notice = "")
        }
        val connection = client ?: return
        if (activeTargetKind != ActiveTargetKind.CLOUD || route != Route.Chat || !connection.connected) return
        val epoch = generation
        val activeSessionId = chat.sessionId
        val shouldResyncActiveSession = wasShowingBanner ||
            (activeSessionId.isNotBlank() && parsePeerRawId(activeSessionId)?.machineId == cleanMachine)
        viewModelScope.launch {
            try {
                refreshCatalog(connection, epoch, keepSessionId = activeSessionId)
                if (epoch == generation && shouldResyncActiveSession && chat.sessionId == activeSessionId && activeSessionId.isNotBlank()) {
                    loadHistory(connection, epoch, activeSessionId)
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation) handlePossiblePeerOfflineError(failure, activeSessionId)
            }
        }
        if (panel == "bots" || botsState.hasLoaded) {
            refreshBotsOverview(silent = true)
        }
    }

    private fun handlePossiblePeerOfflineError(
        failure: Throwable,
        targetEntityId: String = chat.sessionId,
    ): Boolean {
        val code = (failure as? MobileRpcException)?.code.orEmpty().trim()
        val msg = failure.message.orEmpty()
        val isPeerOffline = code.equals("peer/offline", ignoreCase = true) ||
            code.equals("PEER_OFFLINE", ignoreCase = true) ||
            msg.contains("peer/offline", ignoreCase = true) ||
            msg.contains("PEER_OFFLINE", ignoreCase = true)
        if (!isPeerOffline) return false
        val machineId = parsePeerRawId(targetEntityId)?.machineId.orEmpty()
            .ifBlank { currentSession()?.resolvedOriginMachineId().orEmpty() }
            .ifBlank { parsePeerRawId(chat.sessionId)?.machineId.orEmpty() }
        if (machineId.isBlank()) return false
        handlePeerOffline(machineId)
        return true
    }

    private fun resetBotsState() {
        botsEventUnsubscribe?.invoke()
        botsEventUnsubscribe = null
        botsRefreshJob?.cancel()
        botsRefreshJob = null
        botsEventDebounceJob?.cancel()
        botsEventDebounceJob = null
        botsState = NativeBotsUiState()
    }

    private fun onBotsEventReceived(expectedEpoch: Long) {
        if (expectedEpoch != generation || cloudViewer || client?.connected != true) return
        if (panel != "bots" && !botsState.hasLoaded && route != Route.Chat) return
        botsEventDebounceJob?.cancel()
        botsEventDebounceJob = viewModelScope.launch {
            delay(200L)
            if (expectedEpoch == generation && client?.connected == true && !cloudViewer) {
                refreshBotsOverview(silent = true)
            }
        }
    }

    internal fun openBotsPanel() {
        if (cloudViewer) {
            botsState = botsState.copy(error = "只读成员不能处理队友的工作。", unavailable = false)
            panel = "bots"
            return
        }
        panel = "bots"
        refreshBotsOverview()
    }

    internal fun selectBotTab(tab: String) {
        val normalized = when (tab.trim().lowercase()) {
            "digest", "overview" -> "overview"
            "needs_you" -> "needs_you"
            "access" -> "access"
            "groups" -> "groups"
            else -> "overview"
        }
        botsState = botsState.copy(
            tab = normalized,
            selectedItemUid = "",
            itemDecisions = emptyList(),
            selectedGroupId = "",
            selectedThreadId = "",
            groupMessages = emptyList(),
            error = "",
            notice = "",
        )
    }

    internal fun closeBotGroup() {
        botsState = botsState.copy(
            selectedGroupId = "",
            selectedThreadId = "",
            groupMessages = emptyList(),
            groupMessagesLoading = false,
            error = "",
        )
    }

    internal fun closeBotItemDetail() {
        botsState = botsState.copy(
            selectedItemUid = "",
            itemDecisions = emptyList(),
            error = "",
        )
    }

    internal fun stepBackBotsPanel(): Boolean {
        if (botsState.selectedItemUid.isNotBlank()) {
            closeBotItemDetail()
            return true
        }
        if (botsState.selectedGroupId.isNotBlank()) {
            closeBotGroup()
            return true
        }
        panel = ""
        return false
    }

    internal fun clearBotsFeedback() {
        botsState = botsState.copy(error = "", notice = "")
    }

    private fun filterBotsJsonByCloudSpace(
        raw: JsonElement?,
        arrayKeys: List<String>,
    ): JsonElement? {
        if (raw == null || activeTargetKind != ActiveTargetKind.CLOUD) return raw
        fun keepRow(obj: JsonObject): Boolean {
            val rowSpace = obj.string("spaceId").trim()
            if (rowSpace.isEmpty()) return true
            val entityId = obj.string("uid")
                .ifBlank { obj.string("id") }
                .ifBlank { obj.string("groupId") }
                .ifBlank { obj.string("botId") }
                .ifBlank { obj.string("requestId") }
            val originMachineId = obj.string("originMachineId")
                .ifBlank { obj["provenance"].objectValue().string("originMachineId") }
                .ifBlank { obj["host"].objectValue().string("originMachineId") }
                .ifBlank { parsePeerRawId(entityId)?.machineId.orEmpty() }
                .trim()
            val shareSource = obj.string("shareSource")
                .ifBlank { obj["provenance"].objectValue().string("shareSource") }
                .ifBlank { obj["host"].objectValue().string("shareSource") }
            val hostKind = obj.string("hostKind").ifBlank { obj["host"].objectValue().string("hostKind") }
            val isPeer = !isCloudSandboxShareSource(shareSource, hostKind) && originMachineId.isNotEmpty()
            return isAllowedCloudSpaceId(rowSpace, isVerifiedLivePeer = isPeer, peerMachineId = originMachineId)
        }
        return when (raw) {
            is JsonArray -> JsonArray(raw.filter { it !is JsonObject || keepRow(it) })
            is JsonObject -> {
                val updated = raw.toMutableMap()
                for (key in arrayKeys) {
                    val arr = raw[key] as? JsonArray ?: continue
                    updated[key] = JsonArray(arr.filter { it !is JsonObject || keepRow(it) })
                }
                JsonObject(updated)
            }
            else -> raw
        }
    }

    internal fun refreshBotsOverview(silent: Boolean = false) {
        if (cloudViewer) {
            botsState = botsState.copy(loading = false, error = "只读成员不能处理队友的工作。")
            return
        }
        val connection = client
        if (connection == null || !connection.connected || chat.offline) {
            if (!silent) {
                botsState = botsState.copy(loading = false, error = "当前未连接电脑，请恢复连接后重试。")
            }
            return
        }
        val epoch = generation
        val owner = uiOwnerEpoch
        botsRefreshJob?.cancel()
        if (!silent) {
            botsState = botsState.copy(loading = true, unavailable = false, error = "", notice = "")
        }
        botsRefreshJob = viewModelScope.launch {
            try {
                val (botsRaw, itemsRaw, accessRaw, groupsRaw) = coroutineScope {
                    val botsDef = async { connection.dshBotsRpc("bots.list") }
                    val itemsDef = async {
                        connection.dshBotsRpc(
                            "bots.items.owner.list",
                            obj("includeClosed" to true, "attentionFirst" to true),
                        )
                    }
                    val accessDef = async {
                        runCatching { connection.dshBotsRpc("bots.access.list") }.getOrNull()
                    }
                    val groupsDef = async {
                        runCatching { connection.dshBotsRpc("bots.groups.list") }.getOrNull()
                    }
                    listOf(botsDef.await(), itemsDef.await(), accessDef.await(), groupsDef.await())
                }
                if (epoch != generation || owner != uiOwnerEpoch) return@launch
                val devicesSnapshot = accountDevices
                val blockedPeers = offlinePeerMachineIds.toSet()
                val allParsedBots = parseNativeBotsList(filterBotsJsonByCloudSpace(botsRaw, listOf("bots", "items")), devicesSnapshot)
                val bots = allParsedBots.filterNot { b -> b.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
                val items = parseNativeBotItems(filterBotsJsonByCloudSpace(itemsRaw, listOf("items")), allParsedBots, devicesSnapshot)
                    .filterNot { item -> item.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
                val access = parseNativeBotAccessRequests(filterBotsJsonByCloudSpace(accessRaw, listOf("requests", "items")), allParsedBots, devicesSnapshot)
                    .filterNot { req -> req.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
                val groups = parseNativeBotGroups(filterBotsJsonByCloudSpace(groupsRaw, listOf("groups", "items")), allParsedBots, devicesSnapshot)
                    .filterNot { grp -> grp.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
                val snapshot = botsState.copy(
                    hasLoaded = true,
                    loading = false,
                    unavailable = false,
                    error = "",
                    bots = bots,
                    items = items,
                    access = access,
                    groups = groups,
                    accessUnavailable = accessRaw == null,
                    groupsUnavailable = groupsRaw == null,
                )
                val activeGroupId = snapshot.selectedGroupId.takeIf { gid -> gid.isNotBlank() && snapshot.groups.any { it.id == gid } }.orEmpty()
                val activeItemUid = snapshot.selectedItemUid.takeIf { uid -> uid.isNotBlank() && snapshot.items.any { it.uid == uid } }.orEmpty()
                botsState = snapshot.copy(
                    selectedGroupId = activeGroupId,
                    selectedThreadId = if (activeGroupId.isNotBlank()) snapshot.selectedThreadId else "",
                    groupMessages = if (activeGroupId.isNotBlank()) snapshot.groupMessages else emptyList(),
                    selectedItemUid = activeItemUid,
                    itemDecisions = if (activeItemUid.isNotBlank()) snapshot.itemDecisions else emptyList(),
                )
                if (activeGroupId.isNotBlank()) {
                    loadBotGroupMessagesInternal(connection, epoch, owner, activeGroupId, botsState.selectedThreadId)
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch != generation || owner != uiOwnerEpoch) return@launch
                handlePossiblePeerOfflineError(failure)
                val unavailable = isBotsUnavailableError(failure)
                if (!silent || botsState.hasLoaded) {
                    botsState = botsState.copy(
                        loading = false,
                        unavailable = unavailable,
                        error = if (unavailable) "" else formatRpcError(failure, "无法加载大肥鱼数据，请刷新后重试。"),
                    )
                }
            }
        }
    }

    private suspend fun loadBotGroupMessagesInternal(
        connection: MobileSessionTransport,
        epoch: Long,
        owner: String,
        groupId: String,
        threadId: String,
    ) {
        val params = mutableMapOf<String, JsonElement>("groupId" to JsonPrimitive(groupId))
        if (threadId.isNotBlank()) params["threadId"] = JsonPrimitive(threadId)
        val raw = connection.dshBotsRpc("bots.groups.messages", JsonObject(params))
        if (epoch != generation || owner != uiOwnerEpoch || botsState.selectedGroupId != groupId) return
        val messages = parseNativeBotGroupMessages(raw, botsState.bots)
        botsState = botsState.copy(
            groupMessages = messages,
            groupMessagesLoading = false,
            error = "",
        )
    }

    internal fun openBotGroup(groupId: String, threadId: String = "") {
        val cleanGroup = groupId.trim()
        if (cleanGroup.isEmpty()) return
        val connection = client
        if (connection == null || !connection.connected || chat.offline) {
            botsState = botsState.copy(error = "当前未连接电脑，无法打开群聊。")
            return
        }
        val cleanThread = threadId.trim()
        val epoch = generation
        val owner = uiOwnerEpoch
        botsState = botsState.copy(
            tab = "groups",
            selectedGroupId = cleanGroup,
            selectedThreadId = cleanThread,
            groupMessages = emptyList(),
            groupMessagesLoading = true,
            error = "",
            notice = "",
        )
        viewModelScope.launch {
            try {
                loadBotGroupMessagesInternal(connection, epoch, owner, cleanGroup, cleanThread)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && owner == uiOwnerEpoch && botsState.selectedGroupId == cleanGroup) {
                    handlePossiblePeerOfflineError(failure, cleanGroup)
                    botsState = botsState.copy(
                        groupMessagesLoading = false,
                        error = formatRpcError(failure, "无法读取群聊消息，请刷新后重试。"),
                    )
                }
            }
        }
    }

    internal fun openBotItemDetail(uid: String) {
        val cleanUid = uid.trim()
        if (cleanUid.isEmpty()) return
        val connection = client ?: return
        val epoch = generation
        val owner = uiOwnerEpoch
        botsState = botsState.copy(
            tab = "needs_you",
            selectedItemUid = cleanUid,
            itemDecisions = emptyList(),
            busy = true,
            error = "",
        )
        viewModelScope.launch {
            try {
                val detail = connection.dshBotsRpc("bots.items.detail", obj("uid" to cleanUid)).objectValue()
                val itemObj = detail["item"].objectValue()
                val botId = itemObj.string("ownerBotId")
                    .ifBlank { itemObj.string("botId") }
                    .ifBlank { botsState.items.find { it.uid == cleanUid }?.botId.orEmpty() }
                val decisionsRaw = if (botId.isNotBlank()) {
                    connection.dshBotsRpc("bots.decisions.read", obj("botId" to botId, "itemUid" to cleanUid))
                } else {
                    JsonArray(emptyList())
                }
                if (epoch == generation && owner == uiOwnerEpoch && botsState.selectedItemUid == cleanUid) {
                    botsState = botsState.copy(
                        busy = false,
                        itemDecisions = parseNativeBotDecisions(decisionsRaw),
                    )
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && owner == uiOwnerEpoch && botsState.selectedItemUid == cleanUid) {
                    handlePossiblePeerOfflineError(failure, cleanUid)
                    botsState = botsState.copy(busy = false, error = formatRpcError(failure, "无法读取决策记录，请刷新后重试。"))
                }
            }
        }
    }

    private fun runBotMutation(
        targetEntityId: String = "",
        fallbackError: String,
        notice: String = "",
        work: suspend (MobileSessionTransport) -> Unit,
    ) {
        if (cloudViewer || botsState.busy) return
        val targetPeerMid = parsePeerRawId(targetEntityId)?.machineId.orEmpty()
        if (targetPeerMid.isNotEmpty() && targetPeerMid in offlinePeerMachineIds) {
            botsState = botsState.copy(error = "源设备已离线，上线后自动恢复")
            return
        }
        val connection = client
        if (connection == null || !connection.connected || chat.offline) {
            botsState = botsState.copy(error = "当前未连接电脑，无法执行操作。")
            return
        }
        val epoch = generation
        val owner = uiOwnerEpoch
        botsState = botsState.copy(busy = true, error = "", notice = "")
        viewModelScope.launch {
            try {
                work(connection)
                if (epoch != generation || owner != uiOwnerEpoch) return@launch
                botsState = botsState.copy(busy = false, notice = notice)
                refreshBotsOverview(silent = true)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && owner == uiOwnerEpoch) {
                    handlePossiblePeerOfflineError(failure, targetEntityId)
                    botsState = botsState.copy(busy = false, error = formatRpcError(failure, fallbackError))
                }
            }
        }
    }

    internal fun sendBotGroupMessage(
        groupId: String,
        text: String,
        threadId: String = botsState.selectedThreadId,
    ) {
        val cleanGroup = groupId.trim()
        val cleanText = text.trim()
        if (cleanGroup.isEmpty() || cleanText.isEmpty()) return
        val cleanThread = threadId.trim()
        runBotMutation(targetEntityId = cleanGroup, fallbackError = "无法发送群聊消息，请重试。") { connection ->
            val params = mutableMapOf<String, JsonElement>(
                "groupId" to JsonPrimitive(cleanGroup),
                "text" to JsonPrimitive(cleanText),
            )
            if (cleanThread.isNotEmpty()) params["threadId"] = JsonPrimitive(cleanThread)
            connection.dshBotsRpc("bots.groups.send", JsonObject(params))
        }
    }

    internal fun approveBotGroupPlan(groupId: String, message: NativeBotGroupMessage) {
        val cleanGroup = groupId.trim()
        val gate = message.planGate
        if (cleanGroup.isEmpty() || message.id.isBlank() || gate?.status != "awaiting_approval" || gate.planRevision < 1) {
            botsState = botsState.copy(error = "没有找到待批准的计划，请刷新群聊。")
            return
        }
        runBotMutation(targetEntityId = cleanGroup, fallbackError = "无法批准协调计划，请重试。", notice = "已批准协调计划") { connection ->
            val params = mutableMapOf<String, JsonElement>(
                "groupId" to JsonPrimitive(cleanGroup),
                "messageId" to JsonPrimitive(message.id),
                "planRevision" to JsonPrimitive(gate.planRevision),
            )
            if (message.threadId.isNotBlank()) params["threadId"] = JsonPrimitive(message.threadId)
            connection.dshBotsRpc("bots.groups.approvePlan", JsonObject(params))
        }
    }

    internal fun replyBotItem(item: NativeBotItem, text: String) {
        val cleanText = text.trim()
        if (item.uid.isBlank() || cleanText.isEmpty()) return
        runBotMutation(targetEntityId = item.uid, fallbackError = "无法提交回复，请重试。", notice = "已提交回复") { connection ->
            val params = mutableMapOf<String, JsonElement>(
                "uid" to JsonPrimitive(item.uid),
                "text" to JsonPrimitive(cleanText),
            )
            if (item.questionEventId.isNotBlank()) {
                val numeric = item.questionEventId.toLongOrNull()
                val eventVal = if (numeric != null) JsonPrimitive(numeric) else JsonPrimitive(item.questionEventId)
                params["questionEventId"] = eventVal
                params["answers"] = eventVal
            }
            connection.dshBotsRpc("bots.items.ownerComment", JsonObject(params))
        }
    }

    internal fun reviewBotItem(item: NativeBotItem, action: String, reason: String = "") {
        val reviewUid = item.activeReview?.reviewUid.orEmpty().trim()
        if (item.uid.isBlank() || reviewUid.isEmpty()) {
            botsState = botsState.copy(error = "未找到可验收的交付记录。")
            return
        }
        val cleanAction = action.trim()
        val cleanReason = reason.trim()
        if (cleanAction == "return" && cleanReason.isEmpty()) {
            botsState = botsState.copy(error = "请填写需要补充的内容。")
            return
        }
        runBotMutation(
            targetEntityId = item.uid,
            fallbackError = "无法提交验收结果，请重试。",
            notice = if (cleanAction == "accept") "已接受交付报告" else "已退回补充",
        ) { connection ->
            val params = mutableMapOf<String, JsonElement>(
                "uid" to JsonPrimitive(item.uid),
                "reviewUid" to JsonPrimitive(reviewUid),
                "action" to JsonPrimitive(cleanAction),
            )
            if (cleanReason.isNotEmpty()) params["reason"] = JsonPrimitive(cleanReason)
            connection.dshBotsRpc("bots.items.owner.review", JsonObject(params))
        }
    }

    internal fun snoozeBotItem(uid: String, durationMs: Long = 3_600_000L) {
        val cleanUid = uid.trim()
        if (cleanUid.isEmpty()) return
        runBotMutation(targetEntityId = cleanUid, fallbackError = "无法延后事项，请重试。", notice = "已延后 1 小时提醒") { connection ->
            connection.dshBotsRpc(
                "bots.items.ownerSnooze",
                obj("items" to listOf(cleanUid), "until" to (System.currentTimeMillis() + durationMs)),
            )
        }
    }

    internal fun decideBotAccess(requestId: String, decision: String) {
        val cleanId = requestId.trim()
        if (cleanId.isEmpty()) return
        val normalized = normalizeBotAccessDecision(decision)
        runBotMutation(
            targetEntityId = cleanId,
            fallbackError = "无法提交访问审批，请重试。",
            notice = if (normalized == "granted") "已批准访问请求" else "已拒绝访问请求",
        ) { connection ->
            connection.dshBotsRpc(
                "bots.access.decide",
                obj("id" to cleanId, "requestId" to cleanId, "decision" to normalized),
            )
        }
    }

    internal fun openBotDirectChat(bot: NativeBotSummary) {
        if (cloudViewer || botsState.busy || bot.id.isBlank()) return
        val connection = client
        if (connection == null || !connection.connected || chat.offline) {
            botsState = botsState.copy(error = "当前未连接电脑，无法打开会话。")
            return
        }
        val epoch = generation
        val owner = uiOwnerEpoch
        botsState = botsState.copy(busy = true, error = "")
        viewModelScope.launch {
            try {
                val res = connection.dshBotsRpc("bots.chat.open", obj("botId" to bot.id)).objectValue()
                if (epoch != generation || owner != uiOwnerEpoch) return@launch
                val sessionId = res.string("sessionId")
                    .ifBlank { res["session"].objectValue().string("id") }
                    .ifBlank { res.string("id") }
                require(sessionId.isNotBlank()) { "未找到可打开的队友会话，请刷新后重试。" }
                botsState = botsState.copy(busy = false)
                panel = ""
                openSession(sessionId)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (epoch == generation && owner == uiOwnerEpoch) {
                    handlePossiblePeerOfflineError(failure, bot.id)
                    botsState = botsState.copy(busy = false, error = formatRpcError(failure, "无法打开队友会话，请重试。"))
                }
            }
        }
    }
    companion object {
        private const val KEY_ROUTE = "dsh_route"
        private const val KEY_PANEL = "dsh_panel"
        private const val KEY_SETTINGS_SECTION = "dsh_settings_section"
        private const val KEY_SESSION_ID = "dsh_session_id"
        private const val KEY_FOCUSED_INPUT = "dsh_focused_input"
        private const val KEY_SELECTED_SERVER = "dsh_selected_server"
        private const val KEY_PASTE_EXPANDED = "dsh_paste_expanded"
        private const val MAX_HISTORY_ENTRIES = 600
        private const val TRIMMED_HISTORY_ENTRIES = 150
        private const val MAX_HISTORY_IMAGES = 32
        private const val MAX_IMAGE_DRAFTS = 16
        private const val MAX_UNCONFIRMED_PROMPTS = 16
        private const val NETWORK_PROBE_TIMEOUT_MS = 2_500L
        private const val AUTO_CONNECT_COMPUTER_TIMEOUT_MS = 12_000L
        private val RETAINED_TASK_PANELS = setOf("work", "new", "settings", "sessions", "browse", "desktop", "bots")
        private val TERMINAL_OR_INTERACTIVE_SESSION_EVENTS = setOf(
            "turn/end", "turn/completed", "turn/error", "turn/interrupt",
            "approval/asked", "approval/decided", "approval/requested", "approval/resolved",
            "question/asked", "question/decided", "question/requested", "question/resolved",
        )
        private val PROVIDER_ROUTE_REGEX = Regex("^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
        private val CREDENTIAL_REF_REGEX = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
        internal val PERMISSIONS = listOf(
            NativePermissionOption("read-only", "仅可查看", "仅读取文件与信息，不修改工作区或执行写入命令"),
            NativePermissionOption("workspace-write", "工作区内修改", "允许在当前工作区读写文件，工作区外操作需审批"),
            NativePermissionOption("danger-full-access", "完全权限", "跳过审批直接执行文件修改与命令，请谨慎使用"),
        )
        private val PERMISSIONS_BY_ID = (PERMISSIONS + NativePermissionOption(
            "auto",
            "自动审查",
            "由模型审查工具调用（消耗额外 Token），被拒操作需你确认",
        )).associateBy { it.id }
    }
}
