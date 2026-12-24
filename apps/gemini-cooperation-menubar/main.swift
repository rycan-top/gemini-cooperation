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
let HOT_BUNDLE_PUBLIC_KEY_B64 = "nLlA2Ya78W/jCdxvcb+rS2O0OyziuZlSLLkqqHzk9wQ="


final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    var statusItem: NSStatusItem!
    var statusPopover: NSPopover?
    var statusPopoverVC: MenubarStatusPopoverViewController?
    var panel: FloatingPanel!
    var webView: DragInterceptWebView!
    var hotKeyToggleRef: EventHotKeyRef?
    var hotKeyQuoteRef: EventHotKeyRef?
    var hotKeyErrorRef: EventHotKeyRef?
    var hotKeyShotRef: EventHotKeyRef?
    var isPinnedOnTop = false
    var replyNotifyEnabled = true
    var replyNotifySkipFrontmost = true
    var longSessionRemindEnabled = true
    var longSessionTurnThreshold = 20
    var sessionTurnCounts: [String: Int] = [:]
    var activeSessionBucketKey: String = ""
    var activeSessionBucketTitle: String = ""
    var pendingGenericTurns: Int = 0
    var lastNotifiedLongSessionBucket: String = ""
    var lastNotifiedLongSessionTurns: Int = 0
    var mutedLongSessionBuckets: Set<String> = []
    var snoozedLongSessionExtraTurns: [String: Int] = [:]
    var monitorIntervalSec: TimeInterval = 5.5
    var hudBannerPanel: NSPanel?
    var hudBannerTimer: Timer?
    var hudBannerAction: (() -> Void)?
    var pinMenuItem: NSMenuItem!
    var notifyMenuItem: NSMenuItem!
    var dockMenuItem: NSMenuItem!
    var launchAtLoginMenuItem: NSMenuItem!
    var autoCheckUpdatesEnabled = true
    var uiLanguage: String = "zh"
    var appDidBecomeActiveObserver: NSObjectProtocol?
    var panelDidBecomeKeyObserver: NSObjectProtocol?
    var axApiDistributedObserver: NSObjectProtocol?
    var axGrantPollTimer: Timer?
    var axGrantPollRemaining: Int = 0
    var lastKnownAxTrusted: Bool = AXIsProcessTrusted()
    #if SPARKLE_ENABLED
    var sparkleUpdaterController: SPUStandardUpdaterController?
    #endif
    var cooperationURL = makeCooperationURL()
    let fallbackCooperationURL = makeCooperationURL(
        portOverride: ProcessInfo.processInfo.environment["MAC_MCP_PORT"] ?? "3847"
    )
    var didFallbackToMainPort = false

    // Embedded standalone Node.js server lifecycle state
    var embeddedServerProcess: Process?
    var embeddedServerLogHandle: FileHandle?
    var serverMode: String = "mcp"
    var isEmbeddedServerOwned: Bool = false
    var serverStatusText: String = "正在检测本地服务..."
    var serverRestartAttempts: Int = 0
    var isTerminatingApp: Bool = false
    var showDockIcon: Bool = false
    var serverReadyLoaded: Bool = false
    var retryLoadTimer: Timer?

    // Background reply-completion monitor state
    let monitorQueue = DispatchQueue(label: "local.macmcp.gemini-cooperation.monitor", qos: .utility)
    var monitorTimer: Timer?
    var quotaPassiveTimer: Timer?
    var isPollingBusy = false
    var wasGeminiBusy = false
    var lastBusySessionTitle = "当前会话"
    var consecutiveIdleChecks = 0

    // High-speed AX sidebar & composer element cache (enables ms-level switch & send)
    let sidebarCacheLock = NSLock()
    var cachedSidebarButtonsById: [String: AXUIElement] = [:]
    var cachedSidebarButtonsByKey: [String: AXUIElement] = [:]
    var cachedSidebarOutline: AXUIElement? = nil
    var cachedComposerElement: AXUIElement? = nil
    var lastSidebarScanTime: CFAbsoluteTime = 0
    var cachedSidebarScanResult: [[String: Any]] = []
    var activeUserActionCount: Int = 0
    var pasteInFlight: Bool = false
    var lastNativeSendTimeBySession: [String: CFAbsoluteTime] = [:]
    var seenBusySinceSendBySession: Set<String> = []
    var lastSilentSettingsBootstrapTime: TimeInterval = 0
    var lastPassiveMuseQuotaTime: TimeInterval = 0
    var cooperationToken: String = ""

    func isWithinPostSendAntiMergeGrace(_ sessionKey: String) -> Bool {
        let key = sessionKey.isEmpty ? "sess_default" : sessionKey
        sidebarCacheLock.lock()
        let lastTs = lastNativeSendTimeBySession[key] ?? 0
        let sawBusy = seenBusySinceSendBySession.contains(key)
        sidebarCacheLock.unlock()
        if lastTs <= 0 || sawBusy { return false }
        return (CFAbsoluteTimeGetCurrent() - lastTs) < 2.2
    }

    func recordNativeSendSuccess(_ sessionKey: String) {
        let key = sessionKey.isEmpty ? "sess_default" : sessionKey
        sidebarCacheLock.lock()
        lastNativeSendTimeBySession[key] = CFAbsoluteTimeGetCurrent()
        seenBusySinceSendBySession.remove(key)
        sidebarCacheLock.unlock()
    }

    func markSessionObservedBusy(_ sessionKey: String) {
        let key = sessionKey.isEmpty ? "sess_default" : sessionKey
        sidebarCacheLock.lock()
        seenBusySinceSendBySession.insert(key)
        sidebarCacheLock.unlock()
    }

    func readLiveComposerText() -> String {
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

    func clearUnsentPastedComposerText(_ expectedText: String) {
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
        // Always run unified Collaboration + Mac MCP engine (:3847 + :3848);
        // users control MCP feature visibility directly inside App Settings.
        serverMode = "mcp"
        UserDefaults.standard.set("mcp", forKey: "cooperationServerMode")
        if UserDefaults.standard.object(forKey: "replyNotifyEnabled") != nil {
            replyNotifyEnabled = UserDefaults.standard.bool(forKey: "replyNotifyEnabled")
        }
        if UserDefaults.standard.object(forKey: "replyNotifySkipFrontmost") != nil {
            replyNotifySkipFrontmost = UserDefaults.standard.bool(forKey: "replyNotifySkipFrontmost")
        }
        if UserDefaults.standard.object(forKey: "longSessionRemindEnabled") != nil {
            longSessionRemindEnabled = UserDefaults.standard.bool(forKey: "longSessionRemindEnabled")
        }
        let savedTurnThreshold = UserDefaults.standard.integer(forKey: "longSessionTurnThreshold")
        if savedTurnThreshold >= 5 && savedTurnThreshold <= 200 {
            longSessionTurnThreshold = savedTurnThreshold
        }
        if UserDefaults.standard.object(forKey: "isPinnedOnTop") != nil {
            isPinnedOnTop = UserDefaults.standard.bool(forKey: "isPinnedOnTop")
        }
        if UserDefaults.standard.object(forKey: "autoCheckUpdatesEnabled") != nil {
            autoCheckUpdatesEnabled = UserDefaults.standard.bool(forKey: "autoCheckUpdatesEnabled")
        }
        if let savedLang = UserDefaults.standard.string(forKey: "cooperationUiLanguage"), !savedLang.isEmpty {
            uiLanguage = savedLang.lowercased().hasPrefix("en") ? "en" : "zh"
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
        panelDidBecomeKeyObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: panel,
            queue: .main
        ) { [weak self] _ in
            self?.pushPermissionsStatusToWeb(reqId: "")
        }
        axApiDistributedObserver = DistributedNotificationCenter.default().addObserver(
            forName: NSNotification.Name("com.apple.accessibility.api"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            // macOS updates TCC state slightly asynchronously after the notification fires.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self else { return }
                self.lastKnownAxTrusted = AXIsProcessTrusted()
                if self.lastKnownAxTrusted {
                    self.stopAxGrantWatchTimer()
                }
                self.pushPermissionsStatusToWeb(reqId: "")
            }
        }
        if !AXIsProcessTrusted() {
            startAxGrantWatchTimer(durationSeconds: 120)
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
        if let obs = panelDidBecomeKeyObserver {
            NotificationCenter.default.removeObserver(obs)
            panelDidBecomeKeyObserver = nil
        }
        if let obs = axApiDistributedObserver {
            DistributedNotificationCenter.default().removeObserver(obs)
            axApiDistributedObserver = nil
        }
        stopAxGrantWatchTimer()
        retryLoadTimer?.invalidate()
        monitorTimer?.invalidate()
        quotaPassiveTimer?.invalidate()
        stopEmbeddedServer()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPanel()
        return true
    }

    // Stored properties for extension files (Swift extensions cannot hold stored properties)
    var activeServerIsHot = false
    var activeServerStartTime: TimeInterval = 0
    var hotUpdateInProgress = false
    var shellUpdateInProgress = false
    var cachedNodeBinaryURL: URL?
    var didResolveNodeBinary = false
    var lastPassiveQuotaCheckTime: TimeInterval = 0
    var lastPassiveQuotaRefreshClickTime: TimeInterval = 0
    var pendingQuotaRefreshAfterReply: Bool = false

    @objc func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: - Native Bridge: Paste & Busy Detection (WKScriptMessageHandler)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
