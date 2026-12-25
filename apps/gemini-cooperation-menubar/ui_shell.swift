import Cocoa
import Foundation
import WebKit

/// Shared UI shell layout & theme constants extracted from main.swift (PR-S1).
enum CooperationUiShell {
    static let defaultPanelWidth: CGFloat = 460
    static let defaultPanelHeight: CGFloat = 760
    static let minPanelWidth: CGFloat = 380
    static let minPanelHeight: CGFloat = 520
}

// MARK: - Panel & WebView types (moved from main.swift, P1-3)

func makeCooperationURL(portOverride: String? = nil) -> URL {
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

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        // Right-click context menu: show ONLY Reload (localized zh/en)
        menu.removeAllItems()
        let isEn = (UserDefaults.standard.string(forKey: "cooperationUiLanguage") ?? "zh") == "en"
        let reloadItem = NSMenuItem(
            title: isEn ? "Reload" : "刷新",
            action: #selector(handleContextReload),
            keyEquivalent: ""
        )
        reloadItem.target = self
        menu.addItem(reloadItem)
    }

    @objc private func handleContextReload() {
        reload()
    }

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
