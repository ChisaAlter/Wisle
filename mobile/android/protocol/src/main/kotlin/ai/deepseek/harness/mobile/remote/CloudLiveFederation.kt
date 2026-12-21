package ai.deepseek.harness.mobile.remote

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

const val PEER_ID_PREFIX = "peer~"
private val PEER_MACHINE_ID_REGEX = Regex("^mch_[0-9a-f]{32}$")
private val NON_ALPHANUMERIC_REGEX = Regex("[^a-zA-Z0-9]")

private val ONLINE_DEVICE_STATUSES = setOf("online_idle", "busy", "online", "active")
private val OFFLINE_DEVICE_STATUSES = setOf("offline", "paired_offline")
private val OFFLINE_DEVICE_STATES = setOf("stopped", "foreign", "broken", "orphaned", "unpaired", "signed-out")

data class ParsedPeerId(
    val machineId: String,
    val localRawId: String,
)

private fun isValidPeerLocalRawId(localRawId: String): Boolean =
    localRawId.isNotBlank() && localRawId.none { ch -> ch.code < 0x20 || ch.code == 0x7F }

/**
 * Losslessly parse `peer~<machineId>~<localRawId>` by splitting ONLY on the first two `~` delimiters.
 * Validates `<machineId>` against `^mch_[0-9a-f]{32}$` and rejects blank or control-character `<localRawId>`
 * so arbitrary `~` inside `<localRawId>` survives intact.
 */
fun parsePeerRawId(rawId: String?): ParsedPeerId? {
    if (rawId.isNullOrEmpty() || !rawId.startsWith(PEER_ID_PREFIX)) return null
    val sep = rawId.indexOf('~', PEER_ID_PREFIX.length)
    if (sep <= PEER_ID_PREFIX.length || sep >= rawId.length - 1) return null
    val machineId = rawId.substring(PEER_ID_PREFIX.length, sep)
    val localRawId = rawId.substring(sep + 1)
    if (!PEER_MACHINE_ID_REGEX.matches(machineId) || !isValidPeerLocalRawId(localRawId)) return null
    return ParsedPeerId(machineId = machineId, localRawId = localRawId)
}

fun isPeerRawId(rawId: String?): Boolean = parsePeerRawId(rawId) != null

fun isPeerMachineId(machineId: String?): Boolean =
    !machineId.isNullOrBlank() && PEER_MACHINE_ID_REGEX.matches(machineId.trim())

fun encodePeerRawId(machineId: String, localRawId: String): String {
    val cleanMachine = machineId.trim()
    require(PEER_MACHINE_ID_REGEX.matches(cleanMachine)) { "Invalid peer machineId: $machineId" }
    require(isValidPeerLocalRawId(localRawId)) { "Invalid peer localRawId" }
    return "$PEER_ID_PREFIX$cleanMachine~$localRawId"
}

/**
 * Returns true when an entity is explicitly marked as `cloud-sandbox` (or `sandbox`),
 * even if it still carries historical `originMachineId` provenance metadata.
 */
fun isCloudSandboxShareSource(shareSource: String, hostKind: String = ""): Boolean {
    val normSource = shareSource.trim().lowercase()
    if (normSource == "cloud-sandbox" || normSource == "sandbox") return true
    if (normSource == "live-peer" || normSource == "device-shared") return false
    val normHost = hostKind.trim().lowercase()
    return normHost == "cloud-sandbox" || normHost == "sandbox"
}

@Serializable
data class CloudSharedDevice(
    val deviceId: String = "",
    val machineId: String = "",
    val name: String = "",
    val hostname: String = "",
    val alias: String = "",
    val platform: String = "",
    val cloudShareEnabled: Boolean = false,
    val online: Boolean = false,
    val status: String = "",
    val lastSeenAtMs: Long? = null,
) {
    val rawDisplayName: String
        get() = alias.trim()
            .ifBlank { name.trim() }
            .ifBlank { hostname.trim() }
            .ifBlank { machineId.trim() }
            .ifBlank { deviceId.trim() }

    val stableKey: String
        get() = machineId.trim().ifBlank { deviceId.trim() }

    val isOnlineShared: Boolean
        get() = cloudShareEnabled && online
}

fun resolveCanonicalDevicePresence(
    rawStatus: String,
    rawState: String = "",
    onlineFlag: Boolean? = null,
    revokedFlag: Boolean = false,
    action: String = "",
): Pair<String, Boolean> {
    val normStatus = rawStatus.trim().lowercase()
    val normState = rawState.trim().lowercase()
    val normAction = action.trim().lowercase()
    if (
        revokedFlag ||
        normStatus == "revoked" ||
        normState == "tombstone" ||
        normState == "revoked" ||
        normAction in setOf("revoked", "removed", "deleted")
    ) {
        return "revoked" to false
    }
    if (
        normStatus in OFFLINE_DEVICE_STATUSES ||
        normState in OFFLINE_DEVICE_STATES ||
        normAction == "offline"
    ) {
        return "offline" to false
    }
    if (onlineFlag == false) {
        return "offline" to false
    }
    if (normStatus == "busy") {
        return "busy" to true
    }
    if (normStatus in ONLINE_DEVICE_STATUSES || onlineFlag == true) {
        return "online_idle" to true
    }
    return "offline" to false
}

fun parseCloudSharedDevice(
    raw: JsonObject,
    existing: CloudSharedDevice? = null,
): CloudSharedDevice? {
    val deviceId = raw.string("deviceId").ifBlank { raw.string("id") }.trim()
        .ifBlank { existing?.deviceId.orEmpty() }
    val machineId = raw.string("machineId").ifBlank { raw.string("originMachineId") }.trim()
        .ifBlank { existing?.machineId.orEmpty() }
    if (deviceId.isEmpty() && machineId.isEmpty()) return null

    val name = raw.string("name").ifBlank { raw.string("deviceName") }.trim()
        .ifBlank { existing?.name.orEmpty() }
    val hostname = raw.string("hostname").ifBlank { raw.string("hostName") }.trim()
        .ifBlank { existing?.hostname.orEmpty() }
    val hasExplicitAlias = "alias" in raw || "displayAlias" in raw
    val parsedAlias = raw.string("alias").trim().ifBlank { raw.string("displayAlias").trim() }
    val alias = if (hasExplicitAlias) parsedAlias else existing?.alias.orEmpty()
    val platform = raw.string("platform").ifBlank { raw.string("os") }.trim()
        .ifBlank { existing?.platform.orEmpty() }

    val rawStatus = raw.string("status").trim()
    val rawState = raw.string("state").trim()
    val action = raw.string("action").trim()
    val revokedFlag = raw["revoked"].flag() ||
        rawStatus.equals("revoked", ignoreCase = true) ||
        rawState.equals("tombstone", ignoreCase = true) ||
        rawState.equals("revoked", ignoreCase = true) ||
        action.lowercase() in setOf("revoked", "removed", "deleted")
    val explicitOnline = (raw["online"] as? JsonPrimitive)?.booleanOrNull
    val explicitCloudShare = (raw["cloudShareEnabled"] as? JsonPrimitive)?.booleanOrNull
        ?: (raw["cloudShare"] as? JsonObject)?.let { (it["enabled"] as? JsonPrimitive)?.booleanOrNull }
        ?: (raw["cloud_share_enabled"] as? JsonPrimitive)?.booleanOrNull

    val cloudShareEnabled = when {
        revokedFlag -> false
        explicitCloudShare != null -> explicitCloudShare
        else -> existing?.cloudShareEnabled ?: false
    }

    val (canonicalStatus, isOnline) = if (
        existing != null &&
        !revokedFlag &&
        rawStatus.isEmpty() &&
        rawState.isEmpty() &&
        action.isEmpty() &&
        explicitOnline == null
    ) {
        existing.status to existing.online
    } else {
        resolveCanonicalDevicePresence(
            rawStatus = rawStatus,
            rawState = rawState,
            onlineFlag = explicitOnline,
            revokedFlag = revokedFlag,
            action = action,
        )
    }

    val lastSeenAtMs = raw["lastSeenAtMs"].number()
        ?: raw["lastSeenAt"].number()
        ?: raw["updatedAtMs"].number()
        ?: existing?.lastSeenAtMs

    return CloudSharedDevice(
        deviceId = deviceId,
        machineId = machineId,
        name = name,
        hostname = hostname,
        alias = alias,
        platform = platform,
        cloudShareEnabled = cloudShareEnabled,
        online = isOnline,
        status = canonicalStatus,
        lastSeenAtMs = lastSeenAtMs,
    )
}

fun parseCloudSharedDevices(rows: List<JsonObject>): List<CloudSharedDevice> {
    val result = linkedMapOf<String, CloudSharedDevice>()
    for (row in rows) {
        val parsed = parseCloudSharedDevice(row) ?: continue
        val key = parsed.stableKey
        if (key.isNotEmpty()) {
            result[key] = parsed
        }
    }
    return result.values.toList()
}

fun mergeCloudSharedDeviceUpdate(
    current: List<CloudSharedDevice>,
    frame: JsonObject,
): List<CloudSharedDevice> {
    if ("devices" in frame && frame["devices"] is kotlinx.serialization.json.JsonArray) {
        return parseCloudSharedDevices(frame.objects("devices"))
    }
    val patchObj = (frame["device"] as? JsonObject)?.let { devObj ->
        // Preserve top-level action / revoked / updatedAtMs hints when nested inside `device`.
        val merged = devObj.toMutableMap()
        if ("action" !in merged && "action" in frame) merged["action"] = frame["action"]!!
        if ("revoked" !in merged && "revoked" in frame) merged["revoked"] = frame["revoked"]!!
        if ("updatedAtMs" !in merged && "updatedAtMs" in frame) merged["updatedAtMs"] = frame["updatedAtMs"]!!
        JsonObject(merged)
    } ?: frame

    val targetMachine = patchObj.string("machineId").ifBlank { patchObj.string("originMachineId") }.trim()
    val targetDevice = patchObj.string("deviceId").ifBlank { patchObj.string("id") }.trim()
    if (targetMachine.isEmpty() && targetDevice.isEmpty()) return current

    val existingIndex = current.indexOfFirst { dev ->
        (targetMachine.isNotEmpty() && dev.machineId.trim() == targetMachine) ||
            (targetDevice.isNotEmpty() && dev.deviceId.trim() == targetDevice)
    }
    val existing = if (existingIndex >= 0) current[existingIndex] else null
    val updated = parseCloudSharedDevice(patchObj, existing) ?: return current
    return if (existingIndex >= 0) {
        current.toMutableList().apply { this[existingIndex] = updated }
    } else {
        current + updated
    }
}

fun formatCloudDevicePlatformLabel(rawPlatform: String?): String {
    val value = rawPlatform?.trim().orEmpty()
    if (value.isEmpty()) return ""
    return when (value.lowercase()) {
        "darwin", "macos", "mac" -> "macOS"
        "win32", "windows", "win" -> "Windows"
        "linux" -> "Linux"
        "android" -> "Android"
        "ios" -> "iOS"
        else -> value
    }
}

fun formatDeviceShortSuffix(id: String?): String {
    val clean = NON_ALPHANUMERIC_REGEX.replace(id.orEmpty(), "").lowercase()
    return if (clean.length >= 4) clean.takeLast(4) else clean
}

/**
 * Exact match with desktop `formatDisambiguatedDeviceName`:
 * strip non-alphanumeric chars from `machineId`/`deviceId`, lowercase, take last 4 chars;
 * if 2+ distinct devices share the same case-insensitive name (`alias || name || hostname`),
 * display `<name> · <4chars>`.
 */
fun formatDisambiguatedDeviceName(
    rawName: String,
    id: String,
    devices: List<CloudSharedDevice> = emptyList(),
): String {
    val base = rawName.trim()
    val selfId = id.trim()
    if (base.isEmpty()) return selfId
    val targetNorm = base.lowercase()
    val seenKeys = linkedSetOf<String>()
    for (dev in devices) {
        val label = dev.alias.trim().ifBlank { dev.name.trim() }.ifBlank { dev.hostname.trim() }
        if (label.isEmpty() || label.lowercase() != targetNorm) continue
        val key = dev.machineId.trim().ifBlank { dev.deviceId.trim() }.ifBlank { label }
        seenKeys.add(key)
    }
    if (selfId.isNotEmpty()) {
        val matchedSelf = devices.any { dev ->
            dev.machineId.trim() == selfId || dev.deviceId.trim() == selfId
        }
        if (!matchedSelf) seenKeys.add(selfId)
    }
    if (seenKeys.size < 2) return base
    val suffix = formatDeviceShortSuffix(selfId)
    return if (suffix.isNotEmpty()) "$base · $suffix" else base
}

fun lookupCloudDevice(
    machineId: String,
    devices: List<CloudSharedDevice>,
): CloudSharedDevice? {
    val target = machineId.trim()
    if (target.isEmpty()) return null
    return devices.firstOrNull { dev ->
        dev.machineId.trim() == target || dev.deviceId.trim() == target
    }
}

fun resolveCloudPeerDisplayName(
    machineId: String,
    originHostName: String = "",
    devices: List<CloudSharedDevice> = emptyList(),
): String {
    val cleanMachine = machineId.trim()
    val matched = lookupCloudDevice(cleanMachine, devices)
    val rawName = matched?.alias?.trim().orEmpty()
        .ifBlank { matched?.name?.trim().orEmpty() }
        .ifBlank { matched?.hostname?.trim().orEmpty() }
        .ifBlank { originHostName.trim() }
        .ifBlank { cleanMachine }
    val disambigId = cleanMachine
        .ifBlank { matched?.machineId?.trim().orEmpty() }
        .ifBlank { matched?.deviceId?.trim().orEmpty() }
    return formatDisambiguatedDeviceName(rawName, disambigId, devices)
}

/**
 * Restrained Cloud mode provenance badge text:
 * - Paired-PC mode (`!isCloud`): `""` (no redundant badge)
 * - `live-peer` / `device-shared` / `peer~mch_...~`: `云端 · <disambiguatedDeviceName>`
 * - `cloud-sandbox` (or cloud item without live-peer provenance): `云端`
 */
fun formatCloudSourceBadgeText(
    isCloud: Boolean,
    entityId: String = "",
    shareSource: String = "",
    originMachineId: String = "",
    originHostName: String = "",
    devices: List<CloudSharedDevice> = emptyList(),
): String {
    if (!isCloud) return ""
    val parsed = parsePeerRawId(entityId)
    val resolvedMachineId = originMachineId.trim().ifBlank { parsed?.machineId.orEmpty() }
    val normSource = shareSource.trim().lowercase()
    val isLivePeer = when (normSource) {
        "cloud-sandbox", "sandbox" -> false
        "live-peer", "device-shared" -> true
        else -> parsed != null || resolvedMachineId.isNotEmpty()
    }
    if (!isLivePeer) return "云端"
    val displayName = resolveCloudPeerDisplayName(
        machineId = resolvedMachineId,
        originHostName = originHostName,
        devices = devices,
    )
    return if (displayName.isNotBlank()) "云端 · $displayName" else "云端"
}

/**
 * Resolve verified personal `accountHubSpaceId` when present in `spaces` (matching kind == "personal"
 * and ownerUserId == user.id when both are present). Returns `""` if missing or unverified.
 */
fun CloudSessionRecord.verifiedAccountHubSpaceId(): String {
    val hubId = accountHubSpaceId.trim()
    if (hubId.isEmpty()) return ""
    val match = spaces.find { it.id == hubId } ?: return ""
    if (match.kind.trim().lowercase() != "personal") return ""
    val uid = user?.id?.trim().orEmpty()
    val owner = match.ownerUserId.trim()
    if (uid.isNotEmpty() && owner.isNotEmpty() && owner != uid) return ""
    return hubId
}

/**
 * Resolve preferred Cloud Space ID when connecting without explicit override:
 * verified `accountHubSpaceId` -> `activeSpaceId` -> personal space -> first space.
 */
fun CloudSessionRecord.resolvePreferredCloudSpaceId(explicitSpaceId: String = ""): String {
    val explicit = explicitSpaceId.trim()
    if (explicit.isNotEmpty()) return explicit
    return verifiedAccountHubSpaceId()
        .ifBlank { activeSpaceId.trim() }
        .ifBlank { spaces.firstOrNull { it.kind.trim().lowercase() == "personal" }?.id.orEmpty() }
        .ifBlank { spaces.firstOrNull()?.id.orEmpty() }
}

/**
 * Resolve target Space ID for entering Account Hub (e.g., tapping an online shared device):
 * verified `accountHubSpaceId` -> personal space -> `null` (fail-closed; never falls back to a team space).
 */
fun CloudSessionRecord.resolveAccountHubTargetSpaceId(): String? {
    verifiedAccountHubSpaceId().takeIf { it.isNotEmpty() }?.let { return it }
    val uid = user?.id?.trim().orEmpty()
    return spaces.firstOrNull { space ->
        space.kind.trim().lowercase() == "personal" &&
            (uid.isEmpty() || space.ownerUserId.trim().isEmpty() || space.ownerUserId.trim() == uid)
    }?.id?.trim()?.takeIf { it.isNotEmpty() }
}
