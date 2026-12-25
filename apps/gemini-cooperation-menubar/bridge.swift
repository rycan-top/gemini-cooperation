import ApplicationServices
import Carbon
import Cocoa
import CryptoKit
import ServiceManagement
import UserNotifications
import WebKit
#if SPARKLE_ENABLED
import Sparkle
#endif

// WKScriptMessageHandler bridge from web UI.
// Split from main.swift (pure move; private -> internal for cross-file access).

extension AppDelegate {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "openAccessibilitySettings" {
            DispatchQueue.main.async { [weak self] in
                self?.openAccessibilitySettings()
            }
            return
        }

        if message.name == "openNotificationSettings" {
            DispatchQueue.main.async { [weak self] in
                self?.openNotificationSettings()
            }
            return
        }

        if message.name == "getPermissionsStatus" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            pushPermissionsStatusToWeb(reqId: reqId)
            return
        }

        if message.name == "requestNotificationPermission" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            UserDefaults.standard.set(true, forKey: "onboardingPromptedOnce")
            let center = UNUserNotificationCenter.current()
            center.getNotificationSettings { [weak self] settings in
                guard let self else { return }
                if settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional {
                    self.pushPermissionsStatusToWeb(reqId: reqId)
                } else if settings.authorizationStatus == .denied {
                    DispatchQueue.main.async {
                        self.openNotificationSettings()
                    }
                    self.pushPermissionsStatusToWeb(reqId: reqId)
                } else {
                    center.requestAuthorization(options: [.alert, .sound]) { [weak self] granted, _ in
                        guard let self else { return }
                        if !granted {
                            // On ad-hoc / unsigned builds macOS may suppress the system alert; open Notification Settings directly
                            DispatchQueue.main.async {
                                self.openNotificationSettings()
                            }
                        }
                        self.pushPermissionsStatusToWeb(reqId: reqId)
                    }
                }
            }
            return
        }

        if message.name == "applyHotUpdate" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let bundleUrl = body["bundle_url"] as? String ?? ""
            let sha256 = body["sha256"] as? String ?? ""
            let version = body["version"] as? String ?? ""
            let build = body["build"] as? String ?? ""
            let signature = body["signature"] as? String ?? ""
            let silent = body["silent"] as? Bool ?? false
            performHotUpdate(reqId: reqId, bundleUrlString: bundleUrl, expectedSha256: sha256, version: version, build: build, signatureB64: signature, silent: silent)
            return
        }

        if message.name == "checkForUpdates" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            if let auto = body["setAutoCheck"] as? Bool {
                autoCheckUpdatesEnabled = auto
                UserDefaults.standard.set(auto, forKey: "autoCheckUpdatesEnabled")
                #if SPARKLE_ENABLED
                // Keep Sparkle automatic checks/downloads permanently off so full .app updates
                // are strictly manual-click only (hot updates are handled by the in-app updater).
                UserDefaults.standard.set(false, forKey: "SUEnableAutomaticChecks")
                UserDefaults.standard.set(false, forKey: "SUAutomaticallyUpdate")
                sparkleUpdaterController?.updater.automaticallyChecksForUpdates = false
                sparkleUpdaterController?.updater.automaticallyDownloadsUpdates = false
                #endif
                return
            }
            // Always route interactive update checks through the unified in-app flow
            // (performShellAppUpdate strips com.apple.quarantine and only installs on click)
            // instead of launching Sparkle's standalone SUUpdateAlert2 window.
            performFallbackUpdateCheck(interactive: true, reqId: reqId)
            return
        }

        if message.name == "installAppUpdate" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let downloadUrl = (body["download_url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let version = (body["version"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let sizeBytes: Int64 = {
                if let v = body["size_bytes"] as? Int64 { return v }
                if let v = body["size_bytes"] as? Int { return Int64(v) }
                if let v = body["size_bytes"] as? Double { return Int64(v) }
                return 0
            }()
            performShellAppUpdate(reqId: reqId, downloadUrlString: downloadUrl, version: version, expectedSizeBytes: sizeBytes)
            return
        }

        if message.name == "showNativeUpdateAlert" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let title = (body["title"] as? String ?? "检查更新").trimmingCharacters(in: .whitespacesAndNewlines)
            let msg = (body["message"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let primaryBtn = (body["primaryButton"] as? String ?? "好").trimmingCharacters(in: .whitespacesAndNewlines)
            let secondaryBtn = (body["secondaryButton"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let actionUrl = (body["actionUrl"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let style = (body["style"] as? String ?? "informational").trimmingCharacters(in: .whitespacesAndNewlines)
            showNativeUpdateAlert(
                reqId: reqId,
                title: title.isEmpty ? "检查更新" : title,
                message: msg,
                primaryButton: primaryBtn.isEmpty ? "好" : primaryBtn,
                secondaryButton: secondaryBtn,
                actionUrl: actionUrl,
                style: style
            )
            return
        }

        if message.name == "openExternalUrl" {
            let body = message.body as? [String: Any] ?? [:]
            let raw = (body["url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: raw), (url.scheme == "https" || url.scheme == "http") {
                NSWorkspace.shared.open(url)
            }
            return
        }

        if message.name == "getNativeAppPrefs" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.sendNativeBridgeResult(
                    callbackName: "__onNativeAppPrefsResult",
                    reqId: reqId,
                    payload: self.collectNativeAppPrefsPayload()
                )
            }
            return
        }

        if message.name == "setNativeAppPref" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let key = (body["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let boolVal = body["value"] as? Bool ?? false
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                var errMsg = ""
                switch key {
                case "isPinnedOnTop":
                    self.isPinnedOnTop = boolVal
                    UserDefaults.standard.set(boolVal, forKey: "isPinnedOnTop")
                    self.applyWindowPinBehavior()
                case "showDockIcon":
                    self.showDockIcon = boolVal
                    UserDefaults.standard.set(boolVal, forKey: "showDockIcon")
                    NSApp.setActivationPolicy(boolVal ? .regular : .accessory)
                    self.dockMenuItem?.state = boolVal ? .on : .off
                    self.showPanel()
                case "launchAtLogin":
                    if #available(macOS 13.0, *) {
                        do {
                            if boolVal {
                                try SMAppService.mainApp.register()
                            } else {
                                try SMAppService.mainApp.unregister()
                            }
                            self.launchAtLoginMenuItem?.state = self.isLaunchAtLoginEnabled() ? .on : .off
                        } catch {
                            errMsg = "请先将 Gemini Cooperation.app 放入 /Applications 目录后再开启开机自启（\(error.localizedDescription)）"
                        }
                    } else {
                        errMsg = "当前 macOS 版本不支持系统开机自启注册"
                    }
                default:
                    errMsg = "未知配置项：\(key)"
                }
                var payload = self.collectNativeAppPrefsPayload()
                if !errMsg.isEmpty {
                    payload["ok"] = false
                    payload["error"] = errMsg
                }
                self.sendNativeBridgeResult(
                    callbackName: "__onNativeAppPrefsResult",
                    reqId: reqId,
                    payload: payload
                )
            }
            return
        }

        if message.name == "nativeAppAction" {
            let body = message.body as? [String: Any] ?? [:]
            let action = (body["action"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                switch action {
                case "openServerLog":
                    self.openServerLogFile()
                case "openInBrowser":
                    self.openInBrowser()
                case "restartServer":
                    self.restartEmbeddedServerAction()
                case "relaunchApp":
                    self.relaunchAppAction()
                case "openDataDir":
                    self.openDataDirectory()
                case "openAccessibility":
                    self.openAccessibilitySettings()
                case "reloadWebView":
                    self.reloadWebView()
                default:
                    break
                }
            }
            return
        }

        if message.name == "checkGeminiBusy" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let includeSidebar = body["includeSidebar"] as? Bool ?? false
            let fullScroll = body["fullScroll"] as? Bool ?? false
            let cooperationKey = (self.panel?.isKeyWindow == true) || NSApp.isActive
            sidebarCacheLock.lock()
            let inFlight = pasteInFlight
            sidebarCacheLock.unlock()
            if inFlight && !fullScroll {
                // Never hammer Gemini.app's single-threaded AX IPC server while a send/switch is in flight!
                sendNativeBridgeResult(callbackName: "__onNativeBusyResult", reqId: reqId, payload: [
                    "ok": true,
                    "busy": true,
                    "trusted": true,
                    "running": true,
                    "has_active_window": true,
                    "gemini_frontmost": false,
                    "session_key": "",
                    "session_title": "",
                    "sessions": [],
                    "sidebar_conversations": [],
                    "sidebar_titles": [],
                    "reason": "paste_in_flight",
                ])
                return
            }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else { return }
                var result = self.detectGeminiGenerating(includeSidebar: includeSidebar, fullScroll: fullScroll, cooperationIsKey: cooperationKey)
                result["cooperation_key"] = cooperationKey
                result["user_idle_seconds"] = self.currentUserInputIdleSeconds()
                self.sendNativeBridgeResult(callbackName: "__onNativeBusyResult", reqId: reqId, payload: result)
                if includeSidebar {
                    self.maybePassiveReadGeminiQuota()
                }
            }
            return
        }

        if message.name == "switchGeminiConversation" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let targetKey = (body["targetSessionKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let targetTitle = (body["targetSessionTitle"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let targetConvId = (body["targetConvId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let createNewChat = body["createNewChat"] as? Bool ?? false
            let silentBackground = body["silentBackground"] as? Bool ?? false
            let verifyAfterSwitch = body["verifyAfterSwitch"] as? Bool ?? false
            sidebarCacheLock.lock(); activeUserActionCount += 1; sidebarCacheLock.unlock()
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.switchToGeminiConversation(
                    targetKey: targetKey,
                    targetTitle: targetTitle,
                    targetConvId: targetConvId,
                    createNewChat: createNewChat,
                    verifyAfterSwitch: verifyAfterSwitch,
                    silentBackground: silentBackground
                ) { outcome in
                    self.sidebarCacheLock.lock(); self.activeUserActionCount = max(0, self.activeUserActionCount - 1); self.sidebarCacheLock.unlock()
                    self.sendNativeBridgeResult(callbackName: "__onNativeSwitchResult", reqId: reqId, payload: outcome)
                }
            }
            return
        }

        if message.name == "deleteGeminiConversation" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let targetKey = (body["targetSessionKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let targetTitle = (body["targetSessionTitle"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let targetConvId = (body["targetConvId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            sidebarCacheLock.lock(); activeUserActionCount += 1; sidebarCacheLock.unlock()
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.deleteRemoteGeminiConversation(
                    targetConvId: targetConvId,
                    targetTitle: targetTitle,
                    targetKey: targetKey
                ) { outcome in
                    self.sidebarCacheLock.lock(); self.activeUserActionCount = max(0, self.activeUserActionCount - 1); self.sidebarCacheLock.unlock()
                    self.sendNativeBridgeResult(callbackName: "__onNativeDeleteConvResult", reqId: reqId, payload: outcome)
                }
            }
            return
        }

        if message.name == "notifyLowQuota" {
            let body = message.body as? [String: Any] ?? [:]
            let title = (body["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let msgBody = (body["body"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            postLowQuotaNotification(title: title, body: msgBody)
            return
        }

        if message.name == "setReplyNotifyConfig" {
            let body = message.body as? [String: Any] ?? [:]
            if let enabled = body["enabled"] as? Bool {
                replyNotifyEnabled = enabled
                UserDefaults.standard.set(enabled, forKey: "replyNotifyEnabled")
                notifyMenuItem?.state = enabled ? .on : .off
            }
            if let skipFront = body["skipFrontmost"] as? Bool {
                replyNotifySkipFrontmost = skipFront
                UserDefaults.standard.set(skipFront, forKey: "replyNotifySkipFrontmost")
            }
            if let lsEnabled = body["longSessionRemindEnabled"] as? Bool {
                UserDefaults.standard.set(lsEnabled, forKey: "longSessionRemindEnabled")
                monitorQueue.async { [weak self] in self?.longSessionRemindEnabled = lsEnabled }
            }
            if let lsTurns = body["longSessionTurnThreshold"] as? Int, lsTurns >= 5, lsTurns <= 200 {
                UserDefaults.standard.set(lsTurns, forKey: "longSessionTurnThreshold")
                monitorQueue.async { [weak self] in self?.longSessionTurnThreshold = lsTurns }
            }
            return
        }

        if message.name == "syncLongSessionSuppression" {
            let body = message.body as? [String: Any] ?? [:]
            let action = (body["action"] as? String ?? "").lowercased()
            let key = (body["session_key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let extraTurns = body["extra_turns"] as? Int ?? 5
            monitorQueue.async { [weak self] in
                guard let self else { return }
                let targetKey = key.isEmpty ? (self.activeSessionBucketKey.isEmpty ? "default" : self.activeSessionBucketKey) : key
                if action == "mute" {
                    self.mutedLongSessionBuckets.insert(targetKey)
                } else if action == "snooze" {
                    self.snoozedLongSessionExtraTurns[targetKey] = max(extraTurns, (self.snoozedLongSessionExtraTurns[targetKey] ?? 0))
                }
            }
            return
        }

        if message.name == "resetLongSessionCounter" {
            let body = message.body as? [String: Any] ?? [:]
            let key = (body["session_key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            monitorQueue.async { [weak self] in
                guard let self else { return }
                if !key.isEmpty {
                    self.sessionTurnCounts[key] = 0
                    self.mutedLongSessionBuckets.remove(key)
                    self.snoozedLongSessionExtraTurns.removeValue(forKey: key)
                }
                if !self.activeSessionBucketKey.isEmpty {
                    self.sessionTurnCounts[self.activeSessionBucketKey] = 0
                    self.mutedLongSessionBuckets.remove(self.activeSessionBucketKey)
                    self.snoozedLongSessionExtraTurns.removeValue(forKey: self.activeSessionBucketKey)
                }
                self.pendingGenericTurns = 0
                self.lastNotifiedLongSessionBucket = ""
                self.lastNotifiedLongSessionTurns = 0
            }
            return
        }

        if message.name == "testReplyNotify" {
            postReplyCompleteNotification(sessionTitle: tr("测试通知", "Test Notification"))
            return
        }

        if message.name == "fetchGeminiMentions" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let query = (body["query"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                let items = self.readGeminiLiveAtMentions(query: query)
                self.sendNativeBridgeResult(
                    callbackName: "__onNativeGeminiMentionsResult",
                    reqId: reqId,
                    payload: [
                        "ok": true,
                        "query": query,
                        "items": items,
                    ]
                )
            }
            return
        }

        if message.name == "openGeminiAccountSwitcher" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            sidebarCacheLock.lock(); activeUserActionCount += 1; sidebarCacheLock.unlock()
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.openGeminiOfficialAccountSwitcher { outcome in
                    self.sidebarCacheLock.lock(); self.activeUserActionCount = max(0, self.activeUserActionCount - 1); self.sidebarCacheLock.unlock()
                    self.sendNativeBridgeResult(callbackName: "__onNativeAccountSwitchResult", reqId: reqId, payload: outcome)
                }
            }
            return
        }

        if message.name == "registerCooperationToken" {
            let body = message.body as? [String: Any] ?? [:]
            let tok = (body["token"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !tok.isEmpty {
                cooperationToken = tok
            }
            return
        }

        if message.name == "setWindowTheme" {
            let body = message.body as? [String: Any] ?? [:]
            let theme = (body["theme"] as? String ?? "light") == "dark" ? "dark" : "light"
            let style = (body["style"] as? String ?? "song") == "ink" ? "ink" : "song"
            UserDefaults.standard.set(theme, forKey: "cooperationWindowTheme")
            UserDefaults.standard.set(style, forKey: "cooperationWindowStyle")
            DispatchQueue.main.async { [weak self] in
                self?.applyWindowTheme(theme, style: style)
            }
            return
        }

        if message.name == "setUiLanguage" {
            let body = message.body as? [String: Any] ?? [:]
            let lang = (body["lang"] as? String ?? "zh").lowercased().hasPrefix("en") ? "en" : "zh"
            DispatchQueue.main.async { [weak self] in
                self?.applyUiLanguage(lang)
            }
            return
        }

        if message.name == "syncGeminiAppQuota" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let silentOnly = body["silentOnly"] as? Bool ?? true
            sidebarCacheLock.lock(); activeUserActionCount += 1; sidebarCacheLock.unlock()
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.syncGeminiAppOfficialQuota(silentOnly: silentOnly) { outcome in
                    self.sidebarCacheLock.lock(); self.activeUserActionCount = max(0, self.activeUserActionCount - 1); self.sidebarCacheLock.unlock()
                    self.sendNativeBridgeResult(callbackName: "__onNativeGeminiQuotaResult", reqId: reqId, payload: outcome)
                }
            }
            return
        }

        if message.name == "syncMuseAppQuota" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let silentOnly = body["silentOnly"] as? Bool ?? false
            let accountId = body["accountId"] as? String ?? ""
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.syncMuseAppQuota(silentOnly: silentOnly, accountId: accountId) { outcome in
                    self.sendNativeBridgeResult(callbackName: "__onNativeMuseQuotaResult", reqId: reqId, payload: outcome)
                }
            }
            return
        }

        if message.name == "pickFolder" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let promptText = (body["prompt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let initialPath = (body["initialPath"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let openPanel = NSOpenPanel()
                openPanel.title = (promptText?.isEmpty == false) ? promptText! : "选择项目工作区文件夹"
                openPanel.prompt = "选择"
                openPanel.canChooseFiles = false
                openPanel.canChooseDirectories = true
                openPanel.allowsMultipleSelection = false
                openPanel.canCreateDirectories = true

                if !initialPath.isEmpty {
                    let expanded = (initialPath as NSString).expandingTildeInPath
                    var isDir: ObjCBool = false
                    if FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir), isDir.boolValue {
                        openPanel.directoryURL = URL(fileURLWithPath: expanded)
                    } else {
                        let parent = (expanded as NSString).deletingLastPathComponent
                        if FileManager.default.fileExists(atPath: parent, isDirectory: &isDir), isDir.boolValue {
                            openPanel.directoryURL = URL(fileURLWithPath: parent)
                        }
                    }
                }

                NSApp.activate(ignoringOtherApps: true)
                let handleResponse: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
                    let picked = (resp == .OK) ? (openPanel.url?.path ?? "") : ""
                    self?.sendNativeBridgeResult(
                        callbackName: "__onNativePickFolderResult",
                        reqId: reqId,
                        payload: [
                            "ok": true,
                            "cancelled": resp != .OK || picked.isEmpty,
                            "path": picked,
                        ]
                    )
                }

                if let win = self.panel, win.isVisible {
                    openPanel.beginSheetModal(for: win, completionHandler: handleResponse)
                } else {
                    openPanel.begin(completionHandler: handleResponse)
                }
            }
            return
        }

        guard message.name == "pasteToGemini",
              let body = message.body as? [String: Any] else {
            return
        }
        let reqId = body["reqId"] as? String ?? ""
        let autoSend = body["autoSend"] as? Bool ?? true
        let imageBase64 = body["imageBase64"] as? String
        let imagesBase64Arr = body["imagesBase64"] as? [String] ?? []
        let text = body["text"] as? String ?? ""
        let targetSessionKey = (body["targetSessionKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let targetSessionTitle = (body["targetSessionTitle"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let targetConvId = (body["targetConvId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let leadingMention = (body["leadingMention"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let createNewChat = body["createNewChat"] as? Bool ?? false
        let checkBusyAfterSwitch = body["checkBusyAfterSwitch"] as? Bool ?? true
        let requestedSilent = body["silentBackground"] as? Bool ?? false
        let allowMediaAutoActivate = body["allowMediaAutoActivate"] as? Bool ?? false
        let clientIdleSeconds = (body["clientIdleSeconds"] as? Double) ?? 999.0
        let clientComposing = (body["clientComposing"] as? Bool) ?? false
        let previousFrontmostApp = NSWorkspace.shared.frontmostApplication
        let cooperationWasKey = (self.panel?.isKeyWindow == true) || NSApp.isActive
        let geminiReallyFrontmost = (previousFrontmostApp?.bundleIdentifier == "com.google.GeminiMacOS") && !cooperationWasKey

        var decodedImages: [NSImage] = []
        var decodedImagePayloads: [(image: NSImage, pngData: Data)] = []
        if !imagesBase64Arr.isEmpty {
            for b64 in imagesBase64Arr.prefix(10) {
                if !b64.isEmpty, let data = Data(base64Encoded: b64), let img = NSImage(data: data) {
                    decodedImages.append(img)
                    decodedImagePayloads.append((image: img, pngData: data))
                }
            }
        } else if let b64 = imageBase64, !b64.isEmpty,
                  let imgData = Data(base64Encoded: b64),
                  let nsImg = NSImage(data: imgData) {
            decodedImages.append(nsImg)
            decodedImagePayloads.append((image: nsImg, pngData: imgData))
        }
        let hasImages = !decodedImages.isEmpty
        let hasText = !text.isEmpty

        // Silent background queue send:
        // - For plain text (including silent AX New Chat), ALWAYS stay silent when requested — never call
        //   activateGeminiApp(), even when Cooperation's .accessory FloatingPanel sits over Gemini.app.
        // - For images/@mention: when allowMediaAutoActivate is enabled, briefly activate Gemini to deliver
        //   the image/@mention and immediately restore the user's previous app/panel on completion, UNLESS
        //   the user is actively typing/mousing anywhere (including inside Cooperation's own panel, idle < 2.5s),
        //   in which case we wait cleanly without stealing focus mid-keystroke.
        let mediaNeedsIdleGate = requestedSilent && (hasImages || !leadingMention.isEmpty) && allowMediaAutoActivate && (!geminiReallyFrontmost || clientIdleSeconds < 2.5 || clientComposing)
        let userIdleSeconds = mediaNeedsIdleGate ? min(currentUserInputIdleSeconds(), clientIdleSeconds) : 999.0
        let blockedByUserTyping = mediaNeedsIdleGate && (clientComposing || userIdleSeconds < 2.5)

        let silentBackground = requestedSilent && (
            (!hasImages && leadingMention.isEmpty) ||
            blockedByUserTyping ||
            (!geminiReallyFrontmost && !allowMediaAutoActivate)
        )

        if !hasImages && !hasText {
            sendNativePasteResult(reqId: reqId, payload: [
                "ok": false,
                "copied": false,
                "pasted": false,
                "error": "empty payload",
            ])
            return
        }

        // Snapshot user's current clipboard so we can restore it seamlessly after pasting
        let pb = NSPasteboard.general
        let savedClipboard = snapshotPasteboard(pb)

        // Check Accessibility permission for Gemini Cooperation.app itself
        let trusted = AXIsProcessTrusted()
        logPaste("reqId=\(reqId) trusted=\(trusted) autoSend=\(autoSend) imgCount=\(decodedImages.count) textLen=\(text.count) targetKey=\(targetSessionKey) convId=\(targetConvId) newChat=\(createNewChat)")
        if !trusted {
            pb.clearContents()
            if let firstImg = decodedImages.first { pb.writeObjects([firstImg]) }
            if hasText { pb.setString(text, forType: .string) }
            let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            AXIsProcessTrustedWithOptions(opts)
            sendNativePasteResult(reqId: reqId, payload: [
                "ok": true,
                "copied": true,
                "pasted": false,
                "auto_sent": false,
                "needs_accessibility": true,
                "hint": "已复制到剪贴板。请在「系统设置 → 隐私与安全性 → 辅助功能」中重新勾选 Gemini Cooperation 后重试。",
            ])
            return
        }

        let hasExplicitTarget = !createNewChat && (
            (!targetSessionKey.isEmpty && targetSessionKey != "sess_default") ||
            !targetConvId.isEmpty ||
            (!targetSessionTitle.isEmpty && !isGenericSessionTitle(targetSessionTitle))
        )

        if silentBackground && (hasImages || !leadingMention.isEmpty) {
            // Images/@mention chips need clipboard+global keys or activation;
            // if user is actively typing/mousing in another app, wait until 2.5s idle.
            logPaste("reqId=\(reqId) background_deferred hasImages=\(hasImages) leadingMention=\(!leadingMention.isEmpty) geminiFrontmost=\(geminiReallyFrontmost) waitingIdle=\(blockedByUserTyping) idleSec=\(String(format: "%.2f", userIdleSeconds))")
            sendNativePasteResult(reqId: reqId, payload: [
                "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                "background_deferred": true,
                "waiting_user_idle": blockedByUserTyping,
                "user_idle_seconds": userIdleSeconds,
                "hint": blockedByUserTyping
                    ? "检测到键鼠操作，停手 2.5 秒后自动闪切发图并切回；点「立即发」可现在发"
                    : "后台无感发送暂不支持图片/@提及，等 Gemini 在前台时自动发送或点「立即发」",
            ])
            return
        }

        let pasteStartTs = CFAbsoluteTimeGetCurrent()
        sidebarCacheLock.lock()
        if pasteInFlight {
            sidebarCacheLock.unlock()
            logPaste("reqId=\(reqId) skipped pasteInFlight=true")
            sendNativePasteResult(reqId: reqId, payload: [
                "ok": true,
                "copied": false,
                "pasted": false,
                "auto_sent": false,
                "target_busy": true,
                "hint": "上一条消息正在发送中，已自动排队稍后重试",
            ])
            return
        }
        pasteInFlight = true
        activeUserActionCount += 1
        sidebarCacheLock.unlock()

        var pasteFinished = false
        var didActivateGemini = false
        let finishPaste: ([String: Any]) -> Void = { [weak self] payload in
            guard let self else { return }
            self.sidebarCacheLock.lock()
            let shouldRelease = !pasteFinished
            pasteFinished = true
            if shouldRelease {
                self.pasteInFlight = false
                self.activeUserActionCount = max(0, self.activeUserActionCount - 1)
            }
            self.sidebarCacheLock.unlock()
            self.sendNativePasteResult(reqId: reqId, payload: payload)
            if shouldRelease && didActivateGemini {
                if cooperationWasKey {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                        guard let self, let p = self.panel, p.isVisible else { return }
                        NSApp.activate(ignoringOtherApps: true)
                        p.makeKeyAndOrderFront(nil)
                    }
                } else if let prevApp = previousFrontmostApp,
                          prevApp.bundleIdentifier != "com.google.GeminiMacOS",
                          prevApp.bundleIdentifier != Bundle.main.bundleIdentifier,
                          !prevApp.isTerminated {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        prevApp.activate(options: [])
                    }
                }
            }
        }

        let proceedWithPaste: (_ actualKey: String, _ actualTitle: String, _ alreadyCheckedBusy: Bool) -> Void = { [weak self] actualKey, actualTitle, alreadyCheckedBusy in
            guard let self else { return }
            let geminiBundleId = "com.google.GeminiMacOS"

            // Anti-merge Guard 1: enforce 2.2s post-send grace window before Gemini mounts its Stop button
            if checkBusyAfterSwitch && self.isWithinPostSendAntiMergeGrace(actualKey) {
                self.logPaste("reqId=\(reqId) antiMergeGrace active for key=\(actualKey) title=\(actualTitle)")
                finishPaste([
                    "ok": true,
                    "copied": false,
                    "pasted": false,
                    "auto_sent": false,
                    "target_busy": true,
                    "session_key": actualKey,
                    "session_title": actualTitle,
                    "hint": "上一条消息刚发出，正在等待回复启动，已自动排入队列防止两条消息合并",
                ])
                return
            }

            let runClipboardFallback: (_ alreadyTypedInComposer: Bool) -> Void = { [weak self] alreadyTypedInComposer in
                guard let self else { return }
                if silentBackground {
                    // Never activate / post Cmd+V+Return into another app.
                    // Roll back any text we typed via AX and defer.
                    if alreadyTypedInComposer { self.clearUnsentPastedComposerText(text) }
                    self.logPaste("reqId=\(reqId) silentBackground deferred instead of clipboard fallback")
                    finishPaste([
                        "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                        "background_deferred": true,
                        "session_key": actualKey, "session_title": actualTitle,
                        "hint": "后台无感发送未能完成，已延期等待 Gemini 在前台，不抢焦点",
                    ])
                    return
                }
                didActivateGemini = true
                self.activateGeminiApp()
                self.waitForFrontmost(bundleId: geminiBundleId, attemptsLeft: 45) { [weak self] becameFront in
                    guard let self else { return }
                    let frontId = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "nil"
                    if !becameFront {
                        self.logPaste("afterWait becameFront=false frontmost=\(frontId)")
                        pb.clearContents()
                        if let firstImg = decodedImages.first { pb.writeObjects([firstImg]) }
                        if hasText { pb.setString(text, forType: .string) }
                        finishPaste([
                            "ok": true,
                            "copied": true,
                            "pasted": false,
                            "auto_sent": false,
                            "hint": "已复制到剪贴板，但未能自动切到 Gemini.app（当前前台：\(frontId)）",
                        ])
                        return
                    }

                    // Only run pre-paste busy guard if text isn't already typed by us and we haven't JUST verified idle
                    if !alreadyTypedInComposer && checkBusyAfterSwitch && !alreadyCheckedBusy {
                        let preCheck = self.fastFocusedWindowBusyCheck()
                        if preCheck.busy || preCheck.composerHasText {
                            self.logPaste("reqId=\(reqId) aborted pre-paste busy=\(preCheck.busy) composerHasText=\(preCheck.composerHasText) label=\(preCheck.matchedLabel)")
                            finishPaste([
                                "ok": true,
                                "copied": false,
                                "pasted": false,
                                "auto_sent": false,
                                "target_busy": true,
                                "composer_has_text": preCheck.composerHasText,
                                "matched_label": preCheck.matchedLabel,
                                "session_key": actualKey,
                                "session_title": actualTitle,
                                "hint": preCheck.composerHasText ? "Gemini 输入框仍有未发送内容，已暂停下一条防止消息拼接" : "Gemini 正在回复中，已保留在队列等待",
                            ])
                            return
                        }
                    }

                    let focusedFast = self.focusGeminiComposerIfNeeded()

                    // Anti-merge Guard 2: 1-IPC live AXValue check right after focusing composer — NEVER Cmd+V onto existing text!
                    if !alreadyTypedInComposer && checkBusyAfterSwitch && !self.readLiveComposerText().isEmpty {
                        self.logPaste("reqId=\(reqId) aborted right before Cmd+V: composer non-empty key=\(actualKey)")
                        finishPaste([
                            "ok": true,
                            "copied": false,
                            "pasted": false,
                            "auto_sent": false,
                            "target_busy": true,
                            "composer_has_text": true,
                            "session_key": actualKey,
                            "session_title": actualTitle,
                            "hint": "检测到 Gemini 输入框已有文字，已自动排队防止两条消息合并",
                        ])
                        return
                    }

                    let finishSend: (_ sendBtnFallback: AXUIElement?, _ waitedUploadMs: Int) -> Void = { sendBtnFallback, waitedUploadMs in
                        let reportOutcome: (_ sentOk: Bool, _ composerStillHasText: Bool) -> Void = { sentOk, composerStillHasText in
                            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                            if sentOk {
                                if autoSend {
                                    self.recordNativeSendSuccess(actualKey)
                                }
                                self.logPaste("sent ok fallback=true autoSend=\(autoSend) focusedFast=\(focusedFast) imgs=\(decodedImages.count) textLen=\(text.count) waitedUploadMs=\(waitedUploadMs) elapsedMs=\(elapsedMs)")
                                finishPaste([
                                    "ok": true,
                                    "copied": true,
                                    "pasted": true,
                                    "auto_sent": autoSend,
                                    "elapsed_ms": elapsedMs,
                                    "waited_upload_ms": waitedUploadMs,
                                    "image_count": decodedImages.count,
                                    "session_key": actualKey,
                                    "session_title": actualTitle,
                                ])
                            } else {
                                // Anti-merge Guard 3: if Gemini rejected Return mid-stream, clean up our exact unsent text
                                // (for BOTH text-only and image+text sends!) so leftover text never blocks future queue items!
                                if composerStillHasText && hasText {
                                    self.clearUnsentPastedComposerText(text)
                                }
                                self.logPaste("sent NOT_SUBMITTED composerStillHasText=\(composerStillHasText) textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                finishPaste([
                                    "ok": true,
                                    "copied": true,
                                    "pasted": false,
                                    "auto_sent": false,
                                    "target_busy": true,
                                    "composer_has_text": false,
                                    "elapsed_ms": elapsedMs,
                                    "session_key": actualKey,
                                    "session_title": actualTitle,
                                    "hint": "Gemini 刚开始回复，消息已安全退回队列等待本轮回复完成后单独发送",
                                ])
                            }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                self.restorePasteboard(pb, snapshot: savedClipboard)
                            }
                        }

                        let submitNow: () -> Void = {
                            if autoSend {
                                // For image sends (Gemini is already frontmost from Cmd+V), prefer focusing composer + Return FIRST,
                                // because SwiftUI's AXPress on send_button can return err=0 without submitting attached images.
                                // For text-only fallback, prefer AXPress on send_button first.
                                var triedAxPress = false
                                var triedReturn = false
                                var axPressErr: AXError = .failure
                                let pressLiveSendBtn: () -> Bool = {
                                    var targetBtn: AXUIElement? = nil
                                    if let btn = sendBtnFallback,
                                       self.axBoolAttr(btn, kAXEnabledAttribute as String, defaultValue: false) {
                                        targetBtn = btn
                                    } else {
                                        let readiness = self.inspectComposerUploadReadiness()
                                        if readiness.sendEnabled, let liveBtn = readiness.sendButton {
                                            targetBtn = liveBtn
                                        }
                                    }
                                    guard let btn = targetBtn else { return false }
                                    let btnId = self.axStringAttr(btn, kAXIdentifierAttribute as String)
                                    let btnDesc = self.axStringAttr(btn, kAXDescriptionAttribute as String)
                                    AXUIElementSetMessagingTimeout(btn, 0.45)
                                    axPressErr = AXUIElementPerformAction(btn, kAXPressAction as CFString)
                                    self.logPaste("autoSend AXPress sendBtn id=\(btnId) desc=\(btnDesc) err=\(axPressErr.rawValue) imgs=\(decodedImages.count)")
                                    return axPressErr == .success
                                }
                                let sendReturnKey: () -> Void = {
                                    if NSWorkspace.shared.frontmostApplication?.bundleIdentifier != geminiBundleId {
                                        didActivateGemini = true
                                        self.activateGeminiApp()
                                    }
                                    _ = self.focusGeminiComposerIfNeeded()
                                    self.postKeyPress(keyCode: CGKeyCode(kVK_Return), flags: [])
                                    triedReturn = true
                                    self.logPaste("autoSend Return key imgs=\(decodedImages.count)")
                                }

                                if !decodedImages.isEmpty {
                                    sendReturnKey()
                                } else {
                                    triedAxPress = pressLiveSendBtn()
                                    if !triedAxPress {
                                        sendReturnKey()
                                    }
                                }

                                let verifySubmitted: (_ delays: [TimeInterval], _ idx: Int, _ allowRetry: Bool) -> Void
                                var verifyHolder: (([TimeInterval], Int, Bool) -> Void)!
                                verifyHolder = { [weak self] delays, idx, allowRetry in
                                    guard let self else { return }
                                    // Fast live composer check (skip 160-node approval scan!) — NEVER falsely report sent
                                    // while text is still sitting in Gemini's composer!
                                    let st = self.fastFocusedWindowBusyCheck(checkApproval: false)
                                    let cleared = hasText ? !st.composerHasText : (st.isGenerating || triedAxPress || triedReturn)
                                    if cleared {
                                        reportOutcome(true, false)
                                        return
                                    }
                                    if idx + 1 < delays.count {
                                        DispatchQueue.main.asyncAfter(deadline: .now() + delays[idx + 1]) {
                                            verifyHolder(delays, idx + 1, allowRetry)
                                        }
                                        return
                                    }
                                    // Retry with the alternate submit method as long as Gemini isn't actively generating
                                    // (a lingering AXProgressIndicator must NOT block retrying AXPress on send_button!).
                                    if allowRetry && !st.isGenerating {
                                        if !triedAxPress {
                                            triedAxPress = pressLiveSendBtn()
                                            if triedAxPress {
                                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
                                                    verifyHolder([0.16, 0.28], 0, false)
                                                }
                                                return
                                            }
                                        }
                                        if !triedReturn {
                                            if NSWorkspace.shared.frontmostApplication?.bundleIdentifier != geminiBundleId {
                                                didActivateGemini = true
                                                self.activateGeminiApp()
                                            }
                                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                                                guard self != nil else { return }
                                                sendReturnKey()
                                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
                                                    verifyHolder([0.16, 0.28], 0, false)
                                                }
                                            }
                                            return
                                        }
                                    }
                                    reportOutcome(false, st.composerHasText)
                                }
                                verifySubmitted = verifyHolder
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                                    verifySubmitted([0.12, 0.24], 0, true)
                                }
                            } else {
                                reportOutcome(true, false)
                            }
                        }

                        // CRITICAL: For BOTH text-only AND image+text sends, verify text ACTUALLY entered the composer
                        // before pressing Return! For image+text, retry writing text once via Cmd+V if dropped while mounting image.
                        if hasText {
                            let preSubmitText = self.readLiveComposerText()
                            if preSubmitText.isEmpty {
                                if !decodedImages.isEmpty {
                                    self.logPaste("reqId=\(reqId) composer empty after image upload wait; retrying text paste once textLen=\(text.count)")
                                    _ = self.focusGeminiComposerIfNeeded()
                                    pb.clearContents()
                                    pb.setString(text, forType: .string)
                                    self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) { [weak self] in
                                        guard let self else { return }
                                        if self.readLiveComposerText().isEmpty {
                                            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                            self.logPaste("fallback ABORTED: composer still empty after image+text retry textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                            finishPaste([
                                                "ok": true, "copied": true, "pasted": false, "auto_sent": false,
                                                "elapsed_ms": elapsedMs, "session_key": actualKey, "session_title": actualTitle,
                                                "hint": "图片已粘贴但文字未能写入 Gemini 输入框，已保留在队列中重试",
                                            ])
                                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                                self.restorePasteboard(pb, snapshot: savedClipboard)
                                            }
                                            return
                                        }
                                        submitNow()
                                    }
                                    return
                                }
                                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                self.logPaste("fallback ABORTED: composer still empty after paste textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                finishPaste([
                                    "ok": true,
                                    "copied": true,
                                    "pasted": false,
                                    "auto_sent": false,
                                    "elapsed_ms": elapsedMs,
                                    "session_key": actualKey,
                                    "session_title": actualTitle,
                                    "hint": "未能将文字写入 Gemini 输入框，已保留在队列中重试",
                                ])
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                    self.restorePasteboard(pb, snapshot: savedClipboard)
                                }
                                return
                            }
                        }
                        submitNow()
                    }

                    if alreadyTypedInComposer {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) {
                            finishSend(nil, 0)
                        }
                        return
                    }

                    let triggerAfterPaste: () -> Void = {
                        if decodedImages.isEmpty || !autoSend {
                            let returnDelay: TimeInterval = hasText ? 0.065 : 0.02
                            DispatchQueue.main.asyncAfter(deadline: .now() + returnDelay) {
                                finishSend(nil, 0)
                            }
                            return
                        }
                        // Give images ample time (9.5s for 1 img, capped at 14s) so 4-7s uploads succeed on attempt 1
                        // while staying strictly below JS's 18s+ nativePaste timeout (fast uploads still send in ~1s).
                        let maxWait = min(14.0, 7.0 + Double(decodedImages.count) * 2.5)
                        self.waitForImagesReadyThenSend(maxWaitSeconds: maxWait) { sendBtn, waitedMs in
                            DispatchQueue.main.async {
                                finishSend(sendBtn, waitedMs)
                            }
                        }
                    }

                    let focusSettleDelay: TimeInterval = !decodedImages.isEmpty
                        ? (geminiReallyFrontmost ? 0.08 : 0.18)
                        : (focusedFast ? 0.035 : 0.06)
                    DispatchQueue.main.asyncAfter(deadline: .now() + focusSettleDelay) {
                        self.pasteImagesSequentially(pb: pb, imagePayloads: decodedImagePayloads, index: 0) { imagesAttached in
                            if !decodedImages.isEmpty && !imagesAttached {
                                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                self.logPaste("reqId=\(reqId) ABORTED: image paste could not be verified after retries imgs=\(decodedImages.count) elapsedMs=\(elapsedMs)")
                                finishPaste([
                                    "ok": true,
                                    "copied": true,
                                    "pasted": false,
                                    "auto_sent": false,
                                    "image_paste_failed": true,
                                    "target_busy": true,
                                    "elapsed_ms": elapsedMs,
                                    "session_key": actualKey,
                                    "session_title": actualTitle,
                                    "hint": "图片未能成功粘贴到 Gemini 输入框，已拦截发送防止丢图，保留在队列中重试",
                                ])
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                    self.restorePasteboard(pb, snapshot: savedClipboard)
                                }
                                return
                            }
                            // Only abort if Gemini is genuinely GENERATING (stop_button active),
                            // NEVER because of our own pasted image's AXProgressIndicator upload spinner!
                            if checkBusyAfterSwitch {
                                let midCheck = self.fastFocusedWindowBusyCheck(checkApproval: false)
                                if midCheck.isGenerating {
                                    self.logPaste("reqId=\(reqId) aborted after image paste: Gemini became busy label=\(midCheck.matchedLabel)")
                                    finishPaste([
                                        "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                                        "target_busy": true, "composer_has_text": false,
                                        "session_key": actualKey, "session_title": actualTitle,
                                        "hint": "Gemini 正在回复中，已保留在队列等待完成后自动发送",
                                    ])
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                        self.restorePasteboard(pb, snapshot: savedClipboard)
                                    }
                                    return
                                }
                            }
                            if hasText {
                                // Try direct AXValue write first even in fallback path; fall back to focus + Cmd+V if needed
                                var wroteDirect = false
                                self.sidebarCacheLock.lock()
                                let comp = self.cachedComposerElement
                                self.sidebarCacheLock.unlock()
                                if let comp = comp {
                                    AXUIElementSetMessagingTimeout(comp, 0.18)
                                    if AXUIElementSetAttributeValue(comp, kAXValueAttribute as CFString, text as CFTypeRef) == .success {
                                        let rb = self.axStringAttr(comp, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                                        if !rb.isEmpty {
                                            wroteDirect = true
                                        }
                                    }
                                }
                                if !wroteDirect {
                                    _ = self.focusGeminiComposerIfNeeded()
                                    pb.clearContents()
                                    pb.setString(text, forType: .string)
                                    self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
                                }
                                self.logPaste("wroteTextAfterImage direct=\(wroteDirect) imgs=\(decodedImages.count) textLen=\(text.count)")
                                triggerAfterPaste()
                            } else {
                                triggerAfterPaste()
                            }
                        }
                    }
                }
            }

            // Native @mention chip-binding path: when message starts with `@<leadingMention> <rest>`,
            // paste `@<mention>` first so Gemini.app pops up its native extension/MCP picker, lock the chip
            // if the popover appears, then append `<rest>` and send cleanly as ONE message!
            let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if decodedImages.isEmpty && !leadingMention.isEmpty &&
               trimmedText.lowercased().hasPrefix("@" + leadingMention.lowercased()) {
                let mentionToken = "@" + leadingMention
                let restAfterMention = String(trimmedText.dropFirst(mentionToken.count)).trimmingCharacters(in: .whitespaces)
                if !restAfterMention.isEmpty {
                    didActivateGemini = true
                    self.activateGeminiApp()
                    self.waitForFrontmost(bundleId: geminiBundleId, attemptsLeft: 45) { [weak self] becameFront in
                        guard let self else { return }
                        if !becameFront {
                            runClipboardFallback(false)
                            return
                        }
                        if checkBusyAfterSwitch && !alreadyCheckedBusy {
                            let preCheck = self.fastFocusedWindowBusyCheck()
                            if preCheck.busy || preCheck.composerHasText {
                                finishPaste([
                                    "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                                    "target_busy": true, "composer_has_text": preCheck.composerHasText,
                                    "session_key": actualKey, "session_title": actualTitle,
                                    "hint": preCheck.composerHasText ? "Gemini 输入框仍有未发送内容，已暂停下一条防止消息拼接" : "Gemini 正在回复中，已保留在队列等待",
                                ])
                                return
                            }
                        }
                        _ = self.focusGeminiComposerIfNeeded()
                        if checkBusyAfterSwitch && !self.readLiveComposerText().isEmpty {
                            finishPaste([
                                "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                                "target_busy": true, "composer_has_text": true,
                                "session_key": actualKey, "session_title": actualTitle,
                                "hint": "检测到 Gemini 输入框已有文字，已自动排队防止两条消息合并",
                            ])
                            return
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) { [weak self] in
                            guard let self else { return }
                            // Write @mention via AXValue first (proven to open Gemini.app's native AXPopover without touching clipboard), fallback to Cmd+V
                            var wroteMentionDirect = false
                            self.sidebarCacheLock.lock()
                            let cachedComp = self.cachedComposerElement
                            self.sidebarCacheLock.unlock()
                            if let comp = cachedComp {
                                AXUIElementSetMessagingTimeout(comp, 0.2)
                                if AXUIElementSetAttributeValue(comp, kAXValueAttribute as CFString, mentionToken as CFTypeRef) == .success {
                                    wroteMentionDirect = true
                                }
                            }
                            if !wroteMentionDirect {
                                pb.clearContents()
                                pb.setString(mentionToken, forType: .string)
                                self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
                            }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.26) { [weak self] in
                                guard let self else { return }
                                var lockedChip = false
                                if let gApp = NSRunningApplication.runningApplications(withBundleIdentifier: geminiBundleId).first {
                                    let appEl = AXUIElementCreateApplication(gApp.processIdentifier)
                                    lockedChip = self.selectMentionPopoverItemIfVisible(appEl, mentionName: leadingMention)
                                }
                                let appendDelay: TimeInterval = lockedChip ? 0.11 : 0.025
                                DispatchQueue.main.asyncAfter(deadline: .now() + appendDelay) { [weak self] in
                                    guard let self else { return }
                                    let tailToPaste = lockedChip ? restAfterMention : (" " + restAfterMention)
                                    pb.clearContents()
                                    pb.setString(tailToPaste, forType: .string)
                                    self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
                                    self.logPaste("mentionSend token=\(mentionToken) lockedChip=\(lockedChip) restLen=\(restAfterMention.count)")
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.075) { [weak self] in
                                        guard let self else { return }
                                        if autoSend {
                                            self.postKeyPress(keyCode: CGKeyCode(kVK_Return), flags: [])
                                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
                                                guard let self else { return }
                                                let st = self.fastFocusedWindowBusyCheck()
                                                if st.composerHasText && !st.busy {
                                                    let readiness = self.inspectComposerUploadReadiness()
                                                    if readiness.sendEnabled, let btn = readiness.sendButton {
                                                        _ = AXUIElementPerformAction(btn, kAXPressAction as CFString)
                                                    }
                                                }
                                                self.recordNativeSendSuccess(actualKey)
                                                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                                self.logPaste("sent ok mentionChip=\(lockedChip) textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                                finishPaste([
                                                    "ok": true, "copied": true, "pasted": true, "auto_sent": true,
                                                    "mention_chip": lockedChip, "elapsed_ms": elapsedMs,
                                                    "image_count": 0, "session_key": actualKey, "session_title": actualTitle,
                                                ])
                                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                                    self.restorePasteboard(pb, snapshot: savedClipboard)
                                                }
                                            }
                                        } else {
                                            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                            finishPaste([
                                                "ok": true, "copied": true, "pasted": true, "auto_sent": false,
                                                "mention_chip": lockedChip, "elapsed_ms": elapsedMs,
                                                "image_count": 0, "session_key": actualKey, "session_title": actualTitle,
                                            ])
                                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                                self.restorePasteboard(pb, snapshot: savedClipboard)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    return
                }
            }

            // Ultra-fast Direct-AX Path for text-only sends:
            // Writes directly into Gemini.app's AXTextArea + presses `send_button` via AXPress
            // with mandatory readback verification (non-empty -> empty). Zero clipboard pollution, zero focus steal!
            if decodedImages.isEmpty && hasText,
               let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: geminiBundleId).first {
                let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
                let (focusedWin, allWins) = self.getGeminiWindows(appEl)
                if let win = focusedWin ?? allWins.first,
                   !self.axBoolAttr(win, kAXMinimizedAttribute as String, defaultValue: false) {
                    let snap = self.inspectComposerInWindow(win)
                    if checkBusyAfterSwitch && (snap.busy || snap.composerHasText) {
                        self.logPaste("reqId=\(reqId) directAX aborted busy=\(snap.busy) composerHasText=\(snap.composerHasText) label=\(snap.matchedLabel)")
                        finishPaste([
                            "ok": true,
                            "copied": false,
                            "pasted": false,
                            "auto_sent": false,
                            "target_busy": true,
                            "composer_has_text": snap.composerHasText,
                            "matched_label": snap.matchedLabel,
                            "session_key": actualKey,
                            "session_title": actualTitle,
                            "hint": snap.composerHasText ? "Gemini 输入框仍有未发送内容，已暂停下一条防止消息拼接" : "Gemini 正在回复中，已保留在队列等待",
                        ])
                        return
                    }
                    if let composer = snap.composerElement {
                        AXUIElementSetMessagingTimeout(composer, 0.25)
                        let setErr = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, text as CFTypeRef)
                        if setErr == .success {
                            // SwiftUI's TextEditor binding can take 20-80ms after AXValue write to flush its AX getter
                            // (especially for short 1-5 char strings where setValue returns in <1ms).
                            // Do NOT fail at 0ms — use 250ms readback + waitForSendBtn polling!
                            var readBackRes = self.axCopyStringWithStatus(composer, kAXValueAttribute as String, timeout: 0.25)
                            if !autoSend {
                                if readBackRes.value.isEmpty {
                                    Thread.sleep(forTimeInterval: 0.05)
                                    readBackRes = self.axCopyStringWithStatus(composer, kAXValueAttribute as String, timeout: 0.25)
                                }
                                if !readBackRes.value.isEmpty {
                                    let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                    self.logPaste("sent ok directAX=true autoSend=false textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                    finishPaste([
                                        "ok": true,
                                        "copied": false,
                                        "pasted": true,
                                        "auto_sent": false,
                                        "elapsed_ms": elapsedMs,
                                        "image_count": 0,
                                        "session_key": actualKey,
                                        "session_title": actualTitle,
                                    ])
                                    return
                                }
                            } else {
                                // Poll briefly for SwiftUI/AppKit to commit the AXValue & enable `send_button`
                                // (background apps may take 40-360ms under App Nap / lower scheduling priority).
                                let sendBtnDelays: [TimeInterval] = [0.030, 0.070, 0.140, 0.240, 0.360]
                                var waitForSendBtn: ((Int) -> Void)!
                                waitForSendBtn = { [weak self] idx in
                                    guard let self else { return }
                                    let postSnap = self.inspectComposerInWindow(win, checkApproval: false)
                                    if postSnap.isGenerating {
                                        AXUIElementSetMessagingTimeout(composer, 0.25)
                                        _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
                                        self.logPaste("reqId=\(reqId) directAX aborted: became busy before send_button")
                                        finishPaste([
                                            "ok": true,
                                            "copied": false,
                                            "pasted": false,
                                            "auto_sent": false,
                                            "target_busy": true,
                                            "session_key": actualKey,
                                            "session_title": actualTitle,
                                            "hint": "Gemini 刚开始回复，消息已安全退回队列等待本轮回复完成后单独发送",
                                        ])
                                        return
                                    }
                                    guard let sendBtn = postSnap.sendButton, postSnap.sendEnabled else {
                                        if idx + 1 < sendBtnDelays.count {
                                            DispatchQueue.main.asyncAfter(deadline: .now() + sendBtnDelays[idx + 1]) {
                                                waitForSendBtn(idx + 1)
                                            }
                                            return
                                        }
                                        let rbCheck = self.axCopyStringWithStatus(composer, kAXValueAttribute as String, timeout: 0.25)
                                        self.logPaste("reqId=\(reqId) directAX sendBtn unavailable after \(sendBtnDelays.count) checks (enabled=\(postSnap.sendEnabled) readBackLen=\(rbCheck.value.count)), falling back")
                                        runClipboardFallback(true)
                                        return
                                    }
                                    // Restore 450ms timeout on sendBtn before AXPress (inspectComposerInWindow left it at 60ms!)
                                    AXUIElementSetMessagingTimeout(sendBtn, 0.45)
                                    let pressErr = AXUIElementPerformAction(sendBtn, kAXPressAction as CFString)
                                    let verifyDelays: [TimeInterval] = [0.050, 0.110, 0.180, 0.260, 0.380]
                                    var verifyCleared: ((Int) -> Void)!
                                    verifyCleared = { [weak self] attemptIdx in
                                        guard let self else { return }
                                        let afterRes = self.axCopyStringWithStatus(composer, kAXValueAttribute as String, timeout: 0.25)
                                        if afterRes.ok && afterRes.value.isEmpty {
                                            self.recordNativeSendSuccess(actualKey)
                                            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                            self.logPaste("sent ok directAX=true pressErr=\(pressErr.rawValue) attempt=\(attemptIdx + 1) textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                            finishPaste([
                                                "ok": true,
                                                "copied": false,
                                                "pasted": true,
                                                "auto_sent": true,
                                                "elapsed_ms": elapsedMs,
                                                "waited_upload_ms": 0,
                                                "image_count": 0,
                                                "session_key": actualKey,
                                                "session_title": actualTitle,
                                            ])
                                            return
                                        }
                                        let stCheck = self.inspectComposerInWindow(win, checkApproval: false)
                                        if stCheck.isGenerating && !stCheck.awaitingApproval && (pressErr == .success || pressErr == .cannotComplete) {
                                            // We already verified Gemini was IDLE before AXPress(send_button).
                                            // Transitioning to generating right after press proves submission succeeded
                                            // even if SwiftUI's AXTextArea value attribute lags behind clearing.
                                            AXUIElementSetMessagingTimeout(composer, 0.25)
                                            _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
                                            self.recordNativeSendSuccess(actualKey)
                                            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                            self.logPaste("sent ok directAX=true confirmedByBusy=true pressErr=\(pressErr.rawValue) attempt=\(attemptIdx + 1) textLen=\(text.count) elapsedMs=\(elapsedMs)")
                                            finishPaste([
                                                "ok": true,
                                                "copied": false,
                                                "pasted": true,
                                                "auto_sent": true,
                                                "elapsed_ms": elapsedMs,
                                                "waited_upload_ms": 0,
                                                "image_count": 0,
                                                "session_key": actualKey,
                                                "session_title": actualTitle,
                                            ])
                                            return
                                        }
                                        if attemptIdx + 1 < verifyDelays.count {
                                            DispatchQueue.main.asyncAfter(deadline: .now() + verifyDelays[attemptIdx + 1]) {
                                                verifyCleared(attemptIdx + 1)
                                            }
                                            return
                                        }
                                        if stCheck.isGenerating {
                                            AXUIElementSetMessagingTimeout(composer, 0.25)
                                            _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
                                            self.logPaste("reqId=\(reqId) directAX NOT_SUBMITTED (busy/approval after pressErr=\(pressErr.rawValue)), rolled back text")
                                            finishPaste([
                                                "ok": true,
                                                "copied": false,
                                                "pasted": false,
                                                "auto_sent": false,
                                                "target_busy": true,
                                                "session_key": actualKey,
                                                "session_title": actualTitle,
                                                "hint": "Gemini 当前正忙或等待确认，消息已退回队列等待",
                                            ])
                                            return
                                        }
                                        if silentBackground && pressErr == .success {
                                            // In silent background mode, if AXPress returned .success yet composer didn't clear:
                                            // only release back to pending if our exact text is still sitting untouched AND we can cleanly clear it;
                                            // otherwise mark ambiguous to guarantee zero duplicate sends.
                                            let normAfter = afterRes.value.replacingOccurrences(of: "\r\n", with: "\n")
                                            let normExpected = text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\r\n", with: "\n")
                                            if afterRes.ok && normAfter == normExpected {
                                                AXUIElementSetMessagingTimeout(composer, 0.25)
                                                _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
                                                let clearedCheck = self.axCopyStringWithStatus(composer, kAXValueAttribute as String, timeout: 0.25)
                                                if clearedCheck.ok && clearedCheck.value.isEmpty {
                                                    self.logPaste("reqId=\(reqId) directAX silentBackground unsubmitted after AXPress; rolled back cleanly & deferred")
                                                    finishPaste([
                                                        "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                                                        "background_deferred": true,
                                                        "session_key": actualKey, "session_title": actualTitle,
                                                        "hint": "后台无感发送暂未触发提交，已清理输入框并延期重试（不抢焦点）",
                                                    ])
                                                    return
                                                }
                                            }
                                            self.logPaste("reqId=\(reqId) directAX silentBackground ambiguous after pressErr=0; refusing auto-requeue to prevent duplicate")
                                            finishPaste([
                                                "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                                                "ambiguous": true,
                                                "session_key": actualKey, "session_title": actualTitle,
                                                "hint": "后台发送结果待确认，已保留为处理中防止重复发送",
                                            ])
                                            return
                                        }
                                        self.logPaste("reqId=\(reqId) directAX AXPress did not clear composer (pressErr=\(pressErr.rawValue)), activating + Return")
                                        runClipboardFallback(true)
                                    }
                                    DispatchQueue.main.asyncAfter(deadline: .now() + verifyDelays[0]) {
                                        verifyCleared(0)
                                    }
                                }
                                DispatchQueue.main.asyncAfter(deadline: .now() + sendBtnDelays[0]) {
                                    waitForSendBtn(0)
                                }
                                return
                            }
                        }
                        self.logPaste("reqId=\(reqId) directAX setValue failed err=\(setErr.rawValue) textLen=\(text.count), falling back")
                    }
                }
            }

            runClipboardFallback(false)
        }

        // Case 1: Explicit new chat, or follow-current when Gemini has no open conversation window
        let shouldCreateNew: Bool = {
            if createNewChat { return true }
            if hasExplicitTarget { return false }
            guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
                return true
            }
            let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
            let (_, wins) = getGeminiWindows(appEl)
            return wins.isEmpty
        }()

        if shouldCreateNew {
            if !silentBackground { didActivateGemini = true }
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.switchToGeminiConversation(targetKey: "", targetTitle: "", targetConvId: "", createNewChat: true, silentBackground: silentBackground) { outcome in
                    let ok = outcome["switched"] as? Bool ?? false
                    if !ok {
                        finishPaste([
                            "ok": true,
                            "copied": false,
                            "pasted": false,
                            "auto_sent": false,
                            "hint": outcome["hint"] as? String ?? "未能新建 Gemini 会话，请先打开 Gemini.app",
                        ])
                        return
                    }
                    let newKey = outcome["session_key"] as? String ?? "sess_default"
                    let newTitle = outcome["session_title"] as? String ?? "新会话"
                    DispatchQueue.main.async {
                        proceedWithPaste(newKey, newTitle, true)
                    }
                }
            }
            return
        }

        // Case 2: Explicit target conversation — ultra-fast cached switch, verify, fast busy-check, then paste
        if hasExplicitTarget {
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                let finalizeSwitched: ([String: Any]) -> Void = { outcome in
                    let actualKey = outcome["session_key"] as? String ?? targetSessionKey
                    let actualTitle = outcome["session_title"] as? String ?? targetSessionTitle
                    if checkBusyAfterSwitch {
                        if self.isWithinPostSendAntiMergeGrace(actualKey) {
                            self.logPaste("reqId=\(reqId) antiMergeGrace after switch key=\(actualKey) title=\(actualTitle)")
                            finishPaste([
                                "ok": true,
                                "copied": false,
                                "pasted": false,
                                "auto_sent": false,
                                "target_busy": true,
                                "session_key": actualKey,
                                "session_title": actualTitle,
                                "hint": "上一条消息刚发出，已自动排入队列防止两条消息合并",
                            ])
                            return
                        }
                        let status = self.fastFocusedWindowBusyCheck()
                        if status.busy || status.composerHasText {
                            self.logPaste("reqId=\(reqId) target busy after switch key=\(actualKey) title=\(actualTitle) busy=\(status.busy) hasText=\(status.composerHasText) label=\(status.matchedLabel)")
                            finishPaste([
                                "ok": true,
                                "copied": false,
                                "pasted": false,
                                "auto_sent": false,
                                "target_busy": true,
                                "composer_has_text": status.composerHasText,
                                "matched_label": status.matchedLabel,
                                "session_key": status.sessionKey.isEmpty ? actualKey : status.sessionKey,
                                "session_title": status.sessionTitle.isEmpty ? actualTitle : status.sessionTitle,
                                "hint": status.composerHasText ? "目标会话输入框仍有未发送文本，已阻止拼接发送" : "目标会话正在回复中，已加入该会话队列等待自动发送",
                            ])
                            return
                        }
                    }
                    DispatchQueue.main.async {
                        proceedWithPaste(actualKey, actualTitle, checkBusyAfterSwitch)
                    }
                }

                self.switchToGeminiConversation(
                    targetKey: targetSessionKey,
                    targetTitle: targetSessionTitle,
                    targetConvId: targetConvId,
                    createNewChat: false,
                    verifyAfterSwitch: true,
                    silentBackground: silentBackground
                ) { outcome in
                    let switched = outcome["switched"] as? Bool ?? false
                    let actualKey = outcome["session_key"] as? String ?? targetSessionKey
                    let actualTitle = outcome["session_title"] as? String ?? targetSessionTitle
                    if switched {
                        finalizeSwitched(outcome)
                        return
                    }
                    let bgDeferred = outcome["background_deferred"] as? Bool ?? false
                    if bgDeferred && silentBackground {
                        let idleSec = min(self.currentUserInputIdleSeconds(), clientIdleSeconds)
                        if !clientComposing && idleSec >= 2.5 {
                            self.logPaste("reqId=\(reqId) bg switch deferred but user idle \(String(format: "%.2f", idleSec))s -> flash-activate retry")
                            didActivateGemini = true
                            self.switchToGeminiConversation(
                                targetKey: targetSessionKey,
                                targetTitle: targetSessionTitle,
                                targetConvId: targetConvId,
                                createNewChat: false,
                                verifyAfterSwitch: true,
                                silentBackground: false
                            ) { retryOutcome in
                                let retrySwitched = retryOutcome["switched"] as? Bool ?? false
                                let retryKey = retryOutcome["session_key"] as? String ?? targetSessionKey
                                let retryTitle = retryOutcome["session_title"] as? String ?? targetSessionTitle
                                if retrySwitched {
                                    finalizeSwitched(retryOutcome)
                                    return
                                }
                                self.logPaste("reqId=\(reqId) flash-activate switch failed targetKey=\(targetSessionKey) title=\(targetSessionTitle)")
                                finishPaste([
                                    "ok": true,
                                    "copied": false,
                                    "pasted": false,
                                    "auto_sent": false,
                                    "background_deferred": false,
                                    "session_mismatch": true,
                                    "session_key": retryKey,
                                    "session_title": retryTitle,
                                    "hint": retryOutcome["hint"] as? String ?? "未能切到目标会话「\(targetSessionTitle)」，已保留在队列中防止跨会话误发",
                                ])
                            }
                            return
                        }
                        self.logPaste("reqId=\(reqId) bg switch deferred -> waiting 2.5s user idle (cur=\(String(format: "%.2f", idleSec))s)")
                        finishPaste([
                            "ok": true,
                            "copied": false,
                            "pasted": false,
                            "auto_sent": false,
                            "background_deferred": true,
                            "waiting_user_idle": true,
                            "user_idle_seconds": idleSec,
                            "session_key": actualKey,
                            "session_title": actualTitle,
                            "hint": "检测到键鼠操作，停手 2.5 秒后自动闪切目标会话发送并切回；点「立即发」可现在发",
                        ])
                        return
                    }
                    self.logPaste("reqId=\(reqId) switch failed targetKey=\(targetSessionKey) title=\(targetSessionTitle)")
                    finishPaste([
                        "ok": true,
                        "copied": false,
                        "pasted": false,
                        "auto_sent": false,
                        "background_deferred": bgDeferred,
                        "session_mismatch": !bgDeferred,
                        "session_key": actualKey,
                        "session_title": actualTitle,
                        "hint": outcome["hint"] as? String ?? "未能切到目标会话「\(targetSessionTitle)」，已保留在队列中防止跨会话误发",
                    ])
                }
            }
            return
        }

        // Case 3: Follow currently active Gemini window — fast busy check on userInteractive queue
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            guard let self else { return }
            let liveInfo = self.fastFocusedWindowBusyCheck()
            if checkBusyAfterSwitch && (liveInfo.busy || liveInfo.composerHasText) {
                self.logPaste("reqId=\(reqId) focused busy=\(liveInfo.busy) hasText=\(liveInfo.composerHasText) label=\(liveInfo.matchedLabel) key=\(liveInfo.sessionKey) title=\(liveInfo.sessionTitle)")
                finishPaste([
                    "ok": true,
                    "copied": false,
                    "pasted": false,
                    "auto_sent": false,
                    "target_busy": true,
                    "composer_has_text": liveInfo.composerHasText,
                    "matched_label": liveInfo.matchedLabel,
                    "session_key": liveInfo.sessionKey.isEmpty ? "sess_default" : liveInfo.sessionKey,
                    "session_title": liveInfo.sessionTitle.isEmpty ? "默认会话" : liveInfo.sessionTitle,
                    "hint": liveInfo.composerHasText ? "当前输入框仍有未发送文本，已阻止拼接发送" : "当前会话正在回复中，已加入队列等待自动发送",
                ])
                return
            }
            DispatchQueue.main.async {
                proceedWithPaste(
                    liveInfo.sessionKey.isEmpty ? "sess_default" : liveInfo.sessionKey,
                    liveInfo.sessionTitle.isEmpty ? "默认会话" : liveInfo.sessionTitle,
                    checkBusyAfterSwitch
                )
            }
        }
    }

    /// Background zero-focus-steal probe of Gemini.app's live `@` AXPopover (borderlessPopoverWindow).
    /// Only runs when Gemini's composer is currently empty and idle; immediately clears `@query` back to `""`.
}
