import Cocoa

// Native macOS menu bar left-click status popover:
// Flat solid Magpie-inspired layout (no frosted glass), blue/purple palette,
// showing live AI quota summary and remote SSH servers only.

struct PopoverRingItem {
    let label: String
    let fullLabel: String
    let pct: Double
    let resetText: String
    let accentIndex: Int
}

struct PopoverTrendSeries {
    let label: String
    let color: NSColor
    let values: [Double]
    let currentPct: Double
}

struct PopoverQuotaRow {
    let id: String
    let label: String
    let detail: String
    let rings: [PopoverRingItem]
    let balanceText: String?
    let errorText: String?
    let windowHistory: [[Double]]
    let balanceHistory: [Double]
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
        light: NSColor(srgbRed: 37/255, green: 99/255, blue: 235/255, alpha: 1.0),
        dark: NSColor(srgbRed: 96/255, green: 165/255, blue: 250/255, alpha: 1.0)
    )
    static let purple = adaptive(
        light: NSColor(srgbRed: 124/255, green: 58/255, blue: 237/255, alpha: 1.0),
        dark: NSColor(srgbRed: 167/255, green: 139/255, blue: 250/255, alpha: 1.0)
    )
    static let green = adaptive(
        light: NSColor(srgbRed: 22/255, green: 163/255, blue: 74/255, alpha: 1.0),
        dark: NSColor(srgbRed: 74/255, green: 222/255, blue: 128/255, alpha: 1.0)
    )
    static let indigo = adaptive(
        light: NSColor(srgbRed: 79/255, green: 70/255, blue: 229/255, alpha: 1.0),
        dark: NSColor(srgbRed: 129/255, green: 140/255, blue: 248/255, alpha: 1.0)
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

private final class PopoverFlippedView: NSView {
    override var isFlipped: Bool { true }
}

final class MenubarStatusPopoverViewController: NSViewController {
    private static let popoverWidth: CGFloat = 368
    private static let topPadding: CGFloat = 13
    private static let bottomPadding: CGFloat = 11
    private static let horizontalPadding: CGFloat = 14
    private static let minPopoverHeight: CGFloat = 120
    private static let maxPopoverHeight: CGFloat = 680
    private static let contentInnerWidth: CGFloat = popoverWidth - horizontalPadding * 2
    private static let cardInnerWidth: CGFloat = popoverWidth - horizontalPadding * 2 - 24

    private let basePortProvider: () -> Int
    private let onOpenApp: (_ tab: String?) -> Void
    private let onOpenSettings: () -> Void
    private let onCheckUpdates: () -> Void

    private let scrollView = NSScrollView()
    private let documentView = PopoverFlippedView()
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
    private var updateIconBtn: NSButton?
    private var updateBadgeDot: NSView?
    private var openMainIconBtn: NSButton?
    private var settingsIconBtn: NSButton?
    private var isEnglish = false
    private var hasPendingUpdate = false
    private var pendingUpdateTooltip: String?
    private let updatedLabel = NSTextField(labelWithString: "")
    private let refreshBtn = NSButton()
    private var isRefreshing = false
    private var expandedRowIds: Set<String> = []
    private var cachedQuotaRows: [PopoverQuotaRow] = []
    private var cachedQuotaError: String?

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
        applyUpdateButtonIndicator()
    }

    private func applyUpdateButtonIndicator() {
        updateBadgeDot?.isHidden = !hasPendingUpdate
        if isViewLoaded {
            view.effectiveAppearance.performAsCurrentDrawingAppearance {
                updateBadgeDot?.layer?.backgroundColor = PopoverPalette.blue.cgColor
            }
        }
        updateIconBtn?.contentTintColor = hasPendingUpdate ? PopoverPalette.blue : PopoverPalette.secondaryText
        if let tip = pendingUpdateTooltip, !tip.isEmpty, hasPendingUpdate {
            updateIconBtn?.toolTip = tip
        } else {
            updateIconBtn?.toolTip = tr("检查应用更新", "Check for Updates")
        }
    }

    init(
        basePortProvider: @escaping () -> Int,
        onOpenApp: @escaping (_ tab: String?) -> Void,
        onOpenSettings: @escaping () -> Void,
        onCheckUpdates: @escaping () -> Void = {}
    ) {
        self.basePortProvider = basePortProvider
        self.onOpenApp = onOpenApp
        self.onOpenSettings = onOpenSettings
        self.onCheckUpdates = onCheckUpdates
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func loadView() {
        let container = SolidPopoverView(frame: NSRect(x: 0, y: 0, width: Self.popoverWidth, height: 220))
        container.translatesAutoresizingMaskIntoConstraints = false

        scrollView.frame = container.bounds
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.drawsBackground = false
        scrollView.contentView.drawsBackground = false
        scrollView.borderType = .noBorder
        scrollView.hasVerticalScroller = false
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.scrollerStyle = .overlay
        scrollView.verticalScrollElasticity = .none
        container.addSubview(scrollView)

        documentView.frame = NSRect(x: 0, y: 0, width: Self.popoverWidth, height: 220)
        documentView.translatesAutoresizingMaskIntoConstraints = true
        documentView.autoresizingMask = [.width]
        scrollView.documentView = documentView

        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 10
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        documentView.addSubview(rootStack)

        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: container.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            container.widthAnchor.constraint(equalToConstant: Self.popoverWidth),

            rootStack.topAnchor.constraint(equalTo: documentView.topAnchor, constant: Self.topPadding),
            rootStack.leadingAnchor.constraint(equalTo: documentView.leadingAnchor, constant: Self.horizontalPadding),
            rootStack.trailingAnchor.constraint(equalTo: documentView.trailingAnchor, constant: -Self.horizontalPadding),
            rootStack.widthAnchor.constraint(equalToConstant: Self.contentInnerWidth),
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

        let updateBtn = NSButton()
        configureIconButton(updateBtn, symbol: "arrow.down.circle", fallback: "↓", toolTip: "检查应用更新", action: #selector(handleCheckUpdates))
        let updDot = NSView()
        updDot.wantsLayer = true
        updDot.layer?.cornerRadius = 3
        updDot.layer?.backgroundColor = PopoverPalette.blue.cgColor
        updDot.translatesAutoresizingMaskIntoConstraints = false
        updDot.isHidden = true
        updateBtn.addSubview(updDot)
        NSLayoutConstraint.activate([
            updDot.widthAnchor.constraint(equalToConstant: 6),
            updDot.heightAnchor.constraint(equalToConstant: 6),
            updDot.topAnchor.constraint(equalTo: updateBtn.topAnchor, constant: 1),
            updDot.trailingAnchor.constraint(equalTo: updateBtn.trailingAnchor, constant: -1),
        ])
        updateIconBtn = updateBtn
        updateBadgeDot = updDot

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
        headerRow.addArrangedSubview(updateBtn)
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

        let quotaCard = makeCardWrapper(stack: quotaStack, onClick: nil)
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
        renderLoadingPlaceholders()
        updatePreferredSize()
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

    private func makeCardWrapper(stack: NSStackView, onClick: (() -> Void)?) -> SolidCardView {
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

    @objc private func handleCheckUpdates() {
        onCheckUpdates()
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
            var hasAppUpdate = false
            var updateKind = "none"
            var updateLatestVer = ""

            // 1. Check whether MCP / Hosts features are enabled + lightweight schema & tunnel health probes
            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/updates/status", timeout: 1.2) { obj in
                if let dict = obj {
                    hasAppUpdate = (dict["has_update"] as? Bool) == true
                    updateKind = (dict["kind"] as? String) ?? "none"
                    updateLatestVer = (dict["latest_version"] as? String) ?? ""
                }
                group.leave()
            }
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

            // 2. Fetch Quota from local server (Gemini App + Antigravity)
            var builtinRows: [PopoverQuotaRow] = []
            var externalRows: [PopoverQuotaRow] = []

            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/quota", timeout: 2.5) { obj in
                if let dict = obj {
                    builtinRows = self.parseQuotaRows(dict)
                } else {
                    quotaError = "本地服务暂未响应"
                }
                group.leave()
            }

            // 2b. Fetch all enabled external providers (DeepSeek, Muse, OpenCode Go, Claude, Codex, etc.)
            group.enter()
            self.fetchJSON(urlString: "http://127.0.0.1:\(port)/api/cooperation/providers", timeout: 2.5) { obj in
                guard let cfg = obj?["config"] as? [String: Any],
                      let providers = cfg["providers"] as? [[String: Any]] else {
                    group.leave()
                    return
                }
                let enabled = providers.filter {
                    let id = ($0["id"] as? String ?? "")
                    let on = ($0["enabled"] as? Bool) == true
                    return on && id != "gemini"
                }
                guard !enabled.isEmpty else {
                    group.leave()
                    return
                }
                let extGroup = DispatchGroup()
                let lock = NSLock()
                var collected: [(Int, PopoverQuotaRow)] = []
                for (idx, p) in enabled.enumerated() {
                    let pid = p["id"] as? String ?? ""
                    let name = (p["name"] as? String ?? pid).trimmingCharacters(in: .whitespacesAndNewlines)
                    let activeAcctId = p["activeAccountId"] as? String ?? ""
                    extGroup.enter()
                    self.postJSON(
                        urlString: "http://127.0.0.1:\(port)/api/cooperation/providers/quota",
                        body: ["providerId": pid, "accountId": activeAcctId],
                        timeout: 3.0
                    ) { qObj in
                        let row = self.parseExternalProviderRow(
                            id: "ext:\(pid)",
                            name: name,
                            snapshot: qObj?["snapshot"] as? [String: Any],
                            history: qObj?["history"] as? [[String: Any]] ?? []
                        )
                        lock.lock()
                        collected.append((idx, row))
                        lock.unlock()
                        extGroup.leave()
                    }
                }
                extGroup.notify(queue: .global(qos: .userInitiated)) {
                    externalRows = collected.sorted(by: { $0.0 < $1.0 }).map(\.1)
                    group.leave()
                }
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
                self.hasPendingUpdate = hasAppUpdate
                if hasAppUpdate {
                    if updateKind == "shell" && !updateLatestVer.isEmpty {
                        self.pendingUpdateTooltip = self.tr("发现新版本 v\(updateLatestVer)，点击更新", "Update v\(updateLatestVer) available — click to update")
                    } else if updateKind == "hot" {
                        self.pendingUpdateTooltip = self.tr("发现可用热更新，点击立即更新", "Hot update available — click to update")
                    } else {
                        self.pendingUpdateTooltip = self.tr("发现可用更新，点击查看", "Update available — click to check")
                    }
                } else {
                    self.pendingUpdateTooltip = nil
                }
                self.applyStaticLanguageLabels()

                let fmt = DateFormatter()
                fmt.dateFormat = "HH:mm:ss"
                let tStr = fmt.string(from: Date())
                self.updatedLabel.stringValue = self.isEnglish ? "Updated \(tStr)" : "\(tStr) 更新"

                self.renderAlerts(
                    schemaNeedsResync: mcpEnabled && schemaNeedsResync,
                    tunnelAlertMsg: mcpEnabled ? tunnelAlertMsg : nil
                )
                quotaRows = builtinRows + externalRows
                self.cachedQuotaRows = quotaRows
                self.cachedQuotaError = quotaError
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

    private func postJSON(urlString: String, body: [String: Any], timeout: TimeInterval, completion: @escaping ([String: Any]?) -> Void) {
        guard let url = URL(string: urlString),
              let bodyData = try? JSONSerialization.data(withJSONObject: body) else {
            completion(nil)
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = bodyData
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

    private func shortWindowLabel(_ raw: String) -> String {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = s.lowercased()
        if lower.contains("5h") || s.contains("5 小时") || s.contains("5小时") || s.contains("当前") { return "5h" }
        if lower.contains("7d") || s.contains("7 天") || s.contains("7天") || s.contains("周") || lower.contains("week") { return "7d" }
        if s.contains("月") || lower.contains("month") { return "本月" }
        return String(s.prefix(4))
    }

    private func parseExternalProviderRow(id: String, name: String, snapshot: [String: Any]?, history: [[String: Any]]) -> PopoverQuotaRow {
        guard let snap = snapshot else {
            return PopoverQuotaRow(id: id, label: name, detail: "等待同步", rings: [], balanceText: nil, errorText: nil, windowHistory: [], balanceHistory: [])
        }
        if let err = snap["error"] as? String, !err.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return PopoverQuotaRow(id: id, label: name, detail: err, rings: [], balanceText: nil, errorText: "异常", windowHistory: [], balanceHistory: [])
        }
        // Extract balance history if present
        let balHist: [Double] = history.compactMap { pt in
            (pt["balance"] as? NSNumber)?.doubleValue
        }
        if let bal = snap["balance"] as? [String: Any], let amt = bal["amount"], !(amt is NSNull) {
            let cur = (bal["currency"] as? String ?? "").uppercased()
            let sym = cur == "USD" ? "$" : (cur == "CNY" ? "¥" : (cur.isEmpty ? "" : "\(cur) "))
            return PopoverQuotaRow(id: id, label: name, detail: "账户余额", rings: [], balanceText: "\(sym)\(amt)", errorText: nil, windowHistory: [], balanceHistory: balHist)
        }
        if let wins = snap["windows"] as? [[String: Any]], !wins.isEmpty {
            var rings: [PopoverRingItem] = []
            var resets: [String] = []
            for (idx, w) in wins.prefix(4).enumerated() {
                guard let used = (w["usedPercent"] as? NSNumber)?.doubleValue else { continue }
                let rem = max(0, min(100, 100.0 - used))
                let fullLbl = (w["label"] as? String ?? "周期").trimmingCharacters(in: .whitespacesAndNewlines)
                let lbl = shortWindowLabel(fullLbl)
                let rl = (w["resetLabel"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                rings.append(PopoverRingItem(label: lbl, fullLabel: fullLbl, pct: rem, resetText: rl, accentIndex: idx))
                if !rl.isEmpty {
                    resets.append(rl)
                }
            }
            // Extract per-window remaining % history
            var winHist: [[Double]] = Array(repeating: [], count: rings.count)
            for pt in history {
                if let hw = pt["windows"] as? [[String: Any]] {
                    for i in 0..<min(rings.count, hw.count) {
                        if let u = (hw[i]["usedPercent"] as? NSNumber)?.doubleValue {
                            winHist[i].append(max(0, min(100, 100.0 - u)))
                        }
                    }
                }
            }
            let plan = (snap["plan"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let detail = !resets.isEmpty ? resets.prefix(2).joined(separator: " · ") : (plan.isEmpty ? "已同步" : plan)
            return PopoverQuotaRow(id: id, label: name, detail: detail, rings: rings, balanceText: nil, errorText: nil, windowHistory: winHist, balanceHistory: [])
        }
        return PopoverQuotaRow(id: id, label: name, detail: "未配置", rings: [], balanceText: nil, errorText: nil, windowHistory: [], balanceHistory: [])
    }

    private func parseQuotaRows(_ dict: [String: Any]) -> [PopoverQuotaRow] {
        var rows: [PopoverQuotaRow] = []

        // 1) Gemini App official dual-cycle quotas (clearly labeled "Gemini App")
        if let gApp = dict["gemini_app"] as? [String: Any], (gApp["available"] as? Bool) == true {
            var rings: [PopoverRingItem] = []
            var resets: [String] = []
            if let curRem = (gApp["current_remaining_pct"] as? NSNumber)?.doubleValue {
                let r = (gApp["current_reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                rings.append(PopoverRingItem(label: "5h", fullLabel: "5 小时窗口", pct: curRem, resetText: r.isEmpty ? "" : "\(r) 重置", accentIndex: 0))
                if !r.isEmpty { resets.append("5h \(r)") }
            }
            if let wkRem = (gApp["weekly_remaining_pct"] as? NSNumber)?.doubleValue {
                let r = (gApp["weekly_reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                rings.append(PopoverRingItem(label: "7d", fullLabel: "周限额", pct: wkRem, resetText: r.isEmpty ? "" : "\(r) 重置", accentIndex: 1))
                if !r.isEmpty { resets.append("周 \(r)") }
            }
            if !rings.isEmpty {
                rows.append(PopoverQuotaRow(
                    id: "builtin:gemini_app",
                    label: "Gemini App",
                    detail: resets.joined(separator: " · "),
                    rings: rings,
                    balanceText: nil,
                    errorText: nil,
                    windowHistory: [],
                    balanceHistory: []
                ))
            }
        }

        // 2) Antigravity pools merged into ONE "Antigravity 额度" row (Gemini 5h/7d + built-in Claude 5h/7d)
        let poolSources = (dict["agy_pools"] as? [[String: Any]]) ?? (dict["pools"] as? [[String: Any]]) ?? []
        if !poolSources.isEmpty {
            var agyRings: [PopoverRingItem] = []
            var agyResets: [String] = []
            for pool in poolSources {
                let poolId = (pool["pool"] as? String ?? "").lowercased()
                let rawTitle = (pool["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let isClaude = poolId.contains("claude") || rawTitle.lowercased().contains("claude")
                if let windows = pool["windows"] as? [[String: Any]], !windows.isEmpty {
                    for (idx, w) in windows.enumerated() {
                        guard let p = (w["pct"] as? NSNumber)?.doubleValue else { continue }
                        let wl = shortWindowLabel(w["label"] as? String ?? w["kind"] as? String ?? "周期")
                        let ringLbl = isClaude ? "C \(wl)" : "G \(wl)"
                        let fullLbl = isClaude ? "Claude \(wl)" : "Gemini \(wl)"
                        let accentIdx = isClaude ? (idx == 0 ? 1 : 3) : (idx == 0 ? 0 : 2)
                        let r = (w["reset"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        agyRings.append(PopoverRingItem(label: ringLbl, fullLabel: fullLbl, pct: p, resetText: r, accentIndex: accentIdx))
                        if !r.isEmpty && agyResets.count < 2 { agyResets.append(r) }
                    }
                }
            }
            if !agyRings.isEmpty {
                rows.append(PopoverQuotaRow(
                    id: "builtin:antigravity",
                    label: "Antigravity 额度",
                    detail: agyResets.joined(separator: " · "),
                    rings: agyRings,
                    balanceText: nil,
                    errorText: nil,
                    windowHistory: [],
                    balanceHistory: []
                ))
            }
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
        switch index % 4 {
        case 0: return PopoverPalette.blue
        case 1: return PopoverPalette.purple
        case 2: return PopoverPalette.green
        default: return PopoverPalette.indigo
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

    private final class PopoverRingView: NSView {
        var progress: Double = 0 { didSet { needsDisplay = true } }
        var ringColor: NSColor = PopoverPalette.blue { didSet { needsDisplay = true } }
        var pctText: String = "0%" { didSet { needsDisplay = true } }

        override var intrinsicContentSize: NSSize { NSSize(width: 38, height: 38) }

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            let center = NSPoint(x: bounds.midX, y: bounds.midY)
            let radius = min(bounds.width, bounds.height) / 2.0 - 3.0
            let lineWidth: CGFloat = 3.2

            let trackPath = NSBezierPath()
            trackPath.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360)
            trackPath.lineWidth = lineWidth
            PopoverPalette.track.setStroke()
            trackPath.stroke()

            let clamped = max(0, min(1, progress))
            if clamped > 0.001 {
                let startAngle: CGFloat = 90
                let endAngle: CGFloat = 90 - CGFloat(clamped * 360.0)
                let arcPath = NSBezierPath()
                arcPath.appendArc(withCenter: center, radius: radius, startAngle: startAngle, endAngle: endAngle, clockwise: true)
                arcPath.lineWidth = lineWidth
                arcPath.lineCapStyle = .round
                ringColor.setStroke()
                arcPath.stroke()
            }

            let fontSize: CGFloat = bounds.width < 36 ? 8.5 : 9.5
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: .semibold),
                .foregroundColor: PopoverPalette.primaryText,
            ]
            let attrStr = NSAttributedString(string: pctText, attributes: attrs)
            let sz = attrStr.size()
            attrStr.draw(at: NSPoint(x: center.x - sz.width / 2.0, y: center.y - sz.height / 2.0))
        }
    }

    private final class PopoverRowClickableView: NSView {
        var onClick: (() -> Void)?
        private var trackingArea: NSTrackingArea?
        private var isHovered = false {
            didSet {
                applyAppearance()
            }
        }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.cornerRadius = 8
            applyAppearance()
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
            applyAppearance()
        }

        private func applyAppearance() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                layer?.backgroundColor = isHovered ? PopoverPalette.cardHover.cgColor : NSColor.clear.cgColor
            }
        }
    }

    private final class PopoverTrendChartView: NSView {
        var series: [PopoverTrendSeries] = [] { didSet { needsDisplay = true } }
        override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 68) }

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            guard !series.isEmpty else { return }

            let leftPad: CGFloat = 30
            let rightPad: CGFloat = 6
            let topPad: CGFloat = 8
            let bottomPad: CGFloat = 8
            let plotW = max(20, bounds.width - leftPad - rightPad)
            let plotH = max(20, bounds.height - topPad - bottomPad)
            let nowX = leftPad + plotW * 0.76

            func yForPct(_ pct: Double) -> CGFloat {
                let c = max(0, min(100, pct))
                return bottomPad + plotH * CGFloat(c / 100.0)
            }

            // Gridlines + Y labels (100%, 50%, 0%)
            let labelAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 8.5, weight: .regular),
                .foregroundColor: PopoverPalette.tertiaryText,
            ]
            for pct in [100.0, 50.0, 0.0] {
                let y = yForPct(pct)
                let grid = NSBezierPath()
                grid.move(to: NSPoint(x: leftPad, y: y))
                grid.line(to: NSPoint(x: leftPad + plotW, y: y))
                grid.lineWidth = 0.75
                PopoverPalette.divider.setStroke()
                grid.stroke()

                let txt = NSAttributedString(string: "\(Int(pct))%", attributes: labelAttrs)
                let sz = txt.size()
                txt.draw(at: NSPoint(x: leftPad - sz.width - 4, y: y - sz.height / 2.0))
            }

            // Vertical "Now" line
            let nowLine = NSBezierPath()
            nowLine.move(to: NSPoint(x: nowX, y: bottomPad))
            nowLine.line(to: NSPoint(x: nowX, y: bottomPad + plotH))
            nowLine.lineWidth = 1.0
            PopoverPalette.borderHover.setStroke()
            nowLine.stroke()

            // Series curves + now dot + dashed projection
            for s in series {
                let pts: [Double] = s.values.count >= 2 ? s.values : [100.0, s.currentPct]
                let path = NSBezierPath()
                let histW = nowX - leftPad
                for (i, val) in pts.enumerated() {
                    let frac = pts.count > 1 ? CGFloat(i) / CGFloat(pts.count - 1) : 1.0
                    let x = leftPad + histW * frac
                    let y = yForPct(val)
                    if i == 0 { path.move(to: NSPoint(x: x, y: y)) }
                    else { path.line(to: NSPoint(x: x, y: y)) }
                }
                path.lineWidth = 1.75
                path.lineCapStyle = .round
                path.lineJoinStyle = .round
                s.color.setStroke()
                path.stroke()

                // Dashed forecast from nowX to right edge
                let endPct = max(0, s.currentPct - max(2.0, (100.0 - s.currentPct) * 0.25))
                let proj = NSBezierPath()
                proj.move(to: NSPoint(x: nowX, y: yForPct(s.currentPct)))
                proj.line(to: NSPoint(x: leftPad + plotW, y: yForPct(endPct)))
                proj.lineWidth = 1.25
                let dash: [CGFloat] = [3.5, 3.0]
                proj.setLineDash(dash, count: 2, phase: 0)
                s.color.withAlphaComponent(0.55).setStroke()
                proj.stroke()

                // Dot at Now
                let dotRect = NSRect(x: nowX - 3, y: yForPct(s.currentPct) - 3, width: 6, height: 6)
                let dotPath = NSBezierPath(ovalIn: dotRect)
                s.color.setFill()
                dotPath.fill()
            }
        }
    }

    private func makeRingModelRow(_ row: PopoverQuotaRow) -> NSView {
        let isExpanded = expandedRowIds.contains(row.id)
        let container = PopoverRowClickableView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.toolTip = isExpanded ? tr("点击收起详情", "Click to collapse") : tr("点击展开额度条与趋势", "Click to expand bars & trend")
        container.onClick = { [weak self] in
            guard let self else { return }
            if self.expandedRowIds.contains(row.id) {
                self.expandedRowIds.remove(row.id)
            } else {
                self.expandedRowIds.insert(row.id)
            }
            self.renderQuotas(rows: self.cachedQuotaRows, error: self.cachedQuotaError)
            self.updatePreferredSize()
        }

        let outerStack = NSStackView()
        outerStack.orientation = .vertical
        outerStack.alignment = .leading
        outerStack.spacing = 8
        outerStack.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(outerStack)
        NSLayoutConstraint.activate([
            outerStack.topAnchor.constraint(equalTo: container.topAnchor, constant: 4),
            outerStack.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -4),
            outerStack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 4),
            outerStack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -4),
        ])

        let hStack = NSStackView()
        hStack.orientation = .horizontal
        hStack.alignment = .centerY
        hStack.spacing = 6
        hStack.translatesAutoresizingMaskIntoConstraints = false

        let leftStack = NSStackView()
        leftStack.orientation = .vertical
        leftStack.alignment = .leading
        leftStack.spacing = 2
        leftStack.translatesAutoresizingMaskIntoConstraints = false

        let titleRow = NSStackView()
        titleRow.orientation = .horizontal
        titleRow.alignment = .centerY
        titleRow.spacing = 4
        titleRow.translatesAutoresizingMaskIntoConstraints = false

        let titleLbl = NSTextField(labelWithString: row.label)
        titleLbl.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        titleLbl.textColor = PopoverPalette.primaryText
        titleLbl.lineBreakMode = .byTruncatingTail
        titleLbl.maximumNumberOfLines = 1
        titleLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let chevLbl = NSTextField(labelWithString: isExpanded ? "⌃" : "⌄")
        chevLbl.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
        chevLbl.textColor = PopoverPalette.tertiaryText
        chevLbl.setContentCompressionResistancePriority(.required, for: .horizontal)

        titleRow.addArrangedSubview(titleLbl)
        titleRow.addArrangedSubview(chevLbl)
        leftStack.addArrangedSubview(titleRow)

        if !isExpanded && !row.detail.isEmpty {
            let subLbl = NSTextField(labelWithString: row.detail)
            subLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular)
            subLbl.textColor = PopoverPalette.tertiaryText
            subLbl.lineBreakMode = .byTruncatingTail
            subLbl.maximumNumberOfLines = 1
            subLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            leftStack.addArrangedSubview(subLbl)
        }

        let sp = NSView()
        sp.setContentHuggingPriority(.defaultLow, for: .horizontal)

        hStack.addArrangedSubview(leftStack)
        hStack.addArrangedSubview(sp)

        if let bal = row.balanceText {
            let balLbl = NSTextField(labelWithString: bal)
            balLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 13.5, weight: .bold)
            balLbl.textColor = PopoverPalette.primaryText
            balLbl.setContentCompressionResistancePriority(.required, for: .horizontal)
            hStack.addArrangedSubview(balLbl)
        } else if let err = row.errorText {
            let errLbl = NSTextField(labelWithString: err)
            errLbl.font = NSFont.systemFont(ofSize: 11, weight: .medium)
            errLbl.textColor = .systemRed
            errLbl.setContentCompressionResistancePriority(.required, for: .horizontal)
            hStack.addArrangedSubview(errLbl)
        } else if !isExpanded && !row.rings.isEmpty {
            let displayRings = Array(row.rings.prefix(4))
            let compact = displayRings.count >= 4
            let ringSize: CGFloat = compact ? 33 : 38
            let ringsStack = NSStackView()
            ringsStack.orientation = .horizontal
            ringsStack.alignment = .centerY
            ringsStack.spacing = compact ? 5 : 7
            ringsStack.setContentCompressionResistancePriority(.required, for: .horizontal)
            for item in displayRings {
                let col = quotaColor(remainingPct: item.pct, index: item.accentIndex)
                let v = NSStackView()
                v.orientation = .vertical
                v.alignment = .centerX
                v.spacing = 1

                let ring = PopoverRingView()
                ring.progress = item.pct / 100.0
                ring.ringColor = col
                ring.pctText = String(format: "%.0f%%", item.pct)
                ring.translatesAutoresizingMaskIntoConstraints = false
                ring.widthAnchor.constraint(equalToConstant: ringSize).isActive = true
                ring.heightAnchor.constraint(equalToConstant: ringSize).isActive = true

                let lbl = NSTextField(labelWithString: item.label)
                lbl.font = NSFont.systemFont(ofSize: compact ? 8.5 : 9.5, weight: .regular)
                lbl.textColor = PopoverPalette.tertiaryText

                v.addArrangedSubview(ring)
                v.addArrangedSubview(lbl)
                ringsStack.addArrangedSubview(v)
            }
            hStack.addArrangedSubview(ringsStack)
        } else if !isExpanded {
            let naLbl = NSTextField(labelWithString: "—")
            naLbl.font = NSFont.systemFont(ofSize: 11)
            naLbl.textColor = PopoverPalette.tertiaryText
            hStack.addArrangedSubview(naLbl)
        }

        outerStack.addArrangedSubview(hStack)
        hStack.widthAnchor.constraint(equalTo: outerStack.widthAnchor).isActive = true

        // Expanded details: progress bars + trend chart
        if isExpanded {
            if !row.rings.isEmpty {
                let barsStack = NSStackView()
                barsStack.orientation = .vertical
                barsStack.alignment = .leading
                barsStack.spacing = 7
                barsStack.translatesAutoresizingMaskIntoConstraints = false

                var trendSeries: [PopoverTrendSeries] = []
                for (wIdx, item) in row.rings.prefix(4).enumerated() {
                    let col = quotaColor(remainingPct: item.pct, index: item.accentIndex)
                    let pctStr = String(format: "%.0f%%", item.pct)
                    let rightText = tr("剩余 \(pctStr)", "\(pctStr) left")
                    let barRow = makeBarMetricRow(
                        title: item.fullLabel,
                        rightText: rightText,
                        subText: item.resetText,
                        progress: item.pct / 100.0,
                        color: col
                    )
                    barsStack.addArrangedSubview(barRow)
                    barRow.widthAnchor.constraint(equalTo: barsStack.widthAnchor).isActive = true

                    let histPts = wIdx < row.windowHistory.count ? row.windowHistory[wIdx] : []
                    trendSeries.append(PopoverTrendSeries(
                        label: item.label,
                        color: col,
                        values: histPts,
                        currentPct: item.pct
                    ))
                }
                outerStack.addArrangedSubview(barsStack)
                barsStack.widthAnchor.constraint(equalTo: outerStack.widthAnchor).isActive = true

                // Trend chart header + chart + axis labels
                let trendHeader = NSStackView()
                trendHeader.orientation = .horizontal
                trendHeader.alignment = .centerY
                trendHeader.translatesAutoresizingMaskIntoConstraints = false
                let tTitle = NSTextField(labelWithString: tr("剩余额度走势", "Remaining Trend"))
                tTitle.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
                tTitle.textColor = PopoverPalette.secondaryText
                let tSp = NSView()
                tSp.setContentHuggingPriority(.defaultLow, for: .horizontal)
                let tSub = NSTextField(labelWithString: tr("虚线为趋势预测", "Dashed = forecast"))
                tSub.font = NSFont.systemFont(ofSize: 9.5)
                tSub.textColor = PopoverPalette.tertiaryText
                trendHeader.addArrangedSubview(tTitle)
                trendHeader.addArrangedSubview(tSp)
                trendHeader.addArrangedSubview(tSub)
                outerStack.addArrangedSubview(trendHeader)
                trendHeader.widthAnchor.constraint(equalTo: outerStack.widthAnchor).isActive = true

                let chart = PopoverTrendChartView()
                chart.series = trendSeries
                chart.translatesAutoresizingMaskIntoConstraints = false
                outerStack.addArrangedSubview(chart)
                chart.widthAnchor.constraint(equalTo: outerStack.widthAnchor).isActive = true
                chart.heightAnchor.constraint(equalToConstant: 68).isActive = true

                // Axis footer
                let axisRow = NSStackView()
                axisRow.orientation = .horizontal
                axisRow.alignment = .centerY
                axisRow.translatesAutoresizingMaskIntoConstraints = false
                let aStart = NSTextField(labelWithString: tr("周期开始", "Start"))
                let aNow = NSTextField(labelWithString: tr("现在", "Now"))
                let aEnd = NSTextField(labelWithString: tr("下次重置", "Reset"))
                for l in [aStart, aNow, aEnd] {
                    l.font = NSFont.systemFont(ofSize: 9)
                    l.textColor = PopoverPalette.tertiaryText
                }
                let sp1 = NSView(); sp1.setContentHuggingPriority(.defaultLow, for: .horizontal)
                let sp2 = NSView(); sp2.setContentHuggingPriority(.defaultLow, for: .horizontal)
                axisRow.addArrangedSubview(aStart)
                axisRow.addArrangedSubview(sp1)
                axisRow.addArrangedSubview(aNow)
                axisRow.addArrangedSubview(sp2)
                axisRow.addArrangedSubview(aEnd)
                outerStack.addArrangedSubview(axisRow)
                axisRow.widthAnchor.constraint(equalTo: outerStack.widthAnchor).isActive = true
            } else if row.balanceText != nil {
                let noteText = row.balanceHistory.count >= 2
                    ? tr("按量计费 · 已采样 \(row.balanceHistory.count) 次", "Pay-as-you-go · \(row.balanceHistory.count) samples")
                    : tr("按量计费账户 · 点击「查看详情 ›」查看完整余额走势", "Pay-as-you-go · click Details › for full history")
                let note = NSTextField(labelWithString: noteText)
                note.font = NSFont.systemFont(ofSize: 10.5)
                note.textColor = PopoverPalette.tertiaryText
                outerStack.addArrangedSubview(note)
                note.widthAnchor.constraint(equalTo: outerStack.widthAnchor).isActive = true
            }
        }

        return container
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
            let v = makeRingModelRow(row)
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

    private func maxPopoverHeightForCurrentScreen() -> CGFloat {
        let visibleH = view.window?.screen?.visibleFrame.height ?? NSScreen.main?.visibleFrame.height
        guard let visibleH, visibleH > 0 else { return Self.maxPopoverHeight }
        return min(Self.maxPopoverHeight, max(240, floor(visibleH - 80)))
    }

    private func updatePreferredSize() {
        // Measure rootStack directly (inside the unpinned flipped documentView) rather than
        // self.view.fittingSize, because NSPopover attaches a priority-501
        // NSViewController.preferredContentSize.height constraint to self.view that would
        // otherwise prevent fittingSize from ever shrinking below its previous height.
        rootStack.layoutSubtreeIfNeeded()
        let contentHeight = ceil(Self.topPadding + rootStack.fittingSize.height + Self.bottomPadding)
        let maxHeight = maxPopoverHeightForCurrentScreen()
        let targetHeight = max(Self.minPopoverHeight, min(maxHeight, contentHeight))
        let docHeight = max(targetHeight, contentHeight)
        let needsScroll = contentHeight > targetHeight + 0.5

        documentView.setFrameSize(NSSize(width: Self.popoverWidth, height: docHeight))
        scrollView.hasVerticalScroller = needsScroll
        scrollView.verticalScrollElasticity = needsScroll ? .automatic : .none
        if !needsScroll {
            scrollView.contentView.scroll(to: .zero)
            scrollView.reflectScrolledClipView(scrollView.contentView)
        }

        let targetSize = NSSize(width: Self.popoverWidth, height: targetHeight)
        if abs(preferredContentSize.width - targetSize.width) > 0.5 || abs(preferredContentSize.height - targetSize.height) > 0.5 {
            preferredContentSize = targetSize
        }
    }
}
