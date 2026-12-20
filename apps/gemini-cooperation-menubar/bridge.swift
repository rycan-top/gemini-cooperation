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
            performHotUpdate(reqId: reqId, bundleUrlString: bundleUrl, expectedSha256: sha256, version: version, build: build, signatureB64: signature)
            return
        }

        if message.name == "checkForUpdates" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            if let auto = body["setAutoCheck"] as? Bool {
                autoCheckUpdatesEnabled = auto
                UserDefaults.standard.set(auto, forKey: "autoCheckUpdatesEnabled")
                #if SPARKLE_ENABLED
                sparkleUpdaterController?.updater.automaticallyChecksForUpdates = auto
                #endif
                return
            }
            #if SPARKLE_ENABLED
            if let controller = sparkleUpdaterController {
                DispatchQueue.main.async {
                    NSApp.activate(ignoringOtherApps: true)
                    controller.checkForUpdates(nil)
                }
                if !reqId.isEmpty {
                    sendNativeBridgeResult(
                        callbackName: "__onNativeUpdateCheckResult",
                        reqId: reqId,
                        payload: [
                            "ok": true,
                            "status": "sparkle_opened",
                            "sparkle_enabled": true,
                            "current_version": appShortVersion(),
                            "message": "已唤起 Sparkle 2 原生更新窗口",
                        ]
                    )
                }
                return
            }
            #endif
            performFallbackUpdateCheck(interactive: true, reqId: reqId)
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

        if message.name == "checkGeminiBusy" {
            let body = message.body as? [String: Any] ?? [:]
            let reqId = body["reqId"] as? String ?? ""
            let includeSidebar = body["includeSidebar"] as? Bool ?? false
            let fullScroll = body["fullScroll"] as? Bool ?? false
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else { return }
                let result = self.detectGeminiGenerating(includeSidebar: includeSidebar, fullScroll: fullScroll)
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
            sidebarCacheLock.lock(); activeUserActionCount += 1; sidebarCacheLock.unlock()
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.switchToGeminiConversation(
                    targetKey: targetKey,
                    targetTitle: targetTitle,
                    targetConvId: targetConvId,
                    createNewChat: createNewChat,
                    verifyAfterSwitch: false,
                    silentBackground: silentBackground && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.google.GeminiMacOS"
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
            return
        }

        if message.name == "testReplyNotify" {
            postReplyCompleteNotification(sessionTitle: "测试通知")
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
        // Silent background queue send: never activate Gemini / post global
        // keys while the user is in another app. If Gemini is already
        // frontmost there is no focus to steal, so normal paths apply.
        let silentBackground = (body["silentBackground"] as? Bool ?? false)
            && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.google.GeminiMacOS"

        var decodedImages: [NSImage] = []
        if !imagesBase64Arr.isEmpty {
            for b64 in imagesBase64Arr.prefix(10) {
                if !b64.isEmpty, let data = Data(base64Encoded: b64), let img = NSImage(data: data) {
                    decodedImages.append(img)
                }
            }
        } else if let b64 = imageBase64, !b64.isEmpty,
                  let imgData = Data(base64Encoded: b64),
                  let nsImg = NSImage(data: imgData) {
            decodedImages.append(nsImg)
        }
        let hasImages = !decodedImages.isEmpty
        let hasText = !text.isEmpty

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

        if silentBackground && (hasImages || !leadingMention.isEmpty || createNewChat) {
            // Images/@mention chips/new-chat need clipboard+global keys or
            // activation; defer quietly until Gemini is frontmost.
            sendNativePasteResult(reqId: reqId, payload: [
                "ok": true, "copied": false, "pasted": false, "auto_sent": false,
                "background_deferred": true,
                "hint": "后台无感发送暂不支持图片/@提及/新会话，等 Gemini 在前台时自动发送",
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
                                // Anti-merge Guard 3: if Gemini rejected Return mid-stream, clean up our unsent text so it can't merge later!
                                if composerStillHasText && decodedImages.isEmpty && hasText {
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

                        // CRITICAL: For text-only sends, verify text ACTUALLY entered the composer before pressing Return
                        // so we NEVER falsely report `sent ok` when Cmd+V was dropped!
                        if decodedImages.isEmpty && hasText {
                            let preSubmitText = self.readLiveComposerText()
                            if preSubmitText.isEmpty {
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

                        if autoSend {
                            if !decodedImages.isEmpty {
                                _ = self.focusGeminiComposerIfNeeded()
                            }
                            self.postKeyPress(keyCode: CGKeyCode(kVK_Return), flags: [])
                            // Ultra-fast 1-IPC submission check at 85ms: if cached composer is empty, return immediately!
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.085) { [weak self] in
                                guard let self else { return }
                                self.sidebarCacheLock.lock()
                                let cachedComp = self.cachedComposerElement
                                self.sidebarCacheLock.unlock()
                                if let comp = cachedComp {
                                    AXUIElementSetMessagingTimeout(comp, 0.12)
                                    var valRef: CFTypeRef?
                                    if AXUIElementCopyAttributeValue(comp, kAXValueAttribute as CFString, &valRef) == .success,
                                       let rawVal = valRef as? String,
                                       rawVal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                        reportOutcome(true, false)
                                        return
                                    }
                                }
                                let st1 = self.fastFocusedWindowBusyCheck()
                                if !st1.composerHasText {
                                    reportOutcome(true, false)
                                    return
                                }
                                // Composer still has text: try AXPress Send button once if enabled & not busy
                                if !st1.busy {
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
                                    if let btn = targetBtn {
                                        _ = AXUIElementPerformAction(btn, kAXPressAction as CFString)
                                        self.logPaste("autoSend fallback AXPress sendBtn imgs=\(decodedImages.count)")
                                    }
                                }
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in
                                    guard let self else { return }
                                    let st2 = self.fastFocusedWindowBusyCheck()
                                    if st2.composerHasText {
                                        reportOutcome(false, true)
                                    } else {
                                        reportOutcome(true, false)
                                    }
                                }
                            }
                        } else {
                            reportOutcome(true, false)
                        }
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
                        let maxWait = min(25.0, 10.0 + Double(decodedImages.count) * 4.0)
                        self.waitForImagesReadyThenSend(maxWaitSeconds: maxWait) { sendBtn, waitedMs in
                            DispatchQueue.main.async {
                                finishSend(sendBtn, waitedMs)
                            }
                        }
                    }

                    let focusSettleDelay: TimeInterval = focusedFast ? 0.035 : 0.06
                    DispatchQueue.main.asyncAfter(deadline: .now() + focusSettleDelay) {
                        self.pasteImagesSequentially(pb: pb, images: decodedImages, index: 0) {
                            if hasText {
                                // Try direct AXValue write first even in fallback path; fall back to Cmd+V if needed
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
                                    pb.clearContents()
                                    pb.setString(text, forType: .string)
                                    self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
                                }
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
                        AXUIElementSetMessagingTimeout(composer, 0.2)
                        let setErr = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, text as CFTypeRef)
                        let readBack = self.axStringAttr(composer, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                        if setErr == .success && !readBack.isEmpty {
                            if !autoSend {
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
                            // Poll briefly for SwiftUI/AppKit to enable `send_button` after AXValue mutation
                            // (background apps may take 40-250ms under App Nap / lower scheduling priority).
                            let sendBtnDelays: [TimeInterval] = [0.020, 0.055, 0.110, 0.190]
                            var waitForSendBtn: ((Int) -> Void)!
                            waitForSendBtn = { [weak self] idx in
                                guard let self else { return }
                                let postSnap = self.inspectComposerInWindow(win)
                                if postSnap.busy {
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
                                    self.logPaste("reqId=\(reqId) directAX sendBtn unavailable after \(sendBtnDelays.count) checks (enabled=\(postSnap.sendEnabled)), falling back")
                                    runClipboardFallback(true)
                                    return
                                }
                                let pressErr = AXUIElementPerformAction(sendBtn, kAXPressAction as CFString)
                                let verifyDelays: [TimeInterval] = [0.040, 0.090, 0.160, 0.240, 0.350]
                                var verifyCleared: ((Int) -> Void)!
                                verifyCleared = { [weak self] attemptIdx in
                                    guard let self else { return }
                                    let afterVal = self.axStringAttr(composer, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                                    if afterVal.isEmpty {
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
                                    let stCheck = self.inspectComposerInWindow(win)
                                    if stCheck.busy && !stCheck.awaitingApproval && pressErr == .success {
                                        // We already verified Gemini was IDLE before AXPress(send_button).
                                        // Transitioning to busy right after pressErr=0 proves submission succeeded
                                        // even if SwiftUI's AXTextArea value attribute lags behind clearing.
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
                                    if stCheck.busy {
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
                                        let expectedTrim = text.trimmingCharacters(in: .whitespacesAndNewlines)
                                        if afterVal == expectedTrim {
                                            _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
                                            let clearedCheck = self.axStringAttr(composer, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                                            if clearedCheck.isEmpty {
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
                        self.logPaste("reqId=\(reqId) directAX setValue failed err=\(setErr.rawValue) readBackLen=\(readBack.count), falling back")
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
                    if !switched {
                        self.logPaste("reqId=\(reqId) switch failed targetKey=\(targetSessionKey) title=\(targetSessionTitle)")
                        finishPaste([
                            "ok": true,
                            "copied": false,
                            "pasted": false,
                            "auto_sent": false,
                            "background_deferred": outcome["background_deferred"] as? Bool ?? false,
                            "session_mismatch": !(outcome["background_deferred"] as? Bool ?? false),
                            "session_key": actualKey,
                            "session_title": actualTitle,
                            "hint": outcome["hint"] as? String ?? "未能切到目标会话「\(targetSessionTitle)」，已保留在队列中防止跨会话误发",
                        ])
                        return
                    }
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
