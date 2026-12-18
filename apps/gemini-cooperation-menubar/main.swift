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

/// Ed25519 public key (base64, raw 32 bytes) for hot-bundle manifest
/// signatures. Generate with scripts/generate-hot-signing-key.mjs, put the
/// private key in the HOT_BUNDLE_SIGNING_KEY GitHub Secret, paste the public
/// key here and ship a new shell. While empty, signatures are not enforced
/// (legacy SHA256-only behaviour) so existing installs keep updating.
private let HOT_BUNDLE_PUBLIC_KEY_B64 = ""

private func makeCooperationURL(portOverride: String? = nil) -> URL {
    let env = ProcessInfo.processInfo.environment
    let port = portOverride ?? env["MAC_MCP_LOCAL_PORT"] ?? "3848"
    var comps = URLComponents()
    comps.scheme = "http"
    comps.host = "127.0.0.1"
    comps.port = Int(port) ?? 3848
    comps.path = "/cooperation"
    return comps.url!
}

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

final class DragInterceptWebView: WKWebView {
    var onNonImageFilesDropped: (([String]) -> Void)?
    private static let imageExts: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tiff"]

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if extractNonImagePaths(from: sender.draggingPasteboard).isEmpty == false {
            return .copy
        }
        return super.draggingEntered(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let nonImagePaths = extractNonImagePaths(from: sender.draggingPasteboard)
        if !nonImagePaths.isEmpty {
            onNonImageFilesDropped?(nonImagePaths)
            return true
        }
        return super.performDragOperation(sender)
    }

    private func extractNonImagePaths(from pb: NSPasteboard) -> [String] {
        guard let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
              !urls.isEmpty else {
            return []
        }
        return urls.compactMap { url in
            let ext = url.pathExtension.lowercased()
            if !ext.isEmpty && Self.imageExts.contains(ext) {
                return nil
            }
            return url.path
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var statusItem: NSStatusItem!
    private var panel: FloatingPanel!
    private var webView: DragInterceptWebView!
    private var hotKeyToggleRef: EventHotKeyRef?
    private var hotKeyQuoteRef: EventHotKeyRef?
    private var hotKeyErrorRef: EventHotKeyRef?
    private var hotKeyShotRef: EventHotKeyRef?
    private var isPinnedOnTop = false
    private var replyNotifyEnabled = true
    private var replyNotifySkipFrontmost = true
    private var hudBannerPanel: NSPanel?
    private var hudBannerTimer: Timer?
    private var hudBannerAction: (() -> Void)?
    private var pinMenuItem: NSMenuItem!
    private var notifyMenuItem: NSMenuItem!
    private var dockMenuItem: NSMenuItem!
    private var launchAtLoginMenuItem: NSMenuItem!
    private var autoCheckUpdatesEnabled = true
    private var appDidBecomeActiveObserver: NSObjectProtocol?
    #if SPARKLE_ENABLED
    private var sparkleUpdaterController: SPUStandardUpdaterController?
    #endif
    private var cooperationURL = makeCooperationURL()
    private let fallbackCooperationURL = makeCooperationURL(
        portOverride: ProcessInfo.processInfo.environment["MAC_MCP_PORT"] ?? "3847"
    )
    private var didFallbackToMainPort = false

    // Embedded standalone Node.js server lifecycle state
    private var embeddedServerProcess: Process?
    private var embeddedServerLogHandle: FileHandle?
    private var serverMode: String = "cooperation"
    private var isEmbeddedServerOwned: Bool = false
    private var serverStatusText: String = "正在检测本地服务..."
    private var serverRestartAttempts: Int = 0
    private var isTerminatingApp: Bool = false
    private var showDockIcon: Bool = false
    private var serverReadyLoaded: Bool = false
    private var retryLoadTimer: Timer?

    // Background reply-completion monitor state
    private let monitorQueue = DispatchQueue(label: "local.macmcp.gemini-cooperation.monitor", qos: .utility)
    private var monitorTimer: Timer?
    private var quotaPassiveTimer: Timer?
    private var isPollingBusy = false
    private var wasGeminiBusy = false
    private var lastBusySessionTitle = "当前会话"
    private var consecutiveIdleChecks = 0

    // High-speed AX sidebar & composer element cache (enables ms-level switch & send)
    private let sidebarCacheLock = NSLock()
    private var cachedSidebarButtonsById: [String: AXUIElement] = [:]
    private var cachedSidebarButtonsByKey: [String: AXUIElement] = [:]
    private var cachedSidebarOutline: AXUIElement? = nil
    private var cachedComposerElement: AXUIElement? = nil
    private var activeUserActionCount: Int = 0
    private var pasteInFlight: Bool = false
    private var lastNativeSendTimeBySession: [String: CFAbsoluteTime] = [:]
    private var seenBusySinceSendBySession: Set<String> = []
    private var lastSilentSettingsBootstrapTime: TimeInterval = 0
    private var cooperationToken: String = ""

    private func isWithinPostSendAntiMergeGrace(_ sessionKey: String) -> Bool {
        let key = sessionKey.isEmpty ? "sess_default" : sessionKey
        sidebarCacheLock.lock()
        let lastTs = lastNativeSendTimeBySession[key] ?? 0
        let sawBusy = seenBusySinceSendBySession.contains(key)
        sidebarCacheLock.unlock()
        if lastTs <= 0 || sawBusy { return false }
        return (CFAbsoluteTimeGetCurrent() - lastTs) < 2.2
    }

    private func recordNativeSendSuccess(_ sessionKey: String) {
        let key = sessionKey.isEmpty ? "sess_default" : sessionKey
        sidebarCacheLock.lock()
        lastNativeSendTimeBySession[key] = CFAbsoluteTimeGetCurrent()
        seenBusySinceSendBySession.remove(key)
        sidebarCacheLock.unlock()
    }

    private func markSessionObservedBusy(_ sessionKey: String) {
        let key = sessionKey.isEmpty ? "sess_default" : sessionKey
        sidebarCacheLock.lock()
        seenBusySinceSendBySession.insert(key)
        sidebarCacheLock.unlock()
    }

    private func readLiveComposerText() -> String {
        sidebarCacheLock.lock()
        let cachedComp = cachedComposerElement
        sidebarCacheLock.unlock()
        if let comp = cachedComp {
            AXUIElementSetMessagingTimeout(comp, 0.12)
            var valRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(comp, kAXValueAttribute as CFString, &valRef) == .success,
               let raw = valRef as? String {
                return raw.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return ""
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        AXUIElementSetMessagingTimeout(appEl, 0.15)
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef {
            let fEl = focused as! AXUIElement
            if axStringAttr(fEl, kAXRoleAttribute as String) == (kAXTextAreaRole as String) {
                return axStringAttr(fEl, kAXValueAttribute as String)
            }
        }
        return ""
    }

    private func clearUnsentPastedComposerText(_ expectedText: String) {
        let expected = expectedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !expected.isEmpty else { return }
        let live = readLiveComposerText()
        guard live == expected else { return }
        sidebarCacheLock.lock()
        let cachedComp = cachedComposerElement
        sidebarCacheLock.unlock()
        if let comp = cachedComp {
            AXUIElementSetMessagingTimeout(comp, 0.15)
            if AXUIElementSetAttributeValue(comp, kAXValueAttribute as CFString, "" as CFTypeRef) == .success,
               readLiveComposerText().isEmpty {
                logPaste("cleared unsent pasted text via AXValue to prevent merge")
                return
            }
        }
        postKeyPress(keyCode: CGKeyCode(kVK_ANSI_A), flags: .maskCommand)
        postKeyPress(keyCode: CGKeyCode(kVK_Delete), flags: [])
        logPaste("cleared unsent pasted text via Cmd+A Delete to prevent merge")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        showDockIcon = UserDefaults.standard.bool(forKey: "showDockIcon")
        NSApp.setActivationPolicy(showDockIcon ? .regular : .accessory)
        if let savedMode = UserDefaults.standard.string(forKey: "cooperationServerMode"),
           savedMode == "mcp" || savedMode == "cooperation" {
            serverMode = savedMode
        }
        if UserDefaults.standard.object(forKey: "replyNotifyEnabled") != nil {
            replyNotifyEnabled = UserDefaults.standard.bool(forKey: "replyNotifyEnabled")
        }
        if UserDefaults.standard.object(forKey: "replyNotifySkipFrontmost") != nil {
            replyNotifySkipFrontmost = UserDefaults.standard.bool(forKey: "replyNotifySkipFrontmost")
        }
        if UserDefaults.standard.object(forKey: "isPinnedOnTop") != nil {
            isPinnedOnTop = UserDefaults.standard.bool(forKey: "isPinnedOnTop")
        }
        if UserDefaults.standard.object(forKey: "autoCheckUpdatesEnabled") != nil {
            autoCheckUpdatesEnabled = UserDefaults.standard.bool(forKey: "autoCheckUpdatesEnabled")
        }
        setupUpdater()
        setupNotifications()
        setupMainMenu()
        setupMenuBar()
        setupFloatingPanel()
        registerGlobalHotKeys()
        startReplyCompletionMonitor()
        appDidBecomeActiveObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.pushPermissionsStatusToWeb(reqId: "")
        }
        bootstrapServerAndLoadUI()
        if !CommandLine.arguments.contains("--background") {
            showPanel()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) { [weak self] in
            self?.maybeAutoCheckForUpdates()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        isTerminatingApp = true
        if let obs = appDidBecomeActiveObserver {
            NotificationCenter.default.removeObserver(obs)
            appDidBecomeActiveObserver = nil
        }
        retryLoadTimer?.invalidate()
        monitorTimer?.invalidate()
        quotaPassiveTimer?.invalidate()
        stopEmbeddedServer()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPanel()
        return true
    }

    private func setupUpdater() {
        #if SPARKLE_ENABLED
        let controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        controller.updater.automaticallyChecksForUpdates = autoCheckUpdatesEnabled
        sparkleUpdaterController = controller
        #endif
    }

    private func setupNotifications() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // Only auto-prompt system notifications once onboarding is completed; first launch uses the Onboarding wizard.
        if UserDefaults.standard.bool(forKey: "onboardingPromptedOnce") {
            center.getNotificationSettings { settings in
                if settings.authorizationStatus == .notDetermined {
                    center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
                }
            }
        }
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        let aboutItem = NSMenuItem(title: "关于 Gemini Cooperation", action: #selector(showAboutPanel), keyEquivalent: "")
        aboutItem.target = self
        appMenu.addItem(aboutItem)
        let updateItem = NSMenuItem(title: "检查更新…", action: #selector(checkForUpdatesAction), keyEquivalent: "")
        updateItem.target = self
        appMenu.addItem(updateItem)
        let onbItem = NSMenuItem(title: "首次启动向导…", action: #selector(openOnboardingWizardAction), keyEquivalent: "")
        onbItem.target = self
        appMenu.addItem(onbItem)
        appMenu.addItem(NSMenuItem.separator())
        let toggleWinItem = NSMenuItem(title: "显示 / 隐藏主窗口", action: #selector(togglePanel), keyEquivalent: "")
        toggleWinItem.target = self
        appMenu.addItem(toggleWinItem)
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "退出 Gemini Cooperation", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "隐藏窗口", action: #selector(togglePanel), keyEquivalent: "w")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "sparkles", accessibilityDescription: "Gemini Cooperation") {
                img.isTemplate = true
                button.image = img
            } else {
                button.title = "✦"
            }
            button.target = self
            button.action = #selector(statusItemClicked(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        pinMenuItem = NSMenuItem(title: "窗口始终置顶", action: #selector(togglePinOnTop), keyEquivalent: "")
        pinMenuItem.target = self
        pinMenuItem.state = isPinnedOnTop ? .on : .off

        notifyMenuItem = NSMenuItem(title: "回复完成时系统通知", action: #selector(toggleReplyNotify), keyEquivalent: "")
        notifyMenuItem.target = self
        notifyMenuItem.state = replyNotifyEnabled ? .on : .off

        dockMenuItem = NSMenuItem(title: "在 Dock 中显示图标", action: #selector(toggleDockIcon), keyEquivalent: "")
        dockMenuItem.target = self
        dockMenuItem.state = showDockIcon ? .on : .off

        launchAtLoginMenuItem = NSMenuItem(title: "开机自动启动", action: #selector(toggleLaunchAtLogin), keyEquivalent: "")
        launchAtLoginMenuItem.target = self
        launchAtLoginMenuItem.state = isLaunchAtLoginEnabled() ? .on : .off
    }

    private func buildContextMenu() -> NSMenu {
        let menu = NSMenu()

        let statusInfoItem = NSMenuItem(title: "● \(serverStatusText)", action: nil, keyEquivalent: "")
        statusInfoItem.isEnabled = false
        menu.addItem(statusInfoItem)
        menu.addItem(NSMenuItem.separator())

        let toggleItem = NSMenuItem(title: "显示 / 隐藏浮窗 (⌘⇧G)", action: #selector(togglePanel), keyEquivalent: "")
        toggleItem.target = self
        menu.addItem(toggleItem)

        let quoteItem = NSMenuItem(title: "引用选中文本追问 (⌘⇧R)", action: #selector(quoteSelectionToCooperation), keyEquivalent: "")
        quoteItem.target = self
        menu.addItem(quoteItem)

        let errItem = NSMenuItem(title: "报错一键送修 (⌘⇧E)", action: #selector(captureErrorToCooperation), keyEquivalent: "")
        errItem.target = self
        menu.addItem(errItem)

        let shotItem = NSMenuItem(title: "区域截图提问 (⌘⇧S)", action: #selector(captureRegionScreenshotToCooperation), keyEquivalent: "")
        shotItem.target = self
        menu.addItem(shotItem)

        menu.addItem(NSMenuItem.separator())
        menu.addItem(pinMenuItem)
        menu.addItem(notifyMenuItem)
        dockMenuItem.state = showDockIcon ? .on : .off
        menu.addItem(dockMenuItem)
        launchAtLoginMenuItem.state = isLaunchAtLoginEnabled() ? .on : .off
        menu.addItem(launchAtLoginMenuItem)

        // Server runtime mode submenu
        let modeMenuItem = NSMenuItem(title: "协作引擎运行模式", action: nil, keyEquivalent: "")
        let modeSubmenu = NSMenu()
        let coopOnlyItem = NSMenuItem(title: "纯协作模式（仅本机 :3848）", action: #selector(selectCooperationOnlyMode), keyEquivalent: "")
        coopOnlyItem.target = self
        coopOnlyItem.state = (serverMode == "cooperation") ? .on : .off
        modeSubmenu.addItem(coopOnlyItem)

        let mcpModeItem = NSMenuItem(title: "完整协作 + Mac MCP（:3847 + :3848）", action: #selector(selectMcpMode), keyEquivalent: "")
        mcpModeItem.target = self
        mcpModeItem.state = (serverMode == "mcp") ? .on : .off
        modeSubmenu.addItem(mcpModeItem)

        if hasEmbeddedServerRuntime() {
            modeSubmenu.addItem(NSMenuItem.separator())
            let restartSrvItem = NSMenuItem(title: "重启内置协作引擎", action: #selector(restartEmbeddedServerAction), keyEquivalent: "")
            restartSrvItem.target = self
            modeSubmenu.addItem(restartSrvItem)
        }
        modeMenuItem.submenu = modeSubmenu
        menu.addItem(modeMenuItem)

        menu.addItem(NSMenuItem.separator())

        let reloadItem = NSMenuItem(title: "刷新页面", action: #selector(reloadWebView), keyEquivalent: "r")
        reloadItem.target = self
        menu.addItem(reloadItem)

        let openBrowserItem = NSMenuItem(title: "在默认浏览器打开", action: #selector(openInBrowser), keyEquivalent: "")
        openBrowserItem.target = self
        menu.addItem(openBrowserItem)

        let openDataItem = NSMenuItem(title: "打开数据与配置目录 (~/.gemini-cooperation)", action: #selector(openDataDirectory), keyEquivalent: "")
        openDataItem.target = self
        menu.addItem(openDataItem)

        let openLogItem = NSMenuItem(title: "查看内置服务日志", action: #selector(openServerLogFile), keyEquivalent: "")
        openLogItem.target = self
        menu.addItem(openLogItem)

        let axItem = NSMenuItem(title: "辅助功能权限设置...", action: #selector(openAccessibilitySettings), keyEquivalent: "")
        axItem.target = self
        menu.addItem(axItem)

        let onbMenuItem = NSMenuItem(title: "首次启动向导…", action: #selector(openOnboardingWizardAction), keyEquivalent: "")
        onbMenuItem.target = self
        menu.addItem(onbMenuItem)

        let checkUpdItem = NSMenuItem(title: "检查更新…", action: #selector(checkForUpdatesAction), keyEquivalent: "")
        checkUpdItem.target = self
        menu.addItem(checkUpdItem)

        menu.addItem(NSMenuItem.separator())

        let aboutMenuItem = NSMenuItem(title: "关于 Gemini Cooperation", action: #selector(showAboutPanel), keyEquivalent: "")
        aboutMenuItem.target = self
        menu.addItem(aboutMenuItem)

        let quitItem = NSMenuItem(title: "退出 Gemini Cooperation", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)
        return menu
    }

    private func computeDefaultPanelFrame() -> NSRect {
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let minW: CGFloat = 640
        let minH: CGFloat = 560
        let maxW: CGFloat = max(minW, screenFrame.width - 32)
        let maxH: CGFloat = max(minH, screenFrame.height - 32)

        var targetW: CGFloat = min(920, max(680, round(screenFrame.width * 0.62)))
        var targetH: CGFloat = min(820, max(640, round(screenFrame.height * 0.82)))

        if AXIsProcessTrusted(),
           let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first {
            let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
            let (focused, all) = getGeminiWindows(appEl)
            if let win = focused ?? all.first, let gFrame = axFrame(win),
               gFrame.width >= 500, gFrame.height >= 450 {
                // Slightly smaller (~94%) than Gemini.app's window, while guaranteeing single-row header width
                targetW = round(gFrame.width * 0.94)
                targetH = round(gFrame.height * 0.94)
            }
        }

        let panelWidth = min(maxW, max(minW, targetW))
        let panelHeight = min(maxH, max(minH, targetH))
        let originX = screenFrame.maxX - panelWidth - 16
        let originY = screenFrame.maxY - panelHeight - 16
        return NSRect(x: originX, y: originY, width: panelWidth, height: panelHeight)
    }

    private func applyWindowTheme(_ theme: String, style: String = "song") {
        guard let panel else { return }
        let isSong = style != "ink"
        if theme == "dark" {
            panel.backgroundColor = isSong
                ? NSColor(srgbRed: 0.107, green: 0.112, blue: 0.083, alpha: 1.0) // 宋韵玄金暗卷 #1B1C15
                : NSColor(srgbRed: 0.039, green: 0.039, blue: 0.039, alpha: 1.0) // 玄墨朱砂 #0A0A0A
            panel.appearance = NSAppearance(named: .darkAqua)
        } else {
            panel.backgroundColor = isSong
                ? NSColor(srgbRed: 0.969, green: 0.961, blue: 0.918, alpha: 1.0) // 宋韵暖米白 #F7F5EA
                : NSColor(srgbRed: 0.957, green: 0.937, blue: 0.886, alpha: 1.0) // 烟波素宣 #F4EFE2
            panel.appearance = NSAppearance(named: .aqua)
        }
    }

    private func setupFloatingPanel() {
        let initialFrame = computeDefaultPanelFrame()

        let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        panel = FloatingPanel(
            contentRect: initialFrame,
            styleMask: style,
            backing: .buffered,
            defer: false
        )
        panel.minSize = NSSize(width: 580, height: 480)
        panel.title = ""
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.titlebarAppearsTransparent = true
        let initialTheme = UserDefaults.standard.string(forKey: "cooperationWindowTheme") ?? "light"
        let initialStyle = UserDefaults.standard.string(forKey: "cooperationWindowStyle") ?? "song"
        applyWindowTheme(initialTheme, style: initialStyle)
        applyWindowPinBehavior()

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.userContentController.add(self, name: "pasteToGemini")
        config.userContentController.add(self, name: "checkGeminiBusy")
        config.userContentController.add(self, name: "pickFolder")
        config.userContentController.add(self, name: "openAccessibilitySettings")
        config.userContentController.add(self, name: "switchGeminiConversation")
        config.userContentController.add(self, name: "deleteGeminiConversation")
        config.userContentController.add(self, name: "syncGeminiAppQuota")
        config.userContentController.add(self, name: "openGeminiAccountSwitcher")
        config.userContentController.add(self, name: "notifyLowQuota")
        config.userContentController.add(self, name: "setReplyNotifyConfig")
        config.userContentController.add(self, name: "testReplyNotify")
        config.userContentController.add(self, name: "fetchGeminiMentions")
        config.userContentController.add(self, name: "registerCooperationToken")
        config.userContentController.add(self, name: "setWindowTheme")
        config.userContentController.add(self, name: "getPermissionsStatus")
        config.userContentController.add(self, name: "requestNotificationPermission")
        config.userContentController.add(self, name: "openNotificationSettings")
        config.userContentController.add(self, name: "checkForUpdates")
        config.userContentController.add(self, name: "applyHotUpdate")
        config.userContentController.add(self, name: "openExternalUrl")
        webView = DragInterceptWebView(frame: panel.contentView!.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.registerForDraggedTypes([.fileURL])
        webView.onNonImageFilesDropped = { [weak self] paths in
            guard let self else { return }
            if let data = try? JSONSerialization.data(withJSONObject: paths),
               let jsonStr = String(data: data, encoding: .utf8) {
                let js = "window.__injectDroppedPaths && window.__injectDroppedPaths(\(jsonStr));"
                DispatchQueue.main.async {
                    self.webView?.evaluateJavaScript(js, completionHandler: nil)
                }
            }
        }

        panel.contentView?.addSubview(webView)
        webView.loadHTMLString(renderBootLoadingHTML(subtitle: "正在唤醒本地协作引擎…"), baseURL: nil)
    }

    // MARK: - Standalone Embedded Server & Native App Lifecycle
    private func embeddedNodeURL() -> URL {
        return Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/node")
    }

    private func embeddedServerEntryURL() -> URL {
        return Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/server/src/index.js")
    }

    private func embeddedServerRootURL() -> URL {
        return Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/server")
    }

    private func hotServerRootURL() -> URL {
        return userDataDirectoryURL().appendingPathComponent("hot-server", isDirectory: true)
    }

    private var activeServerIsHot = false
    private var activeServerStartTime: TimeInterval = 0
    private var hotUpdateInProgress = false

    private func compareSemverStrings(_ a: String, _ b: String) -> Int {
        let parse: (String) -> [Int] = { raw in
            let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
                .components(separatedBy: "-").first ?? "0.0.0"
            return clean.split(separator: ".").map { Int($0) ?? 0 }
        }
        let pa = parse(a)
        let pb = parse(b)
        let n = max(pa.count, pb.count, 3)
        for i in 0..<n {
            let da = i < pa.count ? pa[i] : 0
            let db = i < pb.count ? pb[i] : 0
            if da != db { return da > db ? 1 : -1 }
        }
        return 0
    }

    private func ensureHotNodeModulesSymlink(at serverDir: URL) {
        let fm = FileManager.default
        let bundledMods = embeddedServerRootURL().appendingPathComponent("node_modules")
        guard fm.fileExists(atPath: bundledMods.path) else { return }
        let targetLink = serverDir.appendingPathComponent("node_modules")
        if let dest = try? fm.destinationOfSymbolicLink(atPath: targetLink.path), dest == bundledMods.path {
            return
        }
        try? fm.removeItem(at: targetLink)
        try? fm.createSymbolicLink(at: targetLink, withDestinationURL: bundledMods)
    }

    /// Resolve active server root: prefer `~/.gemini-cooperation/hot-server` when valid, healthy, and version >= bundled shell version.
    private func resolveActiveServerRoot() -> (root: URL, entry: URL, isHot: Bool, hotBuild: String) {
        let fm = FileManager.default
        let hotRoot = hotServerRootURL()
        let hotEntry = hotRoot.appendingPathComponent("src/index.js")
        let hotMeta = hotRoot.appendingPathComponent(".hot-meta.json")
        let hotFailed = hotRoot.appendingPathComponent(".boot-failed")
        if fm.fileExists(atPath: hotEntry.path),
           fm.fileExists(atPath: hotMeta.path),
           !fm.fileExists(atPath: hotFailed.path),
           let data = try? Data(contentsOf: hotMeta),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let hotVer = (obj["version"] as? String) ?? ""
            let hotBuild = (obj["build"] as? String) ?? ""
            if !hotVer.isEmpty && compareSemverStrings(hotVer, appShortVersion()) >= 0 {
                ensureHotNodeModulesSymlink(at: hotRoot)
                return (hotRoot, hotEntry, true, hotBuild)
            }
        }
        let bundledRoot = embeddedServerRootURL()
        return (bundledRoot, embeddedServerEntryURL(), false, "")
    }

    private func performHotUpdate(reqId: String, bundleUrlString: String, expectedSha256: String, version: String, build: String, signatureB64: String = "") {
        let reply: ([String: Any]) -> Void = { [weak self] payload in
            guard let self, !reqId.isEmpty else { return }
            self.sendNativeBridgeResult(callbackName: "__onNativeHotUpdateResult", reqId: reqId, payload: payload)
        }
        if hotUpdateInProgress {
            reply(["ok": false, "error": "热更新正在进行中，请稍候"])
            return
        }
        guard let url = URL(string: bundleUrlString), url.scheme == "https" else {
            reply(["ok": false, "error": "无效的 HTTPS 热更新包地址"])
            return
        }
        let cleanSha = expectedSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard cleanSha.count == 64 else {
            reply(["ok": false, "error": "缺少合法的 SHA256 校验值，已拒绝安装"])
            return
        }
        // Verify Ed25519 manifest signature before downloading when public key is baked in.
        if !HOT_BUNDLE_PUBLIC_KEY_B64.isEmpty {
            let preVerified = HotUpdateVerifier.verifyManifestSignature(
                version: version,
                build: build,
                sha256: cleanSha,
                signatureB64: signatureB64,
                publicKeysB64: [HOT_BUNDLE_PUBLIC_KEY_B64] + HotUpdateVerifier.bakedPublicKeysB64
            )
            guard preVerified else {
                reply(["ok": false, "error": "热更新包清单签名无效，已中止下载"])
                return
            }
        }
        hotUpdateInProgress = true

        let task = URLSession.shared.dataTask(with: url) { [weak self] data, response, error in
            guard let self else { return }
            let finishFail: (String) -> Void = { msg in
                DispatchQueue.main.async {
                    self.hotUpdateInProgress = false
                    reply(["ok": false, "error": msg])
                }
            }
            if let error {
                finishFail("下载热更新包失败：\(error.localizedDescription)")
                return
            }
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                finishFail("下载热更新包返回 HTTP \(http.statusCode)")
                return
            }
            guard let data, !data.isEmpty else {
                finishFail("下载的热更新包为空")
                return
            }
            // Strict SHA256 verification before extracting anything
            let digest = SHA256.hash(data: data)
            let actualSha = digest.map { String(format: "%02x", $0) }.joined()
            guard actualSha == cleanSha else {
                finishFail("SHA256 校验不匹配，已中止安装")
                return
            }

            // Ed25519 manifest signature over "version\nbuild\nsha256".
            // Enforced only once a public key is baked into the shell; after
            // that, unsigned or badly signed bundles are refused even if the
            // release assets (manifest + bundle) were replaced together.
            if !HOT_BUNDLE_PUBLIC_KEY_B64.isEmpty {
                let verified = HotUpdateVerifier.verifyManifestSignature(
                    version: version,
                    build: build,
                    sha256: actualSha,
                    signatureB64: signatureB64,
                    publicKeysB64: [HOT_BUNDLE_PUBLIC_KEY_B64] + HotUpdateVerifier.bakedPublicKeysB64
                )
                guard verified else {
                    finishFail("热更新包签名校验失败，已中止安装")
                    return
                }
            }

            let fm = FileManager.default
            let baseDir = self.userDataDirectoryURL()
            let tmpTar = baseDir.appendingPathComponent("hot-bundle.tmp.tar.gz")
            let stagingDir = baseDir.appendingPathComponent("hot-server.staging", isDirectory: true)
            let liveDir = self.hotServerRootURL()
            let backupDir = baseDir.appendingPathComponent("hot-server.bak", isDirectory: true)

            do {
                try fm.createDirectory(at: baseDir, withIntermediateDirectories: true)
                try? fm.removeItem(at: tmpTar)
                try? fm.removeItem(at: stagingDir)
                try data.write(to: tmpTar, options: .atomic)
                try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)

                let tarProc = Process()
                tarProc.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
                tarProc.arguments = ["-xzf", tmpTar.path, "-C", stagingDir.path]
                try tarProc.run()
                tarProc.waitUntilExit()
                try? fm.removeItem(at: tmpTar)

                guard tarProc.terminationStatus == 0 else {
                    try? fm.removeItem(at: stagingDir)
                    finishFail("解压热更新包失败 (tar exit \(tarProc.terminationStatus))")
                    return
                }
                let entryCheck = stagingDir.appendingPathComponent("src/index.js")
                guard fm.fileExists(atPath: entryCheck.path) else {
                    try? fm.removeItem(at: stagingDir)
                    finishFail("热更新包缺少核心入口 src/index.js")
                    return
                }

                self.ensureHotNodeModulesSymlink(at: stagingDir)
                let metaObj: [String: Any] = [
                    "version": version,
                    "build": build,
                    "sha256": actualSha,
                    "applied_at": ISO8601DateFormatter().string(from: Date()),
                ]
                let metaData = try JSONSerialization.data(withJSONObject: metaObj, options: [.prettyPrinted])
                try metaData.write(to: stagingDir.appendingPathComponent(".hot-meta.json"), options: .atomic)

                // Atomic swap: live -> bak, staging -> live
                try? fm.removeItem(at: backupDir)
                if fm.fileExists(atPath: liveDir.path) {
                    try fm.moveItem(at: liveDir, to: backupDir)
                }
                try fm.moveItem(at: stagingDir, to: liveDir)
                try? fm.removeItem(at: backupDir)
            } catch {
                try? fm.removeItem(at: tmpTar)
                try? fm.removeItem(at: stagingDir)
                finishFail("写入热更新目录失败：\(error.localizedDescription)")
                return
            }

            DispatchQueue.main.async {
                self.serverRestartAttempts = 0
                self.stopEmbeddedServer()
                self.startEmbeddedServer()
                self.pollUntilServerReady(attemptsRemaining: 50)
                self.hotUpdateInProgress = false
                reply([
                    "ok": true,
                    "applied": true,
                    "version": version,
                    "build": build,
                    "message": "热更新已完成（v\(version) · \(build)），正在无感重载界面…",
                ])
            }
        }
        task.resume()
    }

    private var cachedNodeBinaryURL: URL?
    private var didResolveNodeBinary = false

    private func resolveNodeBinaryURL() -> URL? {
        if didResolveNodeBinary {
            return cachedNodeBinaryURL
        }
        let fm = FileManager.default
        let bundled = embeddedNodeURL()
        if fm.isExecutableFile(atPath: bundled.path) {
            cachedNodeBinaryURL = bundled
            didResolveNodeBinary = true
            return bundled
        }
        // Lite build fallback: automatically discover system Node.js >= 22.5 (nvm / Homebrew / /usr/local)
        var candidates: [String] = []
        let env = ProcessInfo.processInfo.environment
        if let custom = env["COOPERATION_NODE_BIN"], !custom.isEmpty { candidates.append(custom) }
        if let custom2 = env["MAC_MCP_NODE_BIN"], !custom2.isEmpty { candidates.append(custom2) }
        let nvmDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".nvm/versions/node").path
        if let entries = try? fm.contentsOfDirectory(atPath: nvmDir) {
            let sorted = entries.filter { $0.hasPrefix("v") }.sorted(by: >)
            for ver in sorted {
                candidates.append("\(nvmDir)/\(ver)/bin/node")
            }
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/opt/node@22/bin/node",
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
        ])
        for path in candidates where fm.isExecutableFile(atPath: path) {
            let check = Process()
            check.executableURL = URL(fileURLWithPath: path)
            check.arguments = ["-p", "process.versions.node"]
            let pipe = Pipe()
            check.standardOutput = pipe
            check.standardError = FileHandle.nullDevice
            if (try? check.run()) != nil {
                check.waitUntilExit()
                if check.terminationStatus == 0 {
                    let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    let parts = out.split(separator: ".").compactMap { Int($0) }
                    if parts.count >= 2 && (parts[0] > 22 || (parts[0] == 22 && parts[1] >= 5)) {
                        let found = URL(fileURLWithPath: path)
                        cachedNodeBinaryURL = found
                        didResolveNodeBinary = true
                        return found
                    }
                }
            }
        }
        didResolveNodeBinary = true
        cachedNodeBinaryURL = nil
        return nil
    }

    private func hasEmbeddedServerRuntime() -> Bool {
        let fm = FileManager.default
        return resolveNodeBinaryURL() != nil &&
               fm.fileExists(atPath: embeddedServerEntryURL().path)
    }

    private func userDataDirectoryURL() -> URL {
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".gemini-cooperation", isDirectory: true)
    }

    private func appServerLogURL() -> URL {
        return userDataDirectoryURL().appendingPathComponent("logs/app-server.log")
    }

    private func ensureUserDataSetup() {
        let fm = FileManager.default
        let dataDir = userDataDirectoryURL()
        let logsDir = dataDir.appendingPathComponent("logs", isDirectory: true)
        try? fm.createDirectory(at: logsDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let userEnv = dataDir.appendingPathComponent(".env")
        let exampleEnv = embeddedServerRootURL().appendingPathComponent(".env.example")
        if !fm.fileExists(atPath: userEnv.path), fm.fileExists(atPath: exampleEnv.path) {
            try? fm.copyItem(at: exampleEnv, to: userEnv)
        }
    }

    private func renderBootLoadingHTML(subtitle: String, showRetry: Bool = false) -> String {
        let isDark = (UserDefaults.standard.string(forKey: "cooperationWindowTheme") ?? "light") == "dark"
        let isSong = (UserDefaults.standard.string(forKey: "cooperationWindowStyle") ?? "song") != "ink"
        let bg = isDark ? (isSong ? "#1B1C15" : "#0A0A0A") : (isSong ? "#F7F5EA" : "#F4EFE2")
        let fg = isDark ? "#ECE7D8" : "#1F2320"
        let muted = isDark ? "rgba(236,231,216,0.62)" : "rgba(31,35,32,0.58)"
        let accent = isSong ? "#9E7B2F" : "#B83B2A"
        let retryBtn = showRetry
            ? "<button onclick=\"location.href='http://127.0.0.1:3848/cooperation'\" style=\"margin-top:16px;padding:7px 18px;border-radius:8px;border:1px solid \(accent);background:transparent;color:\(fg);font-size:13px;cursor:pointer;\">重新连接</button>"
            : ""
        return """
        <!doctype html>
        <html lang="zh-CN">
        <head><meta charset="utf-8"><title>Gemini Cooperation</title></head>
        <body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:\(bg);color:\(fg);font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;-webkit-user-select:none;">
          <div style="width:10px;height:10px;border-radius:50%;background:\(accent);margin-bottom:14px;box-shadow:0 0 12px \(accent);"></div>
          <div style="font-size:15px;font-weight:500;letter-spacing:0.5px;">Gemini 协作</div>
          <div style="margin-top:6px;font-size:12.5px;color:\(muted);">\(subtitle)</div>
          \(retryBtn)
        </body>
        </html>
        """
    }

    private func probeHealth(port: Int, completion: @escaping (Bool) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/health") else {
            completion(false)
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 0.45)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { _, response, error in
            if error == nil, let http = response as? HTTPURLResponse, http.statusCode == 200 {
                completion(true)
            } else {
                completion(false)
            }
        }.resume()
    }

    private func bootstrapServerAndLoadUI() {
        let primaryPort = Int(cooperationURL.port ?? 3848)
        let fallbackPort = Int(fallbackCooperationURL.port ?? 3847)

        probeHealth(port: primaryPort) { [weak self] primaryAlive in
            guard let self else { return }
            if primaryAlive {
                DispatchQueue.main.async {
                    self.isEmbeddedServerOwned = false
                    self.serverStatusText = "外部服务已连接 (:\(primaryPort))"
                    self.serverReadyLoaded = true
                    self.webView.load(URLRequest(url: self.cooperationURL))
                }
                return
            }

            self.probeHealth(port: fallbackPort) { [weak self] fallbackAlive in
                guard let self else { return }
                if fallbackAlive && fallbackPort != primaryPort {
                    DispatchQueue.main.async {
                        self.isEmbeddedServerOwned = false
                        self.didFallbackToMainPort = true
                        self.cooperationURL = self.fallbackCooperationURL
                        self.serverStatusText = "外部服务已连接 (:\(fallbackPort))"
                        self.serverReadyLoaded = true
                        self.webView.load(URLRequest(url: self.cooperationURL))
                    }
                    return
                }

                // Resolve Node binary off the main thread so launch never freezes the UI
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    guard let self else { return }
                    let hasRuntime = self.hasEmbeddedServerRuntime()
                    DispatchQueue.main.async {
                        if hasRuntime {
                            self.serverRestartAttempts = 0
                            self.startEmbeddedServer()
                            self.pollUntilServerReady(attemptsRemaining: 55)
                        } else {
                            self.serverStatusText = "未检测到 Node 22+ 或本地服务 (:\(primaryPort))"
                            self.webView.loadHTMLString(
                                self.renderBootLoadingHTML(
                                    subtitle: "轻量版需要本机 Node.js ≥ 22.5（如 brew install node@22），或改用 standalone 独立版安装包。",
                                    showRetry: true
                                ),
                                baseURL: nil
                            )
                        }
                    }
                }
            }
        }
    }

    private func startEmbeddedServer() {
        let resolved = resolveActiveServerRoot()
        guard let nodeURL = resolveNodeBinaryURL(),
              FileManager.default.fileExists(atPath: resolved.entry.path) else { return }
        stopEmbeddedServer()
        ensureUserDataSetup()

        let logURL = appServerLogURL()
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        let logHandle = try? FileHandle(forWritingTo: logURL)
        logHandle?.seekToEndOfFile()
        embeddedServerLogHandle = logHandle

        let proc = Process()
        proc.executableURL = nodeURL
        proc.currentDirectoryURL = userDataDirectoryURL()

        let entryPath = resolved.entry.path
        if serverMode == "mcp" {
            proc.arguments = [entryPath, "--oauth", "--port", "3847", "--local-port", "3848"]
        } else {
            proc.arguments = [entryPath, "--cooperation-only", "--port", "3848"]
        }

        var env = ProcessInfo.processInfo.environment
        let basePath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:\(basePath)"
        env["LANG"] = "en_US.UTF-8"
        env["LC_ALL"] = "en_US.UTF-8"
        env["LC_CTYPE"] = "UTF-8"
        env["GEMINI_COOPERATION_ENV_FILE"] = userDataDirectoryURL().appendingPathComponent(".env").path
        env["GEMINI_COOPERATION_SHELL_VERSION"] = appShortVersion()
        env["GEMINI_COOPERATION_HOT_ACTIVE"] = resolved.isHot ? "1" : "0"
        if !resolved.hotBuild.isEmpty {
            env["GEMINI_COOPERATION_HOT_BUILD"] = resolved.hotBuild
        }
        proc.environment = env

        if let logHandle {
            proc.standardOutput = logHandle
            proc.standardError = logHandle
        }

        activeServerIsHot = resolved.isHot
        activeServerStartTime = Date().timeIntervalSince1970

        proc.terminationHandler = { [weak self] terminatedProc in
            DispatchQueue.main.async {
                guard let self else { return }
                try? self.embeddedServerLogHandle?.close()
                self.embeddedServerLogHandle = nil
                guard !self.isTerminatingApp, self.embeddedServerProcess === terminatedProc else { return }
                self.embeddedServerProcess = nil
                self.isEmbeddedServerOwned = false
                let code = terminatedProc.terminationStatus
                let uptime = Date().timeIntervalSince1970 - self.activeServerStartTime
                // Auto-rollback if a newly applied hot-server crashes within 6s of boot
                if self.activeServerIsHot && uptime < 6.0 {
                    let marker = self.hotServerRootURL().appendingPathComponent(".boot-failed")
                    try? "exit=\(code) uptime=\(uptime)\n".write(to: marker, atomically: true, encoding: .utf8)
                    self.activeServerIsHot = false
                    self.serverStatusText = "热更新版本启动异常，已自动回退内置版本…"
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                        guard let self, !self.isTerminatingApp else { return }
                        self.startEmbeddedServer()
                        self.pollUntilServerReady(attemptsRemaining: 40)
                    }
                    return
                }
                self.serverStatusText = "内置服务已退出 (code \(code))"
                if self.serverRestartAttempts < 3 {
                    self.serverRestartAttempts += 1
                    self.serverStatusText = "内置服务正在自动恢复 (\(self.serverRestartAttempts)/3)..."
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                        guard let self, !self.isTerminatingApp else { return }
                        self.startEmbeddedServer()
                        self.pollUntilServerReady(attemptsRemaining: 40)
                    }
                }
            }
        }

        do {
            try proc.run()
            embeddedServerProcess = proc
            isEmbeddedServerOwned = true
            let modeLabel = (serverMode == "mcp") ? "协作+MCP :3847/:3848" : "纯协作 :3848"
            serverStatusText = "正在启动内置服务（\(modeLabel)）..."
        } catch {
            serverStatusText = "内置服务启动失败: \(error.localizedDescription)"
            webView.loadHTMLString(
                renderBootLoadingHTML(subtitle: "内置服务启动失败：\(error.localizedDescription)", showRetry: true),
                baseURL: nil
            )
        }
    }

    private func stopEmbeddedServer() {
        guard let proc = embeddedServerProcess else { return }
        embeddedServerProcess = nil
        isEmbeddedServerOwned = false
        if proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(0.9)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
        }
        try? embeddedServerLogHandle?.close()
        embeddedServerLogHandle = nil
    }

    private func pollUntilServerReady(attemptsRemaining: Int) {
        let port = Int(cooperationURL.port ?? 3848)
        probeHealth(port: port) { [weak self] ok in
            guard let self else { return }
            DispatchQueue.main.async {
                if ok {
                    let modeLabel = (self.serverMode == "mcp") ? "协作+MCP :3847/:3848" : "纯协作 :3848"
                    self.serverStatusText = self.isEmbeddedServerOwned
                        ? "内置服务运行中（\(modeLabel)）"
                        : "外部服务已连接 (:\(port))"
                    self.serverReadyLoaded = true
                    self.webView.load(URLRequest(url: self.cooperationURL))
                } else if attemptsRemaining > 0 && !self.isTerminatingApp {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                        self?.pollUntilServerReady(attemptsRemaining: attemptsRemaining - 1)
                    }
                } else {
                    self.serverStatusText = "内置服务启动超时 (:\(port))"
                    self.webView.loadHTMLString(
                        self.renderBootLoadingHTML(
                            subtitle: "本地服务启动超时，可点击“查看内置服务日志”排查或重试连接。",
                            showRetry: true
                        ),
                        baseURL: nil
                    )
                }
            }
        }
    }

    private func isLaunchAtLoginEnabled() -> Bool {
        if #available(macOS 13.0, *) {
            return SMAppService.mainApp.status == .enabled
        }
        return false
    }

    @objc private func toggleLaunchAtLogin() {
        if #available(macOS 13.0, *) {
            do {
                if SMAppService.mainApp.status == .enabled {
                    try SMAppService.mainApp.unregister()
                } else {
                    try SMAppService.mainApp.register()
                }
                launchAtLoginMenuItem?.state = isLaunchAtLoginEnabled() ? .on : .off
            } catch {
                let alert = NSAlert()
                alert.messageText = "开机自启设置提示"
                alert.informativeText = "请先将 Gemini Cooperation.app 放入 /Applications（应用程序）目录后再开启开机自启。\n\n详情：\(error.localizedDescription)"
                alert.addButton(withTitle: "好")
                alert.runModal()
            }
        }
    }

    @objc private func toggleDockIcon() {
        showDockIcon.toggle()
        UserDefaults.standard.set(showDockIcon, forKey: "showDockIcon")
        NSApp.setActivationPolicy(showDockIcon ? .regular : .accessory)
        dockMenuItem?.state = showDockIcon ? .on : .off
        showPanel()
    }

    @objc private func selectCooperationOnlyMode() {
        guard serverMode != "cooperation" else { return }
        serverMode = "cooperation"
        UserDefaults.standard.set(serverMode, forKey: "cooperationServerMode")
        restartEmbeddedServerAction()
    }

    @objc private func selectMcpMode() {
        guard serverMode != "mcp" else { return }
        serverMode = "mcp"
        UserDefaults.standard.set(serverMode, forKey: "cooperationServerMode")
        restartEmbeddedServerAction()
    }

    @objc private func restartEmbeddedServerAction() {
        serverRestartAttempts = 0
        serverReadyLoaded = false
        didFallbackToMainPort = false
        cooperationURL = makeCooperationURL()
        webView.loadHTMLString(renderBootLoadingHTML(subtitle: "正在切换并重启协作引擎…"), baseURL: nil)
        if hasEmbeddedServerRuntime() {
            startEmbeddedServer()
            pollUntilServerReady(attemptsRemaining: 55)
        } else {
            bootstrapServerAndLoadUI()
        }
    }

    @objc private func openDataDirectory() {
        ensureUserDataSetup()
        NSWorkspace.shared.open(userDataDirectoryURL())
    }

    @objc private func openServerLogFile() {
        ensureUserDataSetup()
        let logURL = appServerLogURL()
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        NSWorkspace.shared.open(logURL)
    }

    @objc private func showAboutPanel() {
        NSApp.activate(ignoringOtherApps: true)
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: "Gemini Cooperation",
            .credits: NSAttributedString(
                string: "面向 macOS 的 Gemini 桌面协作面板与本地智能工作台\n支持宋韵工笔 / 水墨双美学主题、多平台额度监控、40+ 全球 AI 热点、提示词与会话归档及可选 Mac MCP 协同。",
                attributes: [
                    .font: NSFont.systemFont(ofSize: 11),
                    .foregroundColor: NSColor.secondaryLabelColor
                ]
            )
        ])
    }

    // Register global hotkeys:
    // 1) Command + Shift + G -> Toggle Cooperation floating panel
    // 2) Command + Shift + R -> Quote current selection into Cooperation input
    private func registerGlobalHotKeys() {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return noErr }
                var hkID = EventHotKeyID()
                let status = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hkID
                )
                let delegate = Unmanaged<AppDelegate>.fromOpaque(userData).takeUnretainedValue()
                let id = (status == noErr) ? hkID.id : 1
                DispatchQueue.main.async {
                    if id == 2 {
                        delegate.quoteSelectionToCooperation()
                    } else if id == 3 {
                        delegate.captureErrorToCooperation()
                    } else if id == 4 {
                        delegate.captureRegionScreenshotToCooperation()
                    } else {
                        delegate.togglePanel()
                    }
                }
                return noErr
            },
            1,
            &eventType,
            selfPtr,
            nil
        )

        let modifiers = UInt32(cmdKey | shiftKey)
        let toggleID = EventHotKeyID(signature: OSType(0x47434D50), id: 1) // 'GCMP'
        RegisterEventHotKey(UInt32(kVK_ANSI_G), modifiers, toggleID, GetApplicationEventTarget(), 0, &hotKeyToggleRef)

        let quoteID = EventHotKeyID(signature: OSType(0x47434D50), id: 2)
        RegisterEventHotKey(UInt32(kVK_ANSI_R), modifiers, quoteID, GetApplicationEventTarget(), 0, &hotKeyQuoteRef)

        let errorID = EventHotKeyID(signature: OSType(0x47434D50), id: 3)
        RegisterEventHotKey(UInt32(kVK_ANSI_E), modifiers, errorID, GetApplicationEventTarget(), 0, &hotKeyErrorRef)

        let shotID = EventHotKeyID(signature: OSType(0x47434D50), id: 4)
        RegisterEventHotKey(UInt32(kVK_ANSI_S), modifiers, shotID, GetApplicationEventTarget(), 0, &hotKeyShotRef)
    }

    @objc private func captureErrorToCooperation() {
        let pb = NSPasteboard.general
        let savedClipboard = snapshotPasteboard(pb)
        let trusted = AXIsProcessTrusted()

        if trusted {
            postKeyPress(keyCode: CGKeyCode(kVK_ANSI_C), flags: .maskCommand)
        }

        let delay: TimeInterval = trusted ? 0.18 : 0.02
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            let rawText = pb.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            // Restore original clipboard cleanly after grabbing selection
            if trusted && !savedClipboard.isEmpty {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                    self.restorePasteboard(pb, snapshot: savedClipboard)
                }
            }
            self.showPanel()
            guard !rawText.isEmpty else { return }
            if let data = try? JSONSerialization.data(withJSONObject: ["text": rawText]),
               let jsonStr = String(data: data, encoding: .utf8) {
                let js = "window.__injectErrorToQueue && window.__injectErrorToQueue(\(jsonStr).text);"
                self.webView?.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    @objc private func captureRegionScreenshotToCooperation() {
        let tmpFile = NSTemporaryDirectory() + "gemini-cooperation-shot-\(Int(Date().timeIntervalSince1970)).png"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-i", "-x", tmpFile]
            do {
                try proc.run()
                proc.waitUntilExit()
            } catch {
                return
            }
            guard proc.terminationStatus == 0,
                  let imgData = try? Data(contentsOf: URL(fileURLWithPath: tmpFile)),
                  !imgData.isEmpty else {
                try? FileManager.default.removeItem(atPath: tmpFile)
                return
            }
            try? FileManager.default.removeItem(atPath: tmpFile)
            let b64 = imgData.base64EncodedString()
            let fileName = "region-\(Int(Date().timeIntervalSince1970) % 100000).png"
            DispatchQueue.main.async {
                guard let self else { return }
                self.showPanel()
                if let data = try? JSONSerialization.data(withJSONObject: ["b64": b64, "name": fileName]),
                   let jsonStr = String(data: data, encoding: .utf8) {
                    let js = "window.__injectScreenshotBase64 && window.__injectScreenshotBase64(\(jsonStr).b64, \(jsonStr).name);"
                    self.webView?.evaluateJavaScript(js, completionHandler: nil)
                }
            }
        }
    }

    @objc private func quoteSelectionToCooperation() {
        let pb = NSPasteboard.general
        let prevChangeCount = pb.changeCount
        let trusted = AXIsProcessTrusted()

        if trusted {
            postKeyPress(keyCode: CGKeyCode(kVK_ANSI_C), flags: .maskCommand)
        }

        let delay: TimeInterval = trusted ? 0.16 : 0.02
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            let rawText = pb.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let copiedFresh = pb.changeCount != prevChangeCount
            self.logPaste("quoteSelection trusted=\(trusted) copiedFresh=\(copiedFresh) len=\(rawText.count)")
            guard !rawText.isEmpty else {
                self.showPanel()
                return
            }
            let quotedLines = rawText
                .components(separatedBy: .newlines)
                .map { "> \($0)" }
                .joined(separator: "\n") + "\n\n"

            self.showPanel()
            if let data = try? JSONSerialization.data(withJSONObject: ["text": quotedLines]),
               let jsonStr = String(data: data, encoding: .utf8) {
                let js = "window.__injectQuoteToQueue && window.__injectQuoteToQueue(\(jsonStr).text);"
                self.webView?.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    @objc private func toggleReplyNotify() {
        replyNotifyEnabled.toggle()
        UserDefaults.standard.set(replyNotifyEnabled, forKey: "replyNotifyEnabled")
        notifyMenuItem.state = replyNotifyEnabled ? .on : .off
    }

    private func startReplyCompletionMonitor() {
        monitorTimer?.invalidate()
        // Pre-warm sidebar AX button cache once shortly after launch so first click is ~2ms
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self, AXIsProcessTrusted(),
                  let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else { return }
            let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
            let (focused, all) = self.getGeminiWindows(appEl)
            if let win = focused ?? all.first {
                _ = self.collectVisibleSidebarConversationButtons(win)
            }
        }
        monitorTimer = Timer.scheduledTimer(withTimeInterval: 6.0, repeats: true) { [weak self] _ in
            self?.pollGeminiReplyCompletion()
        }
        quotaPassiveTimer?.invalidate()
        quotaPassiveTimer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.monitorQueue.async {
                self.maybePassiveReadGeminiQuota()
            }
        }
    }

    private func pollGeminiReplyCompletion() {
        guard replyNotifyEnabled, !isPollingBusy else { return }
        sidebarCacheLock.lock()
        let userBusy = activeUserActionCount > 0
        sidebarCacheLock.unlock()
        if userBusy { return }
        // No need to poll for reply-complete desktop notification while Gemini.app is already frontmost
        if !wasGeminiBusy && NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.google.GeminiMacOS" {
            return
        }
        isPollingBusy = true
        monitorQueue.async { [weak self] in
            guard let self else { return }
            defer { self.isPollingBusy = false }
            let fast = self.fastFocusedWindowBusyCheck()
            let running = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first != nil
            let busy = fast.busy
            let title = fast.sessionTitle.trimmingCharacters(in: .whitespacesAndNewlines)

            if !running {
                self.wasGeminiBusy = false
                self.consecutiveIdleChecks = 0
                return
            }

            if busy {
                self.wasGeminiBusy = true
                self.consecutiveIdleChecks = 0
                if !title.isEmpty {
                    self.lastBusySessionTitle = title
                }
                return
            }

            if self.wasGeminiBusy {
                self.consecutiveIdleChecks += 1
                if self.consecutiveIdleChecks >= 1 {
                    let finishedTitle = self.lastBusySessionTitle.isEmpty ? "当前会话" : self.lastBusySessionTitle
                    self.wasGeminiBusy = false
                    self.consecutiveIdleChecks = 0
                    self.pendingQuotaRefreshAfterReply = true
                    DispatchQueue.main.async {
                        let frontId = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
                        if !self.replyNotifySkipFrontmost || frontId != "com.google.GeminiMacOS" {
                            self.postReplyCompleteNotification(sessionTitle: finishedTitle)
                        }
                    }
                }
            }
        }
    }

    private func activateGeminiApp() {
        let geminiBundleId = "com.google.GeminiMacOS"
        if let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: geminiBundleId).first {
            if #available(macOS 14.0, *) {
                NSApp.yieldActivation(to: geminiApp)
                geminiApp.activate()
            } else {
                geminiApp.activate(options: [.activateIgnoringOtherApps])
            }
        } else {
            let openCfg = NSWorkspace.OpenConfiguration()
            openCfg.activates = true
            NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: "/Applications/Gemini.app"), configuration: openCfg, completionHandler: nil)
        }
    }

    @objc private func hudBannerClicked() {
        let action = hudBannerAction
        dismissAppIconBanner()
        action?()
    }

    private func dismissAppIconBanner() {
        hudBannerTimer?.invalidate()
        hudBannerTimer = nil
        hudBannerPanel?.orderOut(nil)
        hudBannerPanel = nil
        hudBannerAction = nil
    }

    /// Native macOS floating notification banner using our own App Icon (never falls back to Script Editor white scroll icon).
    private func showAppIconBanner(title: String, body: String, onClick: @escaping () -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.dismissAppIconBanner()
            let width: CGFloat = 340
            let height: CGFloat = 76
            let screen = NSScreen.main ?? NSScreen.screens.first
            let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            let frame = NSRect(x: vf.maxX - width - 16, y: vf.maxY - height - 16, width: width, height: height)

            let banner = NSPanel(
                contentRect: frame,
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            banner.level = .statusBar
            banner.collectionBehavior = [.canJoinAllSpaces, .transient, .ignoresCycle]
            banner.isOpaque = false
            banner.backgroundColor = .clear
            banner.hasShadow = true

            let effectView = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
            effectView.material = .hudWindow
            effectView.state = .active
            effectView.wantsLayer = true
            effectView.layer?.cornerRadius = 14
            effectView.layer?.masksToBounds = true
            effectView.layer?.borderWidth = 0.8
            effectView.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.35).cgColor

            let iconView = NSImageView(frame: NSRect(x: 14, y: 16, width: 44, height: 44))
            iconView.image = NSApp.applicationIconImage
            iconView.imageScaling = .scaleProportionallyUpOrDown
            effectView.addSubview(iconView)

            let titleField = NSTextField(labelWithString: title)
            titleField.frame = NSRect(x: 68, y: 42, width: width - 82, height: 20)
            titleField.font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
            titleField.lineBreakMode = .byTruncatingTail
            effectView.addSubview(titleField)

            let bodyField = NSTextField(labelWithString: body)
            bodyField.frame = NSRect(x: 68, y: 14, width: width - 82, height: 26)
            bodyField.font = NSFont.systemFont(ofSize: 12, weight: .regular)
            bodyField.textColor = .secondaryLabelColor
            bodyField.lineBreakMode = .byTruncatingTail
            bodyField.maximumNumberOfLines = 2
            effectView.addSubview(bodyField)

            let clickBtn = NSButton(frame: NSRect(x: 0, y: 0, width: width, height: height))
            clickBtn.title = ""
            clickBtn.isBordered = false
            clickBtn.isTransparent = true
            clickBtn.target = self
            clickBtn.action = #selector(self.hudBannerClicked)
            effectView.addSubview(clickBtn)

            banner.contentView = effectView
            banner.alphaValue = 0
            banner.orderFrontRegardless()
            self.hudBannerPanel = banner
            self.hudBannerAction = onClick

            NSSound(named: NSSound.Name("Glass"))?.play()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                banner.animator().alphaValue = 1.0
            }
            self.hudBannerTimer = Timer.scheduledTimer(withTimeInterval: 4.5, repeats: false) { [weak self] _ in
                self?.dismissAppIconBanner()
            }
        }
    }

    private func postReplyCompleteNotification(sessionTitle: String) {
        let safeBody = "会话「\(sessionTitle)」已生成完毕，点击返回查看"
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            guard let self else { return }
            let canUseUN = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
            if canUseUN {
                let content = UNMutableNotificationContent()
                content.title = "Gemini 回复已完成"
                content.body = safeBody
                content.sound = .default
                let req = UNNotificationRequest(identifier: "gemini_reply_\(UUID().uuidString)", content: content, trigger: nil)
                center.add(req, withCompletionHandler: nil)
            } else {
                // Use our own native App-Icon floating banner instead of osascript (Script Editor scroll icon)
                self.showAppIconBanner(title: "Gemini 回复已完成", body: safeBody) { [weak self] in
                    self?.activateGeminiApp()
                }
            }
            self.logPaste("replyCompleteNotify session=\(sessionTitle) unAuthorized=\(canUseUN)")
        }
    }

    private func postLowQuotaNotification(title: String, body: String) {
        let safeTitle = title.isEmpty ? "额度预警" : title
        let safeBody = body.isEmpty ? "检测到有模型额度低于预警阈值，请及时切换池或账号。" : body
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            guard let self else { return }
            let canUseUN = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
            if canUseUN {
                let content = UNMutableNotificationContent()
                content.title = safeTitle
                content.body = safeBody
                content.sound = .default
                let req = UNNotificationRequest(identifier: "quota_alert_\(UUID().uuidString)", content: content, trigger: nil)
                center.add(req, withCompletionHandler: nil)
            } else {
                self.showAppIconBanner(title: safeTitle, body: safeBody) { [weak self] in
                    self?.showPanel()
                }
            }
            self.logPaste("lowQuotaNotify title=\(safeTitle) unAuthorized=\(canUseUN)")
        }
    }

    // MARK: - UNUserNotificationCenterDelegate
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        if #available(macOS 11.0, *) {
            completionHandler([.banner, .sound])
        } else {
            completionHandler([.alert, .sound])
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let id = response.notification.request.identifier
        DispatchQueue.main.async { [weak self] in
            if id.hasPrefix("quota_alert_") {
                self?.showPanel()
            } else {
                self?.activateGeminiApp()
            }
        }
        completionHandler()
    }

    @objc private func statusItemClicked(_ sender: NSStatusBarButton) {
        if let event = NSApp.currentEvent, event.type == .rightMouseUp {
            statusItem.menu = buildContextMenu()
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
        } else {
            togglePanel()
        }
    }

    @objc private func togglePanel() {
        if panel.isVisible && panel.isKeyWindow {
            panel.orderOut(nil)
        } else if panel.isVisible {
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
        } else {
            showPanel()
        }
    }

    private func showPanel() {
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
    }

    private func applyWindowPinBehavior() {
        panel.isFloatingPanel = isPinnedOnTop
        panel.level = isPinnedOnTop ? .floating : .normal
        panel.collectionBehavior = isPinnedOnTop
            ? [.canJoinAllSpaces, .fullScreenAuxiliary]
            : [.moveToActiveSpace]
        pinMenuItem?.state = isPinnedOnTop ? .on : .off
    }

    @objc private func togglePinOnTop() {
        isPinnedOnTop.toggle()
        UserDefaults.standard.set(isPinnedOnTop, forKey: "isPinnedOnTop")
        applyWindowPinBehavior()
    }

    @objc private func reloadWebView() {
        didFallbackToMainPort = false
        cooperationURL = makeCooperationURL()
        if !serverReadyLoaded {
            bootstrapServerAndLoadUI()
        } else {
            webView.load(URLRequest(url: cooperationURL))
        }
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(cooperationURL)
    }

    @objc private func openAccessibilitySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openNotificationSettings() {
        let primary = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")
        let fallback = URL(string: "x-apple.systempreferences:com.apple.preference.notifications")
        if let primary, NSWorkspace.shared.open(primary) {
            return
        }
        if let fallback {
            NSWorkspace.shared.open(fallback)
        }
    }

    @objc private func openOnboardingWizardAction() {
        showPanel()
        webView?.evaluateJavaScript("window.__openOnboardingWizard && window.__openOnboardingWizard();", completionHandler: nil)
    }

    private func appShortVersion() -> String {
        return (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.5.1"
    }

    private func isSparkleAvailable() -> Bool {
        #if SPARKLE_ENABLED
        return true
        #else
        return false
        #endif
    }

    private func pushPermissionsStatusToWeb(reqId: String) {
        let axTrusted = AXIsProcessTrusted()
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            guard let self else { return }
            let notifStatus: String
            switch settings.authorizationStatus {
            case .authorized: notifStatus = "authorized"
            case .provisional: notifStatus = "provisional"
            case .denied: notifStatus = "denied"
            case .notDetermined: notifStatus = "notDetermined"
            @unknown default: notifStatus = "unknown"
            }
            let payload: [String: Any] = [
                "ok": true,
                "isNativeApp": true,
                "accessibility": axTrusted,
                "notifications": notifStatus,
                "launchAtLogin": self.isLaunchAtLoginEnabled(),
                "serverMode": self.serverMode,
                "appVersion": self.appShortVersion(),
                "sparkleEnabled": self.isSparkleAvailable(),
                "autoCheckUpdates": self.autoCheckUpdatesEnabled,
            ]
            if !reqId.isEmpty {
                self.sendNativeBridgeResult(callbackName: "__onNativePermissionsStatus", reqId: reqId, payload: payload)
            } else {
                DispatchQueue.main.async {
                    guard let data = try? JSONSerialization.data(withJSONObject: payload),
                          let jsonStr = String(data: data, encoding: .utf8) else { return }
                    self.webView?.evaluateJavaScript("window.__onNativePermissionsStatus && window.__onNativePermissionsStatus('', \(jsonStr));", completionHandler: nil)
                }
            }
        }
    }

    private func maybeAutoCheckForUpdates() {
        guard autoCheckUpdatesEnabled else { return }
        #if SPARKLE_ENABLED
        return // Sparkle manages scheduled checks automatically
        #else
        let lastTs = UserDefaults.standard.double(forKey: "lastUpdateCheckEpoch")
        let nowTs = Date().timeIntervalSince1970
        if nowTs - lastTs < 86400 { return }
        performFallbackUpdateCheck(interactive: false, reqId: "")
        #endif
    }

    @objc private func checkForUpdatesAction() {
        #if SPARKLE_ENABLED
        if let controller = sparkleUpdaterController {
            NSApp.activate(ignoringOtherApps: true)
            controller.checkForUpdates(nil)
            return
        }
        #endif
        performFallbackUpdateCheck(interactive: true, reqId: "")
    }

    private func performFallbackUpdateCheck(interactive: Bool, reqId: String) {
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "lastUpdateCheckEpoch")
        var comps = URLComponents(url: cooperationURL, resolvingAgainstBaseURL: false)
        comps?.path = "/api/cooperation/updates/check"
        comps?.query = nil
        guard let url = comps?.url else { return }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10.0)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { [weak self] data, _, error in
            guard let self else { return }
            var result: [String: Any] = [
                "ok": false,
                "status": "offline",
                "has_update": false,
                "current_version": self.appShortVersion(),
                "message": error?.localizedDescription ?? "无法连接本地服务检查更新",
            ]
            if let data,
               let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                result = parsed
            }
            if !reqId.isEmpty {
                self.sendNativeBridgeResult(callbackName: "__onNativeUpdateCheckResult", reqId: reqId, payload: result)
            }
            let hasUpdate = (result["has_update"] as? Bool) ?? false
            let msg = (result["message"] as? String) ?? "检查更新完成"
            let latestVer = (result["latest_version"] as? String) ?? ""
            let dlUrlStr = (result["download_url"] as? String) ?? (result["releases_url"] as? String) ?? ""
            let notes = (result["notes"] as? String) ?? ""

            DispatchQueue.main.async {
                if hasUpdate {
                    NSApp.activate(ignoringOtherApps: true)
                    let alert = NSAlert()
                    alert.messageText = "发现新版本 v\(latestVer)"
                    alert.informativeText = notes.isEmpty ? msg : "\(msg)\n\n\(notes)"
                    alert.addButton(withTitle: "前往下载安装包")
                    alert.addButton(withTitle: "稍后提醒")
                    if alert.runModal() == .alertFirstButtonReturn, let u = URL(string: dlUrlStr) {
                        NSWorkspace.shared.open(u)
                    }
                } else if interactive && reqId.isEmpty {
                    NSApp.activate(ignoringOtherApps: true)
                    let alert = NSAlert()
                    alert.messageText = "检查更新"
                    alert.informativeText = msg
                    alert.addButton(withTitle: "好")
                    alert.runModal()
                }
            }
        }.resume()
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: - Native Bridge: Paste & Busy Detection (WKScriptMessageHandler)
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
            sidebarCacheLock.lock(); activeUserActionCount += 1; sidebarCacheLock.unlock()
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                self.switchToGeminiConversation(
                    targetKey: targetKey,
                    targetTitle: targetTitle,
                    targetConvId: targetConvId,
                    createNewChat: createNewChat,
                    verifyAfterSwitch: false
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
                            // Wait 14ms for SwiftUI/AppKit to enable `send_button` after AXValue mutation
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.014) { [weak self] in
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
                                    self.logPaste("reqId=\(reqId) directAX sendBtn unavailable (enabled=\(postSnap.sendEnabled)), falling back to Return")
                                    runClipboardFallback(true)
                                    return
                                }
                                let pressErr = AXUIElementPerformAction(sendBtn, kAXPressAction as CFString)
                                let verifyCleared: (_ attempt: Int) -> Void = { attempt in
                                    let afterVal = self.axStringAttr(composer, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                                    if afterVal.isEmpty {
                                        self.recordNativeSendSuccess(actualKey)
                                        let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                        self.logPaste("sent ok directAX=true pressErr=\(pressErr.rawValue) attempt=\(attempt) textLen=\(text.count) elapsedMs=\(elapsedMs)")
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
                                    } else if attempt == 1 {
                                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.075) { [weak self] in
                                            guard let self else { return }
                                            let afterVal2 = self.axStringAttr(composer, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                                            if afterVal2.isEmpty {
                                                self.recordNativeSendSuccess(actualKey)
                                                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                                self.logPaste("sent ok directAX=true pressErr=\(pressErr.rawValue) attempt=2 textLen=\(text.count) elapsedMs=\(elapsedMs)")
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
                                            } else {
                                                let stCheck = self.inspectComposerInWindow(win)
                                                if stCheck.busy && !stCheck.awaitingApproval && pressErr == .success {
                                                    // We already verified Gemini was IDLE before AXPress(send_button).
                                                    // Transitioning to busy (generating) right after pressErr=0 proves the message WAS submitted
                                                    // even if SwiftUI's AXTextArea value attribute lags behind clearing.
                                                    _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
                                                    self.recordNativeSendSuccess(actualKey)
                                                    let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - pasteStartTs) * 1000)
                                                    self.logPaste("sent ok directAX=true confirmedByBusy=true pressErr=\(pressErr.rawValue) textLen=\(text.count) elapsedMs=\(elapsedMs)")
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
                                                } else if stCheck.busy {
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
                                                } else {
                                                    self.logPaste("reqId=\(reqId) directAX AXPress did not clear composer (pressErr=\(pressErr.rawValue)), activating + Return")
                                                    runClipboardFallback(true)
                                                }
                                            }
                                        }
                                    }
                                }
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.028) {
                                    verifyCleared(1)
                                }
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
                self.switchToGeminiConversation(targetKey: "", targetTitle: "", targetConvId: "", createNewChat: true) { outcome in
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
                    verifyAfterSwitch: true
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
                            "session_mismatch": true,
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
    private func readGeminiLiveAtMentions(query: String) -> [[String: String]] {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return []
        }
        sidebarCacheLock.lock()
        let busyNow = pasteInFlight || activeUserActionCount > 0
        sidebarCacheLock.unlock()
        if busyNow { return [] }

        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first,
              !axBoolAttr(win, kAXMinimizedAttribute as String, defaultValue: false) else {
            return []
        }
        let snap = inspectComposerInWindow(win)
        guard !snap.busy, !snap.composerHasText, let comp = snap.composerElement else {
            return []
        }

        AXUIElementSetMessagingTimeout(comp, 0.22)
        let probeText = "@" + query
        guard AXUIElementSetAttributeValue(comp, kAXValueAttribute as CFString, probeText as CFTypeRef) == .success else {
            return []
        }
        Thread.sleep(forTimeInterval: 0.22)

        var results: [[String: String]] = []
        var seenNames = Set<String>()
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var popover: AXUIElement? = nil
        var visited = 0
        while !stack.isEmpty && visited < 160 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == "AXPopover" {
                popover = el
                break
            }
            if depth < 6 && role != (kAXOutlineRole as String) && role != (kAXStaticTextRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let ch = chRef as? [AXUIElement] {
                    for c in ch.reversed() { stack.append((c, depth + 1)) }
                }
            }
        }

        if let pop = popover {
            var pStack: [(AXUIElement, Int)] = [(pop, 0)]
            var pVisited = 0
            while !pStack.isEmpty && pVisited < 240 {
                let (el, d) = pStack.removeLast()
                pVisited += 1
                let role = axStringAttr(el, kAXRoleAttribute as String)
                if role == (kAXButtonRole as String) {
                    let rawDesc = axStringAttr(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                    let rawTitle = axStringAttr(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                    let source = rawDesc.isEmpty ? rawTitle : rawDesc
                    if !source.isEmpty {
                        // Gemini.app formats each AXButton description as: "<name>, <description>, <category>"
                        let parts = source.components(separatedBy: ", ").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                        let name = parts.first ?? source
                        let kind = parts.count >= 3 ? (parts.last ?? "Gemini") : "Gemini"
                        let desc = parts.count >= 3
                            ? parts[1..<(parts.count - 1)].joined(separator: ", ")
                            : (parts.count == 2 ? parts[1] : "")
                        let key = name.lowercased()
                        if !name.isEmpty && !seenNames.contains(key) {
                            seenNames.insert(key)
                            results.append([
                                "name": name,
                                "desc": String(desc.prefix(80)),
                                "kind": kind,
                            ])
                        }
                    }
                }
                if d < 10 {
                    var chRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                       let ch = chRef as? [AXUIElement] {
                        for c in ch.reversed() { pStack.append((c, d + 1)) }
                    }
                }
            }
        }

        // Always restore composer cleanly back to empty string
        _ = AXUIElementSetAttributeValue(comp, kAXValueAttribute as CFString, "" as CFTypeRef)
        logPaste("fetchGeminiMentions query=\(query) count=\(results.count)")
        return results
    }

    /// Detect if Gemini.app opened an @mention autocomplete popover/list matching `mentionName` and select it to lock the native chip.
    private func selectMentionPopoverItemIfVisible(_ appEl: AXUIElement, mentionName: String) -> Bool {
        let needle = mentionName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return false }
        let (focused, all) = getGeminiWindows(appEl, includeDialogs: true)
        var roots: [AXUIElement] = []
        // Prioritize floating/popover/dialog windows first
        for w in all {
            let sr = axStringAttr(w, kAXSubroleAttribute as String)
            if sr == (kAXDialogSubrole as String) || sr == "AXFloatingWindow" || sr == "AXUnknown" {
                roots.append(w)
            }
        }
        if let f = focused, !roots.contains(where: { CFEqual($0, f) }) {
            roots.append(f)
        }
        for root in roots {
            var stack: [(AXUIElement, Int)] = [(root, 0)]
            var visited = 0
            while !stack.isEmpty && visited < 260 {
                let (el, depth) = stack.removeLast()
                visited += 1
                let role = axStringAttr(el, kAXRoleAttribute as String)
                if role == (kAXOutlineRole as String) { continue }
                let axId = axStringAttr(el, "AXIdentifier")
                if axId.hasPrefix("sidebar.") || axId.hasPrefix("tab_stop") { continue }

                if role == "AXPopover" || role == (kAXMenuRole as String) || role == (kAXListRole as String) || role == (kAXTableRole as String) {
                    // Walk inside the popover/menu/list for a matching item
                    var pStack: [(AXUIElement, Int)] = [(el, 0)]
                    var pVisited = 0
                    while !pStack.isEmpty && pVisited < 120 {
                        let (pel, pd) = pStack.removeLast()
                        pVisited += 1
                        let pRole = axStringAttr(pel, kAXRoleAttribute as String)
                        if pRole == (kAXButtonRole as String) || pRole == (kAXMenuItemRole as String) || pRole == (kAXRowRole as String) || pRole == (kAXCellRole as String) {
                            let joined = [
                                axStringAttr(pel, kAXTitleAttribute as String),
                                axStringAttr(pel, kAXDescriptionAttribute as String),
                                axStringAttr(pel, kAXValueAttribute as String),
                            ].joined(separator: " ").lowercased()
                            if joined.contains(needle) {
                                if AXUIElementPerformAction(pel, kAXPressAction as CFString) == .success {
                                    return true
                                }
                                if let f = axFrame(pel), f.width > 6 && f.height > 6 {
                                    let pt = CGPoint(x: f.midX, y: f.midY)
                                    if let d = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
                                       let u = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
                                        d.post(tap: .cghidEventTap)
                                        usleep(20_000)
                                        u.post(tap: .cghidEventTap)
                                        return true
                                    }
                                }
                            }
                        }
                        if pd < 6 {
                            var chRef: CFTypeRef?
                            if AXUIElementCopyAttributeValue(pel, kAXChildrenAttribute as CFString, &chRef) == .success,
                               let ch = chRef as? [AXUIElement] {
                                for c in ch.reversed() { pStack.append((c, pd + 1)) }
                            }
                        }
                    }
                }
                if depth < 7 && role != (kAXStaticTextRole as String) {
                    var chRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                       let ch = chRef as? [AXUIElement] {
                        for c in ch.reversed() { stack.append((c, depth + 1)) }
                    }
                }
            }
        }
        return false
    }

    private func pasteImagesSequentially(pb: NSPasteboard, images: [NSImage], index: Int, completion: @escaping () -> Void) {
        if index >= images.count {
            completion()
            return
        }
        pb.clearContents()
        pb.writeObjects([images[index]])
        postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
        logPaste("posted image \(index + 1)/\(images.count) Cmd+V")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            self?.pasteImagesSequentially(pb: pb, images: images, index: index + 1, completion: completion)
        }
    }

    private struct ComposerSnapshot {
        var busy: Bool = false
        var awaitingApproval: Bool = false
        var matchedLabel: String = ""
        var composerElement: AXUIElement? = nil
        var composerHasText: Bool = false
        var hasUploading: Bool = false
        var sendEnabled: Bool = false
        var sendButton: AXUIElement? = nil
    }

    /// Forward-order DFS targeting Gemini.app's composer region (nodes ~20-35, depth <= 8),
    /// immune to long 1000+ node chat histories that sit later in the AX tree!
    private func inspectComposerInWindow(_ win: AXUIElement) -> ComposerSnapshot {
        AXUIElementSetMessagingTimeout(win, 0.2)
        var snap = ComposerSnapshot()
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        var modelSelectorFrame: CGRect? = nil
        var composerButtons: [(el: AXUIElement, frame: CGRect, labels: [String], id: String, enabled: Bool)] = []

        while !stack.isEmpty && visited < 110 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXOutlineRole as String) || role == (kAXTableRole as String) || role == (kAXListRole as String) || role == "AXWebArea" { continue }

            if role == (kAXButtonRole as String) || role == "AXCheckBox" {
                let enabled = axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true)
                let id = axStringAttr(el, kAXIdentifierAttribute as String)
                let t = axStringAttr(el, kAXTitleAttribute as String)
                let d = axStringAttr(el, kAXDescriptionAttribute as String)
                let h = axStringAttr(el, kAXHelpAttribute as String)
                let labels = [t, d, h, id]

                if enabled {
                    for label in labels where isStopGenerationLabel(label) {
                        snap.busy = true
                        snap.matchedLabel = label
                    }
                    // CRITICAL: exclude `tab_stop_*` (e.g. `tab_stop_model_selector`), whose name contains "stop"!
                    let idLow = id.lowercased()
                    if !idLow.contains("tab_stop") &&
                       (idLow == "cancel_button" || idLow == "stop_button" || idLow.contains("stop_generat") || idLow.contains("stop_stream") || idLow.contains("stop_response")) {
                        snap.busy = true
                        snap.matchedLabel = id
                    }
                }

                let joined = labels.joined(separator: " ").lowercased()
                if id == "tab_stop_model_selector" || joined.contains("选择模型") || joined.contains("model") {
                    if let f = axFrame(el) {
                        modelSelectorFrame = f
                    }
                } else if !snap.busy && (joined.contains("send") || joined.contains("submit") || joined.contains("发送") || joined.contains("提交")) {
                    if enabled {
                        snap.sendEnabled = true
                        snap.sendButton = el
                    } else if snap.sendButton == nil {
                        snap.sendButton = el
                    }
                }

                if depth <= 7, let f = axFrame(el), f.width > 12 && f.height > 12 {
                    composerButtons.append((el, f, labels, id, enabled))
                }
            } else if role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) {
                let enabled = axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true)
                let d = axStringAttr(el, kAXDescriptionAttribute as String).lowercased()
                let h = axStringAttr(el, kAXHelpAttribute as String).lowercased()
                let isRealComposer = d.contains("gemini") || d.contains("问问") || d.contains("ask")
                    || h.contains("输入给") || h.contains("prompt") || (depth <= 6 && snap.composerElement == nil)
                if enabled && isRealComposer {
                    snap.composerElement = el
                    let rawVal = axStringAttr(el, kAXValueAttribute as String)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !rawVal.isEmpty {
                        snap.composerHasText = true
                    }
                    sidebarCacheLock.lock()
                    cachedComposerElement = el
                    sidebarCacheLock.unlock()
                }
            } else if role == (kAXProgressIndicatorRole as String) || role == "AXBusyIndicator" {
                if isVisibleProgressIndicator(el) {
                    snap.hasUploading = true
                    snap.busy = true
                    if snap.matchedLabel.isEmpty {
                        snap.matchedLabel = "AXProgressIndicator"
                    }
                }
            }

            // Forward-order DFS: push children in reverse so index 0..N are popped first!
            // Cap depth at 8 so we never wander into 1000-node chat history bubbles (depth 9-12).
            if depth < 8 && role != (kAXStaticTextRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let children = chRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }

        // Positional fallback for Gemini.app's compact square Stop (□) button immediately to the right of `tab_stop_model_selector`
        if !snap.busy, let mf = modelSelectorFrame {
            for btn in composerButtons {
                let sameRow = abs(btn.frame.midY - mf.midY) < 28
                let toRight = btn.frame.minX >= mf.maxX - 4 && btn.frame.minX <= mf.maxX + 120
                let isCompactIconBtn = btn.frame.width <= 46 && btn.frame.height <= 46
                if sameRow && toRight && isCompactIconBtn && btn.enabled {
                    let idLow = btn.id.lowercased()
                    let joined = btn.labels.joined(separator: " ").lowercased()
                    let isKnownIdleBtn = idLow.contains("tab_stop")
                        || btn.id == "mic_button"
                        || joined.contains("mic") || joined.contains("麦克风") || joined.contains("语音")
                        || joined.contains("send") || joined.contains("submit") || joined.contains("发送") || joined.contains("提交")
                        || joined.contains("model") || joined.contains("模型")
                        || joined.contains("tool") || joined.contains("工具")
                    if !isKnownIdleBtn {
                        snap.busy = true
                        snap.matchedLabel = btn.labels.first(where: { !$0.isEmpty }) ?? "composer_stop_slot"
                        break
                    }
                }
            }
        }

        // Detect pending tool-permission / confirmation choice cards (e.g. "允许一次" / "始终允许" / "不允许" / "Allow once")
        // so auto-drain NEVER fires the next queued prompt while Gemini is paused awaiting user choice!
        if !snap.busy, let approvalLabel = detectPendingApprovalInWindow(win) {
            snap.busy = true
            snap.awaitingApproval = true
            snap.matchedLabel = "等待确认: \(approvalLabel)"
        }

        return snap
    }

    private func detectPendingApprovalInWindow(_ win: AXUIElement) -> String? {
        let strongExact: Set<String> = [
            "允许一次", "始终允许", "allow once", "always allow",
            "allow for this session", "本次会话允许", "允许此操作",
        ]
        let pairSignals: Set<String> = [
            "不允许", "允许", "批准", "拒绝", "deny", "allow", "approve", "reject",
        ]
        var foundPair = Set<String>()
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0

        while !stack.isEmpty && visited < 160 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXOutlineRole as String) || role == (kAXStaticTextRole as String)
                || role == (kAXImageRole as String) || role == (kAXScrollBarRole as String)
                || role == (kAXTextAreaRole as String) {
                continue
            }

            if role == (kAXButtonRole as String) {
                if axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true) {
                    let t = axStringAttr(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                    let d = axStringAttr(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                    for raw in [t, d] where !raw.isEmpty {
                        let low = raw.lowercased()
                        if strongExact.contains(low) {
                            return raw
                        }
                        if pairSignals.contains(low) {
                            foundPair.insert(low)
                            if foundPair.count >= 2 {
                                return raw
                            }
                        }
                    }
                }
                continue
            }

            guard depth < 12 else { continue }
            if role == (kAXTableRole as String) || role == (kAXListRole as String) {
                // Strictly inspect only visible trailing rows so we NEVER instantiate offscreen table views!
                var visRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXVisibleRowsAttribute as CFString, &visRef) == .success,
                   let visRows = visRef as? [AXUIElement], !visRows.isEmpty {
                    for row in visRows.suffix(6) {
                        stack.append((row, depth + 1))
                    }
                }
                continue
            }

            var chRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
               let children = chRef as? [AXUIElement] {
                for child in children {
                    stack.append((child, depth + 1))
                }
            }
        }
        return nil
    }

    private func inspectComposerUploadReadiness() -> (hasUploading: Bool, sendEnabled: Bool, sendButton: AXUIElement?) {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return (false, true, nil)
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return (false, true, nil) }
        let snap = inspectComposerInWindow(win)
        return (snap.hasUploading, snap.sendEnabled, snap.sendButton)
    }

    private func waitForImagesReadyThenSend(maxWaitSeconds: TimeInterval, completion: @escaping (_ sendButton: AXUIElement?, _ waitedMs: Int) -> Void) {
        let startTs = CFAbsoluteTimeGetCurrent()
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            guard let self else {
                completion(nil, 0)
                return
            }
            // Initial grace period so Gemini.app registers the pasted image(s) and starts upload spinner
            Thread.sleep(forTimeInterval: 0.55)

            var sawUploadingOrDisabled = false
            var consecutiveReady = 0
            var lastSendBtn: AXUIElement? = nil

            while true {
                let elapsed = CFAbsoluteTimeGetCurrent() - startTs
                let state = self.inspectComposerUploadReadiness()
                if state.sendButton != nil {
                    lastSendBtn = state.sendButton
                }
                if state.hasUploading || (state.sendButton != nil && !state.sendEnabled) {
                    sawUploadingOrDisabled = true
                    consecutiveReady = 0
                } else if state.sendEnabled {
                    consecutiveReady += 1
                    // Require 2 consecutive ready checks (~250ms apart) so we never fire between multi-image uploads
                    let requiredTicks = sawUploadingOrDisabled ? 2 : 3
                    if consecutiveReady >= requiredTicks {
                        let waitedMs = Int((CFAbsoluteTimeGetCurrent() - startTs) * 1000)
                        self.logPaste("imageUploadReady sawBusy=\(sawUploadingOrDisabled) waitedMs=\(waitedMs)")
                        completion(state.sendButton ?? lastSendBtn, waitedMs)
                        return
                    }
                } else if !state.hasUploading && state.sendButton == nil && elapsed >= 1.8 {
                    // Fallback if Gemini's Send button has no localized label in AX tree: wait until no progress indicator
                    consecutiveReady += 1
                    if consecutiveReady >= 2 {
                        let waitedMs = Int((CFAbsoluteTimeGetCurrent() - startTs) * 1000)
                        self.logPaste("imageUploadReady fallbackNoSendLabel waitedMs=\(waitedMs)")
                        completion(nil, waitedMs)
                        return
                    }
                }

                if elapsed >= maxWaitSeconds {
                    let waitedMs = Int(elapsed * 1000)
                    self.logPaste("imageUploadWaitTimeout waitedMs=\(waitedMs)")
                    completion(lastSendBtn, waitedMs)
                    return
                }
                Thread.sleep(forTimeInterval: 0.25)
            }
        }
    }

    /// Ultra-fast (~1-3ms) forward-order busy & composer-text check strictly on Gemini's composer region.
    private func fastFocusedWindowBusyCheck() -> (busy: Bool, composerHasText: Bool, sessionKey: String, sessionTitle: String, matchedLabel: String) {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return (false, false, "", "", "")
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return (false, false, "", "", "") }

        let rawTitle = axStringAttr(win, kAXTitleAttribute as String)
        let sessionTitle = cleanGeminiWindowTitle(rawTitle)
        let sessionKey = makeSessionKey(from: sessionTitle)
        let snap = inspectComposerInWindow(win)
        if snap.busy {
            markSessionObservedBusy(sessionKey)
        }
        return (snap.busy, snap.composerHasText, sessionKey, sessionTitle, snap.matchedLabel)
    }

    private func isVisibleProgressIndicator(_ el: AXUIElement) -> Bool {
        guard axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true) else { return false }
        var sizeRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
           let raw = sizeRef,
           CFGetTypeID(raw) == AXValueGetTypeID() {
            var sz = CGSize.zero
            if AXValueGetValue(raw as! AXValue, .cgSize, &sz) {
                if sz.width <= 1 || sz.height <= 1 {
                    return false
                }
            }
        }
        return true
    }

    private func isGenericSessionTitle(_ title: String) -> Bool {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty || ["默认会话", "当前会话", "Gemini", "Google Gemini", "新会话", "新对话", "New chat"].contains(clean)
    }

    private func titlesMatch(_ a: String, _ b: String) -> Bool {
        let ca = a.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cb = b.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if ca.isEmpty || cb.isEmpty { return false }
        return ca == cb || ca.contains(cb) || cb.contains(ca)
    }

    private func currentFocusedGeminiTitleAndKey() -> (key: String, title: String) {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return ("", "")
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return ("", "") }
        let title = cleanGeminiWindowTitle(axStringAttr(win, kAXTitleAttribute as String))
        return (makeSessionKey(from: title), title)
    }

    private func switchToGeminiConversation(
        targetKey: String,
        targetTitle: String,
        targetConvId: String,
        createNewChat: Bool,
        verifyAfterSwitch: Bool = true,
        completion: @escaping ([String: Any]) -> Void
    ) {
        let t0 = CFAbsoluteTimeGetCurrent()
        guard AXIsProcessTrusted() else {
            completion(["switched": false, "needs_accessibility": true, "hint": "需要辅助功能权限才能切换会话"])
            return
        }

        if createNewChat {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.activateGeminiApp()
                self.waitForFrontmost(bundleId: "com.google.GeminiMacOS", attemptsLeft: 30) { ok in
                    if !ok {
                        completion(["switched": false, "hint": "未能唤醒 Gemini.app 新建会话"])
                        return
                    }
                    self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_N), flags: .maskCommand)
                    self.logPaste("posted Cmd+N for new Gemini chat")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
                        let cur = self.currentFocusedGeminiTitleAndKey()
                        completion([
                            "switched": true,
                            "created_new": true,
                            "session_key": cur.key.isEmpty ? "sess_default" : cur.key,
                            "session_title": cur.title.isEmpty ? "新会话" : cur.title,
                        ])
                    }
                }
            }
            return
        }

        let finishAfterPress: (_ method: String) -> Void = { [weak self] method in
            guard let self else { return }
            DispatchQueue.main.async {
                self.activateGeminiApp()
            }
            if !verifyAfterSwitch {
                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                self.logPaste("instantSwitch ok method=\(method) convId=\(targetConvId) elapsedMs=\(elapsedMs)")
                completion([
                    "switched": true,
                    "method": method,
                    "elapsed_ms": elapsedMs,
                    "session_key": targetKey,
                    "session_title": targetTitle,
                ])
                return
            }
            // Fast polling (every 25ms, max 400ms) until window title reflects target conversation
            self.waitForWindowMatch(targetKey: targetKey, targetTitle: targetTitle, targetConvId: targetConvId, attemptsLeft: 16) { matched, curKey, curTitle in
                let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                self.logPaste("verifiedSwitch matched=\(matched) method=\(method) title=\(curTitle) elapsedMs=\(elapsedMs)")
                completion([
                    "switched": matched,
                    "method": method,
                    "elapsed_ms": elapsedMs,
                    "session_key": curKey.isEmpty ? targetKey : curKey,
                    "session_title": curTitle.isEmpty ? targetTitle : curTitle,
                    "hint": matched ? "" : "点击侧边栏后当前窗口仍为「\(curTitle)」，已中止以防跨会话发送",
                ])
            }
        }

        // Strategy -1 (INSTANT ~1ms): Already on the target conversation -> zero switch overhead!
        let curActive = currentFocusedGeminiTitleAndKey()
        if (!targetKey.isEmpty && curActive.key == targetKey) ||
           (!targetTitle.isEmpty && titlesMatch(curActive.title, targetTitle)) {
            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
            logPaste("verifiedSwitch matched=true method=already_active title=\(curActive.title) elapsedMs=\(elapsedMs)")
            completion([
                "switched": true,
                "method": "already_active",
                "elapsed_ms": elapsedMs,
                "session_key": curActive.key.isEmpty ? targetKey : curActive.key,
                "session_title": curActive.title.isEmpty ? targetTitle : curActive.title,
            ])
            return
        }

        // Strategy 0 (ULTRA-FAST ~3-8ms): Direct cached AXButton press — no activation wait, no tree walk!
        if tryPressCachedSidebarButton(targetConvId: targetConvId, targetKey: targetKey) {
            finishAfterPress("ax_cache")
            return
        }

        // Strategy 1 (~5ms): Already open in a Gemini window -> raise it directly
        if (!targetKey.isEmpty && raiseGeminiWindow(matchingSessionKey: targetKey)) ||
           (!targetTitle.isEmpty && raiseGeminiWindow(matchingTitle: targetTitle)) {
            finishAfterPress("window_raise")
            return
        }

        // Strategy 2 (~8-15ms): Direct AXOutline rows scan (never touches chat history) -> AXPress immediately
        if selectGeminiSidebarConversation(targetConvId: targetConvId, targetTitle: targetTitle, targetKey: targetKey) {
            finishAfterPress("ax_outline")
            return
        }

        // Strategy 3: Gemini.app may be hidden/minimized (0 AX windows) -> activate first, then retry AXOutline
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.activateGeminiApp()
            self.waitForFrontmost(bundleId: "com.google.GeminiMacOS", attemptsLeft: 16) { ok in
                if !ok {
                    completion(["switched": false, "hint": "未能唤醒 Gemini.app 窗口"])
                    return
                }
                DispatchQueue.global(qos: .userInteractive).async {
                    if self.selectGeminiSidebarConversation(targetConvId: targetConvId, targetTitle: targetTitle, targetKey: targetKey) {
                        finishAfterPress("ax_outline_after_wake")
                    } else {
                        let cur = self.currentFocusedGeminiTitleAndKey()
                        completion([
                            "switched": false,
                            "session_key": cur.key,
                            "session_title": cur.title,
                            "hint": "未在 Gemini 侧边栏中找到目标会话「\(targetTitle.isEmpty ? targetConvId : targetTitle)」",
                        ])
                    }
                }
            }
        }
    }

    private func waitForWindowMatch(
        targetKey: String,
        targetTitle: String,
        targetConvId: String,
        attemptsLeft: Int,
        completion: @escaping (Bool, String, String) -> Void
    ) {
        let cur = currentFocusedGeminiTitleAndKey()
        let matched = (!targetKey.isEmpty && cur.key == targetKey) ||
                      (!targetTitle.isEmpty && titlesMatch(cur.title, targetTitle)) ||
                      (!targetConvId.isEmpty && !isGenericSessionTitle(cur.title))
        if matched || attemptsLeft <= 0 {
            completion(matched, cur.key, cur.title)
            return
        }
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.015) { [weak self] in
            self?.waitForWindowMatch(targetKey: targetKey, targetTitle: targetTitle, targetConvId: targetConvId, attemptsLeft: attemptsLeft - 1, completion: completion)
        }
    }

    private func tryPressCachedSidebarButton(targetConvId: String, targetKey: String) -> Bool {
        sidebarCacheLock.lock()
        let cachedBtn: AXUIElement? =
            (!targetConvId.isEmpty ? cachedSidebarButtonsById[targetConvId] : nil) ??
            (!targetKey.isEmpty ? cachedSidebarButtonsByKey[targetKey] : nil)
        sidebarCacheLock.unlock()

        guard let btn = cachedBtn else { return false }
        // Tight 80ms timeout prevents stale handles from ever stalling for 1000ms+; fresh handles finish in ~1-2ms!
        AXUIElementSetMessagingTimeout(btn, 0.08)
        let err = AXUIElementPerformAction(btn, kAXPressAction as CFString)
        if err == .success { return true }
        // Evict stale handle immediately so next lookup refreshes cleanly
        sidebarCacheLock.lock()
        if !targetConvId.isEmpty { cachedSidebarButtonsById.removeValue(forKey: targetConvId) }
        if !targetKey.isEmpty { cachedSidebarButtonsByKey.removeValue(forKey: targetKey) }
        sidebarCacheLock.unlock()
        return false
    }

    private func findSidebarButtonForConversation(targetConvId: String, targetTitle: String, targetKey: String) -> AXUIElement? {
        sidebarCacheLock.lock()
        let cached = (!targetConvId.isEmpty ? cachedSidebarButtonsById[targetConvId] : nil) ??
                     (!targetKey.isEmpty ? cachedSidebarButtonsByKey[targetKey] : nil)
        sidebarCacheLock.unlock()
        if let btn = cached, axStringAttr(btn, "AXIdentifier").hasPrefix("sidebar.conversation.") {
            return btn
        }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return nil
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return nil }

        let lookup = { () -> AXUIElement? in
            let buttons = self.collectVisibleSidebarConversationButtons(win)
            if !targetConvId.isEmpty, let hit = buttons.first(where: { $0.convId == targetConvId }) {
                return hit.el
            }
            if let hit = buttons.first(where: {
                (!targetKey.isEmpty && self.makeSessionKey(from: $0.title) == targetKey) ||
                (!targetTitle.isEmpty && self.titlesMatch($0.title, targetTitle))
            }) {
                return hit.el
            }
            return nil
        }

        if let hit = lookup() { return hit }
        if collectVisibleSidebarConversationButtons(win).isEmpty, let toggleBtn = findSidebarToggleButton(win) {
            AXUIElementPerformAction(toggleBtn, kAXPressAction as CFString)
            Thread.sleep(forTimeInterval: 0.22)
            if let hit = lookup() { return hit }
        }
        if let scrollArea = findSidebarScrollArea(win) {
            for frac in [0.0, 0.35, 0.70, 1.0] {
                if setSidebarScrollFraction(scrollArea, fraction: frac) {
                    Thread.sleep(forTimeInterval: 0.08)
                    if let hit = lookup() { return hit }
                }
            }
        }
        return nil
    }

    private func findMoreButtonInWindow(_ win: AXUIElement) -> AXUIElement? {
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 160 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXButtonRole as String) && axStringAttr(el, "AXIdentifier") == "more_button" {
                return el
            }
            if depth < 5 && role != (kAXStaticTextRole as String) && role != (kAXOutlineRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let ch = chRef as? [AXUIElement] {
                    for c in ch.reversed() { stack.append((c, depth + 1)) }
                }
            }
        }
        return nil
    }

    private func pressDeleteMenuItem(_ appEl: AXUIElement, preferredWindow: AXUIElement? = nil) -> Bool {
        let (_, allWins) = getGeminiWindows(appEl, includeDialogs: true)
        var roots: [AXUIElement] = []
        if let pw = preferredWindow {
            roots.append(pw)
        }
        // Prioritize active AXMenu / AXPopover children directly under preferredWindow or allWins (NEVER menu bar Edit->Delete!)
        for w in allWins where preferredWindow == nil || !CFEqual(w, preferredWindow!) {
            roots.append(w)
        }

        for root in roots {
            var stack: [(AXUIElement, Int)] = [(root, 0)]
            var visited = 0
            while !stack.isEmpty && visited < 300 {
                let (el, depth) = stack.removeLast()
                visited += 1
                let role = axStringAttr(el, kAXRoleAttribute as String)
                if role == (kAXMenuItemRole as String) {
                    let axId = axStringAttr(el, "AXIdentifier")
                    // Never click the top menu bar's Edit -> Delete (`delete:`)
                    if axId == "delete:" { continue }
                    let t = axStringAttr(el, kAXTitleAttribute as String)
                    let d = axStringAttr(el, kAXDescriptionAttribute as String)
                    let label = (t.isEmpty ? d : t).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if label == "删除" || label == "delete" || label == "删除对话" || label == "delete chat" || label == "删除会话" {
                        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                            return true
                        }
                        if let f = axFrame(el), f.width > 4 && f.height > 4 {
                            let pt = CGPoint(x: f.midX, y: f.midY)
                            if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
                               let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
                                down.post(tap: .cghidEventTap)
                                usleep(25_000)
                                up.post(tap: .cghidEventTap)
                                return true
                            }
                        }
                    }
                }
                if depth < 7 && role != (kAXStaticTextRole as String) && role != (kAXOutlineRole as String) {
                    var chRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                       let ch = chRef as? [AXUIElement] {
                        for c in ch.reversed() { stack.append((c, depth + 1)) }
                    }
                }
            }
        }
        return false
    }

    private func pressConfirmDeleteButton(_ appEl: AXUIElement) -> Bool {
        // CRITICAL: must pass includeDialogs: true, otherwise Gemini.app's delete confirmation AXDialog/AXSheet is filtered out!
        let (focused, all) = getGeminiWindows(appEl, includeDialogs: true)
        var roots: [AXUIElement] = []

        // 1. Sheets attached to any window come first
        for w in all {
            var sheetsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(w, "AXSheets" as CFString, &sheetsRef) == .success,
               let sheets = sheetsRef as? [AXUIElement] {
                roots.append(contentsOf: sheets)
            }
        }
        // 2. Dialog / alert / sheet windows come before standard chat windows
        for w in all {
            let sr = axStringAttr(w, kAXSubroleAttribute as String)
            if sr == (kAXDialogSubrole as String) || sr == (kAXSystemDialogSubrole as String) || sr == "AXSheet" || sr == "AXFloatingWindow" {
                roots.append(w)
            }
        }
        // 3. Focused window & remaining windows as fallback (e.g. SwiftUI overlay modal inside main window)
        if let f = focused, !roots.contains(where: { CFEqual($0, f) }) {
            roots.append(f)
        }
        for w in all where !roots.contains(where: { CFEqual($0, w) }) {
            roots.append(w)
        }

        for root in roots {
            var stack: [(AXUIElement, Int)] = [(root, 0)]
            var visited = 0
            while !stack.isEmpty && visited < 600 {
                let (el, depth) = stack.removeLast()
                visited += 1
                let role = axStringAttr(el, kAXRoleAttribute as String)
                if role == (kAXButtonRole as String) {
                    let axId = axStringAttr(el, "AXIdentifier")
                    if axId.hasPrefix("sidebar.conversation.") { continue }
                    let enabled = axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true)
                    if !enabled { continue }
                    let t = axStringAttr(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let d = axStringAttr(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let label = t.isEmpty ? d : t
                    if !label.isEmpty &&
                       !label.contains("取消") && !label.contains("cancel") &&
                       (label == "删除" || label == "delete" || label == "确认删除" || label == "删除对话" || label == "delete chat") {
                        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                            return true
                        }
                        if let f = axFrame(el), f.width > 4 && f.height > 4 {
                            let pt = CGPoint(x: f.midX, y: f.midY)
                            if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
                               let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
                                down.post(tap: .cghidEventTap)
                                usleep(25_000)
                                up.post(tap: .cghidEventTap)
                                return true
                            }
                        }
                    }
                }
                if depth < 14 && role != (kAXStaticTextRole as String) && role != (kAXOutlineRole as String) {
                    var chRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                       let ch = chRef as? [AXUIElement] {
                        for c in ch.reversed() { stack.append((c, depth + 1)) }
                    }
                }
            }
        }
        return false
    }

    private func detectGeminiDeleteErrorBanner(_ appEl: AXUIElement) -> String {
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return "" }
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 260 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXStaticTextRole as String) || role == (kAXGroupRole as String) {
                for raw in [axStringAttr(el, kAXValueAttribute as String), axStringAttr(el, kAXTitleAttribute as String), axStringAttr(el, kAXDescriptionAttribute as String)] {
                    let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    let low = s.lowercased()
                    if low.contains("无法删除") || low.contains("couldn't delete") || low.contains("unable to delete") || low.contains("failed to delete") {
                        return s
                    }
                }
            }
            if depth < 14 && role != (kAXStaticTextRole as String) && role != (kAXOutlineRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let ch = chRef as? [AXUIElement] {
                    for c in ch { stack.append((c, depth + 1)) }
                }
            }
        }
        return ""
    }

    private func deleteRemoteGeminiConversation(
        targetConvId: String,
        targetTitle: String,
        targetKey: String,
        completion: @escaping ([String: Any]) -> Void
    ) {
        guard AXIsProcessTrusted() else {
            completion(["ok": false, "deleted_remote": false, "hint": "需要辅助功能权限才能删除 Gemini 远程会话"])
            return
        }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            completion(["ok": false, "deleted_remote": false, "hint": "Gemini.app 未运行，请先打开 Gemini.app"])
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let restoreCooperationFocus = self.panel?.isVisible ?? false
            let prevFrontApp = NSWorkspace.shared.frontmostApplication
            let finishAndRestore: ([String: Any]) -> Void = { payload in
                DispatchQueue.main.async { [weak self] in
                    if restoreCooperationFocus {
                        self?.showPanel()
                    } else if let prev = prevFrontApp,
                              prev.bundleIdentifier != "com.google.GeminiMacOS",
                              prev.bundleIdentifier != Bundle.main.bundleIdentifier {
                        prev.activate(options: [])
                    }
                }
                completion(payload)
            }

            self.activateGeminiApp()
            self.waitForFrontmost(bundleId: "com.google.GeminiMacOS", attemptsLeft: 30) { becameFront in
                if !becameFront {
                    finishAndRestore(["ok": false, "deleted_remote": false, "hint": "未能唤醒 Gemini.app"])
                    return
                }
                DispatchQueue.global(qos: .userInteractive).async {
                    // Invalidate stale sidebar button cache first so we always press a live AXUIElement
                    self.sidebarCacheLock.lock()
                    if !targetConvId.isEmpty { self.cachedSidebarButtonsById.removeValue(forKey: targetConvId) }
                    if !targetKey.isEmpty { self.cachedSidebarButtonsByKey.removeValue(forKey: targetKey) }
                    self.sidebarCacheLock.unlock()

                    guard let btn = self.findSidebarButtonForConversation(targetConvId: targetConvId, targetTitle: targetTitle, targetKey: targetKey) else {
                        self.logPaste("deleteRemote notFound convId=\(targetConvId) title=\(targetTitle)")
                        finishAndRestore(["ok": false, "deleted_remote": false, "hint": "未在 Gemini 侧边栏找到该会话"])
                        return
                    }
                    // Step 1: Select the target conversation in Gemini.app's sidebar via AXPress (with CGEvent click fallback)
                    let pressConvErr = AXUIElementPerformAction(btn, kAXPressAction as CFString)
                    if pressConvErr != .success, let f = self.axFrame(btn), f.width > 4 && f.height > 4 {
                        let pt = CGPoint(x: f.midX, y: f.midY)
                        if let d = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
                           let u = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
                            d.post(tap: .cghidEventTap)
                            usleep(25_000)
                            u.post(tap: .cghidEventTap)
                        }
                    }
                    self.logPaste("deleteRemote selectedConv convId=\(targetConvId) title=\(targetTitle) err=\(pressConvErr.rawValue)")

                    let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
                    // Wait up to 600ms for Gemini chat window title to actually switch to targetTitle before pressing Delete
                    var chatWin: AXUIElement? = nil
                    for _ in 0..<8 {
                        Thread.sleep(forTimeInterval: 0.08)
                        let (focusedWin, allWins) = self.getGeminiWindows(appEl)
                        if let w = focusedWin ?? allWins.first {
                            chatWin = w
                            let curTitle = self.cleanGeminiWindowTitle(self.axStringAttr(w, kAXTitleAttribute as String))
                            if targetTitle.isEmpty || self.titlesMatch(curTitle, targetTitle) {
                                break
                            }
                        }
                    }
                    guard let chatWin else {
                        self.logPaste("deleteRemote noChatWindow convId=\(targetConvId)")
                        finishAndRestore(["ok": false, "deleted_remote": false, "hint": "未找到 Gemini 会话窗口"])
                        return
                    }

                    // Step 2: Open the top-right `...` menu (`more_button` at depth 3 of chatWin)
                    // NOTE: Pressing `more_button` enters NSMenu's modal loop and returns -25204 on timeout
                    // EVEN THOUGH the AXMenu IS open right under chatWin!
                    guard let moreBtn = self.findMoreButtonInWindow(chatWin) else {
                        self.logPaste("deleteRemote moreBtnNotFound convId=\(targetConvId)")
                        finishAndRestore(["ok": false, "deleted_remote": false, "hint": "未找到 Gemini 右上角更多菜单按钮"])
                        return
                    }
                    AXUIElementSetMessagingTimeout(moreBtn, 0.22)
                    let menuErr = AXUIElementPerformAction(moreBtn, kAXPressAction as CFString)
                    Thread.sleep(forTimeInterval: 0.16)

                    // Step 3: Click the "删除" (id=performAction) AXMenuItem inside chatWin's AXMenu
                    let clickedDeleteItem = self.pressDeleteMenuItem(appEl, preferredWindow: chatWin)
                    guard clickedDeleteItem else {
                        self.postKeyPress(keyCode: CGKeyCode(kVK_Escape), flags: [])
                        self.logPaste("deleteRemote menuItemNotFound convId=\(targetConvId) morePressErr=\(menuErr.rawValue)")
                        finishAndRestore(["ok": false, "deleted_remote": false, "hint": "未在菜单中找到「删除」选项"])
                        return
                    }

                    // Step 4: Wait for confirmation sheet/alert (includeDialogs: true) and click confirm "删除"
                    var confirmed = false
                    for _ in 0..<15 {
                        Thread.sleep(forTimeInterval: 0.1)
                        if self.pressConfirmDeleteButton(appEl) {
                            confirmed = true
                            break
                        }
                    }

                    // Verify removal from Gemini sidebar & check for Gemini error banner ("无法删除对话。请重试。")
                    var verifiedRemoved = false
                    var geminiErrBanner = ""
                    for _ in 0..<6 {
                        Thread.sleep(forTimeInterval: 0.12)
                        geminiErrBanner = self.detectGeminiDeleteErrorBanner(appEl)
                        if !geminiErrBanner.isEmpty { break }
                        let (focused, all) = self.getGeminiWindows(appEl)
                        if let win = focused ?? all.first {
                            let curButtons = self.collectVisibleSidebarConversationButtons(win)
                            let stillPresent = curButtons.contains { b in
                                (!targetConvId.isEmpty && b.convId == targetConvId) ||
                                (!targetTitle.isEmpty && self.titlesMatch(b.title, targetTitle))
                            }
                            if !stillPresent {
                                verifiedRemoved = true
                                break
                            }
                        }
                    }

                    self.sidebarCacheLock.lock()
                    if !targetConvId.isEmpty { self.cachedSidebarButtonsById.removeValue(forKey: targetConvId) }
                    if !targetKey.isEmpty { self.cachedSidebarButtonsByKey.removeValue(forKey: targetKey) }
                    self.sidebarCacheLock.unlock()

                    self.logPaste("deleteRemote convId=\(targetConvId) title=\(targetTitle) confirmed=\(confirmed) verifiedRemoved=\(verifiedRemoved) errBanner=\(geminiErrBanner)")

                    if !geminiErrBanner.isEmpty || !verifiedRemoved {
                        let reason = !geminiErrBanner.isEmpty
                            ? "Gemini 提示「\(geminiErrBanner)」（可能存在未确认的工具授权或云端异常）"
                            : "该会话仍留在 Gemini 侧边栏中，未能确认删除成功"
                        finishAndRestore([
                            "ok": false,
                            "deleted_remote": false,
                            "confirmed_dialog": confirmed,
                            "verified_removed": verifiedRemoved,
                            "gemini_error": geminiErrBanner,
                            "hint": reason,
                        ])
                        return
                    }

                    finishAndRestore([
                        "ok": true,
                        "deleted_remote": true,
                        "confirmed_dialog": confirmed,
                        "verified_removed": true,
                    ])
                }
            }
        }
    }

    // MARK: - Sync Gemini.app Official Dual-Window Usage (Settings -> 用量 / Usage)
    private func axChildren(_ el: AXUIElement) -> [AXUIElement] {
        var chRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
           let arr = chRef as? [AXUIElement] {
            return arr
        }
        return []
    }

    private var lastPassiveQuotaCheckTime: TimeInterval = 0
    private var lastPassiveQuotaRefreshClickTime: TimeInterval = 0
    private var pendingQuotaRefreshAfterReply: Bool = false

    /// Strictly detects Gemini.app main chat windows so quota sync NEVER targets or clicks inside a chat window
    /// (even if the user's conversation title contains "设置", "用量", "Settings", or "Usage").
    private func isGeminiChatWindow(_ win: AXUIElement) -> Bool {
        let title = axStringAttr(win, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = title.lowercased()
        if lower == "gemini" || lower.hasPrefix("gemini - ") || lower.hasPrefix("gemini – ") || lower.hasPrefix("gemini — ") {
            return true
        }
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 180 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let axId = axStringAttr(el, "AXIdentifier")
            if axId == "sidebar_header_search"
                || axId == "sidebar_toggle"
                || axId == "tab_stop_model_selector"
                || axId == "mic_button"
                || axId.hasPrefix("sidebar.conversation.") {
                return true
            }
            if axId == "settings_search_field" || axId == "smart_model_selection_toggle" {
                return false
            }
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == "AXMenuButton" {
                let desc = axStringAttr(el, kAXDescriptionAttribute as String).lowercased()
                if desc.contains("账号和设置") || desc.contains("account and settings") {
                    return true
                }
            }
            if depth < 8 {
                for k in axChildren(el).reversed() { stack.append((k, depth + 1)) }
            }
        }
        return false
    }

    private func isGeminiSettingsWindow(_ win: AXUIElement) -> Bool {
        // Hard guard: NEVER mistake a chat window for Settings, regardless of conversation title!
        if isGeminiChatWindow(win) {
            return false
        }
        let title = axStringAttr(win, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = title.lowercased()
        let subrole = axStringAttr(win, kAXSubroleAttribute as String)
        let knownTitles: Set<String> = [
            "设置", "偏好设置", "用量限额", "用量", "常规", "外观", "快捷键",
            "个性化智能服务", "gemini 的声音", "speak to window", "任务", "浏览器",
            "扩展程序", "权限", "关于", "调试",
            "settings", "preferences", "usage limits", "usage", "general",
            "appearance", "shortcuts", "extensions", "permissions", "about", "debug",
        ]

        // Require positive structural proof of a real Settings/Usage window (never blind title substring matching)
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        var hasSettingsMarker = false
        while !stack.isEmpty && visited < 240 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let axId = axStringAttr(el, "AXIdentifier")
            if axId == "sidebar_header_search"
                || axId == "sidebar_toggle"
                || axId == "tab_stop_model_selector"
                || axId == "mic_button"
                || axId.hasPrefix("sidebar.conversation.") {
                return false
            }
            if axId == "settings_search_field" || axId == "smart_model_selection_toggle" {
                hasSettingsMarker = true
                break
            }
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXTextFieldRole as String) || role == (kAXStaticTextRole as String) || role == "AXHeading" {
                let txt = [
                    axStringAttr(el, kAXTitleAttribute as String),
                    axStringAttr(el, kAXDescriptionAttribute as String),
                    axStringAttr(el, kAXValueAttribute as String),
                ].joined(separator: " ")
                if txt.contains("搜索设置") || txt.contains("Search Settings")
                    || txt.contains("当前用量") || txt.contains("每周限额")
                    || txt.contains("Current usage") || txt.contains("Weekly limit")
                    || txt.contains("方案的用量限额") {
                    hasSettingsMarker = true
                    break
                }
            }
            if depth < 10 {
                let kids = axChildren(el)
                for k in kids.reversed() { stack.append((k, depth + 1)) }
            }
        }
        if hasSettingsMarker {
            return true
        }
        return (subrole == "AXDialog" || subrole == "AXStandardWindow") && knownTitles.contains(lower)
    }

    private func findGeminiSettingsWindow(_ appEl: AXUIElement) -> AXUIElement? {
        let (focused, all) = getGeminiWindows(appEl, includeDialogs: true)
        // Prefer AXDialog windows first (Gemini.app Settings is an AXDialog, never an AXStandardWindow chat)
        for w in all {
            if axStringAttr(w, kAXSubroleAttribute as String) == "AXDialog" && isGeminiSettingsWindow(w) {
                return w
            }
        }
        if let f = focused, isGeminiSettingsWindow(f) { return f }
        for w in all {
            if isGeminiSettingsWindow(w) { return w }
        }
        return nil
    }

    @discardableResult
    private func openGeminiSettingsViaMenuBar(_ appEl: AXUIElement) -> Bool {
        var mbRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &mbRef) == .success,
              let mb = mbRef else {
            return false
        }
        let menuBar = mb as! AXUIElement
        let barItems = axChildren(menuBar)
        // Skip barItem[0] which is ALWAYS the macOS Apple () menu ("系统设置…")!
        // Only inspect the app's own menu (index 1, titled "Gemini").
        let appMenus = barItems.dropFirst().filter { item in
            let mt = axStringAttr(item, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return mt != "apple" && mt != ""
        }
        for item in appMenus.prefix(2) {
            for sub in axChildren(item) {
                for menuItem in axChildren(sub) {
                    let t = axStringAttr(menuItem, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                    let lower = t.lowercased()
                    if t.contains("系统") || lower.contains("system") { continue }
                    if t.hasPrefix("设置") || t.contains("偏好") || lower.hasPrefix("settings") || lower.hasPrefix("preferences") {
                        if AXUIElementPerformAction(menuItem, kAXPressAction as CFString) == .success {
                            return true
                        }
                    }
                }
            }
        }
        return false
    }

    private func clickScreenPoint(_ point: CGPoint) {
        let src = CGEventSource(stateID: .hidSystemState)
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left),
           let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
           let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) {
            move.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.02)
            down.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.03)
            up.post(tap: .cghidEventTap)
        }
    }

    @discardableResult
    private func clickUsageTabInSettings(_ win: AXUIElement) -> Bool {
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        var matchedEl: AXUIElement? = nil
        while !stack.isEmpty && visited < 300 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let title = axStringAttr(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let desc = axStringAttr(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let val = axStringAttr(el, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let labels = [title, desc, val].filter { !$0.isEmpty }
            let isUsage = labels.contains { s in
                let lower = s.lowercased()
                return s == "用量限额" || s == "用量" || lower == "usage limits" || lower == "usage"
            }
            if isUsage {
                matchedEl = el
                // Prefer selecting parent AXRow (SwiftUI Outline sidebar rows respond cleanly to AXSelected)
                var parentRef: CFTypeRef?
                var cur = el
                for _ in 0..<4 {
                    if AXUIElementCopyAttributeValue(cur, kAXParentAttribute as CFString, &parentRef) == .success,
                       let p = parentRef {
                        let parentEl = p as! AXUIElement
                        let pRole = axStringAttr(parentEl, kAXRoleAttribute as String)
                        if pRole == "AXRow" {
                            if AXUIElementSetAttributeValue(parentEl, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success {
                                return true
                            }
                        }
                        if AXUIElementPerformAction(parentEl, kAXPressAction as CFString) == .success {
                            return true
                        }
                        cur = parentEl
                    } else {
                        break
                    }
                }
                if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                    return true
                }
                break
            }
            if depth < 12 {
                let kids = axChildren(el)
                for k in kids.reversed() { stack.append((k, depth + 1)) }
            }
        }
        // Fallback: only physically click matched sidebar item when window is visible (NEVER click through a minimized window)
        let isMinimized = axBoolAttr(win, kAXMinimizedAttribute as String, defaultValue: false)
        if !isMinimized, let el = matchedEl, let f = axFrame(el), f.width > 4, f.height > 4 {
            clickScreenPoint(CGPoint(x: f.midX, y: f.midY))
            return true
        }
        return false
    }

    private func collectSettingsUsageTokens(_ win: AXUIElement) -> [String] {
        var tokens: [String] = []
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 480 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXStaticTextRole as String) || role == "AXHeading" || role == (kAXGroupRole as String) || role == (kAXButtonRole as String) || role == "AXLink" || role == "AXUnknown" {
                let candidates = [
                    axStringAttr(el, kAXValueAttribute as String),
                    axStringAttr(el, kAXTitleAttribute as String),
                    axStringAttr(el, kAXDescriptionAttribute as String),
                ]
                for raw in candidates {
                    let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !s.isEmpty && s.count <= 240 {
                        if tokens.last != s {
                            tokens.append(s)
                        }
                    }
                }
            }
            if depth < 16 {
                let kids = axChildren(el)
                for k in kids.reversed() { stack.append((k, depth + 1)) }
            }
        }
        return tokens
    }

    private func extractFirstRegexGroup(_ text: String, pattern: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let ns = text as NSString
        guard let m = re.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)), m.numberOfRanges >= 2 else {
            return nil
        }
        let r = m.range(at: 1)
        if r.location == NSNotFound { return nil }
        return ns.substring(with: r).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func normalizeResetTimeString(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return "" }
        // Fix glued date+time like "12月 1618:58" -> "12月 16 18:58"
        if let re = try? NSRegularExpression(pattern: "(月\\s*\\d{1,2})(\\d{2}:\\d{2})") {
            let ns = s as NSString
            s = re.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: ns.length), withTemplate: "$1 $2")
        }
        return s
    }

    private func parseUsageSection(_ sectionLines: [String]) -> (Double?, String) {
        let joined = sectionLines.joined(separator: "\n")
        var pct: Double? = nil
        if let m = extractFirstRegexGroup(joined, pattern: "(?:已使用|used)\\s*(\\d+(?:\\.\\d+)?)\\s*%") ??
                   extractFirstRegexGroup(joined, pattern: "(\\d+(?:\\.\\d+)?)\\s*%\\s*(?:used|已使用)?") {
            if let v = Double(m), v >= 0 && v <= 100 {
                pct = v
            }
        }
        var resetStr = ""
        for (idx, line) in sectionLines.enumerated() {
            if let m = extractFirstRegexGroup(line, pattern: "重置时间[：:]\\s*(.+)$") ??
                       extractFirstRegexGroup(line, pattern: "Resets?(?:\\s+(?:at|on|in))?[：:]?\\s*(.+)$") {
                resetStr = m
                // If line had only date part and next line is HH:MM, append it
                if idx + 1 < sectionLines.count {
                    let next = sectionLines[idx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
                    if next.range(of: "^\\d{1,2}:\\d{2}$", options: .regularExpression) != nil && !resetStr.contains(":") {
                        resetStr += " " + next
                    }
                }
                break
            } else if line == "重置时间：" || line == "重置时间:" || line == "重置时间" || line.lowercased() == "resets:" || line.lowercased() == "resets" {
                if idx + 1 < sectionLines.count {
                    resetStr = sectionLines[idx + 1]
                    if idx + 2 < sectionLines.count {
                        let next2 = sectionLines[idx + 2].trimmingCharacters(in: .whitespacesAndNewlines)
                        if next2.range(of: "^\\d{1,2}:\\d{2}$", options: .regularExpression) != nil && !resetStr.contains(":") {
                            resetStr += " " + next2
                        }
                    }
                    break
                }
            }
        }
        return (pct, normalizeResetTimeString(resetStr))
    }

    private func parseGeminiUsageQuota(tokens: [String]) -> (Double?, String, Double?, String) {
        let curIdx = tokens.firstIndex { s in
            let l = s.lowercased()
            return s.contains("当前用量") || l.contains("current usage") || l.contains("session usage")
        }
        let wkIdx = tokens.firstIndex { s in
            let l = s.lowercased()
            return s.contains("每周限额") || s.contains("每周用量") || l.contains("weekly limit") || l.contains("weekly usage")
        }

        var curPct: Double? = nil
        var curReset = ""
        var wkPct: Double? = nil
        var wkReset = ""

        if let c = curIdx {
            let end = (wkIdx != nil && wkIdx! > c) ? wkIdx! : min(tokens.count, c + 12)
            let slice = Array(tokens[c..<end])
            (curPct, curReset) = parseUsageSection(slice)
        }
        if let w = wkIdx {
            let end = (curIdx != nil && curIdx! > w) ? curIdx! : min(tokens.count, w + 12)
            let slice = Array(tokens[w..<end])
            (wkPct, wkReset) = parseUsageSection(slice)
        }
        return (curPct, curReset, wkPct, wkReset)
    }

    private func closeGeminiSettingsWindow(_ win: AXUIElement) {
        var closeBtnRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXCloseButtonAttribute as CFString, &closeBtnRef) == .success,
           let closeBtn = closeBtnRef {
            if AXUIElementPerformAction(closeBtn as! AXUIElement, kAXPressAction as CFString) == .success {
                return
            }
        }
    }

    private func parseGeminiUsageExtras(tokens: [String]) -> (Int?, String) {
        var credits: Int? = nil
        var updatedLabel = ""
        for s in tokens {
            if credits == nil {
                if let m = extractFirstRegexGroup(s, pattern: "剩余点数[：:]\\s*(\\d+)") ??
                           extractFirstRegexGroup(s, pattern: "(?:remaining\\s+credits|credits\\s+remaining)[：:]?\\s*(\\d+)") {
                    credits = Int(m)
                }
            }
            if updatedLabel.isEmpty {
                if s.hasPrefix("更新时间") || s.lowercased().hasPrefix("updated") {
                    updatedLabel = s
                }
            }
        }
        return (credits, updatedLabel)
    }

    private func buildGeminiQuotaPayload(tokens: [String]) -> [String: Any]? {
        let (curPct, curReset, wkPct, wkReset) = parseGeminiUsageQuota(tokens: tokens)
        if curPct == nil && wkPct == nil { return nil }
        let (credits, updatedLabel) = parseGeminiUsageExtras(tokens: tokens)
        var payload: [String: Any] = [
            "ok": true,
            "current_reset": curReset,
            "weekly_reset": wkReset,
            "updated_label": updatedLabel,
        ]
        if let c = curPct { payload["current_used_pct"] = c }
        if let w = wkPct { payload["weekly_used_pct"] = w }
        if let cr = credits { payload["ai_credits_remaining"] = cr }
        return payload
    }

    /// Silently clicks the Refresh / 刷新 button inside Gemini.app's Settings -> Usage window via AXPress (zero focus steal).
    private func clickRefreshButtonInSettings(_ win: AXUIElement) -> Bool {
        // Hard safety guard: NEVER click inside a chat window or non-Usage Settings pane!
        guard isGeminiSettingsWindow(win) else {
            return false
        }
        let winTitle = axStringAttr(win, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isUsageWindowTitle = (winTitle == "用量限额" || winTitle == "用量" || winTitle == "usage limits" || winTitle == "usage")
        let hasUsageContent = buildGeminiQuotaPayload(tokens: collectSettingsUsageTokens(win)) != nil
        guard isUsageWindowTitle || hasUsageContent else {
            return false
        }

        func axFrame(_ el: AXUIElement) -> CGRect {
            var pRef: CFTypeRef?
            var sRef: CFTypeRef?
            var pt = CGPoint.zero
            var sz = CGSize.zero
            if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &pRef) == .success,
               let pv = pRef, CFGetTypeID(pv) == AXValueGetTypeID() {
                AXValueGetValue(pv as! AXValue, .cgPoint, &pt)
            }
            if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sRef) == .success,
               let sv = sRef, CFGetTypeID(sv) == AXValueGetTypeID() {
                AXValueGetValue(sv as! AXValue, .cgSize, &sz)
            }
            return CGRect(origin: pt, size: sz)
        }

        var stack: [(AXUIElement, Int, Bool)] = [(win, 0, false)]
        var visited = 0
        var toolbarFrame = CGRect.zero
        var rightmostToolbarBtn: (el: AXUIElement, maxX: CGFloat)? = nil

        while !stack.isEmpty && visited < 440 {
            let (el, depth, inToolbar) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == "AXOutline" {
                continue
            }
            var nowInToolbar = inToolbar
            if role == "AXToolbar" {
                nowInToolbar = true
                toolbarFrame = axFrame(el)
            }
            if role == (kAXButtonRole as String) {
                let subrole = axStringAttr(el, kAXSubroleAttribute as String)
                if subrole == "AXCloseButton" || subrole == "AXMinimizeButton" || subrole == "AXFullScreenButton" || subrole == "AXZoomButton" {
                    continue
                }
                let enabled = axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true)
                if enabled {
                    let labels = [
                        axStringAttr(el, kAXTitleAttribute as String),
                        axStringAttr(el, kAXDescriptionAttribute as String),
                        axStringAttr(el, kAXHelpAttribute as String),
                        axStringAttr(el, kAXIdentifierAttribute as String),
                    ]
                    let isRefresh = labels.contains { raw in
                        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        if s.isEmpty || s.count > 32 { return false }
                        return s == "刷新" || s == "refresh" || s == "reload" || s == "重新加载"
                            || s.contains("刷新用量") || s.contains("refresh usage") || s.contains("reload")
                    }
                    if isRefresh {
                        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                            return true
                        }
                    }
                    // Gemini.app's Settings -> Usage refresh button sits at the far right of AXToolbar
                    // as an unlabeled AXButton (empty title/description/help/id, unlike "隐藏边栏" or any menu button).
                    if nowInToolbar {
                        let nonEmptyLabels = labels.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
                        let isForbiddenButton = nonEmptyLabels.contains { s in
                            s.contains("边栏") || s.contains("sidebar") || s.contains("隐藏") || s.contains("hide")
                                || s.contains("关闭") || s.contains("close") || s.contains("缩放") || s.contains("zoom")
                                || s.contains("更多") || s.contains("more") || s.contains("菜单") || s.contains("menu")
                                || s.contains("删除") || s.contains("delete") || s.contains("共享") || s.contains("share")
                                || s.contains("搜索") || s.contains("search")
                        }
                        if !isForbiddenButton && nonEmptyLabels.isEmpty {
                            let f = axFrame(el)
                            let minRightX = toolbarFrame.width > 100 ? (toolbarFrame.minX + toolbarFrame.width * 0.65) : 0
                            if f.minX >= minRightX && f.width >= 20 && f.width <= 72 {
                                var actRef: CFArray?
                                if AXUIElementCopyActionNames(el, &actRef) == .success,
                                   let acts = actRef as? [String],
                                   acts.contains(kAXPressAction as String) {
                                    if rightmostToolbarBtn == nil || f.maxX > rightmostToolbarBtn!.maxX {
                                        rightmostToolbarBtn = (el, f.maxX)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if depth < 16 {
                let kids = axChildren(el)
                for k in kids.reversed() { stack.append((k, depth + 1, nowInToolbar)) }
            }
        }
        if let toolbarBtn = rightmostToolbarBtn?.el {
            if AXUIElementPerformAction(toolbarBtn, kAXPressAction as CFString) == .success {
                return true
            }
        }
        return false
    }

    private func isFreshUpdatedLabel(_ label: String) -> Bool {
        let l = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return l.contains("刚刚") || l.contains("just now") || l.contains("seconds ago") || l.contains("秒前")
    }

    private func settingsWindowHasProgressIndicator(_ win: AXUIElement) -> Bool {
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 260 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXProgressIndicatorRole as String) || role == "AXBusyIndicator" {
                if isVisibleProgressIndicator(el) { return true }
            }
            if depth < 14 && role != (kAXStaticTextRole as String) && role != (kAXOutlineRole as String) {
                for k in axChildren(el).reversed() { stack.append((k, depth + 1)) }
            }
        }
        return false
    }

    /// Clicks Refresh inside Settings -> Usage via AXPress and polls until live data actually updates (up to maxWaitSeconds).
    private func refreshAndReadSettingsUsage(_ sWin: AXUIElement, maxWaitSeconds: TimeInterval = 6.0) -> (payload: [String: Any]?, refreshed: Bool) {
        let beforeTokens = collectSettingsUsageTokens(sWin)
        let beforePayload = buildGeminiQuotaPayload(tokens: beforeTokens)
        let beforeCur = beforePayload?["current_used_pct"] as? Double
        let beforeWk = beforePayload?["weekly_used_pct"] as? Double
        let beforeLabel = beforePayload?["updated_label"] as? String ?? ""

        var pressed = clickRefreshButtonInSettings(sWin)
        if !pressed {
            Thread.sleep(forTimeInterval: 0.35)
            pressed = clickRefreshButtonInSettings(sWin)
        }
        if !pressed {
            return (beforePayload, false)
        }

        let startTs = CFAbsoluteTimeGetCurrent()
        var sawSpinner = false
        var retriedPress = false
        var latestPayload = beforePayload

        Thread.sleep(forTimeInterval: 0.40)
        while true {
            let elapsed = CFAbsoluteTimeGetCurrent() - startTs
            let hasSpinner = settingsWindowHasProgressIndicator(sWin)
            if hasSpinner {
                sawSpinner = true
            }
            let tokens = collectSettingsUsageTokens(sWin)
            if let p = buildGeminiQuotaPayload(tokens: tokens) {
                latestPayload = p
                let cur = p["current_used_pct"] as? Double
                let wk = p["weekly_used_pct"] as? Double
                let lbl = p["updated_label"] as? String ?? ""
                let numbersChanged = (cur != beforeCur) || (wk != beforeWk)
                let labelBecameFresh = isFreshUpdatedLabel(lbl) && !isFreshUpdatedLabel(beforeLabel)
                if !hasSpinner && (numbersChanged || labelBecameFresh || (sawSpinner && elapsed >= 0.8)) {
                    return (p, true)
                }
                if !hasSpinner && isFreshUpdatedLabel(lbl) && elapsed >= 1.5 {
                    return (p, true)
                }
                // If SwiftUI toolbar wasn't ready on 1st press and label is still stale after 1.8s, retry press once
                if !retriedPress && !hasSpinner && !sawSpinner && !isFreshUpdatedLabel(lbl) && elapsed >= 1.8 {
                    retriedPress = true
                    _ = clickRefreshButtonInSettings(sWin)
                }
            }
            if elapsed >= maxWaitSeconds {
                return (latestPayload, true)
            }
            Thread.sleep(forTimeInterval: 0.20)
        }
    }

    private func postPassiveQuotaDirectlyToServer(_ payload: [String: Any]) {
        guard !cooperationToken.isEmpty else { return }
        guard let url = URL(string: "http://127.0.0.1:3848/api/cooperation/quota/gemini-app") else { return }
        var body: [String: Any] = [
            "current_reset": payload["current_reset"] ?? "",
            "weekly_reset": payload["weekly_reset"] ?? "",
            "updated_label": payload["updated_label"] ?? "",
            "source": "gemini_app_passive_ax",
        ]
        if let c = payload["current_used_pct"] { body["current_used_pct"] = c }
        if let w = payload["weekly_used_pct"] { body["weekly_used_pct"] = w }
        if let cr = payload["ai_credits_remaining"] { body["ai_credits_remaining"] = cr }
        guard let jsonData = try? JSONSerialization.data(withJSONObject: body) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(cooperationToken, forHTTPHeaderField: "X-Cooperation-Token")
        req.httpBody = jsonData
        req.timeoutInterval = 4.0
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }

    private func minimizeOrCloseGeminiSettingsWindow(_ win: AXUIElement) {
        // Minimize so Channel B stays alive 100% silently in background (zero popups forever!).
        // Fall back to close only if macOS refuses to minimize the Settings window.
        if AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanTrue) == .success {
            return
        }
        var minBtnRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXMinimizeButtonAttribute as CFString, &minBtnRef) == .success,
           let minBtn = minBtnRef,
           AXUIElementPerformAction(minBtn as! AXUIElement, kAXPressAction as CFString) == .success {
            return
        }
        closeGeminiSettingsWindow(win)
    }

    /// Silently opens Gemini.app Settings via menu bar AXPress WITHOUT activating Gemini.app (zero focus steal!),
    /// switches it to the Usage pane, and minimizes it into the Dock so Channel B runs 100% invisibly 24/7.
    private func bootstrapBackgroundSettingsUsageWindow(_ appEl: AXUIElement) -> AXUIElement? {
        guard openGeminiSettingsViaMenuBar(appEl) else { return nil }
        var sWin: AXUIElement? = nil
        for _ in 0..<14 {
            Thread.sleep(forTimeInterval: 0.06)
            if let w = findGeminiSettingsWindow(appEl) {
                sWin = w
                break
            }
        }
        guard let win = sWin else { return nil }
        minimizeOrCloseGeminiSettingsWindow(win)
        if buildGeminiQuotaPayload(tokens: collectSettingsUsageTokens(win)) == nil {
            _ = clickUsageTabInSettings(win)
            Thread.sleep(forTimeInterval: 0.35)
        }
        minimizeOrCloseGeminiSettingsWindow(win)
        logPaste("bootstrapped background minimized Usage window silently")
        return win
    }

    /// Passive zero-flash background read (every 5s): if Gemini.app already has its Usage window open (or minimized),
    /// or silently bootstraps & minimizes it once in background without stealing focus, then refreshes every 15s!
    private func maybePassiveReadGeminiQuota() {
        let now = Date().timeIntervalSince1970
        if now - lastPassiveQuotaCheckTime < 25.0 { return }
        lastPassiveQuotaCheckTime = now
        sidebarCacheLock.lock()
        let userBusy = activeUserActionCount > 0
        sidebarCacheLock.unlock()
        if userBusy { return }
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        var foundWin = findGeminiSettingsWindow(appEl)
        if foundWin == nil && (now - lastSilentSettingsBootstrapTime >= 300.0) {
            lastSilentSettingsBootstrapTime = now
            foundWin = bootstrapBackgroundSettingsUsageWindow(appEl)
        }
        guard let sWin = foundWin else { return }

        // If minimized Settings window is on another tab (e.g. "常规"), silently switch it back to "用量限额"
        if axBoolAttr(sWin, kAXMinimizedAttribute as String, defaultValue: false),
           buildGeminiQuotaPayload(tokens: collectSettingsUsageTokens(sWin)) == nil {
            _ = clickUsageTabInSettings(sWin)
            Thread.sleep(forTimeInterval: 0.35)
        }

        var payload: [String: Any]? = nil
        let shouldAutoRefresh = pendingQuotaRefreshAfterReply || (now - lastPassiveQuotaRefreshClickTime >= 120.0)
        if shouldAutoRefresh {
            lastPassiveQuotaRefreshClickTime = now
            pendingQuotaRefreshAfterReply = false
            let res = refreshAndReadSettingsUsage(sWin, maxWaitSeconds: 4.5)
            payload = res.payload
            if res.refreshed {
                self.logPaste("passiveQuotaAutoRefresh ok cur=\(payload?["current_used_pct"] ?? "nil") wk=\(payload?["weekly_used_pct"] ?? "nil") label=\(payload?["updated_label"] ?? "")")
            }
        } else {
            let tokens = collectSettingsUsageTokens(sWin)
            payload = buildGeminiQuotaPayload(tokens: tokens)
        }

        guard let finalPayload = payload else { return }
        // Push directly over loopback HTTP so Channel B updates 24/7 even when the menubar popover is closed!
        postPassiveQuotaDirectlyToServer(finalPayload)
        if let data = try? JSONSerialization.data(withJSONObject: finalPayload),
           let jsonStr = String(data: data, encoding: .utf8) {
            DispatchQueue.main.async { [weak self] in
                self?.webView?.evaluateJavaScript("window.__onPassiveGeminiQuotaUpdate && window.__onPassiveGeminiQuotaUpdate(\(jsonStr));", completionHandler: nil)
            }
        }
    }

    private func syncGeminiAppOfficialQuota(silentOnly: Bool = true, completion: @escaping ([String: Any]) -> Void) {
        guard AXIsProcessTrusted() else {
            completion(["ok": false, "hint": "需要辅助功能权限才能自动读取 Gemini.app 的用量面板"])
            return
        }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            completion(["ok": false, "hint": "Gemini.app 未运行，请先打开 Gemini.app"])
            return
        }

        // Zero-flash silent path: use existing Settings window OR silently bootstrap & minimize via menu bar AXPress (zero focus steal!)
        let preAppEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        if let existingSettingsWin = findGeminiSettingsWindow(preAppEl) {
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                guard let self else { return }
                if self.buildGeminiQuotaPayload(tokens: self.collectSettingsUsageTokens(existingSettingsWin)) == nil {
                    _ = self.clickUsageTabInSettings(existingSettingsWin)
                    Thread.sleep(forTimeInterval: 0.40)
                }
                self.lastPassiveQuotaRefreshClickTime = Date().timeIntervalSince1970
                let res = self.refreshAndReadSettingsUsage(existingSettingsWin, maxWaitSeconds: 5.0)
                if let directPayload = res.payload {
                    self.logPaste("syncGeminiQuota fastPassiveHit refreshed=\(res.refreshed) cur=\(directPayload["current_used_pct"] ?? "nil") wk=\(directPayload["weekly_used_pct"] ?? "nil") label=\(directPayload["updated_label"] ?? "")")
                    self.postPassiveQuotaDirectlyToServer(directPayload)
                    completion(directPayload)
                    return
                }
                completion(["ok": false, "hint": "未能从已打开的 Gemini 设置窗口读取用量"])
            }
            return
        }

        // Try zero-focus-steal background menu-bar bootstrap before ever activating Gemini.app!
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            guard let self else { return }
            self.lastSilentSettingsBootstrapTime = Date().timeIntervalSince1970
            if let bgWin = self.bootstrapBackgroundSettingsUsageWindow(preAppEl) {
                Thread.sleep(forTimeInterval: 0.25)
                self.lastPassiveQuotaRefreshClickTime = Date().timeIntervalSince1970
                let res = self.refreshAndReadSettingsUsage(bgWin, maxWaitSeconds: 5.5)
                if let directPayload = res.payload {
                    self.logPaste("syncGeminiQuota silentBootstrapHit refreshed=\(res.refreshed) cur=\(directPayload["current_used_pct"] ?? "nil") wk=\(directPayload["weekly_used_pct"] ?? "nil")")
                    self.postPassiveQuotaDirectlyToServer(directPayload)
                    completion(directPayload)
                    return
                }
            }
            if silentOnly {
                completion([
                    "ok": false,
                    "silent_skip": true,
                    "hint": "已跳过弹窗：请确认 Gemini.app 已登录，或安装 Chrome 扩展 extensions/gemini-web-bridge 无感刷新",
                ])
                return
            }
            self.fallbackForegroundSyncGeminiQuota(geminiApp: geminiApp, completion: completion)
        }
    }

    private func fallbackForegroundSyncGeminiQuota(geminiApp: NSRunningApplication, completion: @escaping ([String: Any]) -> Void) {

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let restoreCooperationFocus = self.panel?.isVisible ?? false
            let prevFrontApp = NSWorkspace.shared.frontmostApplication
            let finishAndRestore: ([String: Any]) -> Void = { payload in
                DispatchQueue.main.async { [weak self] in
                    if restoreCooperationFocus {
                        self?.showPanel()
                    } else if let prev = prevFrontApp,
                              prev.bundleIdentifier != "com.google.GeminiMacOS",
                              prev.bundleIdentifier != Bundle.main.bundleIdentifier {
                        prev.activate(options: [])
                    }
                }
                completion(payload)
            }

            self.activateGeminiApp()
            self.waitForFrontmost(bundleId: "com.google.GeminiMacOS", attemptsLeft: 25) { becameFront in
                if !becameFront {
                    finishAndRestore(["ok": false, "hint": "未能唤醒 Gemini.app"])
                    return
                }

                DispatchQueue.global(qos: .userInteractive).async {
                    let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
                    var settingsWin = self.findGeminiSettingsWindow(appEl)
                    var openedSettings = false

                    if settingsWin == nil {
                        openedSettings = true
                        let openedByMenu = self.openGeminiSettingsViaMenuBar(appEl)
                        if !openedByMenu {
                            self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_Comma), flags: .maskCommand)
                        }
                        for _ in 0..<20 {
                            Thread.sleep(forTimeInterval: 0.08)
                            if let w = self.findGeminiSettingsWindow(appEl) {
                                settingsWin = w
                                break
                            }
                        }
                    }

                    guard let sWin = settingsWin else {
                        let (_, allWins) = self.getGeminiWindows(appEl, includeDialogs: true)
                        let titles = allWins.map { self.axStringAttr($0, kAXTitleAttribute as String) }.joined(separator: ", ")
                        self.logPaste("syncGeminiQuota settingsWindowNotFound wins=[\(titles)]")
                        finishAndRestore(["ok": false, "hint": "未找到 Gemini.app 设置窗口，请确认 Gemini.app 已登录"])
                        return
                    }

                    // Check if already showing Usage content; if not, click "用量限额 / Usage limits" tab
                    var tokens = self.collectSettingsUsageTokens(sWin)
                    var payload = self.buildGeminiQuotaPayload(tokens: tokens)
                    if payload == nil {
                        _ = self.clickUsageTabInSettings(sWin)
                    }

                    // Poll up to ~2.4s for usage pane to mount, then trigger live Refresh so 1st click always gets fresh data!
                    for attempt in 0..<20 {
                        if let p = payload, p["current_used_pct"] != nil && p["weekly_used_pct"] != nil { break }
                        if payload != nil && attempt >= 4 { break }
                        if attempt == 6 && payload == nil {
                            _ = self.clickUsageTabInSettings(sWin)
                        }
                        Thread.sleep(forTimeInterval: 0.12)
                        tokens = self.collectSettingsUsageTokens(sWin)
                        payload = self.buildGeminiQuotaPayload(tokens: tokens)
                    }

                    if payload != nil {
                        self.lastPassiveQuotaRefreshClickTime = Date().timeIntervalSince1970
                        // Wait briefly so SwiftUI AXToolbar finishes mounting the Refresh button after tab switch
                        Thread.sleep(forTimeInterval: 0.30)
                        let freshRes = self.refreshAndReadSettingsUsage(sWin, maxWaitSeconds: 6.0)
                        if let fp = freshRes.payload {
                            payload = fp
                        }
                    }

                    if openedSettings {
                        self.minimizeOrCloseGeminiSettingsWindow(sWin)
                        Thread.sleep(forTimeInterval: 0.05)
                    }

                    if let finalPayload = payload {
                        self.logPaste("syncGeminiQuota ok cur=\(finalPayload["current_used_pct"] ?? "nil") curReset=\(finalPayload["current_reset"] ?? "") wk=\(finalPayload["weekly_used_pct"] ?? "nil") wkReset=\(finalPayload["weekly_reset"] ?? "") credits=\(finalPayload["ai_credits_remaining"] ?? "nil") label=\(finalPayload["updated_label"] ?? "")")
                        finishAndRestore(finalPayload)
                        return
                    }

                    let sample = tokens.prefix(20).joined(separator: " | ")
                    self.logPaste("syncGeminiQuota parseMiss sample=\(sample)")
                    finishAndRestore([
                        "ok": false,
                        "hint": "已打开 Gemini 设置但未读取到「当前用量 / 每周限额」，请手动切到「设置 → 用量限额」后再试一次",
                    ])
                }
            }
        }
    }

    // MARK: - Open Gemini.app Official Account Switcher UI (No credential tampering)
    private func findGeminiProfileButton(_ win: AXUIElement) -> AXUIElement? {
        guard let winFrame = axFrame(win) else { return nil }
        let bottomThreshold = winFrame.maxY - 120
        let leftThreshold = winFrame.minX + 300
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        var fallbackBottomLeftBtn: AXUIElement? = nil

        while !stack.isEmpty && visited < 260 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXButtonRole as String) || role == "AXPopUpButton" || role == "AXMenuButton" {
                let axId = axStringAttr(el, "AXIdentifier").lowercased()
                if axId.hasPrefix("sidebar.conversation.") { continue }
                let title = axStringAttr(el, kAXTitleAttribute as String)
                let desc = axStringAttr(el, kAXDescriptionAttribute as String)
                let combined = "\(axId) \(title) \(desc)".lowercased()
                let isAccountKeyword =
                    combined.contains("account") ||
                    combined.contains("profile") ||
                    combined.contains("avatar") ||
                    combined.contains("账号") ||
                    combined.contains("账户") ||
                    combined.contains("个人资料") ||
                    combined.contains("@")
                if isAccountKeyword {
                    return el
                }
                if let f = axFrame(el),
                   f.minX < leftThreshold,
                   f.maxY >= bottomThreshold,
                   f.width >= 24, f.width <= 260,
                   f.height >= 24, f.height <= 80 {
                    if combined.contains("pro") || combined.contains("ultra") || combined.contains("设置") || combined.contains("setting") {
                        fallbackBottomLeftBtn = el
                    } else if fallbackBottomLeftBtn == nil {
                        fallbackBottomLeftBtn = el
                    }
                }
            }
            if depth < 12 {
                let kids = axChildren(el)
                for k in kids.reversed() { stack.append((k, depth + 1)) }
            }
        }
        return fallbackBottomLeftBtn
    }

    private func openGeminiOfficialAccountSwitcher(completion: @escaping ([String: Any]) -> Void) {
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            completion(["ok": false, "hint": "Gemini.app 未运行，请先打开 Gemini.app"])
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.activateGeminiApp()
            self.waitForFrontmost(bundleId: "com.google.GeminiMacOS", attemptsLeft: 25) { becameFront in
                if !becameFront {
                    completion(["ok": false, "hint": "未能唤醒 Gemini.app"])
                    return
                }
                guard AXIsProcessTrusted() else {
                    completion([
                        "ok": true,
                        "method": "activated_only",
                        "hint": "已切到 Gemini.app，请点击左下角头像切换账号，切完后回协作点「刷新 / 同步官方用量」",
                    ])
                    return
                }
                DispatchQueue.global(qos: .userInteractive).async {
                    let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
                    let (focused, all) = self.getGeminiWindows(appEl)
                    if let mainWin = focused ?? all.first,
                       let profileBtn = self.findGeminiProfileButton(mainWin),
                       AXUIElementPerformAction(profileBtn, kAXPressAction as CFString) == .success {
                        self.logPaste("openGeminiAccountSwitcher clicked profile button")
                        completion([
                            "ok": true,
                            "method": "profile_button",
                            "hint": "已呼出 Gemini.app 账号菜单，切换完成后回协作点「同步官方用量」即可更新",
                        ])
                        return
                    }
                    // Fallback: open Gemini.app Settings (⌘,) so user can switch/sign-in cleanly
                    self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_Comma), flags: .maskCommand)
                    self.logPaste("openGeminiAccountSwitcher fallback settings")
                    completion([
                        "ok": true,
                        "method": "settings",
                        "hint": "已打开 Gemini.app 设置窗口，切换账号后回协作点「同步官方用量」即可更新",
                    ])
                }
            }
        }
    }

    private func snapshotPasteboard(_ pb: NSPasteboard) -> [[NSPasteboard.PasteboardType: Data]] {
        guard let items = pb.pasteboardItems, !items.isEmpty else { return [] }
        var result: [[NSPasteboard.PasteboardType: Data]] = []
        for item in items {
            var dict: [NSPasteboard.PasteboardType: Data] = [:]
            for type in item.types {
                if let data = item.data(forType: type), data.count <= 15 * 1024 * 1024 {
                    dict[type] = data
                }
            }
            if !dict.isEmpty { result.append(dict) }
        }
        return result
    }

    private func restorePasteboard(_ pb: NSPasteboard, snapshot: [[NSPasteboard.PasteboardType: Data]]) {
        guard !snapshot.isEmpty else { return }
        pb.clearContents()
        var restored: [NSPasteboardItem] = []
        for dict in snapshot {
            let item = NSPasteboardItem()
            for (type, data) in dict {
                item.setData(data, forType: type)
            }
            restored.append(item)
        }
        pb.writeObjects(restored)
    }

    @discardableResult
    private func focusGeminiComposerIfNeeded() -> Bool {
        guard AXIsProcessTrusted() else { return false }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else { return false }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)

        // Fast path 1 (~1ms): The chat composer AXTextArea is already focused
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef {
            let role = axStringAttr(focused as! AXUIElement, kAXRoleAttribute as String)
            if role == (kAXTextAreaRole as String) {
                return true
            }
        }

        // Fast path 2 (~2ms): Focus cached composer AXTextArea directly without tree walk
        sidebarCacheLock.lock()
        let cachedEl = cachedComposerElement
        sidebarCacheLock.unlock()
        if let el = cachedEl {
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXTextAreaRole as String),
               axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true),
               AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success {
                return true
            }
        }

        // Fallback: reverse DFS on focused window trailing region (skip AXOutline), preferring AXTextArea over AXTextField
        var winRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
              let win = winRef else { return false }
        var stack: [(AXUIElement, Int)] = [(win as! AXUIElement, 0)]
        var visited = 0
        var fallbackField: AXUIElement? = nil
        while !stack.isEmpty && visited < 350 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXTextAreaRole as String) {
                let enabled = axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true)
                if enabled {
                    sidebarCacheLock.lock()
                    cachedComposerElement = el
                    sidebarCacheLock.unlock()
                    AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    return true
                }
            } else if role == (kAXTextFieldRole as String) && fallbackField == nil {
                if axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true) {
                    fallbackField = el
                }
            }
            if depth < 16 && role != (kAXStaticTextRole as String) && role != (kAXOutlineRole as String) {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    for child in children {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }
        if let el = fallbackField {
            AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            return true
        }
        return false
    }

    private func waitForFrontmost(bundleId: String, attemptsLeft: Int, completion: @escaping (Bool) -> Void) {
        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleId {
            completion(true)
            return
        }
        if attemptsLeft <= 0 {
            completion(false)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.008) { [weak self] in
            self?.waitForFrontmost(bundleId: bundleId, attemptsLeft: attemptsLeft - 1, completion: completion)
        }
    }

    private func logPaste(_ msg: String) {
        let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(msg)\n"
        let path = "/tmp/gemini-cooperation-paste.log"
        if let data = line.data(using: .utf8) {
            if FileManager.default.fileExists(atPath: path),
               let fh = FileHandle(forWritingAtPath: path) {
                fh.seekToEndOfFile()
                fh.write(data)
                try? fh.close()
            } else {
                try? data.write(to: URL(fileURLWithPath: path))
            }
        }
    }

    private func postKeyPress(keyCode: CGKeyCode, flags: CGEventFlags) {
        guard let src = CGEventSource(stateID: .combinedSessionState) else { return }
        if let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true) {
            down.flags = flags
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
            up.flags = flags
            up.post(tap: .cghidEventTap)
        }
    }

    private func sendNativePasteResult(reqId: String, payload: [String: Any]) {
        sendNativeBridgeResult(callbackName: "__onNativePasteResult", reqId: reqId, payload: payload)
    }

    private func sendNativeBridgeResult(callbackName: String, reqId: String, payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let jsonStr = String(data: data, encoding: .utf8) else {
            return
        }
        let escapedId = reqId.replacingOccurrences(of: "'", with: "\\'")
        let js = "window.\(callbackName) && window.\(callbackName)('\(escapedId)', \(jsonStr));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - Accessibility Detection for Gemini.app Generating State
    private func axStringAttr(_ el: AXUIElement, _ attr: String) -> String {
        var val: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
              let s = val as? String else {
            return ""
        }
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func axBoolAttr(_ el: AXUIElement, _ attr: String, defaultValue: Bool) -> Bool {
        var val: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
              let b = val as? Bool else {
            return defaultValue
        }
        return b
    }

    private func makeSessionKey(from title: String) -> String {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty { return "sess_default" }
        var hash: UInt32 = 2166136261
        for byte in clean.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16777619
        }
        return String(format: "sess_%08x", hash)
    }

    private func cleanGeminiWindowTitle(_ raw: String) -> String {
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["Gemini - ", "Gemini — ", "Gemini – "] {
            if t.hasPrefix(prefix) {
                let rest = String(t.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty { return rest }
            }
        }
        return t.isEmpty ? "默认会话" : t
    }

    private func isStopGenerationLabel(_ raw: String) -> Bool {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        // Real Stop / Answer Now buttons always have short single-line labels;
        // long or multi-line strings are chat message bubbles exposed as AXButton.
        if s.isEmpty || s.count > 36 || s.contains("\n") || s.contains("\r") {
            return false
        }
        let exactMatches: Set<String> = ["stop", "停止", "中止", "中断", "立即回答", "answer now"]
        if exactMatches.contains(s) { return true }
        let substrings = [
            "stop generating",
            "stop response",
            "stop answering",
            "stop streaming",
            "stop reply",
            "cancel response",
            "answer now",
            "skip thinking",
            "停止生成",
            "停止回答",
            "停止响应",
            "停止回复",
            "中止生成",
            "中断生成",
            "立即回答",
        ]
        return substrings.contains { s.contains($0) }
    }

    private func isComposerBusyFallback(_ win: AXUIElement) -> (busy: Bool, label: String) {
        // Fallback signal when Gemini hides/renames the Stop button during streaming:
        // check trailing bottom AXGroup/AXSplitGroup for an active progress indicator or
        // a composer whose submit/send button is disabled/hidden while a text area exists.
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        var hasActiveProgress = false

        while !stack.isEmpty && visited < 450 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)

            if role == (kAXProgressIndicatorRole as String) || role == "AXBusyIndicator" {
                if isVisibleProgressIndicator(el) {
                    hasActiveProgress = true
                }
            }

            if depth < 14 && role != (kAXStaticTextRole as String) {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    for child in children {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }

        if hasActiveProgress {
            return (true, "AXProgressIndicator")
        }
        return (false, "")
    }

    private func isFastNonChatDialogWindow(_ win: AXUIElement) -> Bool {
        let subrole = axStringAttr(win, kAXSubroleAttribute as String)
        if subrole == "AXDialog" { return true }
        let lower = axStringAttr(win, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let dialogTitles: Set<String> = [
            "设置", "偏好设置", "用量限额", "用量", "常规", "外观", "快捷键",
            "扩展程序", "权限", "关于", "调试",
            "settings", "preferences", "usage limits", "usage",
        ]
        return dialogTitles.contains(lower)
    }

    private func getGeminiWindows(_ appEl: AXUIElement, includeDialogs: Bool = false) -> (focused: AXUIElement?, all: [AXUIElement]) {
        AXUIElementSetMessagingTimeout(appEl, 0.25)
        var focused: AXUIElement? = nil
        var focusedWin: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedWin) == .success,
           let w = focusedWin {
            let el = (w as! AXUIElement)
            if includeDialogs || !isFastNonChatDialogWindow(el) {
                focused = el
            }
        }
        if focused == nil {
            var mainWin: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute as CFString, &mainWin) == .success,
               let w = mainWin {
                let el = (w as! AXUIElement)
                if includeDialogs || !isFastNonChatDialogWindow(el) {
                    focused = el
                }
            }
        }
        var all: [AXUIElement] = []
        var allWins: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &allWins) == .success,
           let arr = allWins as? [AXUIElement] {
            if includeDialogs {
                all = arr
            } else {
                let chatWins = arr.filter { !isFastNonChatDialogWindow($0) }
                let visibleChatWins = chatWins.filter { !axBoolAttr($0, kAXMinimizedAttribute as String, defaultValue: false) }
                all = visibleChatWins.isEmpty ? chatWins : visibleChatWins
            }
        }
        if all.isEmpty, let f = focused {
            all = [f]
        }
        if focused == nil {
            focused = all.first
        }
        return (focused, all)
    }

    private func raiseGeminiWindow(matchingSessionKey targetKey: String) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return false
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (_, windows) = getGeminiWindows(appEl)
        for win in windows {
            let rawTitle = axStringAttr(win, kAXTitleAttribute as String)
            let title = cleanGeminiWindowTitle(rawTitle)
            let key = makeSessionKey(from: title)
            if key == targetKey {
                AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
                logPaste("raised window for session=\(key) title=\(title)")
                return true
            }
        }
        return false
    }

    private func raiseGeminiWindow(matchingTitle targetTitle: String) -> Bool {
        guard AXIsProcessTrusted(), !targetTitle.isEmpty else { return false }
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return false
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (_, windows) = getGeminiWindows(appEl)
        for win in windows {
            let rawTitle = axStringAttr(win, kAXTitleAttribute as String)
            let title = cleanGeminiWindowTitle(rawTitle)
            if titlesMatch(title, targetTitle) {
                AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
                logPaste("raised window by title=\(title)")
                return true
            }
        }
        return false
    }

    private func axFrame(_ el: AXUIElement) -> CGRect? {
        var posVal: CFTypeRef?
        var sizeVal: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
              AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
              let posRef = posVal, let sizeRef = sizeVal else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(posRef as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sizeRef as! AXValue, .cgSize, &sz) else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    private func isSidebarChromeLabel(_ label: String) -> Bool {
        let s = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.count < 2 || s.count > 120 || s.contains("\n") || s.contains("\r") { return true }
        let blocked: Set<String> = [
            "Gemini", "Google Gemini", "新对话", "新建对话", "发起新对话", "New chat", "New Chat",
            "搜索", "Search", "设置", "Settings", "帮助", "Help", "Gem", "Gems", "探索 Gem",
            "Explore Gems", "活动记录", "Activity", "历史记录", "Recent", "最近", "已固定", "Pinned",
            "展开", "收起", "隐藏边栏", "显示边栏", "菜单", "Menu", "升级", "Upgrade", "我的内容",
            "My Stuff", "项目", "Projects", "文件", "Files", "关闭", "最小化", "缩放",
            "今天", "昨天", "过去 7 天", "过去 30 天", "Today", "Yesterday", "Previous 7 Days", "Previous 30 Days",
            "更多", "More", "分享", "Share", "删除", "Delete", "重命名", "Rename", "固定", "Pin",
            "2.5 Pro", "2.5 Flash", "Gemini Advanced", "Ultra", "Pro", "Flash",
        ]
        if blocked.contains(s) { return true }
        return false
    }

    private func extractHeaderConversationTitle(_ win: AXUIElement) -> String {
        guard let winFrame = axFrame(win), winFrame.width > 200 else { return "" }
        let headerMaxY = winFrame.minY + 96
        let minCenterX = winFrame.minX + 160
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 400 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if let f = axFrame(el) {
                if f.minY > headerMaxY + 40 && depth > 2 { continue }
                if (role == (kAXStaticTextRole as String) || role == (kAXButtonRole as String) || role == (kAXPopUpButtonRole as String)),
                   f.minY <= headerMaxY, f.midX >= minCenterX {
                    for raw in [axStringAttr(el, kAXTitleAttribute as String), axStringAttr(el, kAXValueAttribute as String)] {
                        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !isSidebarChromeLabel(clean) && !isGenericSessionTitle(clean) && clean.count <= 90 {
                            return clean
                        }
                    }
                }
            }
            if depth < 12 && role != (kAXStaticTextRole as String) {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }
        return ""
    }

    private func cleanSidebarConversationDescription(_ raw: String) -> (title: String, isPinned: Bool) {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        var pinned = false
        for suffix in ["，已固定", ", 已固定", ", Pinned", "，Pinned"] {
            if s.hasSuffix(suffix) {
                s = String(s.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                pinned = true
            }
        }
        for suffix in ["，需要注意", ", 需要注意", ", needs attention", "，needs attention", ", Needs attention"] {
            if s.hasSuffix(suffix) {
                s = String(s.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        if (s.hasPrefix("“") && s.hasSuffix("”")) || (s.hasPrefix("\"") && s.hasSuffix("\"")) {
            s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return (s, pinned)
    }

    private func findSidebarScrollArea(_ win: AXUIElement) -> AXUIElement? {
        let wf = axFrame(win)
        let leftCutoffX: CGFloat = (wf?.minX ?? 0) + min(380, (wf?.width ?? 1000) * 0.40)
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 600 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXScrollAreaRole as String), let f = axFrame(el), f.minX < leftCutoffX, f.width < 420, f.height > 150 {
                return el
            }
            if depth < 10 && role != (kAXStaticTextRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let children = chRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }
        return nil
    }

    private func findSidebarToggleButton(_ win: AXUIElement) -> AXUIElement? {
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 400 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let id = axStringAttr(el, "AXIdentifier")
            if id == "sidebar_toggle" { return el }
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if depth < 10 && role != (kAXStaticTextRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let children = chRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }
        return nil
    }

    private func findSidebarOutline(_ win: AXUIElement) -> AXUIElement? {
        // Check cached outline first (1 cheap IPC call)
        sidebarCacheLock.lock()
        let cached = cachedSidebarOutline
        sidebarCacheLock.unlock()
        if let ol = cached, axStringAttr(ol, kAXRoleAttribute as String) == (kAXOutlineRole as String) {
            return ol
        }
        // Shallow BFS straight to AXOutline (typically found in <25 nodes, <3ms; never enters chat scroll area!)
        var queue: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !queue.isEmpty && visited < 120 {
            let (el, depth) = queue.removeFirst()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXOutlineRole as String) {
                sidebarCacheLock.lock()
                cachedSidebarOutline = el
                sidebarCacheLock.unlock()
                return el
            }
            if depth < 8 && role != (kAXStaticTextRole as String) && role != (kAXTextAreaRole as String) {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let children = chRef as? [AXUIElement] {
                    for child in children {
                        queue.append((child, depth + 1))
                    }
                }
            }
        }
        return nil
    }

    private func collectVisibleSidebarConversationButtons(_ win: AXUIElement) -> [(el: AXUIElement, convId: String, title: String, isPinned: Bool)] {
        let prefix = "sidebar.conversation."
        guard let outline = findSidebarOutline(win) else { return [] }

        var rows: [AXUIElement] = []
        var rowsRef: CFTypeRef?
        // IMPORTANT: prefer kAXVisibleRowsAttribute so macOS does NOT instantiate offscreen NSTableView rows & trigger AutoLayout CPU spikes in Gemini.app!
        if AXUIElementCopyAttributeValue(outline, kAXVisibleRowsAttribute as CFString, &rowsRef) == .success,
           let rArr = rowsRef as? [AXUIElement], !rArr.isEmpty {
            rows = Array(rArr.prefix(32))
        } else if AXUIElementCopyAttributeValue(outline, kAXRowsAttribute as CFString, &rowsRef) == .success,
           let rArr = rowsRef as? [AXUIElement] {
            rows = Array(rArr.prefix(32))
        } else {
            var chRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(outline, kAXChildrenAttribute as CFString, &chRef) == .success,
               let cArr = chRef as? [AXUIElement] {
                rows = Array(cArr.prefix(32))
            }
        }

        var out: [(el: AXUIElement, convId: String, title: String, isPinned: Bool)] = []
        var seen: Set<String> = []
        var newById: [String: AXUIElement] = [:]
        var newByKey: [String: AXUIElement] = [:]

        for row in rows {
            var stack: [AXUIElement] = [row]
            var visited = 0
            while !stack.isEmpty && visited < 16 {
                let el = stack.removeLast()
                visited += 1
                let axId = axStringAttr(el, "AXIdentifier")
                if axId.hasPrefix(prefix) {
                    let convId = String(axId.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !convId.isEmpty && !seen.contains(convId) {
                        let rawDesc = axStringAttr(el, kAXDescriptionAttribute as String)
                        let rawTitle = rawDesc.isEmpty ? axStringAttr(el, kAXTitleAttribute as String) : rawDesc
                        let cleaned = cleanSidebarConversationDescription(rawTitle)
                        if !cleaned.title.isEmpty {
                            seen.insert(convId)
                            out.append((el, convId, cleaned.title, cleaned.isPinned))
                            newById[convId] = el
                            newByKey[makeSessionKey(from: cleaned.title)] = el
                        }
                    }
                    break
                }
                let role = axStringAttr(el, kAXRoleAttribute as String)
                if role != (kAXStaticTextRole as String) {
                    var chRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                       let children = chRef as? [AXUIElement] {
                        for child in children {
                            stack.append(child)
                        }
                    }
                }
            }
        }

        if !newById.isEmpty {
            sidebarCacheLock.lock()
            for (k, v) in newById { cachedSidebarButtonsById[k] = v }
            for (k, v) in newByKey { cachedSidebarButtonsByKey[k] = v }
            sidebarCacheLock.unlock()
        }
        return out
    }

    private func setSidebarScrollFraction(_ scrollArea: AXUIElement, fraction: Double) -> Bool {
        var vsbRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(scrollArea, kAXVerticalScrollBarAttribute as CFString, &vsbRef) == .success,
              let vsb = vsbRef else {
            return false
        }
        let sbEl = vsb as! AXUIElement
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(sbEl, kAXValueAttribute as CFString, &settable) == .success,
              settable.boolValue else {
            return false
        }
        let clamped = max(0.0, min(1.0, fraction))
        return AXUIElementSetAttributeValue(sbEl, kAXValueAttribute as CFString, NSNumber(value: clamped)) == .success
    }

    private func scanGeminiSidebarConversations(_ appEl: AXUIElement, fullScroll: Bool = false) -> [[String: Any]] {
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else {
            logPaste("sidebarScan no_window")
            return []
        }

        var ordered: [[String: Any]] = []
        var seenIds: Set<String> = []

        let mergeVisible = {
            let batch = self.collectVisibleSidebarConversationButtons(win)
            var added = 0
            for item in batch {
                if seenIds.contains(item.convId) { continue }
                seenIds.insert(item.convId)
                ordered.append([
                    "conv_id": item.convId,
                    "title": item.title,
                    "session_key": self.makeSessionKey(from: item.title),
                    "is_pinned": item.isPinned,
                ])
                added += 1
            }
            return added
        }

        _ = mergeVisible()

        if fullScroll, let scrollArea = findSidebarScrollArea(win) {
            if setSidebarScrollFraction(scrollArea, fraction: 0.35) {
                for frac in [0.35, 0.70, 1.0] {
                    _ = setSidebarScrollFraction(scrollArea, fraction: frac)
                    Thread.sleep(forTimeInterval: 0.12)
                    _ = mergeVisible()
                }
                _ = setSidebarScrollFraction(scrollArea, fraction: 0.0)
            } else {
                var pagesScrolled = 0
                for _ in 0..<5 {
                    let err = AXUIElementPerformAction(scrollArea, "AXScrollDownByPage" as CFString)
                    if err != .success { break }
                    pagesScrolled += 1
                    Thread.sleep(forTimeInterval: 0.12)
                    let added = mergeVisible()
                    if added == 0 { break }
                }
                for _ in 0..<pagesScrolled {
                    AXUIElementPerformAction(scrollArea, "AXScrollUpByPage" as CFString)
                    Thread.sleep(forTimeInterval: 0.06)
                }
            }
        }

        logPaste("sidebarScan fullScroll=\(fullScroll) found=\(ordered.count)")
        return ordered
    }

    private func selectGeminiSidebarConversation(targetConvId: String, targetTitle: String, targetKey: String) -> Bool {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return false
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return false }

        let findAndPress = { () -> Bool in
            let buttons = self.collectVisibleSidebarConversationButtons(win)
            // Priority 1: Exact conv_id match (sidebar.conversation.<c_xxxx>)
            if !targetConvId.isEmpty, let hit = buttons.first(where: { $0.convId == targetConvId }) {
                if AXUIElementPerformAction(hit.el, kAXPressAction as CFString) == .success {
                    self.logPaste("AXPress exact sidebar.conversation.\(hit.convId) title=\(hit.title)")
                    return true
                }
            }
            // Priority 2: Exact session_key or cleaned title match
            if let hit = buttons.first(where: {
                (!targetKey.isEmpty && self.makeSessionKey(from: $0.title) == targetKey) ||
                (!targetTitle.isEmpty && self.titlesMatch($0.title, targetTitle))
            }) {
                if AXUIElementPerformAction(hit.el, kAXPressAction as CFString) == .success {
                    self.logPaste("AXPress matched sidebar title=\(hit.title) id=\(hit.convId)")
                    return true
                }
            }
            return false
        }

        // If sidebar is collapsed (no conversation buttons visible), open it once
        if collectVisibleSidebarConversationButtons(win).isEmpty, let toggleBtn = findSidebarToggleButton(win) {
            AXUIElementPerformAction(toggleBtn, kAXPressAction as CFString)
            Thread.sleep(forTimeInterval: 0.22)
        }

        if findAndPress() { return true }

        // If not in the current viewport, scrub scrollbar / page down to locate and press immediately
        if let scrollArea = findSidebarScrollArea(win) {
            for frac in [0.0, 0.35, 0.70, 1.0] {
                if setSidebarScrollFraction(scrollArea, fraction: frac) {
                    Thread.sleep(forTimeInterval: 0.08)
                    if findAndPress() { return true }
                }
            }
            for _ in 0..<4 {
                if AXUIElementPerformAction(scrollArea, "AXScrollDownByPage" as CFString) != .success { break }
                Thread.sleep(forTimeInterval: 0.10)
                if findAndPress() { return true }
            }
        }
        return false
    }

    private func inspectGeminiWindow(_ win: AXUIElement, isFocused: Bool) -> [String: Any] {
        let rawWinTitle = axStringAttr(win, kAXTitleAttribute as String)
        var sessionTitle = cleanGeminiWindowTitle(rawWinTitle)
        if isGenericSessionTitle(sessionTitle) {
            let headerTitle = extractHeaderConversationTitle(win)
            if !headerTitle.isEmpty {
                sessionTitle = headerTitle
            }
        }
        let sessionKey = makeSessionKey(from: sessionTitle)

        // Forward-order DFS strictly targeting the composer region (nodes ~20-35, ~1-3ms),
        // immune to 1000+ node chat histories!
        let snap = inspectComposerInWindow(win)
        if snap.busy {
            markSessionObservedBusy(sessionKey)
            return [
                "busy": true,
                "awaiting_approval": snap.awaitingApproval,
                "composer_has_text": snap.composerHasText,
                "matched_label": snap.matchedLabel,
                "session_key": sessionKey,
                "session_title": sessionTitle,
                "is_focused": isFocused,
                "reason": snap.awaitingApproval ? "gemini_awaiting_approval" : "gemini_generating",
            ]
        }
        return [
            "busy": false,
            "awaiting_approval": false,
            "composer_has_text": snap.composerHasText,
            "matched_label": "",
            "session_key": sessionKey,
            "session_title": sessionTitle,
            "is_focused": isFocused,
            "reason": snap.composerHasText ? "composer_has_text" : "idle",
        ]
    }

    private func detectGeminiGenerating(includeSidebar: Bool = false, fullScroll: Bool = false) -> [String: Any] {
        guard AXIsProcessTrusted() else {
            return [
                "ok": true,
                "busy": false,
                "trusted": false,
                "running": false,
                "has_active_window": false,
                "session_key": "",
                "session_title": "",
                "sessions": [],
                "sidebar_conversations": [],
                "sidebar_titles": [],
                "reason": "no_accessibility",
            ]
        }
        let geminiBundleId = "com.google.GeminiMacOS"
        guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: geminiBundleId).first else {
            return [
                "ok": true,
                "busy": false,
                "trusted": true,
                "running": false,
                "has_active_window": false,
                "session_key": "",
                "session_title": "",
                "sessions": [],
                "sidebar_conversations": [],
                "sidebar_titles": [],
                "reason": "gemini_not_running",
            ]
        }

        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focusedWin, allWins) = getGeminiWindows(appEl)
        if allWins.isEmpty {
            return [
                "ok": true,
                "busy": false,
                "trusted": true,
                "running": true,
                "has_active_window": false,
                "session_key": "",
                "session_title": "",
                "sessions": [],
                "sidebar_conversations": [],
                "sidebar_titles": [],
                "reason": "no_window",
            ]
        }

        var sessions: [[String: Any]] = []
        var primaryInfo: [String: Any]? = nil

        for (idx, win) in allWins.prefix(6).enumerated() {
            let isFocused = (focusedWin != nil && CFEqual(win, focusedWin!)) || (focusedWin == nil && idx == 0)
            let info = inspectGeminiWindow(win, isFocused: isFocused)
            sessions.append(info)
            if isFocused && primaryInfo == nil {
                primaryInfo = info
            }
        }

        let primary = primaryInfo ?? sessions[0]
        let sidebarConvs = includeSidebar ? scanGeminiSidebarConversations(appEl, fullScroll: fullScroll) : []
        let sidebarTitles = sidebarConvs.compactMap { $0["title"] as? String }
        return [
            "ok": true,
            "busy": primary["busy"] as? Bool ?? false,
            "trusted": true,
            "running": true,
            "has_active_window": true,
            "matched_label": primary["matched_label"] as? String ?? "",
            "session_key": primary["session_key"] as? String ?? "sess_default",
            "session_title": primary["session_title"] as? String ?? "默认会话",
            "sessions": sessions,
            "sidebar_conversations": sidebarConvs,
            "sidebar_titles": sidebarTitles,
            "reason": primary["reason"] as? String ?? "idle",
        ]
    }

    // MARK: - WKUIDelegate (confirm / alert / prompt / file picker / target=_blank links)
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "Gemini 协作"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "确认操作"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        let resp = alert.runModal()
        completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let openPanel = NSOpenPanel()
        openPanel.allowsMultipleSelection = parameters.allowsMultipleSelection
        openPanel.canChooseFiles = true
        openPanel.canChooseDirectories = parameters.allowsDirectories
        openPanel.begin { result in
            completionHandler(result == .OK ? openPanel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if !didFallbackToMainPort && cooperationURL != fallbackCooperationURL {
            didFallbackToMainPort = true
            cooperationURL = fallbackCooperationURL
            webView.load(URLRequest(url: cooperationURL))
            return
        }
        retryLoadTimer?.invalidate()
        retryLoadTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: false) { [weak self] _ in
            guard let self, !self.isTerminatingApp else { return }
            self.didFallbackToMainPort = false
            self.cooperationURL = makeCooperationURL()
            self.bootstrapServerAndLoadUI()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url,
           let host = url.host,
           host != "127.0.0.1" && host != "localhost" && url.scheme != "about" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
