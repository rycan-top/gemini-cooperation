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

// Pasteboard, focus, sidebar scan, generating detection.
// Split from main.swift (pure move; private -> internal for cross-file access).

extension AppDelegate {
    func snapshotPasteboard(_ pb: NSPasteboard) -> [[NSPasteboard.PasteboardType: Data]] {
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

    func restorePasteboard(_ pb: NSPasteboard, snapshot: [[NSPasteboard.PasteboardType: Data]]) {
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
    func focusGeminiComposerIfNeeded() -> Bool {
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

    func waitForFrontmost(bundleId: String, attemptsLeft: Int, completion: @escaping (Bool) -> Void) {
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

    func logPaste(_ msg: String) {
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

    func postKeyPress(keyCode: CGKeyCode, flags: CGEventFlags) {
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

    func sendNativePasteResult(reqId: String, payload: [String: Any]) {
        sendNativeBridgeResult(callbackName: "__onNativePasteResult", reqId: reqId, payload: payload)
    }

    func sendNativeBridgeResult(callbackName: String, reqId: String, payload: [String: Any]) {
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
    func axStringAttr(_ el: AXUIElement, _ attr: String) -> String {
        var val: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
              let s = val as? String else {
            return ""
        }
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func axBoolAttr(_ el: AXUIElement, _ attr: String, defaultValue: Bool) -> Bool {
        var val: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
              let b = val as? Bool else {
            return defaultValue
        }
        return b
    }

    func makeSessionKey(from title: String) -> String {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty { return "sess_default" }
        var hash: UInt32 = 2166136261
        for byte in clean.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16777619
        }
        return String(format: "sess_%08x", hash)
    }

    func cleanGeminiWindowTitle(_ raw: String) -> String {
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["Gemini - ", "Gemini — ", "Gemini – "] {
            if t.hasPrefix(prefix) {
                let rest = String(t.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty { return rest }
            }
        }
        return t.isEmpty ? "默认会话" : t
    }

    func isStopGenerationLabel(_ raw: String) -> Bool {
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

    func isComposerBusyFallback(_ win: AXUIElement) -> (busy: Bool, label: String) {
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

    func isFastNonChatDialogWindow(_ win: AXUIElement) -> Bool {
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

    func getGeminiWindows(_ appEl: AXUIElement, includeDialogs: Bool = false) -> (focused: AXUIElement?, all: [AXUIElement]) {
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

    func raiseGeminiWindow(matchingSessionKey targetKey: String) -> Bool {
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

    func raiseGeminiWindow(matchingTitle targetTitle: String) -> Bool {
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

    func axFrame(_ el: AXUIElement) -> CGRect? {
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

    func isSidebarChromeLabel(_ label: String) -> Bool {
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

    func extractHeaderConversationTitle(_ win: AXUIElement) -> String {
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

    func cleanSidebarConversationDescription(_ raw: String) -> (title: String, isPinned: Bool) {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        var pinned = false
        let pinSuffixes = ["，已固定", ", 已固定", ", Pinned", "，Pinned", ", pinned", "，pinned"]
        let statusSuffixes = [
            "，准备就绪", ", 准备就绪", ", Ready", "，Ready", ", ready", "，ready",
            "，需要注意", ", 需要注意", ", needs attention", "，needs attention", ", Needs attention",
            "，正在生成", ", 正在生成", "，正在回复", ", 正在回复", "，生成中", ", 生成中",
            ", Generating", "，Generating", ", generating", "，generating",
            ", Responding", "，Responding", ", responding", "，responding",
            "，等待确认", ", 等待确认", "，等待回复", ", 等待回复",
        ]
        // Loop because Gemini.app nests status/pin markers around quotes, e.g.
        // `“标题，已固定”，准备就绪` -> strip status -> strip quotes -> strip pin.
        for _ in 0..<4 {
            let before = s
            for suffix in statusSuffixes {
                if s.hasSuffix(suffix) {
                    s = String(s.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
            for suffix in pinSuffixes {
                if s.hasSuffix(suffix) {
                    s = String(s.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    pinned = true
                }
            }
            if (s.hasPrefix("“") && s.hasSuffix("”")) || (s.hasPrefix("\"") && s.hasSuffix("\"")) || (s.hasPrefix("‘") && s.hasSuffix("’")) {
                s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if s == before { break }
        }
        return (s, pinned)
    }

    func findSidebarScrollArea(_ win: AXUIElement) -> AXUIElement? {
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

    func findSidebarToggleButton(_ win: AXUIElement) -> AXUIElement? {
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

    func findSidebarOutline(_ win: AXUIElement) -> AXUIElement? {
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

    func collectVisibleSidebarConversationButtons(_ win: AXUIElement) -> [(el: AXUIElement, convId: String, title: String, isPinned: Bool)] {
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

    func setSidebarScrollFraction(_ scrollArea: AXUIElement, fraction: Double) -> Bool {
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

    func scanGeminiSidebarConversations(_ appEl: AXUIElement, fullScroll: Bool = false) -> [[String: Any]] {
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

    func selectGeminiSidebarConversation(targetConvId: String, targetTitle: String, targetKey: String) -> Bool {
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

    func inspectGeminiWindow(_ win: AXUIElement, isFocused: Bool) -> [String: Any] {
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

    func detectGeminiGenerating(includeSidebar: Bool = false, fullScroll: Bool = false) -> [String: Any] {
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
}
