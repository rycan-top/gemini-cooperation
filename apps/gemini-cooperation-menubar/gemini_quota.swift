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

// Gemini official quota reading via settings window.
// Split from main.swift (pure move; private -> internal for cross-file access).

extension AppDelegate {

    /// Strictly detects Gemini.app main chat windows so quota sync NEVER targets or clicks inside a chat window
    /// (even if the user's conversation title contains "设置", "用量", "Settings", or "Usage").
    func isGeminiChatWindow(_ win: AXUIElement) -> Bool {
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

    func isGeminiSettingsWindow(_ win: AXUIElement) -> Bool {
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

    func findGeminiSettingsWindow(_ appEl: AXUIElement) -> AXUIElement? {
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
    func openGeminiSettingsViaMenuBar(_ appEl: AXUIElement) -> Bool {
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

    func clickScreenPoint(_ point: CGPoint) {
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
    func clickUsageTabInSettings(_ win: AXUIElement) -> Bool {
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

    func collectSettingsUsageTokens(_ win: AXUIElement) -> [String] {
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

    func extractFirstRegexGroup(_ text: String, pattern: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let ns = text as NSString
        guard let m = re.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)), m.numberOfRanges >= 2 else {
            return nil
        }
        let r = m.range(at: 1)
        if r.location == NSNotFound { return nil }
        return ns.substring(with: r).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func normalizeResetTimeString(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return "" }
        // Fix glued date+time like "12月 1618:58" -> "12月 16 18:58"
        if let re = try? NSRegularExpression(pattern: "(月\\s*\\d{1,2})(\\d{2}:\\d{2})") {
            let ns = s as NSString
            s = re.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: ns.length), withTemplate: "$1 $2")
        }
        return s
    }

    func parseUsageSection(_ sectionLines: [String]) -> (Double?, String) {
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

    func parseGeminiUsageQuota(tokens: [String]) -> (Double?, String, Double?, String) {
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

    func closeGeminiSettingsWindow(_ win: AXUIElement) {
        var closeBtnRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXCloseButtonAttribute as CFString, &closeBtnRef) == .success,
           let closeBtn = closeBtnRef {
            if AXUIElementPerformAction(closeBtn as! AXUIElement, kAXPressAction as CFString) == .success {
                return
            }
        }
    }

    func parseGeminiUsageExtras(tokens: [String]) -> (Int?, String) {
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

    func buildGeminiQuotaPayload(tokens: [String]) -> [String: Any]? {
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
    func clickRefreshButtonInSettings(_ win: AXUIElement) -> Bool {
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

    func isFreshUpdatedLabel(_ label: String) -> Bool {
        let l = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return l.contains("刚刚") || l.contains("just now") || l.contains("seconds ago") || l.contains("秒前")
    }

    func settingsWindowHasProgressIndicator(_ win: AXUIElement) -> Bool {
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
    func refreshAndReadSettingsUsage(_ sWin: AXUIElement, maxWaitSeconds: TimeInterval = 6.0) -> (payload: [String: Any]?, refreshed: Bool) {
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

    func postPassiveQuotaDirectlyToServer(_ payload: [String: Any]) {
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

    func minimizeOrCloseGeminiSettingsWindow(_ win: AXUIElement) {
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
    func bootstrapBackgroundSettingsUsageWindow(_ appEl: AXUIElement) -> AXUIElement? {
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
    func maybePassiveReadGeminiQuota() {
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
        maybePassiveReadMuseQuota()
    }

    func syncGeminiAppOfficialQuota(silentOnly: Bool = true, completion: @escaping ([String: Any]) -> Void) {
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

    func fallbackForegroundSyncGeminiQuota(geminiApp: NSRunningApplication, completion: @escaping ([String: Any]) -> Void) {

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
    func findGeminiProfileButton(_ win: AXUIElement) -> AXUIElement? {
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

    func openGeminiOfficialAccountSwitcher(completion: @escaping ([String: Any]) -> Void) {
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

    // MARK: - Muse.app (com.meta.endo) Settings -> Usage AX Sync (Zero Focus Steal)

    func readMuseUsageSnapshotFromWindow(_ win: AXUIElement) -> [String: Any]? {
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        var seenUsageHeading = false
        var usedPct: Double? = nil
        var planLabel = ""
        var resetLabel = ""

        while !stack.isEmpty && visited < 2200 {
            let (el, depth) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            let title = axStringAttr(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let desc = axStringAttr(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let valStr = axStringAttr(el, kAXValueAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
            let combined = [title, desc, valStr].filter { !$0.isEmpty }.joined(separator: " ")

            if role == "AXHeading" {
                let lower = combined.lowercased()
                if combined.contains("使用情况") || lower.contains("usage") {
                    seenUsageHeading = true
                } else if seenUsageHeading {
                    // Reached the next Settings section (e.g. 外观 / Appearance) -> done!
                    break
                }
            }

            if seenUsageHeading {
                if role == "AXProgressIndicator" || role == "AXValueIndicator" {
                    var vRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &vRef) == .success {
                        if let n = vRef as? NSNumber {
                            let d = n.doubleValue
                            if d >= 0 && d <= 100 { usedPct = d }
                        } else if let s = vRef as? String, let d = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)) {
                            if d >= 0 && d <= 100 { usedPct = d }
                        }
                    }
                    if planLabel.isEmpty {
                        let cand = !title.isEmpty ? title : desc
                        if !cand.isEmpty && !cand.contains("使用情况") { planLabel = cand }
                    }
                } else if role == (kAXStaticTextRole as String) {
                    let txt = !valStr.isEmpty ? valStr : (!title.isEmpty ? title : desc)
                    if txt.isEmpty || txt == "使用情况" || txt.lowercased() == "usage" {
                        // skip heading mirror
                    } else if txt.contains("重置") || txt.lowercased().contains("reset") {
                        resetLabel = txt
                    } else if let pctMatch = txt.range(of: #"\d+(?:\.\d+)?\s*%"#, options: .regularExpression) {
                        let numStr = String(txt[pctMatch]).replacingOccurrences(of: "%", with: "").trimmingCharacters(in: .whitespaces)
                        if usedPct == nil, let d = Double(numStr), d >= 0 && d <= 100 {
                            usedPct = d
                        }
                    } else if planLabel.isEmpty && txt.count <= 24 {
                        planLabel = txt
                    }
                }
            }

            if depth < 16 {
                let kids = axChildren(el)
                for k in kids.reversed() { stack.append((k, depth + 1)) }
            }
        }

        guard let pct = usedPct else { return nil }
        return [
            "ok": true,
            "used_pct": pct,
            "plan": planLabel,
            "reset_label": resetLabel,
            "source": "muse_app_ax",
        ]
    }

    @discardableResult
    func openMuseSettingsViaMenuBar(_ appEl: AXUIElement) -> Bool {
        var mbRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &mbRef) == .success,
              let mb = mbRef else {
            return false
        }
        let barItems = axChildren(mb as! AXUIElement)
        for item in barItems.dropFirst().prefix(2) {
            let mt = axStringAttr(item, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if mt == "apple" || mt == "" { continue }
            for sub in axChildren(item) {
                for mi in axChildren(sub) {
                    let t = axStringAttr(mi, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                    let low = t.lowercased()
                    if t.contains("系统") || low.contains("system") { continue }
                    if t == "设置" || t.hasPrefix("设置") || t.contains("偏好") || low.hasPrefix("settings") || low.hasPrefix("preferences") {
                        AXUIElementSetMessagingTimeout(mi, 0.45)
                        if AXUIElementPerformAction(mi, kAXPressAction as CFString) == .success {
                            return true
                        }
                    }
                }
            }
        }
        return false
    }

    func closeMuseSettingsOverlay(_ win: AXUIElement) {
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        while !stack.isEmpty && visited < 800 {
            let (el, d) = stack.removeLast()
            visited += 1
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXButtonRole as String) {
                let title = axStringAttr(el, kAXTitleAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                let desc = axStringAttr(el, kAXDescriptionAttribute as String).trimmingCharacters(in: .whitespacesAndNewlines)
                if title == "关闭" || desc == "关闭" || title.lowercased() == "close" || desc.lowercased() == "close" {
                    AXUIElementSetMessagingTimeout(el, 0.45)
                    _ = AXUIElementPerformAction(el, kAXPressAction as CFString)
                    return
                }
            }
            if d < 12 {
                for k in axChildren(el).reversed() { stack.append((k, d + 1)) }
            }
        }
    }

    func postMuseQuotaToServer(_ payload: [String: Any], accountId: String = "") {
        guard !cooperationToken.isEmpty else { return }
        guard let url = URL(string: "http://127.0.0.1:3848/api/cooperation/providers/muse-sync") else { return }
        var body: [String: Any] = [
            "usedPercent": payload["used_pct"] ?? 0,
            "plan": payload["plan"] ?? "",
            "resetLabel": payload["reset_label"] ?? "",
            "source": "muse_app_ax",
        ]
        if !accountId.isEmpty { body["accountId"] = accountId }
        guard let jsonData = try? JSONSerialization.data(withJSONObject: body) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(cooperationToken, forHTTPHeaderField: "X-Cooperation-Token")
        req.httpBody = jsonData
        req.timeoutInterval = 4.0
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }

    func syncMuseAppQuota(silentOnly: Bool = true, accountId: String = "", completion: @escaping ([String: Any]) -> Void) {
        guard AXIsProcessTrusted() else {
            completion(["ok": false, "hint": "需要辅助功能权限才能自动读取 Muse.app 设置里的用量"])
            return
        }
        guard let museApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.meta.endo").first else {
            completion(["ok": false, "hint": "Muse.app 未运行，请先打开 Muse.app"])
            return
        }
        let appEl = AXUIElementCreateApplication(museApp.processIdentifier)
        var winsRef: CFTypeRef?
        AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef)
        guard let win = ((winsRef as? [AXUIElement]) ?? []).first else {
            completion(["ok": false, "hint": "未找到 Muse.app 窗口"])
            return
        }

        // Fast zero-UI path: if Settings -> Usage is ALREADY open, read it silently without touching any UI!
        if let direct = readMuseUsageSnapshotFromWindow(win) {
            postMuseQuotaToServer(direct, accountId: accountId)
            logPaste("syncMuseAppQuota directHit used=\(direct["used_pct"] ?? "?") plan=\(direct["plan"] ?? "")")
            completion(direct)
            return
        }

        // Strict silent mode: NEVER click Muse's menu bar or pop Muse out in the background!
        // Muse's Settings is an in-window modal sheet; pressing it raises Muse's main window.
        // Passive background ticks strictly wait for directHit so the user is NEVER interrupted.
        if silentOnly {
            completion(["ok": false, "silent_skip": true, "hint": "无感模式：后台仅静默监听，不弹出 Muse 窗口"])
            return
        }

        // Explicit user-triggered sync: record current window/focus state, read fast, and restore immediately
        let prevFrontApp = NSWorkspace.shared.frontmostApplication
        let wasMuseHidden = museApp.isHidden
        let wasMuseMinimized = axBoolAttr(win, kAXMinimizedAttribute as String, defaultValue: false)
        var wasCoopVisible = false
        DispatchQueue.main.sync { [weak self] in
            wasCoopVisible = self?.panel?.isVisible ?? false
        }

        guard openMuseSettingsViaMenuBar(appEl) else {
            completion(["ok": false, "hint": "未能通过菜单栏打开 Muse.app 设置"])
            return
        }
        var found: [String: Any]? = nil
        for _ in 0..<24 {
            Thread.sleep(forTimeInterval: 0.045)
            if let snap = readMuseUsageSnapshotFromWindow(win) {
                found = snap
                break
            }
        }
        closeMuseSettingsOverlay(win)

        // Restore Muse hidden/minimized state and previous foreground app focus immediately
        if wasMuseMinimized {
            _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
        }
        if wasMuseHidden {
            _ = museApp.hide()
        }
        DispatchQueue.main.async { [weak self] in
            if wasCoopVisible {
                self?.showPanel()
            } else if let prev = prevFrontApp,
                      prev.bundleIdentifier != "com.meta.endo",
                      prev.bundleIdentifier != Bundle.main.bundleIdentifier {
                prev.activate(options: [])
            }
        }

        if let snap = found {
            postMuseQuotaToServer(snap, accountId: accountId)
            logPaste("syncMuseAppQuota manualSyncOk used=\(snap["used_pct"] ?? "?") plan=\(snap["plan"] ?? "") reset=\(snap["reset_label"] ?? "")")
            completion(snap)
        } else {
            completion(["ok": false, "hint": "已打开 Muse 设置但未读到使用情况数据，请确认 Muse 已登录"])
        }
    }

    func maybePassiveReadMuseQuota() {
        let now = Date().timeIntervalSince1970
        // Pure read-only AX check (<5ms, zero clicks, zero popups): captures usage silently whenever user opens Muse Settings
        if now - lastPassiveMuseQuotaTime < 10.0 { return }
        lastPassiveMuseQuotaTime = now
        syncMuseAppQuota(silentOnly: true) { _ in }
    }
}
