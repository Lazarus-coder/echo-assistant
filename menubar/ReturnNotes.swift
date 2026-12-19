import AppKit

// Match app changes on the Mac. The server only sees requests for the index and explicitly opened notes.
final class ReturnNotes: NSPanel {
    private struct Reminder: Decodable, Equatable {
        let id: UUID
        let remindIn: NoteTarget
        var path: String { "notes/" + id.uuidString.lowercased() }
    }
    private struct Index: Decodable { let reminders: [Reminder]; let canPrompt: Bool }
    private struct Result: Decodable {
        struct Note: Decodable { let id: UUID; let remindIn: NoteTarget?; let text: String }
        let note: Note
    }
    private struct Receipt: Decodable { let ok: Bool }

    var frontmost: () -> String? = { NSWorkspace.shared.frontmostApplication?.bundleIdentifier }
    private let canShow: () -> Bool
    private let willShow: () -> Void
    private var apps = Set<String>()
    private var current: String?
    private var queue: [Reminder] = []
    private var indexTask: Task<Void, Never>?
    private var visit: Task<Void, Never>?
    private var timer: Timer?
    private var expires = Date.distantPast
    private var needsRefresh = true
    private var failed = false

    private let mark = NSImageView()
    let heading = NSTextField(labelWithString: "")
    let note = NSTextView()
    private let scroll = NSScrollView()
    let primary = NSButton()
    let later = NSButton()

    init(canShow: @escaping () -> Bool, willShow: @escaping () -> Void) {
        self.canShow = canShow
        self.willShow = willShow
        super.init(contentRect: NSRect(x: 0, y: 0, width: 336, height: 96),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isRestorable = false
        hidesOnDeactivate = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        level = .floating
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient]
        animationBehavior = .none
        let card = NSVisualEffectView()
        card.material = .popover
        card.state = .active
        card.wantsLayer = true
        card.layer?.cornerRadius = 16
        card.layer?.masksToBounds = true
        contentView = card
        mark.image = NSImage(systemSymbolName: "note.text", accessibilityDescription: "Echo")
        mark.symbolConfiguration = .init(pointSize: 19, weight: .medium)
        mark.contentTintColor = .systemTeal
        heading.font = .systemFont(ofSize: 15, weight: .semibold)
        heading.lineBreakMode = .byTruncatingTail
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        note.isEditable = false
        note.isRichText = false
        note.drawsBackground = false
        note.font = .systemFont(ofSize: 15)
        note.textContainer?.lineFragmentPadding = 0
        note.textContainer?.widthTracksTextView = true
        note.autoresizingMask = .width
        scroll.documentView = note
        for button in [primary, later] {
            button.bezelStyle = .rounded
            button.target = self
        }
        later.isBordered = false
        later.contentTintColor = .secondaryLabelColor
        later.action = #selector(postpone)
        primary.action = #selector(performAction)
        primary.bezelColor = .controlAccentColor
        for view in [mark, heading, scroll, later, primary] { card.addSubview(view) }
    }

    private func fetch<T: Decodable>(_ path: String, delete: Bool = false) async -> T? {
        let req = localRequest(path, method: delete ? "DELETE" : "GET", body: delete ? [:] : nil, timeout: 5)
        guard req.value(forHTTPHeaderField: "x-echo-local")?.isEmpty == false,
              let (data, response) = try? await URLSession.shared.data(for: req, delegate: NoRedirect()),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    func refresh(force: Bool = false) {
        guard force || needsRefresh || isVisible else { return }
        indexTask?.cancel()
        indexTask = Task {
            let index: Index? = await fetch("notes/reminders")
            guard !Task.isCancelled else { return }
            needsRefresh = index == nil
            guard let index else { stop(); return }
            if index.reminders.isEmpty { stop(); return }
            if apps.isEmpty {
                // Starting Echo or saving a note in the current app isn't a return.
                current = frontmost()?.lowercased()
                NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(activationChanged(_:)),
                    name: NSWorkspace.didActivateApplicationNotification, object: nil)
            }
            apps = Set(index.reminders.map { $0.remindIn.bundleId.lowercased() })
            if let first = queue.first, !index.reminders.contains(first) || !index.canPrompt { dismiss() }
        }
    }

    func stop() {
        indexTask?.cancel()
        dismiss()
        NSWorkspace.shared.notificationCenter.removeObserver(self, name: NSWorkspace.didActivateApplicationNotification, object: nil)
        apps.removeAll()
        current = nil
    }

    @objc func suspend(_ notification: Notification) { dismiss() }

    @objc private func activationChanged(_ notification: Notification) {
        let app = frontmost()?.lowercased()
        guard app != current else { return }
        current = app
        dismiss()
        guard let app, apps.contains(app), canShow() else { return }
        visit = Task {
            // Pass over quick switches and recheck quiet hours and revocation at delivery.
            try? await Task.sleep(for: .milliseconds(1500))
            guard !Task.isCancelled, isHere, let index: Index = await fetch("notes/reminders"),
                  !Task.isCancelled, isHere else { return }
            if index.reminders.isEmpty { stop(); return }
            apps = Set(index.reminders.map { $0.remindIn.bundleId.lowercased() })
            guard index.canPrompt else { return }
            queue = index.reminders.filter { $0.remindIn.isValid && $0.remindIn.bundleId.lowercased() == app }
            guard !queue.isEmpty else { return }
            willShow()
            showBanner()
            orderFrontRegardless()
            timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.checkVisit() }
            RunLoop.main.add(timer!, forMode: .common)
        }
    }

    private var isHere: Bool { current != nil && current == frontmost()?.lowercased() && canShow() }

    func checkVisit(now: Date = Date()) {
        if !isHere || now >= expires { dismiss() }
    }

    @objc func dismiss() {
        visit?.cancel()
        timer?.invalidate()
        timer = nil
        if isVisible { orderOut(nil) }
        queue.removeAll()
        note.string = ""
    }

    override func cancelOperation(_ sender: Any?) { dismiss() }

    private func showBanner() {
        note.string = ""
        failed = false
        expires = Date().addingTimeInterval(18)
        primary.isEnabled = true
        later.isEnabled = true
        updateLanguage()
    }

    @objc private func postpone() {
        if note.string.isEmpty || queue.count <= 1 { dismiss(); return }
        queue.removeFirst()
        showBanner()
    }

    @objc private func performAction() {
        guard let first = queue.first, isHere, primary.isEnabled else { dismiss(); return }
        primary.isEnabled = false
        expires = Date().addingTimeInterval(18)
        if !note.string.isEmpty {
            // A confirmed Done must finish even if the user immediately changes apps.
            later.isEnabled = false
            Task {
                let receipt: Receipt? = await fetch(first.path + "/reminder", delete: true)
                if receipt?.ok == true { refresh(force: true) }
                guard first == queue.first else { return }
                guard isHere else { dismiss(); return }
                if receipt?.ok == true {
                    queue.removeFirst()
                    if queue.isEmpty { dismiss() } else { showBanner() }
                } else {
                    failed = true
                    primary.isEnabled = true
                    later.isEnabled = true
                    updateLanguage()
                }
            }
            return
        }
        visit = Task {
            let result: Result? = await fetch(first.path)
            guard !Task.isCancelled else { return }
            guard isHere else { dismiss(); return }
            primary.isEnabled = true
            if let body = result?.note {
                guard body.id == first.id, body.remindIn == first.remindIn,
                      (1...4000).contains(body.text.utf16.count) else { dismiss(); return }
                note.string = body.text
                expires = Date().addingTimeInterval(120)
                failed = false
            } else { failed = true }
            updateLanguage()
        }
    }

    func updateLanguage() {
        guard let first = queue.first else { return }
        let hidden = note.string.isEmpty
        let name = first.remindIn.name
        heading.stringValue = failed ? menuText(hidden ? "Couldn’t load this note" : "Couldn’t stop this reminder")
            : queue.count == 1 ? menuText("A note for %@", name) : menuText("%@ notes for %@", queue.count, name)
        heading.textColor = failed ? .systemRed : .labelColor
        title = heading.stringValue
        later.title = menuText(!hidden && queue.count > 1 ? "Skip for now" : "Next time")
        primary.title = menuText(hidden ? "Show note" : "Done")
        primary.toolTip = hidden ? nil : menuText("Stop this reminder and keep the note")
        primary.setAccessibilityHelp(primary.toolTip)
        primary.sizeToFit()
        later.sizeToFit()
        primary.setFrameOrigin(NSPoint(x: 324 - primary.frame.width, y: 10))
        later.setFrameOrigin(NSPoint(x: 19, y: round(primary.frame.midY - later.frame.height / 2)))
        scroll.isHidden = hidden
        scroll.frame = NSRect(x: 20, y: 52, width: 296, height: 150)
        note.setFrameSize(scroll.contentSize)
        var height: CGFloat = 94
        if !hidden, let layout = note.layoutManager, let container = note.textContainer {
            layout.ensureLayout(for: container)
            let textHeight = ceil(layout.usedRect(for: container).height)
            let visible = min(150, max(22, textHeight))
            scroll.setFrameSize(NSSize(width: 296, height: visible))
            note.setFrameSize(NSSize(width: scroll.contentSize.width, height: max(visible, textHeight)))
            note.scrollToBeginningOfDocument(nil)
            height += visible + 10
        }
        mark.frame = NSRect(x: 17, y: height - 39, width: 24, height: 24)
        heading.frame = NSRect(x: 49, y: height - 38, width: 268, height: 21)
        let screen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
        guard let frame = screen?.visibleFrame else { return }
        setFrame(NSRect(x: frame.maxX - 354, y: frame.maxY - height - 16, width: 336, height: height), display: true)
    }
}
