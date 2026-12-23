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

// Gemini.app accessibility automation: composer, sidebar, delete.
// Split from main.swift (pure move; private -> internal for cross-file access).

extension AppDelegate {
    func readGeminiLiveAtMentions(query: String) -> [[String: String]] {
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
        let deadline = CFAbsoluteTimeGetCurrent() + 0.35
        while !stack.isEmpty && visited < 160 && CFAbsoluteTimeGetCurrent() < deadline {
            let (el, depth) = stack.removeLast()
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.05)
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

        // Always restore composer cleanly back to empty string and dismiss the @ popover if lingering
        _ = AXUIElementSetAttributeValue(comp, kAXValueAttribute as CFString, "" as CFTypeRef)
        if let pop = popover {
            _ = AXUIElementPerformAction(pop, kAXCancelAction as CFString)
        }
        logPaste("fetchGeminiMentions query=\(query) count=\(results.count)")
        return results
    }

    /// Detect if Gemini.app opened an @mention autocomplete popover/list matching `mentionName` and select it to lock the native chip.
    func selectMentionPopoverItemIfVisible(_ appEl: AXUIElement, mentionName: String) -> Bool {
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
            let deadline = CFAbsoluteTimeGetCurrent() + 0.35
            while !stack.isEmpty && visited < 260 && CFAbsoluteTimeGetCurrent() < deadline {
                let (el, depth) = stack.removeLast()
                visited += 1
                AXUIElementSetMessagingTimeout(el, 0.05)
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

    private func writeImagePayloadToPasteboard(_ pb: NSPasteboard, payload: (image: NSImage, pngData: Data)) {
        pb.clearContents()
        let item = NSPasteboardItem()
        item.setData(payload.pngData, forType: .png)
        if let tiff = payload.image.tiffRepresentation {
            item.setData(tiff, forType: .tiff)
        }
        if !pb.writeObjects([item]) {
            pb.clearContents()
            pb.writeObjects([payload.image])
        }
    }

    /// Click center of Gemini's composer AXTextArea when AXFocused alone didn't
    /// give SwiftUI's TextEditor real keyboard responder status after app activation.
    private func clickGeminiComposerCenter() {
        sidebarCacheLock.lock()
        let comp = cachedComposerElement
        sidebarCacheLock.unlock()
        guard let comp, let frame = axFrame(comp), frame.width > 10, frame.height > 10 else { return }
        let pt = CGPoint(x: frame.midX, y: frame.midY)
        guard let src = CGEventSource(stateID: .combinedSessionState) else { return }
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
           let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    /// Paste images sequentially with rock-solid focus + 5-signal mount verification:
    /// - Always clicks composer center before attempt 1 so SwiftUI's TextEditor holds
    ///   real NSWindow firstResponder status (AXFocused alone can drop Cmd+V!).
    /// - Verifies attachment via 5 independent signals:
    ///     (1) attachmentCount increased, (2) upload spinner, (3) sendEnabled,
    ///     (4) sendButton appeared (even while disabled during upload!),
    ///     (5) mic_button disappeared (replaced by send_button on attach).
    /// - Retries at most ONCE (attempt 2) if NONE of those 5 signals fired;
    ///   never silently sends text-only without the image, and never pastes 3x duplicates.
    func pasteImagesSequentially(
        pb: NSPasteboard,
        imagePayloads: [(image: NSImage, pngData: Data)],
        index: Int,
        attempt: Int = 1,
        completion: @escaping (_ verified: Bool) -> Void
    ) {
        if index >= imagePayloads.count {
            completion(true)
            return
        }
        let payload = imagePayloads[index]

        let doPasteNow: () -> Void = { [weak self] in
            guard let self else {
                completion(false)
                return
            }
            let baselineAttCount: Int
            let baselineSendBtnNil: Bool
            let baselineHadMic: Bool
            if index == 0 {
                let base = self.inspectComposerUploadReadiness()
                baselineAttCount = base.attachmentCount
                baselineSendBtnNil = (base.sendButton == nil)
                baselineHadMic = base.hasMicButton
            } else {
                baselineAttCount = 0
                baselineSendBtnNil = false
                baselineHadMic = false
            }

            self.writeImagePayloadToPasteboard(pb, payload: payload)
            self.postKeyPress(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
            self.logPaste("posted image \(index + 1)/\(imagePayloads.count) Cmd+V attempt=\(attempt) baseAtt=\(baselineAttCount) baseSendNil=\(baselineSendBtnNil) baseMic=\(baselineHadMic)")

            if index == 0 {
                DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                    guard let self else {
                        DispatchQueue.main.async { completion(false) }
                        return
                    }
                    let verifyDeadline = CFAbsoluteTimeGetCurrent() + 1.35
                    var attached = false
                    var matchReason = ""
                    while CFAbsoluteTimeGetCurrent() < verifyDeadline {
                        Thread.sleep(forTimeInterval: 0.10)
                        let st = self.inspectComposerUploadReadiness()
                        if st.isGenerating && st.sendButton == nil {
                            DispatchQueue.main.async { completion(true) }
                            return
                        }
                        if st.attachmentCount > baselineAttCount {
                            attached = true; matchReason = "att:\(st.attachmentCount)"; break
                        }
                        if st.hasUploading {
                            attached = true; matchReason = "uploading"; break
                        }
                        if st.sendEnabled {
                            attached = true; matchReason = "sendEnabled"; break
                        }
                        if baselineSendBtnNil && st.sendButton != nil {
                            attached = true; matchReason = "sendBtnAppeared"; break
                        }
                        if baselineHadMic && !st.hasMicButton {
                            attached = true; matchReason = "micReplaced"; break
                        }
                    }
                    DispatchQueue.main.async {
                        if attached {
                            self.logPaste("verified image 1/\(imagePayloads.count) attached on attempt=\(attempt) reason=\(matchReason)")
                            self.pasteImagesSequentially(pb: pb, imagePayloads: imagePayloads, index: index + 1, attempt: 1, completion: completion)
                        } else if attempt < 2 {
                            self.logPaste("image 1 Cmd+V not detected yet (attempt=\(attempt)); re-activating + clicking composer for 1 retry")
                            self.activateGeminiApp()
                            _ = self.focusGeminiComposerIfNeeded()
                            self.clickGeminiComposerCenter()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.20) { [weak self] in
                                self?.pasteImagesSequentially(pb: pb, imagePayloads: imagePayloads, index: index, attempt: attempt + 1, completion: completion)
                            }
                        } else {
                            self.logPaste("image 1 Cmd+V FAILED after 2 attempts; aborting send to prevent text-only loss")
                            completion(false)
                        }
                    }
                }
                return
            }

            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                self?.pasteImagesSequentially(pb: pb, imagePayloads: imagePayloads, index: index + 1, attempt: 1, completion: completion)
            }
        }

        // Before the very first image paste (attempt 1), ALWAYS click the composer center
        // after focusing so SwiftUI's TextEditor acquires real NSWindow firstResponder status.
        if index == 0 && attempt == 1 {
            self.activateGeminiApp()
            _ = self.focusGeminiComposerIfNeeded()
            self.clickGeminiComposerCenter()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.09) {
                doPasteNow()
            }
        } else {
            doPasteNow()
        }
    }

    struct ComposerSnapshot {
        var busy: Bool = false
        var isGenerating: Bool = false
        var awaitingApproval: Bool = false
        var matchedLabel: String = ""
        var composerElement: AXUIElement? = nil
        var composerHasText: Bool = false
        var hasUploading: Bool = false
        var sendEnabled: Bool = false
        var sendButton: AXUIElement? = nil
        var hasMicButton: Bool = false
        var attachmentCount: Int = 0
    }

    /// Forward-order DFS targeting Gemini.app's composer region (nodes ~20-35, depth <= 8),
    /// immune to long 1000+ node chat histories that sit later in the AX tree!
    func inspectComposerInWindow(_ win: AXUIElement, checkApproval: Bool = true) -> ComposerSnapshot {
        AXUIElementSetMessagingTimeout(win, 0.12)
        var snap = ComposerSnapshot()
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        let winFrame = axFrame(win)
        let deadline = CFAbsoluteTimeGetCurrent() + 1.20
        var modelSelectorFrame: CGRect? = nil
        var composerButtons: [(el: AXUIElement, frame: CGRect, labels: [String], id: String, enabled: Bool)] = []
        var hitDeadline = false
        var visitedAfterComposerBottom = 0

        while !stack.isEmpty && visited < 150 {
            if CFAbsoluteTimeGetCurrent() >= deadline {
                hitDeadline = true
                break
            }
            if snap.composerElement != nil && modelSelectorFrame != nil && (snap.sendButton != nil || snap.hasMicButton || snap.isGenerating) {
                visitedAfterComposerBottom += 1
                if visitedAfterComposerBottom >= 10 {
                    break
                }
            }
            let (el, depth) = stack.removeLast()
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.06)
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
                        snap.isGenerating = true
                        snap.matchedLabel = label
                    }
                    // CRITICAL: exclude `tab_stop_*` (e.g. `tab_stop_model_selector`), whose name contains "stop"!
                    let idLow = id.lowercased()
                    if !idLow.contains("tab_stop") &&
                       (idLow == "cancel_button" || idLow == "stop_button" || idLow.contains("stop_generat") || idLow.contains("stop_stream") || idLow.contains("stop_response")) {
                        snap.busy = true
                        snap.isGenerating = true
                        snap.matchedLabel = id
                    }
                }

                let joined = labels.joined(separator: " ").lowercased()
                if id == "tab_stop_model_selector" || joined.contains("选择模型") || joined.contains("model") {
                    if let f = axFrame(el) {
                        modelSelectorFrame = f
                    }
                } else if joined.contains("send") || joined.contains("submit") || joined.contains("发送") || joined.contains("提交") {
                    if enabled {
                        snap.sendEnabled = true
                        snap.sendButton = el
                    } else if snap.sendButton == nil {
                        snap.sendButton = el
                    }
                } else if enabled && (id == "mic_button" || joined.contains("mic") || joined.contains("麦克风") || joined.contains("语音") || joined.contains("speak") || joined.contains("voice") || joined.contains("dictat") || joined.contains("live")) {
                    // Gemini.app only renders mic / "Speak to Window" / Live voice button while idle (replaced by stop_button during generation).
                    snap.hasMicButton = true
                } else if !id.hasPrefix("sidebar") && (joined.contains("remove attachment") || joined.contains("remove image") || joined.contains("delete attachment") || joined.contains("移除附件") || joined.contains("删除附件") || joined.contains("移除图片")) {
                    if let wf = winFrame, let bf = axFrame(el), bf.midX >= wf.minX + 120 {
                        snap.attachmentCount += 1
                    }
                }

                if depth <= 7, let f = axFrame(el), f.width > 12 && f.height > 12 {
                    composerButtons.append((el, f, labels, id, enabled))
                }
            } else if role == (kAXImageRole as String) {
                // Detect pasted image thumbnail previews inside the composer (including centered New Chat composer)
                if let wf = winFrame, let imf = axFrame(el),
                   imf.midX >= wf.minX + 120,
                   imf.minY >= wf.minY + wf.height * 0.20,
                   imf.width >= 32, imf.height >= 32,
                   imf.width <= 320, imf.height <= 320 {
                    snap.attachmentCount += 1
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
                    // Only treat progress indicators inside the composer region (including centered New Chat composer, right of sidebar)
                    // as image-upload spinners; spinners in the sidebar/header belong to other chats!
                    let inComposerArea: Bool = {
                        guard let wf = winFrame, let pf = axFrame(el) else { return true }
                        return pf.minY >= wf.minY + wf.height * 0.22 && pf.midX >= wf.minX + 120
                    }()
                    if inComposerArea {
                        snap.hasUploading = true
                        snap.busy = true
                        if snap.matchedLabel.isEmpty {
                            snap.matchedLabel = "AXProgressIndicator"
                        }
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
                        || joined.contains("speak") || joined.contains("voice") || joined.contains("dictat") || joined.contains("live") || joined.contains("audio") || joined.contains("talk")
                        || joined.contains("send") || joined.contains("submit") || joined.contains("发送") || joined.contains("提交")
                        || joined.contains("model") || joined.contains("模型")
                        || joined.contains("tool") || joined.contains("工具")
                    if !isKnownIdleBtn {
                        snap.busy = true
                        snap.isGenerating = true
                        snap.matchedLabel = btn.labels.first(where: { !$0.isEmpty }) ?? "composer_stop_slot"
                        break
                    }
                }
            }
        }

        // Fail-safe: only treat a truncated AX scan as busy when we haven't even seen
        // an idle Send button OR idle Mic button (empty idle Gemini composers hide send_button and show mic_button).
        if hitDeadline && !snap.busy && snap.sendButton == nil && !snap.hasMicButton {
            snap.busy = true
            snap.isGenerating = true
            snap.matchedLabel = "ax_scan_incomplete"
        }

        // If Send button is explicitly enabled, an AXProgressIndicator alone is NOT a generation-busy block.
        if snap.busy && snap.matchedLabel == "AXProgressIndicator" && snap.sendEnabled {
            snap.busy = false
            snap.matchedLabel = ""
        }

        // Detect pending tool-permission / confirmation choice cards (e.g. "允许一次" / "始终允许" / "不允许" / "Allow once")
        // so auto-drain NEVER fires the next queued prompt while Gemini is paused awaiting user choice!
        if checkApproval && !snap.busy, let approvalLabel = detectPendingApprovalInWindow(win) {
            snap.busy = true
            snap.awaitingApproval = true
            snap.matchedLabel = "等待确认: \(approvalLabel)"
        }

        return snap
    }

    func detectPendingApprovalInWindow(_ win: AXUIElement) -> String? {
        AXUIElementSetMessagingTimeout(win, 0.08)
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
        // Hard 180ms wall-clock budget + 50ms per-child timeout so lazy SwiftUI list nodes
        // NEVER trigger macOS's 6.0s default AX IPC stall before pasting!
        let deadline = CFAbsoluteTimeGetCurrent() + 0.18

        while !stack.isEmpty && visited < 100 && CFAbsoluteTimeGetCurrent() < deadline {
            let (el, depth) = stack.removeLast()
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.05)
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXOutlineRole as String) || role == (kAXStaticTextRole as String)
                || role == (kAXImageRole as String) || role == (kAXScrollBarRole as String)
                || role == (kAXTextAreaRole as String) || role == "AXWebArea" {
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

    func inspectComposerUploadReadiness() -> (busy: Bool, isGenerating: Bool, hasUploading: Bool, sendEnabled: Bool, sendButton: AXUIElement?, attachmentCount: Int, hasMicButton: Bool) {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return (false, false, false, true, nil, 0, false)
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return (false, false, false, true, nil, 0, false) }
        let snap = inspectComposerInWindow(win, checkApproval: false)
        return (snap.busy, snap.isGenerating, snap.hasUploading, snap.sendEnabled, snap.sendButton, snap.attachmentCount, snap.hasMicButton)
    }

    func waitForImagesReadyThenSend(maxWaitSeconds: TimeInterval, completion: @escaping (_ sendButton: AXUIElement?, _ waitedMs: Int) -> Void) {
        let startTs = CFAbsoluteTimeGetCurrent()
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            guard let self else {
                completion(nil, 0)
                return
            }
            // Brief grace period so Gemini.app mounts the pasted image attachment(s)
            Thread.sleep(forTimeInterval: 0.30)

            var sawUploadingOrDisabled = false
            var consecutiveReady = 0
            var consecutiveSendEnabled = 0
            var lastSendBtn: AXUIElement? = nil

            while true {
                let elapsed = CFAbsoluteTimeGetCurrent() - startTs
                let state = self.inspectComposerUploadReadiness()
                if state.sendButton != nil {
                    lastSendBtn = state.sendButton
                }
                // If Gemini is actively generating (stop_button active, not merely our own image upload spinner),
                // exit immediately so finishSend detects busy and cleanly rolls back text!
                if state.isGenerating && state.sendButton == nil {
                    let waitedMs = Int((CFAbsoluteTimeGetCurrent() - startTs) * 1000)
                    self.logPaste("imageUploadAborted geminiBusy=true waitedMs=\(waitedMs)")
                    completion(nil, waitedMs)
                    return
                }
                if state.sendButton != nil && state.sendEnabled {
                    consecutiveSendEnabled += 1
                } else {
                    consecutiveSendEnabled = 0
                }
                if state.sendButton != nil && !state.sendEnabled {
                    sawUploadingOrDisabled = true
                    consecutiveReady = 0
                } else if state.sendEnabled && !state.hasUploading {
                    consecutiveReady += 1
                    let requiredTicks = sawUploadingOrDisabled ? 2 : 2
                    if consecutiveReady >= requiredTicks {
                        let waitedMs = Int((CFAbsoluteTimeGetCurrent() - startTs) * 1000)
                        self.logPaste("imageUploadReady sawBusy=\(sawUploadingOrDisabled) waitedMs=\(waitedMs)")
                        completion(state.sendButton ?? lastSendBtn, waitedMs)
                        return
                    }
                } else if state.hasUploading {
                    sawUploadingOrDisabled = true
                    consecutiveReady = 0
                    // If Gemini's own Send button is explicitly enabled for 2 consecutive ticks,
                    // trust the enabled Send button rather than stalling until timeout on a lingering spinner!
                    if consecutiveSendEnabled >= 2 {
                        let waitedMs = Int((CFAbsoluteTimeGetCurrent() - startTs) * 1000)
                        self.logPaste("imageUploadReady byEnabledSendBtn waitedMs=\(waitedMs)")
                        completion(state.sendButton ?? lastSendBtn, waitedMs)
                        return
                    }
                } else if !state.isGenerating && !state.hasUploading && state.sendButton == nil && elapsed >= 1.2 {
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
                Thread.sleep(forTimeInterval: 0.20)
            }
        }
    }

    /// Ultra-fast (~1-3ms) forward-order busy & composer-text check strictly on Gemini's composer region.
    func fastFocusedWindowBusyCheck(checkApproval: Bool = true) -> (busy: Bool, isGenerating: Bool, hasUploading: Bool, composerHasText: Bool, sessionKey: String, sessionTitle: String, matchedLabel: String) {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return (false, false, false, false, "", "", "")
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return (false, false, false, false, "", "", "") }

        let rawTitle = axStringAttr(win, kAXTitleAttribute as String)
        let sessionTitle = cleanGeminiWindowTitle(rawTitle)
        let sessionKey = makeSessionKey(from: sessionTitle)
        let snap = inspectComposerInWindow(win, checkApproval: checkApproval)
        if snap.busy {
            markSessionObservedBusy(sessionKey)
        }
        return (snap.busy, snap.isGenerating, snap.hasUploading, snap.composerHasText, sessionKey, sessionTitle, snap.matchedLabel)
    }

    func isVisibleProgressIndicator(_ el: AXUIElement) -> Bool {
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

    func isGenericSessionTitle(_ title: String) -> Bool {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if clean.isEmpty { return true }
        let generic: Set<String> = [
            "默认会话", "当前会话", "gemini", "google gemini",
            "新会话", "新对话", "新建对话", "发起新对话", "new chat",
            "hi! how can i help you today?", "how can i help you today?", "how can i help you?",
            "where should we start?", "你好！今天我能帮你什么？", "有什么可以帮你？",
            "quick look", "快速查看", "任务设置", "常规", "通用", "扩展程序", "已关联的应用", "关联的应用",
            "用量限额", "用量", "使用限额", "设置", "偏好设置", "快捷键", "账号", "帐户", "隐私", "关于", "外观", "通知", "权限", "调试",
            "general", "extensions", "usage", "usage limits", "settings", "preferences",
            "shortcuts", "account", "privacy", "about", "appearance", "notifications",
            "tasks", "connected apps", "connectors", "computer use",
        ]
        return generic.contains(clean)
    }

    func titlesMatch(_ a: String, _ b: String) -> Bool {
        let ca = a.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cb = b.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if ca.isEmpty || cb.isEmpty { return false }
        return ca == cb || ca.contains(cb) || cb.contains(ca)
    }

    func currentFocusedGeminiTitleAndKey() -> (key: String, title: String) {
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

    func pressGeminiNewChatButtonInBackground() -> Bool {
        guard AXIsProcessTrusted(),
              let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
            return false
        }
        let appEl = AXUIElementCreateApplication(geminiApp.processIdentifier)
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first,
              !axBoolAttr(win, kAXMinimizedAttribute as String, defaultValue: false) else {
            return false
        }
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        let deadline = CFAbsoluteTimeGetCurrent() + 0.30
        let exactLabels: Set<String> = ["新对话", "新建对话", "发起新对话", "new chat", "start new chat"]
        while !stack.isEmpty && visited < 220 && CFAbsoluteTimeGetCurrent() < deadline {
            let (el, depth) = stack.removeLast()
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.06)
            let role = axStringAttr(el, kAXRoleAttribute as String)
            if role == (kAXStaticTextRole as String) || role == (kAXTextAreaRole as String) || role == "AXWebArea" { continue }
            if role == (kAXButtonRole as String) {
                let id = axStringAttr(el, kAXIdentifierAttribute as String).lowercased()
                let t = axStringAttr(el, kAXTitleAttribute as String).lowercased()
                let d = axStringAttr(el, kAXDescriptionAttribute as String).lowercased()
                let h = axStringAttr(el, kAXHelpAttribute as String).lowercased()
                let isNewChat = id.contains("new_chat") || id.contains("newchat") || id == "compose_button"
                    || exactLabels.contains(t) || exactLabels.contains(d) || exactLabels.contains(h)
                if isNewChat && axBoolAttr(el, kAXEnabledAttribute as String, defaultValue: true) {
                    AXUIElementSetMessagingTimeout(el, 0.45)
                    if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                        logPaste("AXPress silent newChat id=\(id) title=\(t) desc=\(d)")
                        return true
                    }
                }
            }
            if depth < 9 {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let children = chRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }
        return false
    }

    func switchToGeminiConversation(
        targetKey: String,
        targetTitle: String,
        targetConvId: String,
        createNewChat: Bool,
        verifyAfterSwitch: Bool = true,
        silentBackground: Bool = false,
        completion: @escaping ([String: Any]) -> Void
    ) {
        let t0 = CFAbsoluteTimeGetCurrent()
        guard AXIsProcessTrusted() else {
            completion(["switched": false, "needs_accessibility": true, "hint": "需要辅助功能权限才能切换会话"])
            return
        }

        if createNewChat {
            // Try 100% silent background AXPress on Gemini's "新对话 / New chat" button FIRST
            // (zero activateGeminiApp, zero focus steal!).
            if pressGeminiNewChatButtonInBackground() {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) { [weak self] in
                    let cur = self?.currentFocusedGeminiTitleAndKey() ?? (key: "sess_default", title: "新会话")
                    completion([
                        "switched": true,
                        "created_new": true,
                        "method": "ax_new_chat_silent",
                        "session_key": cur.key.isEmpty ? "sess_default" : cur.key,
                        "session_title": cur.title.isEmpty ? "新会话" : cur.title,
                    ])
                }
                return
            }
            if silentBackground {
                completion(["switched": false, "background_deferred": true, "hint": "未找到可见的 Gemini 新建对话按钮，后台不抢焦点，请先打开 Gemini 窗口"])
                return
            }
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

        // Capture initial title before switching so waitForWindowMatch never falsely
        // treats the already-open conversation as a successful switch.
        let curActive = currentFocusedGeminiTitleAndKey()
        let initialTitleBeforeSwitch = curActive.title

        let finishAfterPress: (_ method: String) -> Void = { [weak self] method in
            guard let self else { return }
            if !silentBackground {
                DispatchQueue.main.async {
                    self.activateGeminiApp()
                }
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
            // Fast polling (every 25ms, max 800ms) until window title reflects target conversation
            self.waitForWindowMatch(
                targetKey: targetKey,
                targetTitle: targetTitle,
                targetConvId: targetConvId,
                initialTitle: initialTitleBeforeSwitch,
                attemptsLeft: 32
            ) { matched, curKey, curTitle in
                if !matched && method == "ax_cache" {
                    // Cached SwiftUI row handle may have been recycled; evict and retry once with live sidebar scan.
                    self.sidebarCacheLock.lock()
                    if !targetConvId.isEmpty { self.cachedSidebarButtonsById.removeValue(forKey: targetConvId) }
                    if !targetKey.isEmpty { self.cachedSidebarButtonsByKey.removeValue(forKey: targetKey) }
                    self.sidebarCacheLock.unlock()
                    if self.selectGeminiSidebarConversation(targetConvId: targetConvId, targetTitle: targetTitle, targetKey: targetKey, allowClickFallback: !silentBackground) {
                        self.waitForWindowMatch(
                            targetKey: targetKey,
                            targetTitle: targetTitle,
                            targetConvId: targetConvId,
                            initialTitle: initialTitleBeforeSwitch,
                            attemptsLeft: 32
                        ) { retryMatched, rKey, rTitle in
                            let retryMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                            self.logPaste("verifiedSwitch matched=\(retryMatched) method=ax_outline_retry title=\(rTitle) elapsedMs=\(retryMs)")
                            completion([
                                "switched": retryMatched,
                                "method": "ax_outline_retry",
                                "elapsed_ms": retryMs,
                                "session_key": rKey.isEmpty ? targetKey : rKey,
                                "session_title": rTitle.isEmpty ? targetTitle : rTitle,
                                "hint": retryMatched ? "" : "点击侧边栏后当前窗口仍为「\(rTitle)」，已中止以防跨会话发送",
                            ])
                        }
                        return
                    }
                }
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
        // Also resolve targetConvId via cached sidebar scan so auto-renamed Gemini conversations
        // (same convId, new summary title/session_key) immediately hit already_active instead of
        // calling AXPress on an already-selected SwiftUI row (which fails with err=-25200).
        let sidebarTitleForTargetId = sidebarTitleForConvId(targetConvId)
        if (!targetKey.isEmpty && curActive.key == targetKey) ||
           (!targetTitle.isEmpty && titlesMatch(curActive.title, targetTitle)) ||
           (!sidebarTitleForTargetId.isEmpty && titlesMatch(curActive.title, sidebarTitleForTargetId)) {
            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
            logPaste("verifiedSwitch matched=true method=already_active title=\(curActive.title) convId=\(targetConvId) elapsedMs=\(elapsedMs)")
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
        if !silentBackground && ((!targetKey.isEmpty && raiseGeminiWindow(matchingSessionKey: targetKey)) ||
           (!targetTitle.isEmpty && raiseGeminiWindow(matchingTitle: targetTitle))) {
            finishAfterPress("window_raise")
            return
        }

        // Strategy 2 (~8-15ms): Direct AXOutline rows scan (never touches chat history) -> AXPress immediately
        if selectGeminiSidebarConversation(targetConvId: targetConvId, targetTitle: targetTitle, targetKey: targetKey, allowClickFallback: !silentBackground) {
            finishAfterPress("ax_outline")
            return
        }

        // Strategy 3: Gemini.app may be hidden/minimized (0 AX windows) -> activate first, then retry AXOutline.
        // Silent background queue sends must NEVER activate Gemini (focus steal):
        // defer instead and let the scheduler retry when Gemini is frontmost.
        if silentBackground {
            let hasVisibleWin: Bool = {
                guard let geminiApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else { return false }
                let (_, wins) = getGeminiWindows(AXUIElementCreateApplication(geminiApp.processIdentifier))
                return !wins.isEmpty
            }()
            let hint = hasVisibleWin
                ? "后台切换目标会话受阻，已延期等待切到 Gemini 后发送，不抢焦点"
                : "Gemini 窗口不可见，后台无感发送已延期，不抢焦点"
            completion(["switched": false, "background_deferred": true, "hint": hint])
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.activateGeminiApp()
            self.waitForFrontmost(bundleId: "com.google.GeminiMacOS", attemptsLeft: 16) { ok in
                if !ok {
                    completion(["switched": false, "hint": "未能唤醒 Gemini.app 窗口"])
                    return
                }
                DispatchQueue.global(qos: .userInteractive).async {
                    if self.selectGeminiSidebarConversation(targetConvId: targetConvId, targetTitle: targetTitle, targetKey: targetKey, allowClickFallback: true) {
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

    func sidebarTitleForConvId(_ convId: String) -> String {
        guard !convId.isEmpty else { return "" }
        sidebarCacheLock.lock()
        let cached = cachedSidebarScanResult
        sidebarCacheLock.unlock()
        for item in cached {
            if let cid = item["conv_id"] as? String, cid == convId,
               let title = item["title"] as? String, !title.isEmpty {
                return title
            }
        }
        return ""
    }

    func waitForWindowMatch(
        targetKey: String,
        targetTitle: String,
        targetConvId: String,
        initialTitle: String = "",
        attemptsLeft: Int,
        deadline: CFAbsoluteTime = CFAbsoluteTimeGetCurrent() + 1.2,
        completion: @escaping (Bool, String, String) -> Void
    ) {
        let cur = currentFocusedGeminiTitleAndKey()
        let convSidebarTitle = sidebarTitleForConvId(targetConvId)
        let hasIdentityHint = (!targetKey.isEmpty && targetKey != "sess_default")
            || (!targetTitle.isEmpty && !isGenericSessionTitle(targetTitle))
            || !convSidebarTitle.isEmpty
        let matched: Bool
        if hasIdentityHint {
            matched = (!targetKey.isEmpty && cur.key == targetKey)
                || (!targetTitle.isEmpty && titlesMatch(cur.title, targetTitle))
                || (!convSidebarTitle.isEmpty && titlesMatch(cur.title, convSidebarTitle))
        } else {
            // Only when caller gave solely targetConvId (no key/title) accept a title change to a non-generic chat.
            matched = !targetConvId.isEmpty
                && !isGenericSessionTitle(cur.title)
                && (initialTitle.isEmpty || cur.title != initialTitle)
        }
        if matched || attemptsLeft <= 0 || CFAbsoluteTimeGetCurrent() >= deadline {
            completion(matched, cur.key, cur.title)
            return
        }
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.025) { [weak self] in
            self?.waitForWindowMatch(
                targetKey: targetKey,
                targetTitle: targetTitle,
                targetConvId: targetConvId,
                initialTitle: initialTitle,
                attemptsLeft: attemptsLeft - 1,
                deadline: deadline,
                completion: completion
            )
        }
    }

    func tryPressCachedSidebarButton(targetConvId: String, targetKey: String) -> Bool {
        sidebarCacheLock.lock()
        let cachedBtn: AXUIElement? =
            (!targetConvId.isEmpty ? cachedSidebarButtonsById[targetConvId] : nil) ??
            (!targetKey.isEmpty ? cachedSidebarButtonsByKey[targetKey] : nil)
        sidebarCacheLock.unlock()

        guard let btn = cachedBtn else { return false }
        // Tight 80ms timeout prevents stale handles from ever stalling for 1000ms+; fresh handles finish in ~1-2ms!
        AXUIElementSetMessagingTimeout(btn, 0.08)
        // Guard against recycled NSTableView/SwiftUI rows pointing at a DIFFERENT conversation.
        let evict = {
            self.sidebarCacheLock.lock()
            if !targetConvId.isEmpty { self.cachedSidebarButtonsById.removeValue(forKey: targetConvId) }
            if !targetKey.isEmpty { self.cachedSidebarButtonsByKey.removeValue(forKey: targetKey) }
            self.sidebarCacheLock.unlock()
        }
        let axId = axStringAttr(btn, "AXIdentifier")
        if !targetConvId.isEmpty {
            if axId != "sidebar.conversation.\(targetConvId)" {
                evict()
                return false
            }
        } else if !targetKey.isEmpty {
            let rawDesc = axStringAttr(btn, kAXDescriptionAttribute as String)
            let rawTitle = rawDesc.isEmpty ? axStringAttr(btn, kAXTitleAttribute as String) : rawDesc
            let cleaned = cleanSidebarConversationDescription(rawTitle)
            if cleaned.title.isEmpty || makeSessionKey(from: cleaned.title) != targetKey {
                evict()
                return false
            }
        }
        // Use a generous 450ms timeout for the press action itself (60ms read timeouts abort SwiftUI conversation switches!).
        AXUIElementSetMessagingTimeout(btn, 0.45)
        let err = AXUIElementPerformAction(btn, kAXPressAction as CFString)
        if err == .success || err == .cannotComplete { return true }
        evict()
        return false
    }

    func findSidebarButtonForConversation(targetConvId: String, targetTitle: String, targetKey: String) -> AXUIElement? {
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

    func findMoreButtonInWindow(_ win: AXUIElement) -> AXUIElement? {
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

    func pressDeleteMenuItem(_ appEl: AXUIElement, preferredWindow: AXUIElement? = nil) -> Bool {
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

    func pressConfirmDeleteButton(_ appEl: AXUIElement) -> Bool {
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

        let callDeadline = CFAbsoluteTimeGetCurrent() + 0.16
        for root in roots {
            if CFAbsoluteTimeGetCurrent() >= callDeadline { break }
            var stack: [(AXUIElement, Int)] = [(root, 0)]
            var visited = 0
            while !stack.isEmpty && visited < 240 && CFAbsoluteTimeGetCurrent() < callDeadline {
                let (el, depth) = stack.removeLast()
                visited += 1
                AXUIElementSetMessagingTimeout(el, 0.05)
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
                        AXUIElementSetMessagingTimeout(el, 0.35)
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

    func detectGeminiDeleteErrorBanner(_ appEl: AXUIElement) -> String {
        let (focused, all) = getGeminiWindows(appEl)
        guard let win = focused ?? all.first else { return "" }
        var stack: [(AXUIElement, Int)] = [(win, 0)]
        var visited = 0
        let deadline = CFAbsoluteTimeGetCurrent() + 0.14
        while !stack.isEmpty && visited < 160 && CFAbsoluteTimeGetCurrent() < deadline {
            let (el, depth) = stack.removeLast()
            visited += 1
            AXUIElementSetMessagingTimeout(el, 0.05)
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

    func deleteRemoteGeminiConversation(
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
                    AXUIElementSetMessagingTimeout(btn, 0.45)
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

                    // Step 4: Wait briefly for confirmation sheet/alert (if Gemini shows one) AND check
                    // whether the conversation has ALREADY vanished from the sidebar (newer Gemini.app deletes
                    // immediately without a confirm dialog — exit fast instead of burning 6s hunting for a dialog!).
                    let isTargetStillInSidebar: () -> Bool? = {
                        let (focused, all) = self.getGeminiWindows(appEl)
                        guard let win = focused ?? all.first else { return nil }
                        let curButtons = self.collectVisibleSidebarConversationButtons(win)
                        if curButtons.isEmpty { return nil }
                        return curButtons.contains { b in
                            (!targetConvId.isEmpty && b.convId == targetConvId) ||
                            (!targetTitle.isEmpty && self.titlesMatch(b.title, targetTitle))
                        }
                    }

                    var confirmed = false
                    var verifiedRemoved = false
                    for attempt in 0..<8 {
                        Thread.sleep(forTimeInterval: 0.09)
                        if self.pressConfirmDeleteButton(appEl) {
                            confirmed = true
                            break
                        }
                        if attempt >= 1, let stillPresent = isTargetStillInSidebar(), !stillPresent {
                            verifiedRemoved = true
                            break
                        }
                    }

                    // Verify removal from Gemini sidebar & check for Gemini error banner ("无法删除对话。请重试。")
                    var geminiErrBanner = ""
                    if !verifiedRemoved {
                        for _ in 0..<6 {
                            Thread.sleep(forTimeInterval: 0.12)
                            geminiErrBanner = self.detectGeminiDeleteErrorBanner(appEl)
                            if !geminiErrBanner.isEmpty { break }
                            if let stillPresent = isTargetStillInSidebar(), !stillPresent {
                                verifiedRemoved = true
                                break
                            }
                        }
                    } else {
                        geminiErrBanner = self.detectGeminiDeleteErrorBanner(appEl)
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
    func axChildren(_ el: AXUIElement) -> [AXUIElement] {
        var chRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
           let arr = chRef as? [AXUIElement] {
            return arr
        }
        return []
    }
}
