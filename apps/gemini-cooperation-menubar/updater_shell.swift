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

// Hot update + Sparkle/fallback update checking.
// Split from main.swift (pure move; private -> internal for cross-file access).

extension AppDelegate {
    func hasValidSparklePublicKey() -> Bool {
        let raw = (Bundle.main.infoDictionary?["SUPublicEDKey"] as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.count == 44 && raw.hasSuffix("=")
    }

    func setupUpdater() {
        #if SPARKLE_ENABLED
        guard hasValidSparklePublicKey() else {
            // Without SUPublicEDKey in Info.plist, Sparkle 2 fails EdDSA verification with a
            // generic "An error occurred while downloading the update." dialog. Fall back to the
            // built-in appcast checker + direct download modal instead.
            sparkleUpdaterController = nil
            return
        }
        let controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        controller.updater.automaticallyChecksForUpdates = autoCheckUpdatesEnabled
        sparkleUpdaterController = controller
        #endif
    }

    func embeddedNodeURL() -> URL {
        return Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/node")
    }

    func embeddedServerEntryURL() -> URL {
        return Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/server/src/index.js")
    }

    func embeddedServerRootURL() -> URL {
        return Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/server")
    }

    func hotServerRootURL() -> URL {
        return userDataDirectoryURL().appendingPathComponent("hot-server", isDirectory: true)
    }


    func compareSemverStrings(_ a: String, _ b: String) -> Int {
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

    func ensureHotNodeModulesSymlink(at serverDir: URL) {
        let fm = FileManager.default
        let bundledRoot = embeddedServerRootURL()
        let bundledMods = bundledRoot.appendingPathComponent("node_modules")
        if fm.fileExists(atPath: bundledMods.path) {
            let targetLink = serverDir.appendingPathComponent("node_modules")
            if (try? fm.destinationOfSymbolicLink(atPath: targetLink.path)) != bundledMods.path {
                try? fm.removeItem(at: targetLink)
                try? fm.createSymbolicLink(at: targetLink, withDestinationURL: bundledMods)
            }
        }
        // Symlink heavy static assets from the installed .app when omitted from
        // slim hot-update bundles (~450 KB vs ~3.3 MB). If a hot bundle ships
        // its own updated copy of any path, keep the hot bundle's copy.
        let sharedAssets = [
            "src/cooperation/vendor",
            "src/cooperation/hud/assets",
            "src/apps/voyager-probe.html",
        ]
        for rel in sharedAssets {
            let src = bundledRoot.appendingPathComponent(rel)
            let dst = serverDir.appendingPathComponent(rel)
            guard fm.fileExists(atPath: src.path) else { continue }
            if fm.fileExists(atPath: dst.path) {
                // Keep real directory/file shipped by hot bundle; refresh stale symlink if needed
                if let existingDest = try? fm.destinationOfSymbolicLink(atPath: dst.path), existingDest != src.path {
                    try? fm.removeItem(at: dst)
                    try? fm.createSymbolicLink(at: dst, withDestinationURL: src)
                }
                continue
            }
            try? fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? fm.createSymbolicLink(at: dst, withDestinationURL: src)
        }
    }

    /// Resolve active server root: prefer `~/.gemini-cooperation/hot-server` when valid, healthy, and version >= bundled shell version.
    func resolveActiveServerRoot() -> (root: URL, entry: URL, isHot: Bool, hotVersion: String, hotBuild: String) {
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
            let shellVer = appShortVersion()
            let bundledBuild = (Bundle.main.infoDictionary?["GCBundledBuild"] as? String) ?? ""
            // A same-version hot bundle older than the bundled UI must not
            // shadow it (installing a newer DMG of the same version would
            // otherwise stay stuck on the old interface, possibly one
            // without a hot-update entry point). Hot builds and bundled
            // builds share the YYYYMMDDHHMMSS-<commit> stamp format, so the
            // timestamp prefix compares lexicographically. Shells built
            // before GCBundledBuild existed keep the legacy behaviour.
            let hotIsStale = compareSemverStrings(hotVer, shellVer) == 0
                && !bundledBuild.isEmpty
                && (hotBuild.isEmpty || hotBuild < bundledBuild)
            if !hotVer.isEmpty && compareSemverStrings(hotVer, shellVer) >= 0 && !hotIsStale {
                ensureHotNodeModulesSymlink(at: hotRoot)
                return (hotRoot, hotEntry, true, hotVer, hotBuild)
            }
        }
        let bundledRoot = embeddedServerRootURL()
        return (bundledRoot, embeddedServerEntryURL(), false, "", "")
    }

    func performHotUpdate(reqId: String, bundleUrlString: String, expectedSha256: String, version: String, build: String, signatureB64: String = "") {
        let reply: ([String: Any]) -> Void = { [weak self] payload in
            guard let self, !reqId.isEmpty else { return }
            self.sendNativeBridgeResult(callbackName: "__onNativeHotUpdateResult", reqId: reqId, payload: payload)
        }
        if hotUpdateInProgress {
            reply(["ok": false, "error": "热更新正在进行中，请稍候"])
            return
        }
        let shellVer = appShortVersion()
        let bundledBuild = (Bundle.main.infoDictionary?["GCBundledBuild"] as? String) ?? ""
        let verCmp = compareSemverStrings(version, shellVer)
        if verCmp < 0 || (verCmp == 0 && !bundledBuild.isEmpty && (build.isEmpty || build <= bundledBuild)) {
            reply(["ok": false, "skipped": true, "error": "当前内置版本已是最新或更新，已跳过旧的热更新包"])
            return
        }
        let activeResolved = resolveActiveServerRoot()
        if activeResolved.isHot && !activeResolved.hotVersion.isEmpty {
            let activeHotVerCmp = compareSemverStrings(version, activeResolved.hotVersion)
            if activeHotVerCmp < 0 || (activeHotVerCmp == 0 && !build.isEmpty && !activeResolved.hotBuild.isEmpty && build <= activeResolved.hotBuild) {
                reply(["ok": false, "skipped": true, "error": "当前已运行该热更新版本，无需重复应用"])
                return
            }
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

        let sessionCfg = URLSessionConfiguration.ephemeral
        sessionCfg.timeoutIntervalForRequest = 45.0
        sessionCfg.timeoutIntervalForResource = 75.0
        sessionCfg.waitsForConnectivity = false
        let hotSession = URLSession(configuration: sessionCfg)

        let finishFail: (String) -> Void = { [weak self] msg in
            hotSession.finishTasksAndInvalidate()
            DispatchQueue.main.async {
                self?.hotUpdateInProgress = false
                self?.notifyShellUpdateProgress(stage: "error", message: msg)
                reply(["ok": false, "error": msg])
            }
        }

        func startDownload(attempt: Int) {
            self.notifyShellUpdateProgress(stage: "downloading", message: "正在下载… 0%", percent: 0)
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 45.0)
            req.setValue("Gemini-Cooperation-Updater", forHTTPHeaderField: "User-Agent")
            var progressObs: NSKeyValueObservation?
            var lastReportedPct = -1
            let task = hotSession.dataTask(with: req) { [weak self] data, response, error in
                progressObs?.invalidate()
                progressObs = nil
                guard let self else {
                    hotSession.finishTasksAndInvalidate()
                    return
                }
                if let error {
                    if attempt == 0 {
                        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.8) {
                            startDownload(attempt: 1)
                        }
                        return
                    }
                    let nsErr = error as NSError
                    let hint = nsErr.code == NSURLErrorTimedOut
                        ? "下载热更新包超时（当前网络直连 GitHub 较慢，可切换网络/代理后重试）"
                        : "下载热更新包失败：\(error.localizedDescription)"
                    finishFail(hint)
                    return
                }
                if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                    if attempt == 0 && (http.statusCode >= 500 || http.statusCode == 408 || http.statusCode == 429) {
                        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.8) {
                            startDownload(attempt: 1)
                        }
                        return
                    }
                    finishFail("下载热更新包返回 HTTP \(http.statusCode)")
                    return
                }
                guard let data, !data.isEmpty else {
                    finishFail("下载的热更新包为空")
                    return
                }
                hotSession.finishTasksAndInvalidate()

                self.notifyShellUpdateProgress(stage: "installing", message: "正在安装…")

                // Strict SHA256 verification before extracting anything
                let digest = SHA256.hash(data: data)
                let actualSha = digest.map { String(format: "%02x", $0) }.joined()
                guard actualSha == cleanSha else {
                    finishFail("SHA256 校验不匹配，已中止安装")
                    return
                }

                // Ed25519 manifest signature over "version\nbuild\nsha256".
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
                    self.hotUpdateInProgress = false
                    // Reply first so the frosted "将在 3 秒后重启…" countdown pill displays cleanly before reloading.
                    self.notifyShellUpdateProgress(stage: "relaunching", message: "将在 3 秒后重启…", countdownSeconds: 3)
                    reply([
                        "ok": true,
                        "applied": true,
                        "countdown_seconds": 3,
                        "version": version,
                        "build": build,
                        "message": "热更新已完成（v\(version)），将在 3 秒后重启…",
                    ])
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3.2) { [weak self] in
                        guard let self, !self.isTerminatingApp else { return }
                        self.serverRestartAttempts = 0
                        self.stopEmbeddedServer()
                        self.startEmbeddedServer()
                        self.pollUntilServerReady(attemptsRemaining: 50)
                    }
                }
            }
            progressObs = task.progress.observe(\.fractionCompleted, options: [.new]) { [weak self] progress, _ in
                let pct = max(0, min(100, Int((progress.fractionCompleted * 100.0).rounded())))
                if pct != lastReportedPct {
                    lastReportedPct = pct
                    self?.notifyShellUpdateProgress(stage: "downloading", message: "正在下载… \(pct)%", percent: pct)
                }
            }
            task.resume()
        }
        startDownload(attempt: 0)
    }

    func appShortVersion() -> String {
        return (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.5.1"
    }

    func isSparkleAvailable() -> Bool {
        #if SPARKLE_ENABLED
        return sparkleUpdaterController != nil && hasValidSparklePublicKey()
        #else
        return false
        #endif
    }

    func pushPermissionsStatusToWeb(reqId: String) {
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
            let activeHot = self.resolveActiveServerRoot()
            var hotVersion = ""
            if activeHot.isHot,
               let metaData = try? Data(contentsOf: self.hotServerRootURL().appendingPathComponent(".hot-meta.json")),
               let metaObj = try? JSONSerialization.jsonObject(with: metaData) as? [String: Any],
               let hv = metaObj["version"] as? String {
                hotVersion = hv
            }
            let payload: [String: Any] = [
                "ok": true,
                "isNativeApp": true,
                "accessibility": axTrusted,
                "notifications": notifStatus,
                "launchAtLogin": self.isLaunchAtLoginEnabled(),
                "serverMode": self.serverMode,
                "appVersion": self.appShortVersion(),
                "hotActive": activeHot.isHot,
                "hotVersion": hotVersion,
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

    func maybeAutoCheckForUpdates() {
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

    @objc func checkForUpdatesAction() {
        #if SPARKLE_ENABLED
        if let controller = sparkleUpdaterController {
            NSApp.activate(ignoringOtherApps: true)
            controller.checkForUpdates(nil)
            return
        }
        #endif
        performFallbackUpdateCheck(interactive: true, reqId: "")
    }

    func performFallbackUpdateCheck(interactive: Bool, reqId: String) {
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "lastUpdateCheckEpoch")
        var checkComps = URLComponents(url: cooperationURL, resolvingAgainstBaseURL: false)
        checkComps?.path = "/api/cooperation/updates/check"
        checkComps?.query = nil
        var hotComps = URLComponents(url: cooperationURL, resolvingAgainstBaseURL: false)
        hotComps?.path = "/api/cooperation/updates/hot"
        hotComps?.query = nil
        guard let checkURL = checkComps?.url, let hotURL = hotComps?.url else { return }

        let group = DispatchGroup()
        let lock = NSLock()
        var appResult: [String: Any]?
        var appError: Error?
        var hotResult: [String: Any]?

        var checkReq = URLRequest(url: checkURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 25.0)
        checkReq.httpMethod = "GET"
        group.enter()
        URLSession.shared.dataTask(with: checkReq) { data, _, error in
            defer { group.leave() }
            lock.lock()
            defer { lock.unlock() }
            appError = error
            if let data, let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                appResult = parsed
            }
        }.resume()

        var hotReq = URLRequest(url: hotURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 25.0)
        hotReq.httpMethod = "GET"
        group.enter()
        URLSession.shared.dataTask(with: hotReq) { data, _, _ in
            defer { group.leave() }
            lock.lock()
            defer { lock.unlock() }
            if let data, let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                hotResult = parsed
            }
        }.resume()

        group.notify(queue: .main) { [weak self] in
            guard let self else { return }
            var result: [String: Any] = appResult ?? [
                "ok": false,
                "status": "offline",
                "has_update": false,
                "current_version": self.appShortVersion(),
                "message": appError?.localizedDescription ?? "无法连接本地服务检查更新",
            ]
            let needsShellUpgrade = (hotResult?["needs_shell_upgrade"] as? Bool) ?? false
            let hasAppUpdate = (result["has_update"] as? Bool) ?? false
            let hasHotUpdate = (hotResult?["has_hot_update"] as? Bool) ?? false

            if !reqId.isEmpty {
                if let hotResult {
                    result["hot_update"] = hotResult
                }
                self.sendNativeBridgeResult(callbackName: "__onNativeUpdateCheckResult", reqId: reqId, payload: result)
                return
            }

            // 1. Shell upgrade required or newer release version -> prompt full .app upgrade
            if needsShellUpgrade || hasAppUpdate {
                let latestVer = ((result["latest_version"] as? String) ?? (hotResult?["latest_version"] as? String) ?? "")
                    .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
                let msg = needsShellUpgrade
                    ? ((hotResult?["message"] as? String) ?? (result["message"] as? String) ?? "发现新版本 v\(latestVer)")
                    : ((result["message"] as? String) ?? "发现新版本 v\(latestVer)")
                let dlUrlStr = (result["download_url"] as? String)
                    ?? (result["releases_url"] as? String)
                    ?? (hotResult?["releases_url"] as? String)
                    ?? ""
                let notes = (result["notes"] as? String) ?? (hotResult?["notes"] as? String) ?? ""

                NSApp.activate(ignoringOtherApps: true)
                let alert = NSAlert()
                alert.alertStyle = .informational
                if let icon = NSApp.applicationIconImage {
                    alert.icon = icon
                }
                alert.messageText = "发现新版本 v\(latestVer)"
                alert.informativeText = notes.isEmpty ? msg : "\(msg)\n\n\(notes)"
                alert.addButton(withTitle: "立即更新并重启")
                alert.addButton(withTitle: "稍后提醒")
                if alert.runModal() == .alertFirstButtonReturn {
                    self.performShellAppUpdate(reqId: "", downloadUrlString: dlUrlStr, version: latestVer)
                }
                return
            }

            // 2. Lightweight hot update available -> apply seamlessly in the same check flow
            if hasHotUpdate,
               let hot = hotResult,
               let bundleUrl = hot["bundle_url"] as? String, !bundleUrl.isEmpty,
               let sha256 = hot["sha256"] as? String, !sha256.isEmpty,
               let version = hot["latest_version"] as? String, !version.isEmpty,
               let build = hot["latest_build"] as? String, !build.isEmpty {
                let sig = (hot["signature"] as? String) ?? ""
                self.performHotUpdate(
                    reqId: "",
                    bundleUrlString: bundleUrl,
                    expectedSha256: sha256,
                    version: version,
                    build: build,
                    signatureB64: sig
                )
                return
            }

            // 3. Up to date (or offline error)
            if interactive && reqId.isEmpty {
                let curVer = ((result["current_version"] as? String) ?? (hotResult?["current_version"] as? String) ?? self.appShortVersion())
                    .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
                let appErr = ((result["status"] as? String) == "offline") || ((result["ok"] as? Bool) == false)
                let hotErr = hotResult == nil || ((hotResult?["status"] as? String) == "offline") || ((hotResult?["ok"] as? Bool) == false)
                let isErr = appErr && hotErr
                let msg = (result["message"] as? String) ?? (hotResult?["message"] as? String) ?? "检查更新完成"
                self.showNativeUpdateAlert(
                    reqId: "",
                    title: isErr ? "检查更新失败" : "您使用的就是最新版！",
                    message: isErr ? msg : "Gemini Cooperation \(curVer) 是当前的最新版本。",
                    primaryButton: "好",
                    secondaryButton: "",
                    actionUrl: "",
                    style: isErr ? "warning" : "informational"
                )
            }
        }
    }

    func showNativeUpdateAlert(
        reqId: String,
        title: String,
        message: String,
        primaryButton: String = "好",
        secondaryButton: String = "",
        actionUrl: String = "",
        style: String = "informational"
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.alertStyle = (style == "warning" || style == "critical") ? .warning : .informational
            if let icon = NSApp.applicationIconImage {
                alert.icon = icon
            }
            alert.messageText = title
            alert.informativeText = message
            alert.addButton(withTitle: primaryButton)
            if !secondaryButton.isEmpty {
                alert.addButton(withTitle: secondaryButton)
            }
            let resp = alert.runModal()
            let clickedPrimary = (resp == .alertFirstButtonReturn)
            if clickedPrimary, !actionUrl.isEmpty, let u = URL(string: actionUrl), (u.scheme == "https" || u.scheme == "http") {
                NSWorkspace.shared.open(u)
            }
            if !reqId.isEmpty {
                self.sendNativeBridgeResult(
                    callbackName: "__onNativeUpdateAlertResult",
                    reqId: reqId,
                    payload: ["ok": true, "button": clickedPrimary ? "primary" : "secondary"]
                )
            }
        }
    }

    private func notifyShellUpdateProgress(stage: String, message: String, percent: Int? = nil, countdownSeconds: Int? = nil) {
        var payload: [String: Any] = ["stage": stage, "message": message]
        if let percent { payload["percent"] = percent }
        if let countdownSeconds { payload["countdown_seconds"] = countdownSeconds }
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  let data = try? JSONSerialization.data(withJSONObject: payload),
                  let jsonStr = String(data: data, encoding: .utf8) else { return }
            self.webView?.evaluateJavaScript("window.__onNativeShellUpdateProgress && window.__onNativeShellUpdateProgress(\(jsonStr));", completionHandler: nil)
        }
    }

    private func sha256OfFile(at url: URL) -> String? {
        guard let fh = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? fh.close() }
        var hasher = SHA256()
        while true {
            let chunk = fh.readData(ofLength: 262_144)
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private func resolveShellUpdateCandidateURLs(downloadUrlString: String, version: String) -> [URL] {
        let cleanVer = version.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
        let isStandalone = FileManager.default.isExecutableFile(atPath: embeddedNodeURL().path)
        #if arch(arm64)
        let hostArch = "arm64"
        #else
        let hostArch = "x86_64"
        #endif
        let preferredName = cleanVer.isEmpty ? "" : (
            isStandalone
                ? "Gemini-Cooperation-\(cleanVer)-\(hostArch)-standalone.dmg"
                : "Gemini-Cooperation-\(cleanVer)-universal-lite.dmg"
        )

        var candidates: [URL] = []
        let addUnique: (URL?) -> Void = { u in
            guard let u, u.scheme == "https" else { return }
            if !candidates.contains(u) { candidates.append(u) }
        }

        if let rawUrl = URL(string: downloadUrlString), rawUrl.scheme == "https" {
            if !preferredName.isEmpty && rawUrl.path.contains("/releases/download/") {
                addUnique(rawUrl.deletingLastPathComponent().appendingPathComponent(preferredName))
            }
            if rawUrl.pathExtension.lowercased() == "dmg" {
                addUnique(rawUrl)
            }
        }
        if !preferredName.isEmpty {
            addUnique(URL(string: "https://github.com/rycan-top/gemini-cooperation/releases/download/v\(cleanVer)/\(preferredName)"))
            // Fallback to standalone arm64/x86_64 if lite isn't published for a release
            if !isStandalone {
                addUnique(URL(string: "https://github.com/rycan-top/gemini-cooperation/releases/download/v\(cleanVer)/Gemini-Cooperation-\(cleanVer)-\(hostArch)-standalone.dmg"))
            }
        }
        return candidates
    }

    /// Download the matching macOS .dmg directly inside the app, verify SHA256 & codesign,
    /// atomically replace the running .app bundle in place, and relaunch automatically.
    func performShellAppUpdate(reqId: String, downloadUrlString: String, version: String) {
        let reply: ([String: Any]) -> Void = { [weak self] payload in
            guard let self else { return }
            if !reqId.isEmpty {
                self.sendNativeBridgeResult(callbackName: "__onNativeShellUpdateResult", reqId: reqId, payload: payload)
            } else if let ok = payload["ok"] as? Bool, !ok {
                let errMsg = (payload["error"] as? String) ?? "更新失败"
                self.showNativeUpdateAlert(
                    reqId: "",
                    title: "应用更新失败",
                    message: errMsg,
                    primaryButton: "好",
                    secondaryButton: "",
                    actionUrl: "",
                    style: "warning"
                )
            }
        }

        if shellUpdateInProgress || hotUpdateInProgress {
            reply(["ok": false, "error": "已有更新任务正在进行中，请稍候"])
            return
        }

        let currentAppURL = Bundle.main.bundleURL.standardizedFileURL
        guard currentAppURL.pathExtension.lowercased() == "app" else {
            reply(["ok": false, "error": "当前不是打包版 .app 运行环境，无法直接替换安装"])
            return
        }
        let parentDir = currentAppURL.deletingLastPathComponent()
        guard FileManager.default.isWritableFile(atPath: parentDir.path) else {
            reply(["ok": false, "error": "应用所在目录无写入权限（\(parentDir.path)），请将应用拖入 /Applications 后重试"])
            return
        }

        let candidates = resolveShellUpdateCandidateURLs(downloadUrlString: downloadUrlString, version: version)
        guard !candidates.isEmpty else {
            reply(["ok": false, "error": "未找到可用的安装包下载地址"])
            return
        }

        shellUpdateInProgress = true
        let cleanVer = version.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
        notifyShellUpdateProgress(stage: "downloading", message: "正在下载… 0%", percent: 0)

        let sessionCfg = URLSessionConfiguration.ephemeral
        sessionCfg.timeoutIntervalForRequest = 60.0
        sessionCfg.timeoutIntervalForResource = 300.0
        sessionCfg.waitsForConnectivity = false
        let dlSession = URLSession(configuration: sessionCfg)

        let finishFail: (String) -> Void = { [weak self] msg in
            dlSession.finishTasksAndInvalidate()
            DispatchQueue.main.async {
                self?.shellUpdateInProgress = false
                self?.notifyShellUpdateProgress(stage: "error", message: msg)
                reply(["ok": false, "error": msg])
            }
        }

        func fetchExpectedSha256(for dmgURL: URL, completion: @escaping (String?) -> Void) {
            let sumsURL = dmgURL.deletingLastPathComponent().appendingPathComponent("SHA256SUMS.txt")
            var req = URLRequest(url: sumsURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10.0)
            req.setValue("Gemini-Cooperation-Updater", forHTTPHeaderField: "User-Agent")
            dlSession.dataTask(with: req) { data, resp, _ in
                guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
                      let data, let text = String(data: data, encoding: .utf8) else {
                    completion(nil)
                    return
                }
                let targetName = dmgURL.lastPathComponent
                for rawLine in text.split(separator: "\n") {
                    let parts = rawLine.split(whereSeparator: { $0 == " " || $0 == "\t" })
                    if parts.count >= 2 {
                        let hash = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        let file = String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "^\\*", with: "", options: .regularExpression)
                        if file == targetName && hash.count == 64 {
                            completion(hash)
                            return
                        }
                    }
                }
                completion(nil)
            }.resume()
        }

        func installDownloadedDMG(localDmgURL: URL, sourceURL: URL, expectedSha: String?) {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else {
                    try? FileManager.default.removeItem(at: localDmgURL)
                    return
                }
                let fm = FileManager.default
                let workDir = fm.temporaryDirectory.appendingPathComponent("gc-shell-update-\(UUID().uuidString)", isDirectory: true)
                let mntDir = workDir.appendingPathComponent("mnt", isDirectory: true)
                var mounted = false
                defer {
                    if mounted {
                        let detach = Process()
                        detach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                        detach.arguments = ["detach", mntDir.path, "-force"]
                        detach.standardOutput = FileHandle.nullDevice
                        detach.standardError = FileHandle.nullDevice
                        try? detach.run()
                        detach.waitUntilExit()
                    }
                    try? fm.removeItem(at: localDmgURL)
                    try? fm.removeItem(at: workDir)
                }

                self.notifyShellUpdateProgress(stage: "installing", message: "正在安装…")
                if let expectedSha, !expectedSha.isEmpty {
                    guard let actualSha = self.sha256OfFile(at: localDmgURL), actualSha == expectedSha else {
                        finishFail("安装包 SHA256 校验不匹配，已中止安装")
                        return
                    }
                }

                do {
                    try fm.createDirectory(at: mntDir, withIntermediateDirectories: true)
                } catch {
                    finishFail("创建临时挂载目录失败：\(error.localizedDescription)")
                    return
                }

                let attach = Process()
                attach.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
                attach.arguments = ["attach", localDmgURL.path, "-nobrowse", "-readonly", "-mountpoint", mntDir.path]
                attach.standardOutput = FileHandle.nullDevice
                attach.standardError = FileHandle.nullDevice
                do {
                    try attach.run()
                    attach.waitUntilExit()
                } catch {
                    finishFail("挂载安装包失败：\(error.localizedDescription)")
                    return
                }
                guard attach.terminationStatus == 0 else {
                    finishFail("挂载安装包失败 (hdiutil exit \(attach.terminationStatus))")
                    return
                }
                mounted = true

                // Locate Gemini Cooperation.app inside mounted DMG
                let preferredApp = mntDir.appendingPathComponent("Gemini Cooperation.app")
                let srcAppURL: URL
                if fm.fileExists(atPath: preferredApp.path) {
                    srcAppURL = preferredApp
                } else if let found = (try? fm.contentsOfDirectory(at: mntDir, includingPropertiesForKeys: nil))?.first(where: { $0.pathExtension.lowercased() == "app" }) {
                    srcAppURL = found
                } else {
                    finishFail("安装包内未找到 Gemini Cooperation.app")
                    return
                }

                // Verify bundle identifier matches
                let expectedBundleId = Bundle.main.bundleIdentifier ?? "local.macmcp.gemini-cooperation-menubar"
                let srcPlistURL = srcAppURL.appendingPathComponent("Contents/Info.plist")
                if let plistData = try? Data(contentsOf: srcPlistURL),
                   let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
                   let srcBid = plist["CFBundleIdentifier"] as? String,
                   srcBid != expectedBundleId {
                    finishFail("安装包身份不匹配（\(srcBid)），已中止替换")
                    return
                }

                // Verify code signature integrity
                let verify = Process()
                verify.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
                verify.arguments = ["--verify", "--deep", "--strict", srcAppURL.path]
                verify.standardOutput = FileHandle.nullDevice
                verify.standardError = FileHandle.nullDevice
                do {
                    try verify.run()
                    verify.waitUntilExit()
                } catch {
                    finishFail("校验安装包签名失败：\(error.localizedDescription)")
                    return
                }
                guard verify.terminationStatus == 0 else {
                    finishFail("安装包签名校验未通过，已中止替换")
                    return
                }

                self.notifyShellUpdateProgress(stage: "installing", message: "正在安装…")
                let stagingURL = parentDir.appendingPathComponent(".\(currentAppURL.lastPathComponent).updating")
                let backupURL = parentDir.appendingPathComponent(".\(currentAppURL.lastPathComponent).bak")
                try? fm.removeItem(at: stagingURL)

                let ditto = Process()
                ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
                ditto.arguments = [srcAppURL.path, stagingURL.path]
                ditto.standardOutput = FileHandle.nullDevice
                ditto.standardError = FileHandle.nullDevice
                do {
                    try ditto.run()
                    ditto.waitUntilExit()
                } catch {
                    try? fm.removeItem(at: stagingURL)
                    finishFail("复制新版应用失败：\(error.localizedDescription)")
                    return
                }
                guard ditto.terminationStatus == 0 else {
                    try? fm.removeItem(at: stagingURL)
                    finishFail("复制新版应用失败 (ditto exit \(ditto.terminationStatus))")
                    return
                }

                // Clear quarantine attribute on staged app before swap
                let xattrProc = Process()
                xattrProc.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
                xattrProc.arguments = ["-dr", "com.apple.quarantine", stagingURL.path]
                xattrProc.standardOutput = FileHandle.nullDevice
                xattrProc.standardError = FileHandle.nullDevice
                try? xattrProc.run()
                xattrProc.waitUntilExit()

                // Write detached swap-and-relaunch script outside workDir so it survives defer cleanup
                let scriptURL = fm.temporaryDirectory.appendingPathComponent("gc-apply-shell-update-\(UUID().uuidString).sh")
                let scriptContent = """
                #!/bin/sh
                PID="$1"
                TARGET="$2"
                STAGING="$3"
                BAK="$4"
                SELF="$5"
                i=0
                while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 150 ]; do
                  sleep 0.1
                  i=$((i + 1))
                done
                rm -rf "$BAK"
                if [ -e "$TARGET" ]; then
                  mv "$TARGET" "$BAK" || exit 1
                fi
                if mv "$STAGING" "$TARGET"; then
                  rm -rf "$BAK"
                  /usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
                  /usr/bin/open -n "$TARGET"
                else
                  [ -e "$BAK" ] && mv "$BAK" "$TARGET"
                  exit 1
                fi
                rm -f "$SELF"
                """
                do {
                    try scriptContent.write(to: scriptURL, atomically: true, encoding: .utf8)
                    try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptURL.path)
                } catch {
                    try? fm.removeItem(at: stagingURL)
                    finishFail("生成替换脚本失败：\(error.localizedDescription)")
                    return
                }

                dlSession.finishTasksAndInvalidate()
                DispatchQueue.main.async {
                    self.shellUpdateInProgress = false
                    self.notifyShellUpdateProgress(stage: "relaunching", message: "将在 3 秒后重启…", countdownSeconds: 3)
                    reply([
                        "ok": true,
                        "relaunching": true,
                        "countdown_seconds": 3,
                        "version": cleanVer,
                        "source": sourceURL.lastPathComponent,
                        "message": "新版安装包已就绪，将在 3 秒后重启…",
                    ])
                    let swapProc = Process()
                    swapProc.executableURL = URL(fileURLWithPath: "/bin/sh")
                    swapProc.arguments = [
                        scriptURL.path,
                        String(ProcessInfo.processInfo.processIdentifier),
                        currentAppURL.path,
                        stagingURL.path,
                        backupURL.path,
                        scriptURL.path,
                    ]
                    swapProc.standardInput = FileHandle.nullDevice
                    swapProc.standardOutput = FileHandle.nullDevice
                    swapProc.standardError = FileHandle.nullDevice
                    do {
                        try swapProc.run()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 3.2) {
                            NSApp.terminate(nil)
                        }
                    } catch {
                        try? fm.removeItem(at: scriptURL)
                        try? fm.removeItem(at: stagingURL)
                        self.showNativeUpdateAlert(
                            reqId: "",
                            title: "启动替换失败",
                            message: error.localizedDescription,
                            primaryButton: "好",
                            secondaryButton: "",
                            actionUrl: "",
                            style: "warning"
                        )
                    }
                }
            }
        }

        func tryCandidate(index: Int, attempt: Int) {
            guard index < candidates.count else {
                finishFail("下载安装包失败：所有候选地址均不可用")
                return
            }
            let targetURL = candidates[index]
            var req = URLRequest(url: targetURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 60.0)
            req.setValue("Gemini-Cooperation-Updater", forHTTPHeaderField: "User-Agent")
            var progressObs: NSKeyValueObservation?
            var lastReportedPct = -1
            let task = dlSession.downloadTask(with: req) { [weak self] tempFileURL, response, error in
                progressObs?.invalidate()
                progressObs = nil
                guard self != nil else {
                    dlSession.finishTasksAndInvalidate()
                    return
                }
                if let error {
                    if attempt == 0 {
                        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.8) {
                            tryCandidate(index: index, attempt: 1)
                        }
                        return
                    }
                    if index + 1 < candidates.count {
                        tryCandidate(index: index + 1, attempt: 0)
                        return
                    }
                    let nsErr = error as NSError
                    let hint = nsErr.code == NSURLErrorTimedOut
                        ? "下载安装包超时（当前网络直连 GitHub 较慢，可切换网络或代理后重试）"
                        : "下载安装包失败：\(error.localizedDescription)"
                    finishFail(hint)
                    return
                }
                if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                    if http.statusCode == 404 && index + 1 < candidates.count {
                        tryCandidate(index: index + 1, attempt: 0)
                        return
                    }
                    if attempt == 0 && (http.statusCode >= 500 || http.statusCode == 408 || http.statusCode == 429) {
                        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.8) {
                            tryCandidate(index: index, attempt: 1)
                        }
                        return
                    }
                    finishFail("下载安装包返回 HTTP \(http.statusCode)")
                    return
                }
                guard let tempFileURL else {
                    finishFail("下载的安装包临时文件为空")
                    return
                }
                // Move URLSession temp file to our own stable path before the callback returns
                let fm = FileManager.default
                let stableDmg = fm.temporaryDirectory.appendingPathComponent("gc-update-\(UUID().uuidString).dmg")
                do {
                    try? fm.removeItem(at: stableDmg)
                    try fm.moveItem(at: tempFileURL, to: stableDmg)
                } catch {
                    finishFail("保存安装包临时文件失败：\(error.localizedDescription)")
                    return
                }
                fetchExpectedSha256(for: targetURL) { expectedSha in
                    installDownloadedDMG(localDmgURL: stableDmg, sourceURL: targetURL, expectedSha: expectedSha)
                }
            }
            progressObs = task.progress.observe(\.fractionCompleted, options: [.new]) { [weak self] progress, _ in
                let pct = max(0, min(100, Int((progress.fractionCompleted * 100.0).rounded())))
                if pct != lastReportedPct {
                    lastReportedPct = pct
                    self?.notifyShellUpdateProgress(stage: "downloading", message: "正在下载… \(pct)%", percent: pct)
                }
            }
            task.resume()
        }

        tryCandidate(index: 0, attempt: 0)
    }
}
