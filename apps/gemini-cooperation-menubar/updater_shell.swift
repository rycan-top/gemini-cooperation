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
    func resolveActiveServerRoot() -> (root: URL, entry: URL, isHot: Bool, hotBuild: String) {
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
                return (hotRoot, hotEntry, true, hotBuild)
            }
        }
        let bundledRoot = embeddedServerRootURL()
        return (bundledRoot, embeddedServerEntryURL(), false, "")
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
        if activeResolved.isHot && verCmp == 0 && !build.isEmpty && activeResolved.hotBuild == build {
            reply(["ok": false, "skipped": true, "error": "当前已运行该热更新版本，无需重复应用"])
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
        sessionCfg.timeoutIntervalForRequest = 45.0
        sessionCfg.timeoutIntervalForResource = 75.0
        sessionCfg.waitsForConnectivity = false
        let hotSession = URLSession(configuration: sessionCfg)

        let finishFail: (String) -> Void = { [weak self] msg in
            hotSession.finishTasksAndInvalidate()
            DispatchQueue.main.async {
                self?.hotUpdateInProgress = false
                reply(["ok": false, "error": msg])
            }
        }

        func startDownload(attempt: Int) {
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 45.0)
            req.setValue("Gemini-Cooperation-Updater", forHTTPHeaderField: "User-Agent")
            let task = hotSession.dataTask(with: req) { [weak self] data, response, error in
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
                    // Reply first so the centered result modal updates cleanly before restarting the server.
                    reply([
                        "ok": true,
                        "applied": true,
                        "version": version,
                        "build": build,
                        "message": "热更新已完成（v\(version) · \(build)），正在无感重载界面…",
                    ])
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                        guard let self, !self.isTerminatingApp else { return }
                        self.serverRestartAttempts = 0
                        self.stopEmbeddedServer()
                        self.startEmbeddedServer()
                        self.pollUntilServerReady(attemptsRemaining: 50)
                    }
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
        var comps = URLComponents(url: cooperationURL, resolvingAgainstBaseURL: false)
        comps?.path = "/api/cooperation/updates/check"
        comps?.query = nil
        guard let url = comps?.url else { return }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 25.0)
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
                return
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
}
