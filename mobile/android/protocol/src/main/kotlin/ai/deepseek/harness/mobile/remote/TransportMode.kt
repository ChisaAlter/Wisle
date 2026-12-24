package ai.deepseek.harness.mobile.remote

enum class TransportMode(
    val wireName: String,
    val priority: Int,
    val displayLabel: String,
) {
    CLOUD("cloud", 4, "Wisle 云端直连"),
    LAN("lan", 3, "局域网直连"),
    P2P("p2p", 2, "点对点直连"),
    TURN("turn", 1, "中继连接"),
    RELAY("relay", 0, "服务器中继");

    companion object {
        fun fromWireName(value: String?): TransportMode? =
            entries.firstOrNull { it.wireName.equals(value?.trim(), ignoreCase = true) }
    }
}
