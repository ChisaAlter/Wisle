package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NativeDesktopControllerTest {
    @get:org.junit.Rule
    val chineseCopy = ChineseCopyRule()

    @Test fun workspaceFilesUseRealLookupAndPagedReadArguments() = runTest {
        val requests = mutableListOf<Pair<String, JsonObject>>()
        val controller = NativeDesktopController(this, { "owner" }, { "session" }, { "/project" }, { method, payload ->
            requests += method to payload
            if (method == "workspaceFiles.list") obj("entries" to listOf(obj("name" to "file.kt", "type" to "file")))
            else obj("offset" to 201, "text" to "line", "lines" to 1, "eof" to true)
        }, { _, _ -> obj() })
        controller.open("files"); runCurrent()
        assertTrue(controller.state.loaded)
        assertEquals("session", requests.first().second["args"].objectValue().string("workspaceFileScopeId"))
        assertEquals(".", requests.first().second["args"].objectValue().string("path"))
        controller.readFile("file.kt", 201); runCurrent()
        val read = requests.last()
        assertEquals("workspaceFiles.read", read.first)
        assertEquals(201L, read.second["args"].objectValue()["range"].objectValue()["offset"].number())
        assertEquals(200L, read.second["args"].objectValue()["range"].objectValue()["limit"].number())
    }
    @Test fun oldComputerReplyCannotPerformFollowupOnNewComputer() = runTest {
        var owner = "first"
        val gate = CompletableDeferred<JsonElement>()
        val methods = mutableListOf<String>()
        val controller = NativeDesktopController(this, { owner }, { "session" }, { "/project" }, { method, _ ->
            methods += method
            if (method == "mcpServers.list") obj("servers" to emptyList<JsonObject>()) else gate.await()
        }, { _, _ -> obj() })
        controller.open("mcp"); runCurrent()
        controller.mcpAction("setEnabled", "server", true); runCurrent()
        owner = "second"
        gate.complete(JsonNull); runCurrent()
        assertEquals(listOf("mcpServers.list", "mcpServers.setEnabled"), methods)
        assertTrue(controller.state.notice.isBlank())
    }
    @Test fun missingPluginManagementUsesRealInventoryWithoutCallingMissingService() = runTest {
        val methods = mutableListOf<String>()
        val controller = NativeDesktopController(this, { "o" }, { "s" }, { "/p" }, { method, _ -> methods += method; obj("entries" to listOf(obj("entryId" to "one", "moduleName" to "test", "enabled" to true))) }, { _, _ -> obj() })
        controller.open("plugins"); runCurrent()
        assertEquals(listOf("pluginInventory.list"), methods)
        assertEquals("test", controller.state.data.objects("plugins").single().string("moduleName"))
        assertTrue(controller.state.error.isBlank())
    }
    @Test fun settingWriteCarriesRevisionAndConflictKeepsOriginalDetail() = runTest {
        var request = obj()
        val descriptor = obj("ns" to "models", "revision" to 7, "value" to obj("model" to "old"))
        val controller = NativeDesktopController(this, { "o" }, { "s" }, { "/p" }, { method, payload ->
            if (method == "settings.describe") obj("writable" to true, "namespaces" to listOf(descriptor))
            else { request = payload; error("settings/conflict") }
        }, { _, _ -> obj() })
        controller.open("settings"); runCurrent(); controller.showNamespace(descriptor)
        controller.saveSetting(descriptor, NativeSettingField(listOf("model"), "model", "", obj("type" to "string"), JsonPrimitive("old"), false), JsonPrimitive("new")); runCurrent()
        assertEquals(7L, request["args"].objectValue()["expectedRevision"].number())
        assertEquals(descriptor, controller.state.detail)
        assertTrue(controller.state.error.contains("conflict"))
    }
    @Test fun directoryChangeNeverReusesRowsFromThePreviousFolder() = runTest {
        val controller = NativeDesktopController(this, { "owner" }, { "session" }, { "/project" }, { _, payload ->
            val path = payload["args"].objectValue().string("path")
            if (path == "missing") throw MobileRpcException("workspace-file/not-found", "no entry at \"missing\"")
            if (path == "root.txt") throw MobileRpcException("workspace-file/not-directory", "\"root.txt\" is a file")
            obj("entries" to listOf(obj("name" to "root.txt", "type" to "file")), "truncated" to true)
        }, { _, _ -> obj() })
        controller.open("files"); runCurrent()
        assertEquals("root.txt", controller.state.data.objects("entries").single().string("name"))
        controller.listFiles("missing")
        assertTrue(controller.state.busy)
        assertTrue(controller.state.data.isEmpty())
        runCurrent()
        assertEquals("missing", controller.state.path)
        assertFalse(controller.state.loaded)
        assertEquals("找不到文件或文件夹，请刷新后重试。", controller.state.error)
        assertTrue(controller.state.data.isEmpty())
        controller.listFiles("root.txt"); runCurrent()
        assertEquals("无法将此路径作为文件夹打开，请刷新后重试。", controller.state.error)
        assertTrue(controller.state.data.isEmpty())
        controller.listFiles(""); runCurrent()
        assertTrue(controller.state.loaded)
        assertTrue(controller.state.error.isBlank())
        assertEquals("root.txt", controller.state.data.objects("entries").single().string("name"))
    }

    @Test fun invalidComparisonCannotShowFilesFromThePreviousDiff() = runTest {
        val controller = NativeDesktopController(this, { "owner" }, { "session" }, { "/project" }, { _, _ -> obj() }, { _, payload ->
            val options = payload["options"].objectValue()
            when {
                options.string("baseRef") == "missing" -> JsonNull
                options["staged"].flag() -> obj("files" to emptyList<JsonObject>())
                else -> obj("files" to listOf(obj("path" to "change.txt")))
            }
        })
        controller.open("diff"); runCurrent()
        controller.showDiff(controller.state.data.objects("files").single())
        assertEquals("change.txt", controller.state.detail.string("path"))
        controller.diff(" missing ")
        assertTrue(controller.state.busy)
        assertTrue(controller.state.detail.isEmpty())
        assertTrue(controller.state.data.isEmpty())
        runCurrent()
        assertEquals("missing", controller.state.baseRef)
        assertFalse(controller.state.loaded)
        assertTrue(controller.state.error.contains("无法读取更改"))
        assertTrue(controller.state.data.isEmpty())
        controller.diff(""); runCurrent()
        assertTrue(controller.state.loaded)
        assertTrue(controller.state.error.isBlank())
        assertEquals("change.txt", controller.state.data.objects("files").single().string("path"))
    }

    @Test fun nullDiffIsFailureAndEmptyFilesIsHonestEmptySuccess() = runTest {
        var response: JsonElement = JsonNull
        val controller = NativeDesktopController(this, { "o" }, { "s" }, { "/p" }, { _, _ -> obj() }, { _, _ -> response })
        controller.open("diff"); runCurrent()
        assertFalse(controller.state.loaded)
        assertTrue(controller.state.error.contains("无法读取更改"))
        response = obj("files" to emptyList<JsonObject>())
        controller.refresh(); runCurrent()
        assertTrue(controller.state.loaded)
        assertTrue(controller.state.error.isBlank())
    }
    @Test fun existingSignInAttemptCannotStartAgainOrReplaceCallback() = runTest {
        val methods = mutableListOf<String>()
        val controller = NativeDesktopController(this, { "o" }, { "s" }, { "/p" }, { method, _ ->
            methods += method; obj("status" to "signed-out", "attempt" to obj("id" to "active", "phase" to "waiting-browser", "authorizeUrl" to "https://platform.example/auth"))
        }, { _, _ -> obj() })
        controller.open("account"); runCurrent()
        controller.startSignIn { fail("Must not open a second authorization URL") }; runCurrent()
        assertEquals(listOf("account.getState"), methods)
    }
    @Test fun reconnectDuringInstallReleasesOperationAndRetainsUnknownResult() = runTest {
        var owner = "one"
        val gate = CompletableDeferred<JsonElement>()
        var installs = 0
        val controller = NativeDesktopController(this, { owner }, { "s" }, { "/p" }, { method, _ -> when (method) {
            "pluginInventory.list" -> obj("managementAvailable" to true)
            "pluginManager.listPlugins", "pluginManager.listBundles" -> JsonArray(emptyList())
            "pluginManager.installBundle" -> { installs++; gate.await() }
            else -> obj()
        } }, { _, _ -> obj() })
        controller.open("plugins"); runCurrent(); controller.installPlugin("test-bundle"); runCurrent()
        assertTrue(controller.installRequestId.isNotBlank())
        owner = "two"; gate.complete(obj("application" to "applied")); runCurrent()
        assertEquals("", controller.installRequestId)
        assertTrue(controller.installUncertain)
        assertTrue(controller.uncertainInstallRequestId.isNotBlank())
        controller.installPlugin("test-bundle"); runCurrent()
        assertEquals(1, installs)
        controller.recoverInstall(); runCurrent()
        assertFalse(controller.installUncertain)
        assertEquals("", controller.uncertainInstallRequestId)
        assertEquals(1, installs)
    }
    @ChineseCopy
    @Test fun absentInstallRecoveryDoesNotClaimSuccessOrReplayInstallation() = runTest {
        var owner = "one"
        val gate = CompletableDeferred<JsonElement>()
        var installs = 0
        val controller = NativeDesktopController(this, { owner }, { "s" }, { "/p" }, { method, _ -> when (method) {
            "pluginInventory.list" -> obj("managementAvailable" to true)
            "pluginManager.listPlugins", "pluginManager.listBundles" -> JsonArray(emptyList())
            "pluginManager.installBundle" -> { installs++; gate.await() }
            "pluginManager.waitForInstall" -> JsonNull
            else -> obj()
        } }, { _, _ -> obj() })
        controller.open("plugins"); runCurrent(); controller.installPlugin("bundle"); runCurrent()
        owner = "two"; gate.complete(JsonNull); runCurrent()
        controller.recoverInstall(); runCurrent()
        assertFalse(controller.installUncertain)
        assertTrue(controller.state.notice.contains("无法确认安装"))
        assertEquals(1, installs)
    }
    @Test fun delayedAccountStartCannotPollNewComputerOrOpenItsBrowser() = runTest {
        var owner = "first"
        val started = CompletableDeferred<Unit>()
        val response = CompletableDeferred<JsonElement>()
        val initiatingCalls = mutableListOf<String>()
        var browserOpened = false
        val initiating: suspend (String, JsonObject) -> JsonElement = { method, _ ->
            initiatingCalls += method
            if (method == "account.startSignIn") { started.complete(Unit); response.await() } else obj()
        }
        val controller = NativeDesktopController(this, { owner }, { "s" }, { "/p" }, { _, _ -> obj("status" to "signed-out", "attempt" to JsonNull) }, { _, _ -> obj() }, accountConnection = { initiating })
        controller.open("account"); runCurrent(); controller.startSignIn { browserOpened = true }
        started.await()
        owner = "second"; controller.reset()
        response.complete(obj("status" to "signed-out", "attempt" to obj("id" to "late", "phase" to "waiting-browser", "authorizeUrl" to "https://platform.example/auth")))
        runCurrent()
        assertFalse(browserOpened)
        assertEquals("", controller.pendingLoginAttempt())
        assertEquals(listOf("account.startSignIn", "account.cancelSignIn"), initiatingCalls)
    }
    @Test fun failedFileReadRetainsDirectoryAndNeverClaimsEmptySuccess() = runTest {
        val controller = NativeDesktopController(this, { "o" }, { "s" }, { "/p" }, { _, _ -> error("permission denied") }, { _, _ -> obj() })
        controller.open("files"); runCurrent()
        assertFalse(controller.state.loaded)
        assertEquals("permission denied", controller.state.error)
        assertFalse(controller.state.busy)
    }
    @Test fun notificationActionsRequireAcknowledgementFromTheCurrentAccount() = runTest {
        var accepted = false
        val controller = NativeDesktopController(this, { "owner" }, { "session" }, { "/project" }, { method, _ ->
            when (method) {
                "account.getState" -> obj("status" to "credential-stored")
                "account.getNotifications", "account.getNotificationContent" -> JsonNull
                "account.reportNotificationEvent" -> JsonPrimitive(accepted)
                else -> obj()
            }
        }, { _, _ -> obj() })
        controller.open("account"); runCurrent()
        val reason = "账号登录状态已变化，请刷新"
        assertEquals(reason, controller.state.data["notifications"].objectValue().string("error"))
        controller.loadNotificationContent("n"); runCurrent()
        assertEquals(reason, controller.state.error)
        controller.reportNotificationEvent("n", "dismissed"); runCurrent()
        assertEquals(reason, controller.state.error)
        assertTrue(controller.state.notice.isBlank())
        accepted = true
        controller.reportNotificationEvent("n", "dismissed"); runCurrent()
        assertEquals("已忽略通知", controller.state.notice)
    }

    @Test fun missingResourcesAndAccessErrorsStayVisibleOnSupportedHosts() = runTest {
        var issue = "用户不允许读取通知"
        val controller = NativeDesktopController(this, { "owner" }, { "session" }, { "/project" }, { method, _ ->
            when (method) {
                "account.getState" -> obj("status" to "credential-stored")
                "account.getNotifications", "account.reportNotificationEvent", "skillInventory.searchHub" -> error(issue)
                "skillInventory.list" -> error("ENOENT: file not found /skills/custom.md")
                else -> obj()
            }
        }, { _, _ -> obj() })
        controller.open("account"); runCurrent()
        val notices = controller.state.data["notifications"].objectValue()
        assertEquals("failed", notices.string("status"))
        assertEquals(issue, notices.string("error"))
        controller.reportNotificationEvent("n", "dismissed"); runCurrent()
        assertEquals(issue, controller.state.error)
        assertTrue(controller.state.notice.isBlank())
        issue = "unknown method: account.reportNotificationEvent"
        controller.reportNotificationEvent("n", "dismissed"); runCurrent()
        assertTrue(controller.state.error.contains("不支持处理通知"))
        assertTrue(controller.state.notice.isBlank())
        issue = "HTTP 404: account.getNotifications not found"
        controller.refresh(); runCurrent()
        assertTrue(controller.notifications.isEmpty())
        assertNotEquals("failed", controller.state.data["notifications"].objectValue().string("status"))
        controller.open("skills"); runCurrent()
        assertTrue(controller.state.error.contains("桌面端找不到所需文件"))
        assertFalse(controller.state.error.contains("/skills/custom.md"))
        assertFalse(controller.state.error.contains("official-plugins.md"))
        issue = "unknown workspace"
        controller.searchSkillHub("demo"); runCurrent()
        assertEquals(issue, controller.skillHubError)
        issue = "unknown method: skillInventory.searchHub"
        controller.searchSkillHub("demo"); runCurrent()
        assertTrue(controller.skillHubError.contains("不支持"))
    }

    @Test fun skillHubSearchAndInstallUpdatesHubStateWithoutOpeningLocalDetail() = runTest {
        val calls = mutableListOf<Pair<String, JsonObject>>()
        val hubEntry = obj(
            "repo" to "deepseek/skills",
            "path" to "skills/android-debug",
            "skillName" to "android-debug",
            "description" to "Debug Android apps",
            "author" to "deepseek",
            "installs" to 42,
            "installationStatus" to "available",
        )
        val controller = NativeDesktopController(
            this,
            { "o" },
            { "s" },
            { "/p" },
            { method, payload ->
                calls += method to payload
                when (method) {
                    "skillInventory.list" -> obj("skills" to emptyList<JsonObject>())
                    "skillInventory.searchHub" -> JsonArray(listOf(hubEntry))
                    "skillInventory.installHub" -> obj("status" to "installed")
                    else -> obj()
                }
            },
            { _, _ -> obj() },
        )
        controller.open("skills"); runCurrent()
        controller.searchSkillHub("android"); runCurrent()
        assertEquals("android", controller.skillHubSearchedQuery)
        assertEquals(1, controller.skillHubResults.size)
        assertEquals("", controller.state.detail.string("name"))

        controller.installSkillHub(hubEntry, "user-dsh"); runCurrent()
        assertEquals("installed", controller.skillHubResults.single().string("installationStatus"))
        assertTrue(controller.state.notice.contains("android-debug"))
        assertTrue(calls.any { it.first == "skillInventory.installHub" })
    }
    @ChineseCopy
    @Test fun mcpAuthorizeAndSettingSaveTriggerOnConfigChanged() = runTest {
        var configChanges = 0
        val methods = mutableListOf<String>()
        val controller = NativeDesktopController(
            this,
            { "o" },
            { "s" },
            { "/p" },
            { method, _ ->
                methods += method
                when (method) {
                    "mcpServers.list" -> obj("servers" to emptyList<JsonObject>())
                    "settings.describe" -> obj("namespaces" to emptyList<JsonObject>())
                    "settings.mutate" -> obj("ns" to "llm-pi-ai", "revision" to 2L, "value" to obj())
                    "credentials.describe" -> obj("MAGPIE_API_KEY" to obj("configured" to true))
                    else -> obj()
                }
            },
            { _, _ -> obj() },
            onConfigChanged = { configChanges++ },
        )
        controller.open("mcp"); runCurrent()
        controller.authorizeMcp("srv-oauth"); runCurrent()
        assertTrue(methods.contains("mcpServers.authorize"))
        assertEquals("已在桌面端打开授权页面，请完成授权。", controller.state.notice)

        controller.open("settings"); runCurrent()
        controller.saveSetting(obj("ns" to "llm-pi-ai", "revision" to 1L), NativeSettingField(listOf("providers"), "providers", "", obj(), JsonNull, false), obj())
        runCurrent()
        controller.credential("MAGPIE_API_KEY", "secret-val"); runCurrent()
        assertEquals(2, configChanges)
    }
    @Test fun splitDiffUsesTheIndexOnBothSidesAndReturnsToTheRemainingChange() = runTest {
        val calls = mutableListOf<String>()
        val hunk = obj("header" to "@@ -1 +1 @@", "lines" to listOf(obj("kind" to "add", "text" to "work")))
        var staged = false
        var afterWriteError = false
        val controller = NativeDesktopController(this, { "o" }, { "s" }, { "/p" }, { _, _ -> obj() }, { method, request ->
            if (method == "git-diff") {
                if (afterWriteError) error("lost read")
                val options = request["options"].objectValue()
                val cached = options["staged"].flag()
                calls += options.toString()
                val files = if (staged && !cached) emptyList() else listOf(obj("path" to "a.kt", "hunks" to listOf(hunk)))
                obj("files" to files)
            } else {
                calls += method
                staged = method == "git-stage-patch"
                afterWriteError = !staged
                obj("ok" to true)
            }
        })
        controller.open("diff"); runCurrent()
        assertEquals(listOf("""{"staged":false}""", """{"staged":true}"""), calls)
        val files = controller.state.data.objects("files")
        assertEquals(listOf(false, true), files.map { it["staged"].flag() })
        controller.showDiff(files.last())
        controller.refresh(); runCurrent()
        assertTrue(controller.state.detail["staged"].flag())
        controller.showDiff(files.first())
        controller.stageHunk("a.kt", hunk); runCurrent()
        assertTrue(controller.state.detail["staged"].flag())
        assertTrue(controller.state.notice.contains("已暂存"))
        controller.stageHunk("a.kt", hunk, unstage = true); runCurrent()
        assertTrue(controller.state.error.contains("已取消暂存"))
        assertTrue(controller.state.detail.isEmpty())
        assertEquals(1, calls.count { it == "git-unstage-patch" })
        afterWriteError = false
        controller.open("diff", "a.kt"); runCurrent()
        assertEquals("""{"path":"a.kt"}""", calls.last())
        assertFalse(controller.state.detail.containsKey("staged"))
        controller.diff("main"); runCurrent()
        assertEquals("""{"baseRef":"main"}""", calls.last())
    }

    @Test fun stageHunkSurfacesPatchErrorAndHandlesAddedDeletedHeaders() = runTest {
        val addedPatch = buildUnifiedHunkPatch(
            "src/new.kt",
            obj("header" to "@@ -0,0 +1,1 @@", "lines" to listOf(obj("kind" to "add", "text" to "val x = 1"))),
            status = "added",
        )
        assertTrue(addedPatch.startsWith("--- /dev/null\n+++ b/src/new.kt\n"))
        val deletedPatch = buildUnifiedHunkPatch(
            "src/old.kt",
            obj("header" to "@@ -1,1 +0,0 @@", "lines" to listOf(obj("kind" to "del", "text" to "val x = 1"))),
            status = "deleted",
        )
        assertTrue(deletedPatch.startsWith("--- a/src/old.kt\n+++ /dev/null\n"))

        val controller = NativeDesktopController(
            this,
            { "o" },
            { "s" },
            { "/p" },
            { _, _ -> obj() },
            { method, _ ->
                if (method == "git-stage-patch") obj("ok" to false, "message" to "patch does not apply")
                else obj("files" to emptyList<JsonObject>())
            },
        )
        controller.open("diff"); runCurrent()
        controller.stageHunk("src/a.kt", obj("header" to "@@ -1,1 +1,1 @@", "lines" to emptyList<JsonObject>())); runCurrent()
        assertEquals("patch does not apply", controller.state.error)
        assertTrue(controller.state.notice.isBlank())
    }
}
