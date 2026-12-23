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

final class ShellUpdateDownloadDelegate: NSObject, URLSessionDownloadDelegate {
    let expectedFallbackBytes: Int64
    let onProgress: (_ pct: Int?, _ received: Int64, _ total: Int64, _ speedText: String) -> Void
    let onFinish: (_ tempURL: URL?, _ response: URLResponse?, _ error: Error?) -> Void

    private var lastReportTime: CFAbsoluteTime = 0
    private var lastReportedPct: Int = -1
    private var lastSpeedSampleTime: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()
    private var lastSpeedSampleBytes: Int64 = 0
    private var smoothedSpeedBps: Double = 0
    private var completed = false
    private var downloadedFileURL: URL?

    init(
        expectedFallbackBytes: Int64,
        onProgress: @escaping (_ pct: Int?, _ received: Int64, _ total: Int64, _ speedText: String) -> Void,
        onFinish: @escaping (_ tempURL: URL?, _ response: URLResponse?, _ error: Error?) -> Void
    ) {
        self.expectedFallbackBytes = expectedFallbackBytes
        self.onProgress = onProgress
        self.onFinish = onFinish
    }

    private func formatSpeed(_ bps: Double) -> String {
        if bps >= 1_048_576 {
            return String(format: "%.1f MB/s", bps / 1_048_576.0)
        } else if bps >= 1024 {
            return String(format: "%.0f KB/s", bps / 1024.0)
        }
        return ""
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        let now = CFAbsoluteTimeGetCurrent()
        let dt = now - lastSpeedSampleTime
        if dt >= 0.45 {
            let instantBps = Double(max(0, totalBytesWritten - lastSpeedSampleBytes)) / dt
            smoothedSpeedBps = smoothedSpeedBps > 0 ? (smoothedSpeedBps * 0.65 + instantBps * 0.35) : instantBps
            lastSpeedSampleTime = now
            lastSpeedSampleBytes = totalBytesWritten
        }
        let effectiveTotal: Int64 = totalBytesExpectedToWrite > 0
            ? totalBytesExpectedToWrite
            : (expectedFallbackBytes > 0 ? expectedFallbackBytes : 0)
        let pct: Int? = effectiveTotal > 0
            ? max(0, min(99, Int((Double(totalBytesWritten) / Double(effectiveTotal) * 100.0).rounded())))
            : nil

        let shouldEmit = (now - lastReportTime >= 0.30) || (pct != nil && pct != lastReportedPct)
        if shouldEmit {
            lastReportTime = now
            if let pct { lastReportedPct = pct }
            onProgress(pct, totalBytesWritten, effectiveTotal, formatSpeed(smoothedSpeedBps))
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        // Copy out immediately because URLSession removes `location` once this delegate method returns
        let fm = FileManager.default
        let stableURL = fm.temporaryDirectory.appendingPathComponent("gc-dl-\(UUID().uuidString).tmp")
        do {
            try? fm.removeItem(at: stableURL)
            try fm.moveItem(at: location, to: stableURL)
            downloadedFileURL = stableURL
        } catch {
            downloadedFileURL = nil
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !completed else { return }
        completed = true
        if error != nil, let tmp = downloadedFileURL {
            try? FileManager.default.removeItem(at: tmp)
            downloadedFileURL = nil
        }
        onFinish(downloadedFileURL, task.response, error)
    }
}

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
        // Policy: ONLY hot updates auto-apply in background. Full .app shell upgrades must NEVER
        // be auto-checked, auto-prompted, or auto-installed by Sparkle; users explicitly click
        // "立即更新" in the in-app UI (which also strips com.apple.quarantine cleanly).
        UserDefaults.standard.set(false, forKey: "SUEnableAutomaticChecks")
        UserDefaults.standard.set(false, forKey: "SUAutomaticallyUpdate")
        let controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: nil, userDriverDelegate: nil)
        controller.updater.automaticallyChecksForUpdates = false
        controller.updater.automaticallyDownloadsUpdates = false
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

    /// Resolve active server root: prefer `~/.gemini-cooperation/hot-server` when valid, healthy, and build >= bundled build (decoupled from semver).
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
            let bundledBuild = (Bundle.main.infoDictionary?["GCBundledBuild"] as? String) ?? ""
            // Decoupled from semver: hot bundles shadow bundled JS whenever their build timestamp
            // is >= bundled build (YYYYMMDDHHMMSS-<commit> compares lexicographically).
            let hotIsStale = !bundledBuild.isEmpty && (hotBuild.isEmpty || hotBuild < bundledBuild)
            if !hotBuild.isEmpty && !hotIsStale {
                ensureHotNodeModulesSymlink(at: hotRoot)
                return (hotRoot, hotEntry, true, hotVer.isEmpty ? appShortVersion() : hotVer, hotBuild)
            }
        }
        let bundledRoot = embeddedServerRootURL()
        return (bundledRoot, embeddedServerEntryURL(), false, "", "")
    }

    func performHotUpdate(reqId: String, bundleUrlString: String, expectedSha256: String, version: String, build: String, signatureB64: String = "", silent: Bool = false) {
        let reply: ([String: Any]) -> Void = { [weak self] payload in
            guard let self, !reqId.isEmpty else { return }
            self.sendNativeBridgeResult(callbackName: "__onNativeHotUpdateResult", reqId: reqId, payload: payload)
        }
        if hotUpdateInProgress {
            reply(["ok": false, "error": "热更新正在进行中，请稍候"])
            return
        }
        let bundledBuild = (Bundle.main.infoDictionary?["GCBundledBuild"] as? String) ?? ""
        if !bundledBuild.isEmpty && (build.isEmpty || build <= bundledBuild) {
            reply(["ok": false, "skipped": true, "error": "当前内置构建已是最新，已跳过旧的热更新包"])
            return
        }
        let activeResolved = resolveActiveServerRoot()
        if activeResolved.isHot && !activeResolved.hotBuild.isEmpty && !build.isEmpty && build <= activeResolved.hotBuild {
            reply(["ok": false, "skipped": true, "error": "当前已运行该热更新构建，无需重复应用"])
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

        let sessionCfg = URLSessionConfiguration.ephemeral
        sessionCfg.timeoutIntervalForRequest = 30.0
        sessionCfg.timeoutIntervalForResource = 60.0
        sessionCfg.waitsForConnectivity = false
        let hotSession = URLSession(configuration: sessionCfg)

        let finishFail: (String) -> Void = { [weak self] msg in
            hotSession.finishTasksAndInvalidate()
            DispatchQueue.main.async {
                self?.hotUpdateInProgress = false
                if !silent {
                    self?.notifyShellUpdateProgress(stage: "error", message: msg, mode: "hot")
                }
                reply(["ok": false, "error": msg])
            }
        }

        // Download hot bundle directly from official release URL (~450 KB)
        let hotURLs: [URL] = [url]

        func startDownload(idx: Int) {
            guard idx < hotURLs.count else {
                finishFail("下载热更新包失败，请检查网络或代理后重试")
                return
            }
            let targetURL = hotURLs[idx]
            if !silent {
                self.notifyShellUpdateProgress(stage: "downloading", message: "正在下载热更新…", percent: 0, mode: "hot")
            }
            var req = URLRequest(url: targetURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 25.0)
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
                if error != nil {
                    if idx + 1 < hotURLs.count {
                        startDownload(idx: idx + 1)
                        return
                    }
                    finishFail("下载热更新包失败：\(error?.localizedDescription ?? "网络异常")")
                    return
                }
                if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                    if idx + 1 < hotURLs.count {
                        startDownload(idx: idx + 1)
                        return
                    }
                    finishFail("下载热更新包返回 HTTP \(http.statusCode)")
                    return
                }
                guard let data, !data.isEmpty else {
                    if idx + 1 < hotURLs.count {
                        startDownload(idx: idx + 1)
                        return
                    }
                    finishFail("下载的热更新包为空")
                    return
                }
                if !silent {
                    self.notifyShellUpdateProgress(stage: "installing", message: "正在校验并应用热更新…", mode: "hot")
                }

                // Strict SHA256 verification before extracting anything
                let digest = SHA256.hash(data: data)
                let actualSha = digest.map { String(format: "%02x", $0) }.joined()
                guard actualSha == cleanSha else {
                    if idx + 1 < hotURLs.count {
                        startDownload(idx: idx + 1)
                        return
                    }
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
                        "version": version.isEmpty ? self.appShortVersion() : version,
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

                hotSession.finishTasksAndInvalidate()
                DispatchQueue.main.async {
                    self.hotUpdateInProgress = false
                    self.notifyShellUpdateProgress(stage: "relaunching", message: "热更新已就绪 · 3 秒后自动刷新…", countdownSeconds: 3, mode: "hot")
                    reply([
                        "ok": true,
                        "applied": true,
                        "countdown_seconds": 3,
                        "version": version,
                        "build": build,
                        "message": "热更新已就绪，将在 3 秒后自动刷新…",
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
            if !silent {
                progressObs = task.progress.observe(\.fractionCompleted, options: [.new]) { [weak self] progress, _ in
                    let pct = max(0, min(100, Int((progress.fractionCompleted * 100.0).rounded())))
                    if pct != lastReportedPct {
                        lastReportedPct = pct
                        self?.notifyShellUpdateProgress(stage: "downloading", message: "正在下载热更新 \(pct)%", percent: pct, mode: "hot")
                    }
                }
            }
            task.resume()
        }
        startDownload(idx: 0)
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
        // Policy: only hot updates auto-apply silently; full .app shell updates are manual-click only.
        // The WebView's checkUnifiedUpdates({ silent: true, autoApplyHot: true }) already handles
        // silent hot-update auto-apply and passive blue-dot indicators for shell updates without
        // ever popping blocking native alerts or forcing shell replacements.
        if webView != nil { return }
        let lastTs = UserDefaults.standard.double(forKey: "lastUpdateCheckEpoch")
        let nowTs = Date().timeIntervalSince1970
        if nowTs - lastTs < 86400 { return }
        performFallbackUpdateCheck(interactive: false, reqId: "")
    }

    @objc func checkForUpdatesAction() {
        // Unified in-app update experience: show the HUD panel and run the in-app Liquid Glass checker (no NSAlert).
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.showPanel()
            if self.webView != nil {
                self.webView.evaluateJavaScript("window.__triggerUnifiedUpdateCheck && window.__triggerUnifiedUpdateCheck();", completionHandler: nil)
            } else {
                self.performFallbackUpdateCheck(interactive: true, reqId: "")
            }
        }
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

            // 1. Shell upgrade required or newer release version -> NEVER auto-prompt or force-update
            //    on background checks; only prompt when the user explicitly initiated an interactive check.
            if needsShellUpgrade || hasAppUpdate {
                if !interactive {
                    return
                }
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
                    signatureB64: sig,
                    silent: !interactive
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

    private func notifyShellUpdateProgress(
        stage: String,
        message: String,
        percent: Int? = nil,
        countdownSeconds: Int? = nil,
        mode: String? = nil,
        speedText: String? = nil,
        receivedBytes: Int64? = nil,
        totalBytes: Int64? = nil,
        downloadUrl: String? = nil
    ) {
        var payload: [String: Any] = ["stage": stage, "message": message]
        if let percent { payload["percent"] = percent }
        if let countdownSeconds { payload["countdown_seconds"] = countdownSeconds }
        if let mode { payload["mode"] = mode }
        if let speedText, !speedText.isEmpty { payload["speed_text"] = speedText }
        if let receivedBytes, receivedBytes > 0 { payload["received_bytes"] = receivedBytes }
        if let totalBytes, totalBytes > 0 { payload["total_bytes"] = totalBytes }
        if let downloadUrl, !downloadUrl.isEmpty { payload["download_url"] = downloadUrl }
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

    /// Resolve official GitHub DMG download candidates.
    /// Prefer the ~4-5 MB universal-lite DMG whenever the current app is already lite or a usable system Node.js >= 22.5 exists;
    /// otherwise prefer the per-arch standalone DMG. Fall back to the alternate asset only if the preferred asset returns 404.
    private func resolveShellUpdateCandidateURLs(downloadUrlString: String, version: String, canUseLite: Bool) -> [URL] {
        let cleanVer = version.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
        #if arch(arm64)
        let hostArch = "arm64"
        #else
        let hostArch = "x86_64"
        #endif
        let liteName = cleanVer.isEmpty ? "" : "Gemini-Cooperation-\(cleanVer)-universal-lite.dmg"
        let standaloneName = cleanVer.isEmpty ? "" : "Gemini-Cooperation-\(cleanVer)-\(hostArch)-standalone.dmg"
        let preferredName = canUseLite ? liteName : standaloneName
        let fallbackName = canUseLite ? standaloneName : liteName

        var urls: [URL] = []
        let addUnique: (URL?) -> Void = { u in
            guard let u, u.scheme == "https" else { return }
            if !urls.contains(u) { urls.append(u) }
        }

        if let rawUrl = URL(string: downloadUrlString), rawUrl.scheme == "https" {
            if !preferredName.isEmpty && rawUrl.path.contains("/releases/download/") {
                addUnique(rawUrl.deletingLastPathComponent().appendingPathComponent(preferredName))
            }
            if !canUseLite && rawUrl.pathExtension.lowercased() == "dmg" {
                addUnique(rawUrl)
            }
            if !fallbackName.isEmpty && rawUrl.path.contains("/releases/download/") {
                addUnique(rawUrl.deletingLastPathComponent().appendingPathComponent(fallbackName))
            }
            if rawUrl.pathExtension.lowercased() == "dmg" {
                addUnique(rawUrl)
            }
        }
        if !preferredName.isEmpty {
            addUnique(URL(string: "https://github.com/rycan-top/gemini-cooperation/releases/download/v\(cleanVer)/\(preferredName)"))
        }
        if !fallbackName.isEmpty {
            addUnique(URL(string: "https://github.com/rycan-top/gemini-cooperation/releases/download/v\(cleanVer)/\(fallbackName)"))
        }
        return urls
    }

    /// Download the matching macOS .dmg directly from GitHub via URLSessionDownloadDelegate
    /// (prefer universal-lite when system Node >= 22.5 is available, true byte progress + real-time speed),
    /// verify official SHA256 & codesign, atomically replace the running .app in place, and relaunch.
    func performShellAppUpdate(reqId: String, downloadUrlString: String, version: String, expectedSizeBytes: Int64 = 0) {
        let cleanVer = version.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
        let defaultBrowserURL = cleanVer.isEmpty
            ? "https://github.com/rycan-top/gemini-cooperation/releases/latest"
            : "https://github.com/rycan-top/gemini-cooperation/releases/tag/v\(cleanVer)"

        let reply: ([String: Any]) -> Void = { [weak self] payload in
            guard let self else { return }
            if !reqId.isEmpty {
                self.sendNativeBridgeResult(callbackName: "__onNativeShellUpdateResult", reqId: reqId, payload: payload)
            } else if let ok = payload["ok"] as? Bool, !ok {
                let errMsg = (payload["error"] as? String) ?? "更新失败"
                let dlUrl = (payload["download_url"] as? String) ?? defaultBrowserURL
                self.notifyShellUpdateProgress(stage: "error", message: errMsg, mode: "shell", downloadUrl: dlUrl)
            }
        }

        if shellUpdateInProgress || hotUpdateInProgress {
            reply(["ok": false, "error": "已有更新任务正在进行中，请稍候"])
            return
        }

        let currentAppURL = Bundle.main.bundleURL.standardizedFileURL
        guard currentAppURL.pathExtension.lowercased() == "app" else {
            reply(["ok": false, "error": "当前不是打包版 .app 运行环境，无法直接替换安装", "download_url": defaultBrowserURL])
            return
        }
        let parentDir = currentAppURL.deletingLastPathComponent()
        guard FileManager.default.isWritableFile(atPath: parentDir.path) else {
            reply(["ok": false, "error": "应用所在目录无写入权限（\(parentDir.path)），请将应用拖入 /Applications 后重试", "download_url": defaultBrowserURL])
            return
        }

        shellUpdateInProgress = true
        notifyShellUpdateProgress(stage: "downloading", message: "正在连接下载源…", percent: 0, mode: "shell")

        // Detect system Node.js >= 22.5 off the main thread so lite-vs-standalone selection never blocks UI.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let isStandalone = FileManager.default.isExecutableFile(atPath: self.embeddedNodeURL().path)
            let canUseLite = !isStandalone || (self.resolveSystemNodeBinaryURL() != nil)
            let candidates = self.resolveShellUpdateCandidateURLs(
                downloadUrlString: downloadUrlString,
                version: cleanVer,
                canUseLite: canUseLite
            )
            let browserFallbackURL = candidates.first?.absoluteString ?? defaultBrowserURL

            guard !candidates.isEmpty else {
                DispatchQueue.main.async {
                    self.shellUpdateInProgress = false
                    let msg = "未找到可用的安装包下载地址"
                    self.notifyShellUpdateProgress(stage: "error", message: msg, mode: "shell", downloadUrl: browserFallbackURL)
                    reply(["ok": false, "error": msg, "download_url": browserFallbackURL])
                }
                return
            }

            let metaCfg = URLSessionConfiguration.ephemeral
            metaCfg.timeoutIntervalForRequest = 12.0
            metaCfg.timeoutIntervalForResource = 15.0
            metaCfg.waitsForConnectivity = false
            let metaSession = URLSession(configuration: metaCfg)

            let finishFail: (String, String?) -> Void = { [weak self] msg, fallbackUrl in
                metaSession.finishTasksAndInvalidate()
                let effectiveBrowserUrl = (fallbackUrl?.isEmpty == false ? fallbackUrl : nil) ?? browserFallbackURL
                DispatchQueue.main.async {
                    self?.shellUpdateInProgress = false
                    self?.notifyShellUpdateProgress(stage: "error", message: msg, mode: "shell", downloadUrl: effectiveBrowserUrl)
                    reply(["ok": false, "error": msg, "download_url": effectiveBrowserUrl])
                }
            }

            func fetchExpectedSha256(for canonicalDmgURL: URL, completion: @escaping (String?) -> Void) {
                let sumsURL = canonicalDmgURL.deletingLastPathComponent().appendingPathComponent("SHA256SUMS.txt")
                var req = URLRequest(url: sumsURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10.0)
                req.setValue("Gemini-Cooperation-Updater", forHTTPHeaderField: "User-Agent")
                metaSession.dataTask(with: req) { data, resp, _ in
                    guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
                          let data, let text = String(data: data, encoding: .utf8) else {
                        completion(nil)
                        return
                    }
                    let targetName = canonicalDmgURL.lastPathComponent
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

                    self.notifyShellUpdateProgress(stage: "installing", message: "正在校验安装包与签名…", mode: "shell")
                    if let expectedSha, !expectedSha.isEmpty {
                        guard let actualSha = self.sha256OfFile(at: localDmgURL), actualSha == expectedSha else {
                            finishFail("安装包 SHA256 校验不匹配，已中止安装", sourceURL.absoluteString)
                            return
                        }
                    }

                    do {
                        try fm.createDirectory(at: mntDir, withIntermediateDirectories: true)
                    } catch {
                        finishFail("创建临时挂载目录失败：\(error.localizedDescription)", sourceURL.absoluteString)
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
                        finishFail("挂载安装包失败：\(error.localizedDescription)", sourceURL.absoluteString)
                        return
                    }
                    guard attach.terminationStatus == 0 else {
                        finishFail("挂载安装包失败 (hdiutil exit \(attach.terminationStatus))", sourceURL.absoluteString)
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
                        finishFail("安装包内未找到 Gemini Cooperation.app", sourceURL.absoluteString)
                        return
                    }

                    // Verify bundle identifier matches
                    let expectedBundleId = Bundle.main.bundleIdentifier ?? "local.macmcp.gemini-cooperation-menubar"
                    let srcPlistURL = srcAppURL.appendingPathComponent("Contents/Info.plist")
                    if let plistData = try? Data(contentsOf: srcPlistURL),
                       let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
                       let srcBid = plist["CFBundleIdentifier"] as? String,
                       srcBid != expectedBundleId {
                        finishFail("安装包身份不匹配（\(srcBid)），已中止替换", sourceURL.absoluteString)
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
                        finishFail("校验安装包签名失败：\(error.localizedDescription)", sourceURL.absoluteString)
                        return
                    }
                    guard verify.terminationStatus == 0 else {
                        finishFail("安装包签名校验未通过，已中止替换", sourceURL.absoluteString)
                        return
                    }

                    self.notifyShellUpdateProgress(stage: "installing", message: "正在原地替换应用…", mode: "shell")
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
                        finishFail("复制新版应用失败：\(error.localizedDescription)", sourceURL.absoluteString)
                        return
                    }
                    guard ditto.terminationStatus == 0 else {
                        try? fm.removeItem(at: stagingURL)
                        finishFail("复制新版应用失败 (ditto exit \(ditto.terminationStatus))", sourceURL.absoluteString)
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
                        finishFail("生成替换脚本失败：\(error.localizedDescription)", sourceURL.absoluteString)
                        return
                    }

                    metaSession.finishTasksAndInvalidate()
                    DispatchQueue.main.async {
                        self.shellUpdateInProgress = false
                        self.notifyShellUpdateProgress(stage: "relaunching", message: "将在 3 秒后自动重启…", countdownSeconds: 3, mode: "shell")
                        reply([
                            "ok": true,
                            "relaunching": true,
                            "countdown_seconds": 3,
                            "version": cleanVer,
                            "source": sourceURL.lastPathComponent,
                            "message": "新版安装包已就绪，将在 3 秒后自动重启…",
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
                            self.notifyShellUpdateProgress(stage: "error", message: "启动替换失败：\(error.localizedDescription)", mode: "shell", downloadUrl: sourceURL.absoluteString)
                        }
                    }
                }
            }

            func tryCandidate(index: Int) {
                guard index < candidates.count else {
                    finishFail("未找到对应版本的安装包，请前往浏览器下载", browserFallbackURL)
                    return
                }
                let targetURL = candidates[index]
                let fallbackSize: Int64 = (targetURL.absoluteString == downloadUrlString) ? expectedSizeBytes : 0

                let dlCfg = URLSessionConfiguration.ephemeral
                dlCfg.timeoutIntervalForRequest = 25.0
                dlCfg.timeoutIntervalForResource = 180.0
                dlCfg.waitsForConnectivity = false

                var attemptSession: URLSession?
                let delegate = ShellUpdateDownloadDelegate(
                    expectedFallbackBytes: fallbackSize,
                    onProgress: { [weak self] pct, received, total, speedText in
                        let label = pct != nil ? "正在下载 \(pct!)%" : "正在下载…"
                        self?.notifyShellUpdateProgress(
                            stage: "downloading",
                            message: label,
                            percent: pct,
                            mode: "shell",
                            speedText: speedText,
                            receivedBytes: received,
                            totalBytes: total
                        )
                    },
                    onFinish: { [weak self] tempURL, response, error in
                        attemptSession?.finishTasksAndInvalidate()
                        attemptSession = nil
                        guard self != nil else { return }
                        if let error {
                            let nsErr = error as NSError
                            let hint = nsErr.code == NSURLErrorTimedOut
                                ? "下载超时，可重试或用浏览器下载"
                                : "下载失败：\(error.localizedDescription)"
                            finishFail(hint, targetURL.absoluteString)
                            return
                        }
                        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                            if let tempURL { try? FileManager.default.removeItem(at: tempURL) }
                            // Only fall back to alternate asset naming (e.g. standalone) when preferred asset is missing (404).
                            if http.statusCode == 404 && index + 1 < candidates.count {
                                tryCandidate(index: index + 1)
                                return
                            }
                            finishFail("下载返回 HTTP \(http.statusCode)，可改用浏览器下载", targetURL.absoluteString)
                            return
                        }
                        guard let tempURL else {
                            finishFail("下载的安装包临时文件为空", targetURL.absoluteString)
                            return
                        }
                        let fm = FileManager.default
                        let stableDmg = fm.temporaryDirectory.appendingPathComponent("gc-update-\(UUID().uuidString).dmg")
                        do {
                            try? fm.removeItem(at: stableDmg)
                            try fm.moveItem(at: tempURL, to: stableDmg)
                        } catch {
                            try? fm.removeItem(at: tempURL)
                            finishFail("保存安装包临时文件失败：\(error.localizedDescription)", targetURL.absoluteString)
                            return
                        }
                        fetchExpectedSha256(for: targetURL) { expectedSha in
                            installDownloadedDMG(localDmgURL: stableDmg, sourceURL: targetURL, expectedSha: expectedSha)
                        }
                    }
                )
                let session = URLSession(configuration: dlCfg, delegate: delegate, delegateQueue: nil)
                attemptSession = session
                var req = URLRequest(url: targetURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 25.0)
                req.setValue("Gemini-Cooperation-Updater", forHTTPHeaderField: "User-Agent")
                let task = session.downloadTask(with: req)
                task.resume()
            }

            tryCandidate(index: 0)
        }
    }
}
