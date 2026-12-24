import Cocoa

// Native macOS menu bar left-click status popover:
// Flat solid Magpie-inspired layout (no frosted glass), blue/purple palette,
// showing live AI quota summary and remote SSH servers only.

struct PopoverQuotaRow {
    let label: String
    let pct: Double
    let detail: String
}

struct PopoverRemoteHostRow {
    let name: String
    let online: Bool
    let pending: Bool
    let latencyMs: Int?
    let cpuPct: Double?
    let memPct: Double?
    let diskPct: Double?
    let error: String
}

private enum PopoverPalette {
    static func adaptive(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            let match = appearance.bestMatch(from: [.darkAqua, .aqua])
            return match == .darkAqua ? dark : light
        }
    }

    static let canvas = adaptive(
        light: NSColor(srgbRed: 243/255, green: 244/255, blue: 246/255, alpha: 1.0),
        dark: NSColor(srgbRed: 28/255, green: 29/255, blue: 33/255, alpha: 1.0)
    )
    static let card = adaptive(
        light: NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0),
        dark: NSColor(srgbRed: 37/255, green: 38/255, blue: 43/255, alpha: 1.0)
    )
    static let cardHover = adaptive(
        light: NSColor(srgbRed: 250/255, green: 250/255, blue: 253/255, alpha: 1.0),
        dark: NSColor(srgbRed: 43/255, green: 45/255, blue: 52/255, alpha: 1.0)
    )
    static let border = adaptive(
        light: NSColor(srgbRed: 227/255, green: 229/255, blue: 234/255, alpha: 1.0),
        dark: NSColor(white: 1.0, alpha: 0.09)
    )
    static let borderHover = adaptive(
        light: NSColor(srgbRed: 199/255, green: 205/255, blue: 219/255, alpha: 1.0),
        dark: NSColor(white: 1.0, alpha: 0.16)
    )
    static let divider = adaptive(
        light: NSColor(srgbRed: 231/255, green: 233/255, blue: 238/255, alpha: 1.0),
        dark: NSColor(white: 1.0, alpha: 0.08)
    )
    static let track = adaptive(
        light: NSColor(srgbRed: 231/255, green: 233/255, blue: 239/255, alpha: 1.0),
        dark: NSColor(white: 1.0, alpha: 0.11)
    )
    static let pillBg = adaptive(
        light: NSColor(srgbRed: 234/255, green: 236/255, blue: 240/255, alpha: 1.0),
        dark: NSColor(white: 1.0, alpha: 0.09)
    )
    static let accentPillBg = adaptive(
        light: NSColor(srgbRed: 238/255, green: 242/255, blue: 255/255, alpha: 1.0),
        dark: NSColor(srgbRed: 79/255, green: 70/255, blue: 229/255, alpha: 0.22)
    )
    static let accentPillBorder = adaptive(
        light: NSColor(srgbRed: 199/255, green: 210/255, blue: 254/255, alpha: 1.0),
        dark: NSColor(srgbRed: 129/255, green: 140/255, blue: 248/255, alpha: 0.40)
    )
    static let primaryText = adaptive(
        light: NSColor(srgbRed: 17/255, green: 24/255, blue: 39/255, alpha: 1.0),
        dark: NSColor(srgbRed: 243/255, green: 244/255, blue: 246/255, alpha: 1.0)
    )
    static let secondaryText = adaptive(
        light: NSColor(srgbRed: 100/255, green: 106/255, blue: 118/255, alpha: 1.0),
        dark: NSColor(srgbRed: 156/255, green: 163/255, blue: 175/255, alpha: 1.0)
    )
    static let tertiaryText = adaptive(
        light: NSColor(srgbRed: 132/255, green: 138/255, blue: 150/255, alpha: 1.0),
        dark: NSColor(srgbRed: 125/255, green: 132/255, blue: 145/255, alpha: 1.0)
    )
    static let blue = adaptive(
        light: NSColor(srgbRed: 104/255, green: 155/255, blue: 201/255, alpha: 1.0),
        dark: NSColor(srgbRed: 166/255, green: 204/255, blue: 240/255, alpha: 1.0)
    )
    static let purple = adaptive(
        light: NSColor(srgbRed: 149/255, green: 124/255, blue: 196/255, alpha: 1.0),
        dark: NSColor(srgbRed: 203/255, green: 184/255, blue: 242/255, alpha: 1.0)
    )
    static let green = adaptive(
        light: NSColor(srgbRed: 115/255, green: 163/255, blue: 98/255, alpha: 1.0),
        dark: NSColor(srgbRed: 180/255, green: 219/255, blue: 160/255, alpha: 1.0)
    )
    static let indigo = adaptive(
        light: NSColor(srgbRed: 122/255, green: 140/255, blue: 204/255, alpha: 1.0),
        dark: NSColor(srgbRed: 178/255, green: 192/255, blue: 242/255, alpha: 1.0)
    )
}

private final class SolidPopoverView: NSView {
    override var isOpaque: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        applyAppearance()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        PopoverPalette.canvas.setFill()
        dirtyRect.fill()
    }

    private func applyAppearance() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = PopoverPalette.canvas.cgColor
        }
    }
}

private final class SolidCardView: NSView {
    var onClick: (() -> Void)?
    private var trackingArea: NSTrackingArea?
    private var isHovered = false {
        didSet {
            applyColors()
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 12
        layer?.borderWidth = 1.0
        applyColors()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let ta = trackingArea { removeTrackingArea(ta) }
        let ta = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(ta)
        trackingArea = ta
    }

    override func mouseEntered(with event: NSEvent) {
        guard onClick != nil else { return }
        isHovered = true
    }

    override func mouseExited(with event: NSEvent) {
        guard onClick != nil else { return }
        isHovered = false
    }

    override func mouseUp(with event: NSEvent) {
        guard let onClick else { return }
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt) {
            onClick()
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
        needsDisplay = true
    }

    private func applyColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = (isHovered ? PopoverPalette.cardHover : PopoverPalette.card).cgColor
            layer?.borderColor = (isHovered ? PopoverPalette.borderHover : PopoverPalette.border).cgColor
        }
    }
}

private final class HairlineView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        applyColor()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: 1)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColor()
        needsDisplay = true
    }

    private func applyColor() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = PopoverPalette.divider.cgColor
        }
    }
}

private final class PillTagView: NSView {
    private let label = NSTextField(labelWithString: "")
    private let isAccent: Bool

    init(text: String, isAccent: Bool = false) {
        self.isAccent = isAccent
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 9
        layer?.borderWidth = isAccent ? 1.0 : 0.0
        translatesAutoresizingMaskIntoConstraints = false

        label.stringValue = text
        label.font = NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .medium)
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)

        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2),
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 7),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -7),
        ])
        applyColors()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
    }

    private func applyColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = (isAccent ? PopoverPalette.accentPillBg : PopoverPalette.pillBg).cgColor
            layer?.borderColor = isAccent ? PopoverPalette.accentPillBorder.cgColor : nil
            label.textColor = isAccent ? PopoverPalette.indigo : PopoverPalette.secondaryText
        }
    }
}

private final class SlimProgressBar: NSView {
    var progress: Double = 0 {
        didSet { needsDisplay = true }
    }
    var fillColor: NSColor = PopoverPalette.blue {
        didSet { needsDisplay = true }
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: 5)
    }

    override func draw(_ dirtyRect: NSRect) {
        let trackPath = NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        PopoverPalette.track.setFill()
        trackPath.fill()

        let clamped = max(0, min(1, progress))
        if clamped > 0.005 {
            let w = max(bounds.height, bounds.width * CGFloat(clamped))
            let fillRect = NSRect(x: 0, y: 0, width: min(bounds.width, w), height: bounds.height)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: bounds.height / 2, yRadius: bounds.height / 2)
            fillColor.setFill()
            fillPath.fill()
        }
    }
}

private final class SectionHeaderAction: NSButton {
    init(title: String, target: AnyObject?, action: Selector?) {
        super.init(frame: .zero)
        self.title = title
        self.target = target
        self.action = action
        isBordered = false
        bezelStyle = .inline
        font = NSFont.systemFont(ofSize: 11, weight: .medium)
        contentTintColor = PopoverPalette.indigo
        translatesAutoresizingMaskIntoConstraints = false
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }
}

final class MenubarStatusPopoverViewController: NSViewController {
    private static let popoverWidth: CGFloat = 340
    private static let contentInnerWidth: CGFloat = 340 - 28
    private static let cardInnerWidth: CGFloat = 340 - 28 - 24

    private let basePortProvider: () -> Int
    private let onOpenApp: (_ tab: String?) -> Void
    private let onOpenSettings: () -> Void

    private let rootStack = NSStackView()
    private let alertStack = NSStackView()
    private var alertCardView: SolidCardView?
    private let quotaStack = NSStackView()
    private let machineStack = NSStackView()
    private var serverHeaderView: NSStackView?
    private var serverCardView: SolidCardView?
    private var quotaTitleLabel: NSTextField?
    private var quotaActionBtn: NSButton?
    private var serverTitleLabel: NSTextField?
    private var serverActionBtn: NSButton?
    private var openLinkBtn: NSButton?
    private var openMainIconBtn: NSButton?
    private var settingsIconBtn: NSButton?
    private var isEnglish = false
    private let updatedLabel = NSTextField(labelWithString: "")
    private let refreshBtn = NSButton()
    private var isRefreshing = false

    private func tr(_ zh: String, _ en: String) -> String {
        isEnglish ? en : zh
    }

    private func applyStaticLanguageLabels() {
        quotaTitleLabel?.stringValue = tr("额度余量", "Quotas")
        quotaActionBtn?.title = tr("查看详情 ›", "Details ›")
        serverTitleLabel?.stringValue = tr("远程服务器", "Remote Servers")
        serverActionBtn?.title = tr("服务器 ›", "Servers ›")
        openLinkBtn?.title = tr("打开主面板", "Open Dashboard")
        refreshBtn.toolTip = tr("刷新额度与远程服务器", "Refresh quotas & servers")
        openMainIconBtn?.toolTip = tr("打开主窗口", "Open main window")
        settingsIconBtn?.toolTip = tr("打开设置", "Open Settings")
    }

    init(
        basePortProvider: @escaping () -> Int,
        onOpenApp: @escaping (_ tab: String?) -> Void,
        onOpenSettings: @escaping () -> Void
    ) {
        self.basePortProvider = basePortProvider
        self.onOpenApp = onOpenApp
        self.onOpenSettings = onOpenSettings
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func loadView() {
        let container = SolidPopoverView(frame: NSRect(x: 0, y: 0, width: Self.popoverWidth, height: 320))
        container.translatesAutoresizingMaskIntoConstraints = false

        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 10
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(rootStack)

        NSLayoutConstraint.activate([
            rootStack.topAnchor.constraint(equalTo: container.topAnchor, constant: 13),
            rootStack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
            rootStack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
            rootStack.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -11),
            rootStack.widthAnchor.constraint(equalToConstant: Self.contentInnerWidth),
            container.widthAnchor.constraint(equalToConstant: Self.popoverWidth),
        ])

        // Header row (Magpie style: clean title on left, subtle action icons on right)
        let headerRow = NSStackView()
        headerRow.orientation = .horizontal
        headerRow.alignment = .centerY
        headerRow.spacing = 8
        headerRow.translatesAutoresizingMaskIntoConstraints = false

        let badgeDot = NSView()
        badgeDot.wantsLayer = true
        badgeDot.layer?.cornerRadius = 4
        badgeDot.layer?.backgroundColor = PopoverPalette.indigo.cgColor
        badgeDot.translatesAutoresizingMaskIntoConstraints = false
        badgeDot.widthAnchor.constraint(equalToConstant: 8).isActive = true
        badgeDot.heightAnchor.constraint(equalToConstant: 8).isActive = true

        let titleLabel = NSTextField(labelWithString: "Gemini Cooperation")
        titleLabel.font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
        titleLabel.textColor = PopoverPalette.primaryText

        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        configureIconButton(refreshBtn, symbol: "arrow.clockwise", fallback: "↻", toolTip: "刷新额度与远程服务器", action: #selector(handleRefreshClick))

        let openMainBtn = NSButton()
        configureIconButton(openMainBtn, symbol: "arrow.up.forward.square", fallback: "↗", toolTip: "打开主窗口", action: #selector(handleOpenMainWindow))
        openMainIconBtn = openMainBtn

        let settingsBtn = NSButton()
        configureIconButton(settingsBtn, symbol: "gearshape", fallback: "⚙", toolTip: "打开设置", action: #selector(handleOpenSettings))
        settingsIconBtn = settingsBtn

        headerRow.addArrangedSubview(badgeDot)
        headerRow.addArrangedSubview(titleLabel)
        headerRow.addArrangedSubview(spacer)
        headerRow.addArrangedSubview(refreshBtn)
        headerRow.addArrangedSubview(openMainBtn)
        headerRow.addArrangedSubview(settingsBtn)
        rootStack.addArrangedSubview(headerRow)
        headerRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        // Optional compact alert banner (only shown when MCP schema needs resync or tunnel is degraded)
        alertStack.orientation = .vertical
        alertStack.alignment = .leading
        alertStack.spacing = 4
        alertStack.translatesAutoresizingMaskIntoConstraints = false
        let aCard = makeCardWrapper(stack: alertStack) { [weak self] in
            self?.onOpenApp("mcp")
        }
        aCard.isHidden = true
        alertCardView = aCard
        rootStack.addArrangedSubview(aCard)
        aCard.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        // Section 1: Quota
        let quotaHeaderParts = makeSectionHeader(title: "额度余量", actionTitle: "查看详情 ›", action: #selector(handleOpenQuotaTab))
        quotaTitleLabel = quotaHeaderParts.titleLabel
        quotaActionBtn = quotaHeaderParts.actionBtn
        rootStack.addArrangedSubview(quotaHeaderParts.stack)
        quotaHeaderParts.stack.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        let quotaCard = makeCardWrapper(stack: quotaStack) { [weak self] in
            self?.onOpenApp("quota")
        }
        rootStack.addArrangedSubview(quotaCard)
        quotaCard.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        // Section 2: Remote Servers ONLY (auto-hidden when hosts_enabled is off in Settings)
        let serverHeaderParts = makeSectionHeader(title: "远程服务器", actionTitle: "服务器 ›", action: #selector(handleOpenServersTab))
        serverTitleLabel = serverHeaderParts.titleLabel
        serverActionBtn = serverHeaderParts.actionBtn
        serverHeaderView = serverHeaderParts.stack
        rootStack.addArrangedSubview(serverHeaderParts.stack)
        serverHeaderParts.stack.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        let serverCard = makeCardWrapper(stack: machineStack) { [weak self] in
            self?.onOpenApp("hosts")
        }
        serverCardView = serverCard
        rootStack.addArrangedSubview(serverCard)
        serverCard.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        // Hairline divider above footer
        let footSep = HairlineView()
        footSep.translatesAutoresizingMaskIntoConstraints = false
        rootStack.addArrangedSubview(footSep)
        footSep.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        // Footer row (Magpie style: quiet timestamp left, quick action right)
        let footerRow = NSStackView()
        footerRow.orientation = .horizontal
        footerRow.alignment = .centerY
        footerRow.spacing = 8
        footerRow.translatesAutoresizingMaskIntoConstraints = false

        updatedLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        updatedLabel.textColor = PopoverPalette.secondaryText
        updatedLabel.stringValue = "同步中…"

        let footSpacer = NSView()
        footSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let openBtn = NSButton(title: "打开主面板", target: self, action: #selector(handleOpenMainWindow))
        openBtn.isBordered = false
        openBtn.bezelStyle = .inline
        openBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        openBtn.contentTintColor = PopoverPalette.secondaryText
        openLinkBtn = openBtn

        footerRow.addArrangedSubview(updatedLabel)
        footerRow.addArrangedSubview(footSpacer)
        footerRow.addArrangedSubview(openBtn)
        rootStack.addArrangedSubview(footerRow)
        footerRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor).isActive = true

        self.view = container
        preferredContentSize = NSSize(width: Self.popoverWidth, height: 320)
        renderLoadingPlaceholders()
    }

    private func configureIconButton(_ btn: NSButton, symbol: String, fallback: String, toolTip: String, action: Selector) {
        btn.bezelStyle = .inline
        btn.isBordered = false
        btn.target = self
        btn.action = action
        btn.toolTip = toolTip
        btn.contentTintColor = PopoverPalette.secondaryText
        btn.translatesAutoresizingMaskIntoConstraints = false
        if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: toolTip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12.5, weight: .medium)
            let styled = img.withSymbolConfiguration(cfg) ?? img
            styled.isTemplate = true
            btn.image = styled
        } else {
            btn.title = fallback
        }
        btn.widthAnchor.constraint(equalToConstant: 22).isActive = true
        btn.heightAnchor.constraint(equalToConstant: 22).isActive = true
    }

    private func makeSectionHeader(title: String, actionTitle: String, action: Selector) -> (stack: NSStackView, titleLabel: NSTextField, actionBtn: NSButton) {
        let head = NSStackView()
        head.orientation = .horizontal
        head.alignment = .centerY
        head.translatesAutoresizingMaskIntoConstraints = false

        let titleLbl = NSTextField(labelWithString: title)
        titleLbl.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        titleLbl.textColor = PopoverPalette.secondaryText

        let sp = NSView()
        sp.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let actBtn = SectionHeaderAction(title: actionTitle, target: self, action: action)

        head.addArrangedSubview(titleLbl)
        head.addArrangedSubview(sp)
        head.addArrangedSubview(actBtn)
        return (head, titleLbl, actBtn)
    }

    private func makeCardWrapper(stack: NSStackView, onClick: @escaping () -> Void) -> SolidCardView {
        let card = SolidCardView()
        card.onClick = onClick
        card.translatesAutoresizingMaskIntoConstraints = false

        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 9
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 11),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -11),
        ])
        return card
    }

    private func clearStack(_ stack: NSStackView) {
        for view in stack.arrangedSubviews {
            stack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
    }

    private func renderLoadingPlaceholders() {
        clearStack(quotaStack)
        let qHint = NSTextField(labelWithString: "正在读取额度…")
        qHint.font = NSFont.systemFont(ofSize: 11.5)
        qHint.textColor = PopoverPalette.tertiaryText
        quotaStack.addArrangedSubview(qHint)

        clearStack(machineStack)
        let mHint = NSTextField(labelWithString: "正在读取远程服务器…")
        mHint.font = NSFont.systemFont(ofSize: 11.5)
        mHint.textColor = PopoverPalette.tertiaryText
        machineStack.addArrangedSubview(mHint)
    }

    @objc private func handleRefreshClick() {
        refreshData(forceProbeRemoteHosts: true)
    }

    @objc private func handleOpenMainWindow() {
        onOpenApp(nil)
    }

    @objc private func handleOpenSettings() {
        onOpenSettings()
    }

    @objc private func handleOpenQuotaTab() {
        onOpenApp("quota")
    }

    @objc private func handleOpenServersTab() {
        onOpenApp("hosts")
    }

    func refreshData(forceProbeRemoteHosts: Bool = false) {
        guard !isRefreshing else { return }
        isRefreshing = true
        refreshBtn.isEnabled = false
        let port = basePortProvider()

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }

            let group = DispatchGroup()
            var quotaRows: [PopoverQuotaRow] = []
            var quotaError: String?
            var remoteHosts: [PopoverRemoteHostRow] = []
            var mcpEnabled = false
            var hostsEnabled = true
            var uiLang = "zh"
            var schemaNeedsResync = false
            var tunnelAlertMsg: String?

            // 1. Check whether MCP / Hosts features are enabled + lightweight schema & tunnel health probes
            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/settings", timeout: 1.8) { obj in
                if let dict = obj {
                    mcpEnabled = (dict["mcp_enabled"] as? Bool) == true
                    if let h = dict["hosts_enabled"] as? Bool {
                        hostsEnabled = h
                    }
                    if let l = dict["ui_language"] as? String, !l.isEmpty {
                        uiLang = l.lowercased()
                    }
                }
                group.leave()
            }

            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/schema-status", timeout: 1.8) { obj in
                if let dict = obj, (dict["needs_resync"] as? Bool) == true {
                    schemaNeedsResync = true
                }
                group.leave()
            }

            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/tunnel/status?probe=1", timeout: 3.2) { obj in
                if let dict = obj {
                    let prov = (dict["active_provider"] as? String ?? "off").lowercased()
                    let userDisabled = (dict["user_disabled"] as? Bool) == true
                    let layer = dict["tunnel_layer"] as? [String: Any]
                    let layerState = (layer?["state"] as? String ?? "").lowercased()
                    let probeOk = layer?["probe_ok"] as? Bool
                    let probeErr = (layer?["probe_error"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if prov != "off" && !userDisabled && layerState != "connecting" {
                        if layerState == "disconnected" || probeOk == false || !probeErr.isEmpty {
                            let detail = probeErr.isEmpty ? "未连通" : probeErr
                            tunnelAlertMsg = "公网隧道（\(prov)）\(detail)，点击前往查看"
                        }
                    }
                }
                group.leave()
            }

            // 2. Fetch Quota from local server
            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/quota", timeout: 2.5) { obj in
                if let dict = obj {
                    quotaRows = self.parseQuotaRows(dict)
                } else {
                    quotaError = "本地服务暂未响应"
                }
                group.leave()
            }

            // 3. Fetch Remote Hosts (+ optional live refresh)
            group.enter()
            let hostsEndpoint = forceProbeRemoteHosts
                ? "http://127.0.0.1:\(port)/api/cooperation/hosts/metrics"
                : "http://127.0.0.1:\(port)/api/cooperation/hosts"
            self.fetchJSON(urlString: hostsEndpoint, timeout: forceProbeRemoteHosts ? 6.0 : 2.0) { obj in
                if let dict = obj {
                    remoteHosts = self.parseRemoteHostRows(dict)
                }
                group.leave()
            }

            group.notify(queue: .main) { [weak self] in
                guard let self else { return }
                self.isRefreshing = false
                self.refreshBtn.isEnabled = true
                self.isEnglish = uiLang.hasPrefix("en")
                self.applyStaticLanguageLabels()

                let fmt = DateFormatter()
                fmt.dateFormat = "HH:mm:ss"
                let tStr = fmt.string(from: Date())
                self.updatedLabel.stringValue = self.isEnglish ? "Updated \(tStr)" : "\(tStr) 更新"

                self.renderAlerts(
                    schemaNeedsResync: mcpEnabled && schemaNeedsResync,
                    tunnelAlertMsg: mcpEnabled ? tunnelAlertMsg : nil
                )
                self.renderQuotas(rows: quotaRows, error: quotaError)
                self.serverHeaderView?.isHidden = !hostsEnabled
                self.serverCardView?.isHidden = !hostsEnabled
                if hostsEnabled {
                    self.renderServers(remotes: remoteHosts)
                }
                self.updatePreferredSize()
            }
        }
    }

    private func renderAlerts(schemaNeedsResync: Bool, tunnelAlertMsg: String?) {
        clearStack(alertStack)
        var msgs: [String] = []
        if schemaNeedsResync {
            msgs.append(tr("⚠ MCP 工具定义已更新，请在 Gemini.app 重新同步", "⚠ MCP tool schema updated — please re-sync in Gemini.app"))
        }
        if let tMsg = tunnelAlertMsg, !tMsg.isEmpty {
            msgs.append("⚠ \(tMsg)")
        }
        guard !msgs.isEmpty else {
            alertCardView?.isHidden = true
            return
        }
        alertCardView?.isHidden = false
        for text in msgs {
            let lbl = NSTextField(labelWithString: text)
            lbl.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
            lbl.textColor = .systemOrange
            lbl.lineBreakMode = .byTruncatingTail
            lbl.maximumNumberOfLines = 2
            lbl.preferredMaxLayoutWidth = Self.cardInnerWidth
            lbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            lbl.toolTip = text
            alertStack.addArrangedSubview(lbl)
            lbl.widthAnchor.constraint(equalTo: alertStack.widthAnchor).isActive = true
        }
    }

    private func fetchJSON(urlString: String, timeout: TimeInterval, completion: @escaping ([String: Any]?) -> Void) {
        guard let url = URL(string: urlString) else {
            completion(nil)
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { data, response, error in
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                completion(nil)
                return
            }
            completion(json)
        }.resume()
    }

    private func parseQuotaRows(_ dict: [String: Any]) -> [PopoverQuotaRow] {
        var rows: [PopoverQuotaRow] = []

        // 1) Gemini App official dual-cycle quotas
        if let gApp = dict["gemini_app"] as? [String: Any], (gApp["available"] as? Bool) == true {
            if let curRem = (gApp["current_remaining_pct"] as? NSNumber)?.doubleValue {
                let reset = (gApp["current_reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                rows.append(PopoverQuotaRow(
                    label: "Gemini 当前窗口",
                    pct: curRem,
                    detail: reset.isEmpty ? "" : "\(reset) 重置"
                ))
            }
            if let wkRem = (gApp["weekly_remaining_pct"] as? NSNumber)?.doubleValue {
                let reset = (gApp["weekly_reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                rows.append(PopoverQuotaRow(
                    label: "Gemini 周额度",
                    pct: wkRem,
                    detail: reset.isEmpty ? "" : "\(reset) 重置"
                ))
            }
        }

        // 2) Antigravity / multi-model pools
        let poolSources = (dict["pools"] as? [[String: Any]]) ?? (dict["agy_pools"] as? [[String: Any]]) ?? []
        for pool in poolSources {
            if rows.count >= 4 { break }
            let title = (pool["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty else { continue }
            var pctVal: Double?
            var detail = ""
            if let windows = pool["windows"] as? [[String: Any]], !windows.isEmpty {
                let parsed: [(Double, String)] = windows.compactMap { w in
                    guard let p = (w["pct"] as? NSNumber)?.doubleValue else { return nil }
                    let r = (w["reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    return (p, r)
                }
                if let bottleneck = parsed.min(by: { $0.0 < $1.0 }) {
                    pctVal = bottleneck.0
                    detail = bottleneck.1
                }
            }
            if pctVal == nil, let p = (pool["pct"] as? NSNumber)?.doubleValue {
                pctVal = p
                detail = (pool["reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let p = pctVal {
                rows.append(PopoverQuotaRow(label: title, pct: p, detail: detail))
            }
        }

        // 3) Fallback summary pct if no granular rows found
        if rows.isEmpty, let pct = (dict["pct"] as? NSNumber)?.doubleValue {
            rows.append(PopoverQuotaRow(label: "综合剩余额度", pct: pct, detail: ""))
        }

        return rows
    }

    private func parseRemoteHostRows(_ dict: [String: Any]) -> [PopoverRemoteHostRow] {
        guard let hosts = dict["hosts"] as? [[String: Any]] else { return [] }
        let snapshots = (dict["snapshots"] as? [String: [String: Any]]) ?? [:]
        return hosts.map { h in
            let id = h["id"] as? String ?? ""
            let name = (h["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let hostAddr = (h["host"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let displayName = name.isEmpty ? hostAddr : name
            guard let snap = snapshots[id] else {
                return PopoverRemoteHostRow(
                    name: displayName,
                    online: false,
                    pending: true,
                    latencyMs: nil,
                    cpuPct: nil,
                    memPct: nil,
                    diskPct: nil,
                    error: "待检测"
                )
            }
            let ok = (snap["ok"] as? Bool) == true
            let latency = (snap["latencyMs"] as? NSNumber)?.intValue
            let metrics = snap["metrics"] as? [String: Any]
            let cpu = (metrics?["cpuPercent"] as? NSNumber)?.doubleValue
            let mem = (metrics?["memPercent"] as? NSNumber)?.doubleValue
            let disk = (metrics?["diskPercent"] as? NSNumber)?.doubleValue
            let err = (snap["error"] as? String ?? "离线").trimmingCharacters(in: .whitespacesAndNewlines)
            return PopoverRemoteHostRow(
                name: displayName,
                online: ok,
                pending: false,
                latencyMs: latency,
                cpuPct: cpu,
                memPct: mem,
                diskPct: disk,
                error: err
            )
        }
    }

    private func quotaColor(remainingPct: Double, index: Int) -> NSColor {
        if remainingPct < 15 { return .systemRed }
        if remainingPct < 40 { return .systemOrange }
        switch index % 3 {
        case 0: return PopoverPalette.blue
        case 1: return PopoverPalette.purple
        default: return PopoverPalette.green
        }
    }

    private func usageColor(usedPct: Double, metricIndex: Int) -> NSColor {
        if usedPct >= 85 { return .systemRed }
        if usedPct >= 65 { return .systemOrange }
        switch metricIndex {
        case 0: return PopoverPalette.blue
        case 1: return PopoverPalette.purple
        default: return PopoverPalette.indigo
        }
    }

    private func makeBarMetricRow(title: String, rightText: String, subText: String = "", progress: Double, color: NSColor) -> NSView {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 4
        stack.translatesAutoresizingMaskIntoConstraints = false

        let top = NSStackView()
        top.orientation = .horizontal
        top.alignment = .firstBaseline
        top.translatesAutoresizingMaskIntoConstraints = false

        let leftLbl = NSTextField(labelWithString: title)
        leftLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        leftLbl.textColor = PopoverPalette.primaryText
        leftLbl.lineBreakMode = .byTruncatingTail
        leftLbl.maximumNumberOfLines = 1
        leftLbl.cell?.truncatesLastVisibleLine = true
        leftLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let sp = NSView()
        sp.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let rightLbl = NSTextField(labelWithString: rightText)
        rightLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        rightLbl.textColor = color
        rightLbl.setContentCompressionResistancePriority(.required, for: .horizontal)

        top.addArrangedSubview(leftLbl)
        top.addArrangedSubview(sp)
        top.addArrangedSubview(rightLbl)

        let bar = SlimProgressBar()
        bar.progress = progress
        bar.fillColor = color
        bar.translatesAutoresizingMaskIntoConstraints = false

        stack.addArrangedSubview(top)
        stack.addArrangedSubview(bar)
        top.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        bar.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        bar.heightAnchor.constraint(equalToConstant: 5).isActive = true

        if !subText.isEmpty {
            let subLbl = NSTextField(labelWithString: subText)
            subLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
            subLbl.textColor = PopoverPalette.tertiaryText
            subLbl.lineBreakMode = .byTruncatingTail
            subLbl.maximumNumberOfLines = 1
            subLbl.cell?.truncatesLastVisibleLine = true
            subLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            stack.addArrangedSubview(subLbl)
            subLbl.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }

        return stack
    }

    private func renderQuotas(rows: [PopoverQuotaRow], error: String?) {
        clearStack(quotaStack)
        if rows.isEmpty {
            let fallback = tr("暂无已同步的额度数据，点击进入「额度」页同步", "No synced quota data yet — click to open Quota tab")
            let errText = (error == "本地服务暂未响应" && isEnglish) ? "Local server not responding" : error
            let empty = NSTextField(labelWithString: errText ?? fallback)
            empty.font = NSFont.systemFont(ofSize: 11.5)
            empty.textColor = PopoverPalette.tertiaryText
            empty.lineBreakMode = .byWordWrapping
            quotaStack.addArrangedSubview(empty)
            empty.widthAnchor.constraint(equalTo: quotaStack.widthAnchor).isActive = true
            return
        }
        for (idx, row) in rows.enumerated() {
            if idx > 0 {
                let sep = HairlineView()
                sep.translatesAutoresizingMaskIntoConstraints = false
                quotaStack.addArrangedSubview(sep)
                sep.widthAnchor.constraint(equalTo: quotaStack.widthAnchor).isActive = true
            }
            let pctStr = String(format: "%.0f%%", row.pct)
            let displayLabel: String = {
                guard isEnglish else { return row.label }
                switch row.label {
                case "Gemini 当前窗口": return "Gemini Current Window"
                case "Gemini 周额度": return "Gemini Weekly"
                case "综合剩余额度": return "Overall Quota"
                case "Gemini 4 双周期池": return "Gemini 4 Dual Pool"
                case "AGY 内置 Claude 5.5 / OSS 池": return "AGY Built-in Claude 5.5 / OSS"
                default: return row.label
                }
            }()
            let displayDetail: String = {
                guard isEnglish else { return row.detail }
                if row.detail == "5h 滚动周期（满额）" { return "5h rolling window (full)" }
                if row.detail.hasSuffix(" 后重置") {
                    return "Resets in " + row.detail.replacingOccurrences(of: " 后重置", with: "")
                }
                if row.detail.hasSuffix(" 重置") {
                    return "Resets " + row.detail.replacingOccurrences(of: " 重置", with: "")
                }
                return row.detail
            }()
            let v = makeBarMetricRow(
                title: displayLabel,
                rightText: pctStr,
                subText: displayDetail,
                progress: row.pct / 100.0,
                color: quotaColor(remainingPct: row.pct, index: idx)
            )
            quotaStack.addArrangedSubview(v)
            v.widthAnchor.constraint(equalTo: quotaStack.widthAnchor).isActive = true
        }
    }

    private func renderServers(remotes: [PopoverRemoteHostRow]) {
        clearStack(machineStack)
        guard !remotes.isEmpty else {
            let empty = NSTextField(labelWithString: tr("暂未配置远程服务器", "No remote servers configured"))
            empty.font = NSFont.systemFont(ofSize: 12, weight: .medium)
            empty.textColor = PopoverPalette.primaryText
            let hint = NSTextField(labelWithString: tr("点击右上「服务器 ›」添加 SSH 服务器", "Click Servers › above to add an SSH host"))
            hint.font = NSFont.systemFont(ofSize: 11)
            hint.textColor = PopoverPalette.tertiaryText
            machineStack.addArrangedSubview(empty)
            machineStack.addArrangedSubview(hint)
            return
        }

        for (idx, server) in remotes.prefix(4).enumerated() {
            if idx > 0 {
                let sep = HairlineView()
                sep.translatesAutoresizingMaskIntoConstraints = false
                machineStack.addArrangedSubview(sep)
                sep.widthAnchor.constraint(equalTo: machineStack.widthAnchor).isActive = true
            }

            let block = NSStackView()
            block.orientation = .vertical
            block.alignment = .leading
            block.spacing = 5
            block.translatesAutoresizingMaskIntoConstraints = false

            let top = NSStackView()
            top.orientation = .horizontal
            top.alignment = .centerY
            top.spacing = 6
            top.translatesAutoresizingMaskIntoConstraints = false

            let dot = NSView()
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 3.5
            dot.translatesAutoresizingMaskIntoConstraints = false
            dot.widthAnchor.constraint(equalToConstant: 7).isActive = true
            dot.heightAnchor.constraint(equalToConstant: 7).isActive = true
            let dotColor: NSColor = server.pending ? PopoverPalette.tertiaryText : (server.online ? PopoverPalette.blue : .systemRed)
            dot.layer?.backgroundColor = dotColor.cgColor

            let nameLbl = NSTextField(labelWithString: server.name)
            nameLbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
            nameLbl.textColor = PopoverPalette.primaryText
            nameLbl.lineBreakMode = .byTruncatingTail
            nameLbl.maximumNumberOfLines = 1
            nameLbl.cell?.truncatesLastVisibleLine = true
            nameLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let sp = NSView()
            sp.setContentHuggingPriority(.defaultLow, for: .horizontal)

            let badgeText: String
            if server.online, let ms = server.latencyMs {
                badgeText = "\(ms) ms"
            } else if server.online {
                badgeText = tr("在线", "Online")
            } else if server.pending {
                badgeText = tr("待检测", "Pending")
            } else {
                badgeText = tr("离线", "Offline")
            }
            let pill = PillTagView(text: badgeText, isAccent: server.online)

            top.addArrangedSubview(dot)
            top.addArrangedSubview(nameLbl)
            top.addArrangedSubview(sp)
            top.addArrangedSubview(pill)
            block.addArrangedSubview(top)
            top.widthAnchor.constraint(equalTo: block.widthAnchor).isActive = true

            if server.online {
                let metricsRow = NSStackView()
                metricsRow.orientation = .horizontal
                metricsRow.alignment = .leading
                metricsRow.distribution = .fillEqually
                metricsRow.spacing = 8
                metricsRow.translatesAutoresizingMaskIntoConstraints = false

                let specs: [(String, Double, Int)] = [
                    ("CPU", server.cpuPct ?? 0, 0),
                    (tr("内存", "RAM"), server.memPct ?? 0, 1),
                    (tr("磁盘", "Disk"), server.diskPct ?? 0, 2),
                ]
                for (label, pct, mIdx) in specs {
                    let mini = NSStackView()
                    mini.orientation = .vertical
                    mini.alignment = .leading
                    mini.spacing = 3
                    mini.translatesAutoresizingMaskIntoConstraints = false

                    let line = NSStackView()
                    line.orientation = .horizontal
                    line.alignment = .firstBaseline
                    line.translatesAutoresizingMaskIntoConstraints = false

                    let l = NSTextField(labelWithString: label)
                    l.font = NSFont.systemFont(ofSize: 10.5, weight: .regular)
                    l.textColor = PopoverPalette.secondaryText
                    let s = NSView()
                    s.setContentHuggingPriority(.defaultLow, for: .horizontal)
                    let v = NSTextField(labelWithString: String(format: "%.0f%%", pct))
                    v.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
                    let barColor = usageColor(usedPct: pct, metricIndex: mIdx)
                    v.textColor = barColor

                    line.addArrangedSubview(l)
                    line.addArrangedSubview(s)
                    line.addArrangedSubview(v)

                    let bar = SlimProgressBar()
                    bar.progress = pct / 100.0
                    bar.fillColor = barColor
                    bar.translatesAutoresizingMaskIntoConstraints = false

                    mini.addArrangedSubview(line)
                    mini.addArrangedSubview(bar)
                    line.widthAnchor.constraint(equalTo: mini.widthAnchor).isActive = true
                    bar.widthAnchor.constraint(equalTo: mini.widthAnchor).isActive = true
                    bar.heightAnchor.constraint(equalToConstant: 4).isActive = true
                    metricsRow.addArrangedSubview(mini)
                }

                block.addArrangedSubview(metricsRow)
                metricsRow.widthAnchor.constraint(equalTo: block.widthAnchor).isActive = true
            } else if !server.pending && !server.error.isEmpty {
                let errLbl = NSTextField(wrappingLabelWithString: server.error)
                errLbl.font = NSFont.systemFont(ofSize: 10.5)
                errLbl.textColor = .systemRed
                errLbl.lineBreakMode = .byTruncatingTail
                errLbl.maximumNumberOfLines = 2
                errLbl.cell?.truncatesLastVisibleLine = true
                errLbl.preferredMaxLayoutWidth = Self.cardInnerWidth
                errLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
                errLbl.toolTip = server.error
                block.addArrangedSubview(errLbl)
                errLbl.widthAnchor.constraint(equalTo: block.widthAnchor).isActive = true
            }

            machineStack.addArrangedSubview(block)
            block.widthAnchor.constraint(equalTo: machineStack.widthAnchor).isActive = true
        }
    }

    private func updatePreferredSize() {
        view.setFrameSize(NSSize(width: Self.popoverWidth, height: view.frame.height))
        view.layoutSubtreeIfNeeded()
        let fitting = view.fittingSize
        preferredContentSize = NSSize(width: Self.popoverWidth, height: max(220, min(560, fitting.height)))
    }
}
