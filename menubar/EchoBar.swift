import AppKit
import Carbon.HIToolbox
import Foundation
import Vision

// Native status menu and quick actions.
// Authenticate local API requests using the profile’s data/local.token.

let env = ProcessInfo.processInfo.environment
let rootPath = env["ECHO_ROOT"] ?? FileManager.default.currentDirectoryPath
let profileData = URL(fileURLWithPath: env["ECHO_DATA_DIR"].flatMap { $0.isEmpty ? nil : $0 } ?? rootPath + "/data",
                      isDirectory: true).standardizedFileURL
let port = env["ECHO_PORT"] ?? "8787"
let base = URL(string: "http://127.0.0.1:\(port)")!
let notesURL = base.appending(queryItems: [URLQueryItem(name: "notes", value: "1")])
let catchupURL = base.appending(queryItems: [URLQueryItem(name: "catchup", value: "1")])
let serviceLabel = env["ECHO_SERVICE"] ?? "com.echo.chat"

func localToken() -> String {
    return (try? String(contentsOf: profileData.appendingPathComponent("local.token"), encoding: .utf8))?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
}

func temporaryCaptureFile() throws -> URL {
    let spool = profileData.appendingPathComponent("spool", isDirectory: true)
    let fm = FileManager.default
    do {
        try fm.createDirectory(at: spool, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    } catch CocoaError.fileWriteFileExists { }
    let attributes = try fm.attributesOfItem(atPath: spool.path)
    guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw CocoaError(.fileWriteNoPermission) }
    if (attributes[.posixPermissions] as? NSNumber)?.intValue != 0o700 {
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: spool.path)
    }
    return spool.appendingPathComponent("capture-\(UUID().uuidString).jpg")
}

struct Summary {
    var ok = false
    var aheadReady = false
    var reminderRevision: Int?
    var unread = 0
    var proactiveToday = 0
    var loops = 0
    var memoryCount = 0
    var dreamLastAt: String?
    var proactiveOn = true
    var searchOn = true
    var busy = 0
    var lastPreview = ""
    var lanURL = ""
    var screenOn = false
    var screenMode = "ocr"
    var screenInterval = 5
    var screenIdleSkip = 180
    var captureRequested = false
    var screenActivity: String?
    var screenApp: String?
    var fading = 0
    var companionOn = false
    var companionPaused = false
    var companionInterval = 20
    var companionPending = 0

    init(_ j: [String: Any]?) {
        guard let j, j["ok"] as? Bool == true else { return }
        ok = true
        aheadReady = j["aheadReady"] as? Bool ?? false
        reminderRevision = j["reminderRevision"] as? Int
        unread = j["unread"] as? Int ?? 0
        proactiveToday = j["proactiveToday"] as? Int ?? 0
        loops = j["loops"] as? Int ?? 0
        busy = j["busy"] as? Int ?? 0
        if let listener = j["listener"] as? [String: Any] { lanURL = listener["lanUrl"] as? String ?? "" }
        dreamLastAt = j["dreamLastAt"] as? String
        lastPreview = (j["lastPreview"] as? String ?? "").replacingOccurrences(of: "\n", with: " ")
        if let m = j["memory"] as? [String: Any] { memoryCount = m["observations"] as? Int ?? 0 }
        if let f = j["forgetting"] as? [String: Any] { fading = f["fadingSoon"] as? Int ?? 0 }
        if let s = j["screen"] as? [String: Any] {
            screenOn = s["enabled"] as? Bool ?? false
            screenMode = s["mode"] as? String ?? "ocr"
            screenInterval = s["intervalMinutes"] as? Int ?? 5
            screenIdleSkip = s["idleSkipSeconds"] as? Int ?? 180
            captureRequested = s["captureRequested"] as? Bool ?? false
            screenActivity = s["activity"] as? String
            screenApp = s["app"] as? String
        }
        if let e = j["enabled"] as? [String: Any] {
            proactiveOn = e["proactive"] as? Bool ?? true
            searchOn = e["search"] as? Bool ?? true
        }
        if let c = j["companion"] as? [String: Any] {
            companionOn = c["enabled"] as? Bool ?? false
            companionPaused = c["paused"] as? Bool ?? false
            companionInterval = c["intervalSeconds"] as? Int ?? 20
            companionPending = c["pending"] as? Int ?? 0
        }
    }
}

/* Screen capture and on-device OCR */

func runSync(_ launchPath: String, _ args: [String], timeout: TimeInterval = 20) -> Bool {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: launchPath)
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return false }
    let deadline = Date().addingTimeInterval(timeout)
    while p.isRunning && Date() < deadline { usleep(120_000) }
    if p.isRunning { p.terminate(); return false }
    return p.terminationStatus == 0
}

func screenPermission() -> Bool { CGPreflightScreenCaptureAccess() }

func requestScreenPermission() -> Bool {
    let ok = CGRequestScreenCaptureAccess()
    if !ok {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }
    return ok
}

func frontmostWindowTitle() -> String {
    guard let app = NSWorkspace.shared.frontmostApplication else { return "" }
    let pid = app.processIdentifier
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return "" }
    for w in list {
        if (w[kCGWindowOwnerPID as String] as? Int32) == pid,
           let name = w[kCGWindowName as String] as? String, !name.isEmpty {
            return String(name.prefix(120))
        }
    }
    return ""
}

func hidIdleSeconds() -> Int {
    guard let anyEvent = CGEventType(rawValue: 0xFFFF_FFFF) else { return 0 }
    return Int(CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyEvent))
}

func sessionLocked() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return (dict["CGSSessionScreenIsLocked"] as? Bool) ?? false
}

func downscale(_ image: NSImage, maxEdge: CGFloat) -> NSImage {
    let size = image.size
    let scale = min(1, maxEdge / max(size.width, size.height))
    if scale >= 1 { return image }
    let target = NSSize(width: max(1, size.width * scale), height: max(1, size.height * scale))
    let out = NSImage(size: target)
    out.lockFocus()
    NSGraphicsContext.current?.imageInterpolation = .high
    image.draw(in: NSRect(origin: .zero, size: target))
    out.unlockFocus()
    return out
}

func ocr(_ image: NSImage) -> String {
    var cg: CGImage?
    var rect = NSRect(origin: .zero, size: image.size)
    cg = image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
    guard let cgImage = cg else { return "" }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do { try handler.perform([request]) } catch { return "" }
    let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    return lines.joined(separator: "\n")
}

func jpegBase64(_ image: NSImage, maxEdge: CGFloat = 1280, quality: CGFloat = 0.7) -> String? {
    let small = downscale(image, maxEdge: maxEdge)
    guard let tiff = small.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff),
          let data = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]) else { return nil }
    return data.base64EncodedString()
}

func localRequest(_ path: String, query: [URLQueryItem] = [], method: String, body: [String: Any]?, timeout: TimeInterval) -> URLRequest {
    let endpoint = base.appendingPathComponent("api/" + path)
    var req = URLRequest(url: query.isEmpty ? endpoint : endpoint.appending(queryItems: query))
    req.httpMethod = method
    req.timeoutInterval = timeout
    req.setValue(localToken(), forHTTPHeaderField: "x-echo-local")
    if let body {
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.setValue("echo", forHTTPHeaderField: "x-echo-request")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
    }
    return req
}

func request(_ path: String, query: [URLQueryItem] = [], method: String = "GET", body: [String: Any]? = nil, timeout: TimeInterval = 20,
             completion: @escaping ([String: Any]?) -> Void) {
    let req = localRequest(path, query: query, method: method, body: body, timeout: timeout)
    URLSession.shared.dataTask(with: req) { data, _, _ in
        var json: [String: Any]?
        if let data { json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] }
        DispatchQueue.main.async { completion(json) }
    }.resume()
}

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct NoteTarget: Codable, Equatable {
    let bundleId: String
    let name: String

    var isValid: Bool {
        guard bundleId.utf8.count <= 255,
              bundleId.range(of: #"\A(?:-*[A-Za-z0-9][A-Za-z0-9-]*\.)+-*[A-Za-z0-9][A-Za-z0-9-]*\z"#, options: .regularExpression) != nil,
              (1...120).contains(name.utf16.count), name == name.trimmingCharacters(in: .whitespacesAndNewlines),
              name.unicodeScalars.contains(where: { !$0.properties.isWhitespace && $0.properties.generalCategory != .format }) else { return false }
        return !name.unicodeScalars.contains { $0.properties.isBidiControl || $0.properties.generalCategory == .control ||
            $0.properties.generalCategory == .lineSeparator || $0.properties.generalCategory == .paragraphSeparator }
    }
}

final class QuickNotePanel: NSPanel, NSTextViewDelegate {
    let editor = NSTextView()
    let saveButton = NSButton()
    let status = NSTextField(wrappingLabelWithString: "")
    let targetPicker = NSPopUpButton(frame: NSRect(x: 13, y: 46, width: 240, height: 26), pullsDown: false)
    let prepareButton = NSButton(checkboxWithTitle: "", target: nil, action: nil)
    let prepareDisclosure = NSTextField(wrappingLabelWithString: "")
    var onSaved: (() -> Void)?
    private var target: NoteTarget? { targetPicker.selectedItem?.representedObject as? NoteTarget }
    private var approvedTarget: NoteTarget?
    private let scroll = NSScrollView(frame: NSRect(x: 16, y: 80, width: 438, height: 144))
    private let notesButton = NSButton()
    private var pending: (id: String, text: String, target: NoteTarget?, prepare: Bool)?
    private var failure: String?
    private var text: String { editor.string.trimmingCharacters(in: .whitespacesAndNewlines) }

    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 470, height: 236),
                   styleMask: [.titled, .closable, .nonactivatingPanel], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isRestorable = false
        isFloatingPanel = true
        hidesOnDeactivate = false
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        animationBehavior = .none
        scroll.hasVerticalScroller = true
        scroll.wantsLayer = true
        scroll.layer?.cornerRadius = 8
        editor.frame = scroll.contentView.bounds
        editor.isRichText = false
        editor.allowsUndo = true
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.font = .systemFont(ofSize: 15)
        editor.textContainerInset = NSSize(width: 8, height: 10)
        editor.autoresizingMask = [.width]
        editor.isVerticallyResizable = true
        editor.textContainer?.widthTracksTextView = true
        editor.delegate = self
        scroll.documentView = editor
        targetPicker.target = self
        targetPicker.action = #selector(targetChanged)
        targetPicker.autoenablesItems = false
        (targetPicker.cell as? NSPopUpButtonCell)?.usesItemFromMenu = false
        targetPicker.addItem(withTitle: menuText("No reminder"))
        let shortcut = NSTextField(labelWithString: "⌘R")
        shortcut.font = .systemFont(ofSize: 12)
        shortcut.textColor = .secondaryLabelColor
        shortcut.sizeToFit()
        shortcut.setFrameOrigin(NSPoint(x: 259, y: 52))
        prepareButton.target = self
        prepareButton.action = #selector(togglePreparation)
        prepareDisclosure.font = .systemFont(ofSize: 12)
        prepareDisclosure.frame = NSRect(x: 16, y: 78, width: 438, height: 49)
        notesButton.target = self
        notesButton.action = #selector(openNotes)
        notesButton.isBordered = false
        notesButton.contentTintColor = .linkColor
        saveButton.target = self
        saveButton.action = #selector(saveNote)
        saveButton.bezelStyle = .rounded
        saveButton.keyEquivalent = "\r"
        saveButton.keyEquivalentModifierMask = .command
        saveButton.bezelColor = .controlAccentColor
        status.font = .systemFont(ofSize: 12)
        for view in [scroll, prepareDisclosure, targetPicker, shortcut, prepareButton, notesButton, status, saveButton] { contentView?.addSubview(view) }
        updateLanguage()
    }

    func prepareTargets(current: NSRunningApplication?) {
        func appTarget(_ app: NSRunningApplication) -> NoteTarget? {
            guard app.activationPolicy == .regular, !app.isTerminated, app != .current,
                  let id = app.bundleIdentifier, let name = app.localizedName else { return nil }
            return NoteTarget(bundleId: id, name: name.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        prepareTargets(current: current.flatMap(appTarget), running: NSWorkspace.shared.runningApplications.compactMap(appTarget))
    }

    func prepareTargets(current: NoteTarget?, running: [NoteTarget]) {
        // An explicit choice belongs to the draft, even when that app has since quit.
        let saved = text.isEmpty ? nil : target
        let apps = running.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        var seen = Set<String>()
        targetPicker.removeAllItems()
        targetPicker.addItem(withTitle: menuText("No reminder"))
        for app in [current].compactMap({ $0 }) + apps + [saved].compactMap({ $0 }) {
            guard app.isValid, seen.insert(app.bundleId.lowercased()).inserted else { continue }
            let choice = saved.flatMap { $0.bundleId.caseInsensitiveCompare(app.bundleId) == .orderedSame ? $0 : nil } ?? app
            let item = NSMenuItem(title: choice.name, action: nil, keyEquivalent: "")
            item.representedObject = choice
            item.toolTip = choice.bundleId
            if app == current { item.tag = 1 }
            targetPicker.menu?.addItem(item)
            if choice == saved { targetPicker.select(item) }
        }
        updateLanguage()
    }

    @objc private func targetChanged() {
        failure = nil
        updateTargetDisplay()
        updateStatus()
        makeFirstResponder(editor)
    }

    @objc private func togglePreparation() {
        approvedTarget = prepareButton.state == .on ? target : nil
        failure = nil
        updateStatus()
    }

    func updateLanguage() {
        title = menuText("Quick Note")
        editor.setAccessibilityLabel(title)
        targetPicker.setAccessibilityLabel(menuText("Remind me in…"))
        targetPicker.item(at: 0)?.title = menuText("No reminder")
        if let item = targetPicker.itemArray.first(where: { $0.tag == 1 }), let app = item.representedObject as? NoteTarget {
            item.title = menuText("%@ (current app)", app.name)
        }
        updateTargetDisplay()
        prepareButton.title = menuText("Prepare for me") + "   ⇧⌘P"
        prepareButton.setAccessibilityLabel(menuText("Prepare for me"))
        prepareButton.sizeToFit()
        prepareButton.setFrameOrigin(NSPoint(x: 454 - prepareButton.frame.width, y: 51))
        prepareDisclosure.stringValue = menuText("On save, your configured model receives this note, the app name and any tone or support settings for a draft, checklist or question. It may run remotely. If no model is set, Echo tries Apple’s on-device model.")
        notesButton.title = menuText("Notes on this Mac")
        notesButton.sizeToFit()
        updateStatus()
    }

    func textDidChange(_ notification: Notification) {
        failure = nil
        updateStatus()
    }

    private func updateStatus() {
        let length = text.utf16.count
        if length == 0 || approvedTarget != target { approvedTarget = nil }
        let prepare = approvedTarget != nil
        prepareButton.state = prepare ? .on : .off
        prepareButton.isEnabled = editor.isEditable && target != nil && length > 0
        prepareButton.toolTip = target == nil || length == 0 ? menuText("Enter a note and choose an app first.") : prepareDisclosure.stringValue
        prepareButton.setAccessibilityHelp(prepareButton.toolTip)
        if prepareDisclosure.isHidden == prepare {
            prepareDisclosure.isHidden = !prepare
            scroll.frame = NSRect(x: 16, y: prepare ? 135 : 80, width: 438, height: prepare ? 89 : 144)
            editor.scrollRangeToVisible(editor.selectedRange())
        }
        saveButton.title = menuText(prepare ? "Save & prepare  ⌘↩" : "Save  ⌘↩")
        saveButton.sizeToFit()
        saveButton.setFrameOrigin(NSPoint(x: 460 - saveButton.frame.width, y: 9))
        notesButton.setFrameOrigin(NSPoint(x: saveButton.frame.minX - notesButton.frame.width - 14, y: 13))
        saveButton.isEnabled = editor.isEditable && (1...4000).contains(length)
        let error = length > 4000 ? "Limit of 4,000 characters" : failure
        status.stringValue = menuText(editor.isEditable ? (error ?? (prepare ? "" : "Only on this Mac")) : "Saving…")
        status.textColor = error == nil ? .secondaryLabelColor : .systemRed
        let width = notesButton.frame.minX - 26
        let height = status.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: 40)).height ?? 16
        status.frame = NSRect(x: 16, y: round(saveButton.frame.midY - height / 2), width: width, height: height)
        targetPicker.isEnabled = editor.isEditable && targetPicker.numberOfItems > 1
    }

    private func updateTargetDisplay() {
        let label = target.map { menuText("Remind me in %@", $0.name) } ?? menuText("Remind me in…")
        let display = NSMenuItem(title: label, action: nil, keyEquivalent: "")
        display.image = NSImage(systemSymbolName: target == nil ? "bell" : "bell.fill", accessibilityDescription: nil)
        (targetPicker.cell as? NSPopUpButtonCell)?.menuItem = display
        targetPicker.toolTip = label
    }

    override func cancelOperation(_ sender: Any?) { orderOut(nil) }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        // The menu-bar app has no Edit menu to handle standard text shortcuts.
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if prepareButton.isEnabled && flags == [.command, .shift] && event.charactersIgnoringModifiers?.lowercased() == "p" {
            if !event.isARepeat { prepareButton.performClick(nil) }
            return true
        }
        if editor.isEditable && flags == .command {
            switch event.charactersIgnoringModifiers {
            case "a": editor.selectAll(nil)
            case "c": editor.copy(nil)
            case "x": editor.cut(nil)
            case "v": editor.paste(nil)
            case "z": editor.undoManager?.undo()
            case "r" where targetPicker.isEnabled: targetPicker.performClick(nil)
            default: return super.performKeyEquivalent(with: event)
            }
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    @objc private func openNotes() {
        orderOut(nil)
        NSWorkspace.shared.open(notesURL)
    }

    @objc func saveNote() {
        let value = text
        guard editor.isEditable, !editor.hasMarkedText(), (1...4000).contains(value.utf16.count) else { return }
        let choice = target
        let prepare = choice != nil && choice == approvedTarget
        let id = pending.flatMap { $0.text == value && $0.target == choice && $0.prepare == prepare ? $0.id : nil } ?? UUID().uuidString.lowercased()
        pending = (id, value, choice, prepare)
        failure = nil
        editor.isEditable = false
        updateStatus()
        let reminder = choice.map { ["bundleId": $0.bundleId, "name": $0.name] }
        var body: [String: Any] = ["id": id, "text": value]
        if let reminder { body["remindIn"] = reminder }
        if prepare { body["prepare"] = true }
        let req = localRequest("notes", method: "POST", body: body, timeout: 8)
        Task {
            defer {
                if pending != nil && failure == nil { failure = "Save unconfirmed. Retry." }
                editor.isEditable = true
                updateStatus()
                if pending == nil { onSaved?() }
            }
            guard req.value(forHTTPHeaderField: "x-echo-local")?.isEmpty == false,
                  let (data, response) = try? await URLSession.shared.data(for: req, delegate: NoRedirect()),
                  let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let note = result["note"] as? [String: Any], note["id"] as? String == id,
                  note["text"] as? String == value, note["createdAt"] is String,
                  reminder == nil ? note["remindIn"] == nil : note["remindIn"] as? [String: String] == reminder else {
                switch result["error"] as? String {
                case "notes_full": failure = "Notes full. Delete a note."
                case "invalid_note": failure = "Check the note and retry."
                case "invalid_note_reminder": failure = "Choose another app or turn off the reminder."
                default: break
                }
                return
            }
            if prepare && note["preparation"] == nil {
                // An older server saved the reminder. Retrying it as a new note would duplicate it.
                failure = "Reminder saved. Preparation unavailable."
            } else if prepare {
                guard let job = note["preparation"] as? [String: Any], let status = job["status"] as? String,
                      ["preparing", "ready", "failed"].contains(status) else { return }
            } else if note["preparation"] != nil { return }
            pending = nil
            approvedTarget = nil
            targetPicker.selectItem(at: 0)
            updateTargetDisplay()
            editor.string = ""
            editor.undoManager?.removeAllActions()
            if failure == nil { orderOut(nil) }
        }
    }
}

func glyph(unread: Int, aheadReady: Bool = false) -> NSImage {
    let size = NSSize(width: 21, height: 18)
    let img = NSImage(size: size)
    img.lockFocus()
    NSColor.black.setFill()
    NSBezierPath(ovalIn: NSRect(x: 2.0, y: 7.0, width: 4.6, height: 4.6)).fill()
    let arcs: [(CGFloat, CGFloat)] = [(4.2, 1.0), (7.6, 0.62), (11.0, 0.3)]
    for (radius, alpha) in arcs {
        NSColor.black.withAlphaComponent(alpha).setStroke()
        let p = NSBezierPath()
        p.appendArc(withCenter: NSPoint(x: 4.3, y: 9.3), radius: radius, startAngle: -52, endAngle: 52)
        p.lineWidth = 1.7
        p.lineCapStyle = .round
        p.stroke()
    }
    if unread > 0 || aheadReady {
        (unread > 0 ? NSColor.systemRed : NSColor.black).setFill()
        NSBezierPath(ovalIn: NSRect(x: 15.0, y: 12.0, width: 5.0, height: 5.0)).fill()
    }
    img.unlockFocus()
    img.isTemplate = unread == 0
    return img
}

func run(_ launchPath: String, _ args: [String]) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: launchPath)
    p.arguments = args
    try? p.run()
}

func humanAge(_ iso: String?) -> String {
    guard let iso else { return menuText("Never") }
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let date = fmt.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return "—" }
    let mins = Int(Date().timeIntervalSince(date) / 60)
    if mins < 1 { return menuText("Just now") }
    if mins < 60 { return menuText("%@ min ago", mins) }
    if mins < 60 * 24 { return menuText("%@ hr ago", mins / 60) }
    return menuText("%@ d ago", mins / (60 * 24))
}

private let quickNoteKey = EventHotKeyID(signature: 0x4543484F, id: 1) // ECHO

final class Controller: NSObject, NSApplicationDelegate {
    var item: NSStatusItem!
    var summary = Summary(nil)
    var timer: Timer?
    var working = false
    var capturing = false
    var lastScreenCaptureAt = Date.distantPast
    var lastCompanionCaptureAt = Date.distantPast
    private var noteHotKey: EventHotKeyRef?
    private var noteHandler: EventHandlerRef?
    private(set) var notePanel: QuickNotePanel?
    private(set) var captureGeneration = 0
    lazy var returnNotes = ReturnNotes(canShow: { [weak self] in
        self?.notePanel?.isVisible != true && !sessionLocked()
    }, willShow: { [weak self] in self?.captureGeneration &+= 1 })

    @objc func quickNote() {
        returnNotes.dismiss()
        captureGeneration &+= 1
        if notePanel == nil {
            notePanel = QuickNotePanel()
            notePanel?.onSaved = { [weak self] in self?.returnNotes.refresh(force: true) }
        }
        guard let panel = notePanel else { return }
        if !panel.isVisible {
            if item != nil { panel.prepareTargets(current: NSWorkspace.shared.frontmostApplication) }
            panel.center()
        }
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(panel.editor)
    }

    private func registerNoteShortcut() {
        let target = GetApplicationEventTarget()
        var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        guard InstallEventHandler(target, { _, event, _ in
            var key = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &key) == noErr,
                  key.signature == quickNoteKey.signature, key.id == quickNoteKey.id else { return OSStatus(eventNotHandledErr) }
            (NSApp.delegate as? Controller)?.quickNote()
            return noErr
        }, 1, &pressed, nil, &noteHandler) == noErr else { return }
        if RegisterEventHotKey(UInt32(kVK_ANSI_E), UInt32(cmdKey | optionKey), quickNoteKey,
                               target, OptionBits(kEventHotKeyExclusive), &noteHotKey) != noErr {
            RemoveEventHandler(noteHandler)
            noteHandler = nil
            noteHotKey = nil
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        returnNotes.stop()
        if let noteHotKey { UnregisterEventHotKey(noteHotKey) }
        if let noteHandler { RemoveEventHandler(noteHandler) }
    }

    func canShareCapture(_ generation: Int) -> Bool {
        generation == captureGeneration && notePanel?.isVisible != true && !returnNotes.isVisible
    }

    func recordCaptureIfDue(companion: Bool, force: Bool, now: Date = Date()) -> Bool {
        let interval = companion ? summary.companionInterval : summary.screenInterval * 60
        let previous = companion ? lastCompanionCaptureAt : lastScreenCaptureAt
        guard force || now.timeIntervalSince(previous) >= Double(interval) else { return false }
        if companion { lastCompanionCaptureAt = now } else { lastScreenCaptureAt = now }
        return true
    }

    /** Capture on demand and remove temporary images after OCR. */
    func maybeCapture(force: Bool, companion: Bool = false) {
        let generation = captureGeneration
        guard canShareCapture(generation) else { return }
        if companion {
            guard summary.ok, summary.companionOn, !summary.companionPaused, !capturing else { return }
        } else {
            guard summary.ok, summary.screenOn, !capturing else { return }
        }
        guard screenPermission() else {
            if force && !companion {
                capturing = true
                request("screen", method: "POST", body: ["fromCapture": true, "captureFailed": true, "captureIssue": "screen_permission_required"]) { [weak self] _ in
                    DispatchQueue.main.async { self?.capturing = false }
                }
            }
            return
        }
        if sessionLocked() { return }
        let idle = hidIdleSeconds()
        if idle > summary.screenIdleSkip { return }
        guard recordCaptureIfDue(companion: companion, force: force) else { return }
        capturing = true
        let appName = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
        let title = frontmostWindowTitle()
        let capturedAt = Date().ISO8601Format(.init(includingFractionalSeconds: true))
        let mode = summary.screenMode
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let tmp = try? temporaryCaptureFile()
            defer { if let tmp { try? FileManager.default.removeItem(at: tmp) } }
            let img = tmp.flatMap { file -> NSImage? in
                guard runSync("/usr/sbin/screencapture", ["-x", "-t", "jpg", file.path], timeout: 25) else { return nil }
                return NSImage(contentsOf: file)
            }
            let ok = img != nil
            var body: [String: Any] = ["fromCapture": true, "captureFailed": !ok]
            if companion { body["ts"] = capturedAt }
            if let img {
                body["app"] = appName
                body["title"] = title
                body["hidIdleSeconds"] = idle
                body["text"] = String(ocr(downscale(img, maxEdge: 2200)).prefix(8000))
                if !companion, mode == "image", let b64 = jpegBase64(img) { body["image"] = "data:image/jpeg;base64," + b64 }
            }
            let endpoint = companion ? "companion/frame" : "screen"
            // A note may have opened and closed while screencapture or OCR was running.
            DispatchQueue.main.async { [weak self, body] in
                guard let self else { return }
                guard self.canShareCapture(generation) else { self.capturing = false; return }
                request(endpoint, method: "POST", body: body, timeout: 240) { json in
                    self.capturing = false
                    let skipped = (json?["skipped"] as? String)?.components(separatedBy: ":").first
                    let hasBubble = json?["bubble"] is [String: Any]
                    print("[capture:\(endpoint)] ok=\(ok) skipped=\(skipped ?? "-") bubble=\(hasBubble)")
                    if force || hasBubble { self.refresh() }
                }
            }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = glyph(unread: 0)
        item.button?.toolTip = menuText("Echo · Personal agent")
        registerNoteShortcut()
        rebuildMenu()
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.current.add(timer!, forMode: .common)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(didWake),
                                                         name: NSWorkspace.didWakeNotification, object: nil)
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification,
                     NSWorkspace.screensDidSleepNotification] {
            NSWorkspace.shared.notificationCenter.addObserver(returnNotes, selector: #selector(ReturnNotes.suspend),
                                                             name: name, object: nil)
        }
    }

    @objc func didWake(_ notification: Notification) {
        request("research/reconcile", method: "POST", body: [:]) { _ in }
        refresh()
    }

    func applyProfileLanguage(_ json: [String: Any]?) {
        guard json?["ok"] as? Bool == true, let language = json?["language"] as? String,
              ["en", "zh-CN"].contains(language), language != menuLanguage else { return }
        menuLanguage = language
        notePanel?.updateLanguage()
        returnNotes.updateLanguage()
        overlay.updateLanguage()
    }

    func refresh() {
        request("summary") { [weak self] json in
            guard let self else { return }
            let prev = self.summary
            self.summary = Summary(json)
            self.applyProfileLanguage(json)
            if self.summary.ok { self.returnNotes.refresh(force: !prev.ok || prev.reminderRevision != self.summary.reminderRevision) }
            else { self.returnNotes.stop() }
            self.item.button?.image = glyph(unread: self.summary.unread, aheadReady: self.summary.aheadReady)
            self.item.button?.toolTip = self.summary.ok
                ? menuText("Echo is running · %@ unread · %@ check-ins today", self.summary.unread, self.summary.proactiveToday)
                : menuText("Echo is offline. Open the menu to restart the service.")
            if self.summary.aheadReady { self.item.button?.toolTip?.append("\n" + menuText("Prepared for you")) }
            if self.summary.unread > prev.unread, self.summary.ok {
                print(menuText("[menubar] Unread messages: %@", self.summary.unread))
            }
            self.rebuildMenu()
            if self.summary.companionOn, !self.summary.companionPaused { self.pollBubbles() }
            if self.summary.captureRequested {
                self.maybeCapture(force: true)
            } else {
                self.maybeCapture(force: false)
            }
            if self.summary.companionOn, !self.summary.companionPaused {
                self.maybeCapture(force: false, companion: true)
            }
        }
    }

    func mk(_ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    // Show pending suggestions as floating bubbles and open the selected topic in a mini window.
    let overlay = OverlayController()
    let bubbleSince = Date().ISO8601Format(.init(includingFractionalSeconds: true))
    func pollBubbles() {
        request("companion/pending", query: [URLQueryItem(name: "since", value: bubbleSince)]) { [weak self] json in
            guard let self, self.summary.companionOn, !self.summary.companionPaused else { return }
            let list = (json?["bubbles"] as? [[String: Any]]) ?? []
            guard !list.isEmpty else { return }
            let bubbles = list.map { item in
                Bubble(
                    id: item["id"] as? String ?? "",
                    scenario: item["scenario"] as? String ?? "other",
                    topic: item["topic"] as? String ?? menuText("Companion"),
                    text: item["bubble"] as? String ?? "",
                    why: item["why"] as? String ?? ""
                )
            }.filter { !$0.id.isEmpty }
            print("[companion] presenting \(bubbles.count) bubble(s)")
            self.overlay.present(
                bubbles,
                onOpen: { b in
                    self.overlay.openMini(for: b, port: port, token: localToken())
                },
                onDismiss: { b, reason in
                    request("companion/\(b.id)/dismiss", method: "POST", body: ["reason": reason]) { _ in self.refresh() }
                },
                onExpire: { b in
                    // An expired bubble is distinct from an explicit dismissal.
                    request("companion/\(b.id)/expire", method: "POST", body: [:]) { _ in }
                }
            )
        }
    }

    func rebuildMenu() {
        item.menu = statusMenu(hasScreenPermission: screenPermission())
    }

    func statusMenu(hasScreenPermission: Bool) -> NSMenu {
        let s = summary
        let menu = NSMenu()
        let activity = NSMenu()
        func detail(_ text: String) {
            activity.addItem(withTitle: text, action: nil, keyEquivalent: "").isEnabled = false
        }
        if !s.ok || s.busy > 0 {
            menu.addItem(withTitle: menuText(s.ok ? "Generating a reply…" : "Echo · Offline"),
                         action: nil, keyEquivalent: "").isEnabled = false
        }
        menu.addItem(mk(menuText("Open Echo"), #selector(openEcho), key: "o"))
        if s.aheadReady {
            let prepared = mk(menuText("Prepared for you"), #selector(openCatchup))
            prepared.image = NSImage(systemSymbolName: "sparkles", accessibilityDescription: nil)
            menu.addItem(prepared)
        }
        let note = mk(menuText("Quick Note"), #selector(quickNote), key: noteHotKey == nil ? "" : "e")
        note.keyEquivalentModifierMask = [.command, .option]
        menu.addItem(note)
        if s.ok {
            menu.addItem(mk(menuText("Notes on this Mac"), #selector(openNotes)))
            menu.addItem(.separator())
            menu.addItem(mk(menuText("Check for a timely suggestion"), #selector(sayNow)))
            menu.addItem(mk(menuText(s.proactiveOn ? "Pause proactive assistance" : "Resume proactive assistance"), #selector(toggleProactive)))
            menu.addItem(.separator())
            if !hasScreenPermission {
                let grant = mk(menuText("Grant Screen Recording permission for screen awareness…"), #selector(grantPermission))
                (s.screenOn || s.companionOn ? menu : activity).addItem(grant)
            }
            menu.addItem(mk(s.screenOn ? menuText("Screen awareness: on (local OCR every %@ min)", s.screenInterval) : menuText("Screen awareness: off"), #selector(toggleScreen)))
            if s.screenOn { menu.addItem(mk(menuText("Read the screen now"), #selector(lookNow))) }
            menu.addItem(mk(s.companionOn ? menuText("Companion: on (checks every %@ sec)", s.companionInterval) : menuText("Companion: off"), #selector(toggleCompanion)))
            if s.companionOn {
                menu.addItem(mk(menuText(s.companionPaused ? "Resume companion" : "Pause companion for 30 minutes"), #selector(pauseCompanion)))
            }
            menu.addItem(.separator())
            menu.addItem(withTitle: menuText("Activity and service"), action: nil, keyEquivalent: "").submenu = activity
            detail(menuText("Unread %@ · Check-ins today %@ · Follow-ups %@ · Memories %@", s.unread, s.proactiveToday, s.loops, s.memoryCount))
            if !s.lastPreview.isEmpty { detail(menuText("Recent: %@", String(s.lastPreview.prefix(38)))) }
            if s.screenOn, let act = s.screenActivity, !act.isEmpty { detail(menuText("Now: %@ · %@", s.screenApp ?? "", act)) }
            if s.companionOn && s.companionPending > 0 { detail(menuText("Pending bubbles: %@", s.companionPending)) }
            if s.fading > 0 { detail(menuText("Memories nearing expiry: %@", s.fading)) }
            detail(menuText("Last Dream: %@", humanAge(s.dreamLastAt)))
            activity.addItem(.separator())
            activity.addItem(mk(menuText("Run Dream memory review"), #selector(dreamNow)))
            if !s.lanURL.isEmpty {
                let copy = mk(menuText("Copy mobile URL (%@)", s.lanURL), #selector(copyLAN))
                copy.representedObject = s.lanURL
                activity.addItem(copy)
            }
        } else {
            menu.addItem(.separator())
        }
        let service = s.ok ? activity : menu
        service.addItem(mk(menuText("Open logs folder"), #selector(openLogs)))
        service.addItem(mk(menuText("Restart Echo service"), #selector(restartService), key: "r"))
        menu.addItem(.separator())
        menu.addItem(mk(menuText("Quit menu bar icon (keep service running)"), #selector(quit), key: "q"))
        return menu
    }

    @objc func openEcho() { NSWorkspace.shared.open(base) }
    @objc func openCatchup() { NSWorkspace.shared.open(catchupURL) }
    @objc func openNotes() { NSWorkspace.shared.open(notesURL) }

    @objc func grantPermission() {
        let ok = requestScreenPermission()
        notify(title: menuText("Echo screen awareness"), body: ok ? menuText("Permission granted. Echo can now read the screen.") : menuText("Enable EchoBar under System Settings → Privacy & Security → Screen Recording, then restart the menu bar app."))
    }

    @objc func toggleScreen() {
        let want = !summary.screenOn
        request("screen", method: "PATCH", body: ["screen": ["enabled": want]]) { [weak self] _ in
            self?.notify(title: menuText("Echo screen awareness"), body: want ? menuText("Local OCR enabled every %@ min.", self?.summary.screenInterval ?? 5) : menuText("Turned off."))
            self?.refresh()
        }
    }

    @objc func lookNow() { maybeCapture(force: true) }

    @objc func toggleCompanion() {
        let want = !summary.companionOn
        request("companion", method: "PATCH", body: ["companion": ["enabled": want]]) { [weak self] _ in
            self?.notify(title: menuText("Echo companion"), body: want ? menuText("Companion is on. Echo will check the screen more often and occasionally show a bubble.") : menuText("Turned off."))
            self?.refresh()
        }
    }

    @objc func pauseCompanion() {
        request("companion/pause", method: "POST", body: ["minutes": summary.companionPaused ? 0 : 30]) { [weak self] _ in
            self?.notify(title: menuText("Echo companion"), body: self?.summary.companionPaused == true ? menuText("Resumed.") : menuText("Paused for 30 minutes."))
            self?.refresh()
        }
    }

    @objc func sayNow() {
        guard !working else { return }
        working = true
        request("proactive/run", method: "POST", body: [:], timeout: 120) { [weak self] json in
            self?.working = false
            let acted = (json?["result"] as? [String: Any])?["acted"] as? Bool ?? false
            let msg = ((json?["result"] as? [String: Any])?["message"] as? [String: Any])?["content"] as? String
            self?.notify(title: acted ? menuText("Message from Echo") : menuText("No check-in"), body: acted ? (msg ?? "") : menuText("Echo decided to wait for a better moment."))
            self?.refresh()
        }
    }

    @objc func dreamNow() {
        guard !working else { return }
        working = true
        notify(title: "Echo", body: menuText("Dream is reviewing your memories. You’ll get a notification when it finishes."))
        request("dream", method: "POST", body: [:], timeout: 300) { [weak self] json in
            self?.working = false
            let ok = ((json?["result"] as? [String: Any])?["ok"] as? Bool) ?? false
            let summary = ((json?["result"] as? [String: Any])?["summary"] as? [String])?.joined(separator: menuLanguage == "zh-CN" ? "；" : "; ") ?? ""
            self?.notify(title: ok ? menuText("Dream complete") : menuText("Dream failed"), body: ok ? summary : menuText("See data/logs/echo.err.log for details."))
            self?.refresh()
        }
    }

    @objc func toggleProactive() {
        let want = !summary.proactiveOn
        request("proactive", method: "PATCH", body: ["enabled": want]) { [weak self] _ in
            self?.notify(title: "Echo", body: want ? menuText("Proactive assistance is on.") : menuText("Proactive assistance paused."))
            self?.refresh()
        }
    }

    @objc func copyLAN(_ sender: NSMenuItem) {
        guard let text = sender.representedObject as? String else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        notify(title: menuText("Copied"), body: text)
    }

    @objc func openLogs() {
        NSWorkspace.shared.open(profileData.appendingPathComponent("logs", isDirectory: true))
    }

    @objc func restartService() {
        let uid = getuid()
        run("/bin/launchctl", ["kickstart", "-k", "gui/\(uid)/\(serviceLabel)"])
        notify(title: "Echo", body: menuText("Service restart requested."))
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.refresh() }
    }

    @objc func quit() { NSApp.terminate(nil) }

    func notify(title: String, body: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv) sound name \"Glass\"", "-e", "end run", "--", title, String(body.prefix(140))]
        try? p.run()
    }
}


// Summary responses update the profile language on the main queue. Before
// connecting, Finder launches use the preferred system language.
var menuLanguage = {
    let value = env["ECHO_LANGUAGE"] ?? Locale.preferredLanguages.first ?? "en"
    return value.lowercased().hasPrefix("zh") ? "zh-CN" : "en"
}()

func menuText(_ english: String, _ arguments: CustomStringConvertible...) -> String {
    let format = menuLanguage == "zh-CN" ? menuChinese[english] ?? english : english
    return String(format: format, arguments: arguments.map { $0.description })
}

private let menuChinese = [
    "Never": "从未",
    "A note for %@": "%@ · 随手记",
    "Echo’s draft · %@": "Echo 的草稿 · %@",
    "Echo’s checklist · %@": "Echo 的清单 · %@",
    "Echo’s question · %@": "Echo 的问题 · %@",
    "Your note": "你的随手记",
    "Copy draft": "复制草稿",
    "Copy text": "复制内容",
    "Echo is preparing this…": "Echo 正在准备…",
    "Echo couldn’t prepare this. Your note is saved.": "未能完成准备，随手记已保留。",
    "%@ notes for %@": "%@ 条随手记 · %@",
    "Show note": "查看",
    "Next time": "下次提醒",
    "Skip for now": "先跳过",
    "Done": "完成",
    "Stop this reminder and keep the note": "停止提醒，保留随手记",
    "Couldn’t load this note": "无法读取随手记",
    "Couldn’t stop this reminder": "无法停止提醒",
    "Just now": "刚刚",
    "%@ min ago": "%@ 分钟前",
    "%@ hr ago": "%@ 小时前",
    "%@ d ago": "%@ 天前",
    "Echo · Personal agent": "Echo · 个人助理",
    "Echo is running · %@ unread · %@ check-ins today": "Echo 运行中 · 未读 %@ · 今日主动 %@",
    "Echo is offline. Open the menu to restart the service.": "Echo 未运行（点菜单里的重启服务）",
    "[menubar] Unread messages: %@": "[menubar] 未读消息：%@",
    "Companion": "伴随",
    "Activity and service": "动态与服务",
    "Echo · Offline": "Echo · 未运行",
    "Quick Note": "随手记",
    "Notes on this Mac": "本机随手记",
    "Remind me in…": "切换到应用时提醒…",
    "Remind me in %@": "切换到 %@ 时提醒",
    "No reminder": "不提醒",
    "%@ (current app)": "%@（当前应用）",
    "Choose another app or turn off the reminder.": "请选择其他应用，或取消提醒。",
    "Prepare for me": "帮我准备",
    "Enter a note and choose an app first.": "请先写下随手记并选择应用。",
    "On save, your configured model receives this note, the app name and any tone or support settings for a draft, checklist or question. It may run remotely. If no model is set, Echo tries Apple’s on-device model.": "保存后，Echo 会把这条随手记、应用名和已启用的语气及支持偏好发送给你配置的模型，准备草稿、清单或问题。模型可能在远程运行。如果没有配置模型，Echo 会尝试使用 Apple 的设备端模型。",
    "Save & prepare  ⌘↩": "保存并准备  ⌘↩",
    "Reminder saved. Preparation unavailable.": "提醒已保存，但未能启动准备。",
    "Save  ⌘↩": "保存  ⌘↩",
    "Only on this Mac": "仅存本机",
    "Saving…": "正在保存…",
    "Limit of 4,000 characters": "最多 4,000 个字符",
    "Save unconfirmed. Retry.": "无法确认是否保存，请重试。",
    "Notes full. Delete a note.": "随手记已满，请先删除一条。",
    "Check the note and retry.": "请检查随手记内容后重试。",
    "Unread %@ · Check-ins today %@ · Follow-ups %@ · Memories %@": "未读 %@ · 今日主动 %@ · 跟进 %@ 条 · 记忆 %@ 条",
    "Last Dream: %@": "上次 Dream：%@",
    "Generating a reply…": "正在生成回复…",
    "Recent: %@": "最近：%@",
    "Grant Screen Recording permission for screen awareness…": "⚠️ 屏幕感知需要「屏幕录制」权限 → 点此授权",
    "Screen awareness: on (local OCR every %@ min)": "屏幕感知：开（每 %@ 分钟，本地 OCR）",
    "Screen awareness: off": "屏幕感知：关",
    "Now: %@ · %@": "此刻：%@｜%@",
    "Read the screen now": "现在看一眼（立即感知一次）",
    "Companion: on (checks every %@ sec)": "伴随模式：开（每 %@ 秒看一眼）",
    "Companion: off": "伴随模式：关",
    "Resume companion": "恢复伴随（结束暂停）",
    "Pause companion for 30 minutes": "暂停伴随 30 分钟",
    "Pending bubbles: %@": "有 %@ 个气泡在等你",
    "Memories nearing expiry: %@": "记忆：%@ 条接近淡出阈值",
    "Open Echo": "打开 Echo",
    "Prepared for you": "为你准备好了",
    "Check for a timely suggestion": "让它主动说一句",
    "Run Dream memory review": "立即 Dream 提炼",
    "Pause proactive assistance": "暂停主动服务",
    "Resume proactive assistance": "恢复主动服务",
    "Copy mobile URL (%@)": "复制手机访问地址（%@）",
    "Open logs folder": "打开日志目录",
    "Restart Echo service": "重启 Echo 服务",
    "Quit menu bar icon (keep service running)": "退出状态栏图标（服务继续运行）",
    "Echo screen awareness": "Echo 屏幕感知",
    "Permission granted. Echo can now read the screen.": "已获得授权，屏幕感知可以工作了",
    "Enable EchoBar under System Settings → Privacy & Security → Screen Recording, then restart the menu bar app.": "请在「系统设置 → 隐私与安全性 → 屏幕录制」里勾选 EchoBar，然后重启状态栏",
    "Local OCR enabled every %@ min.": "已开启：每 %@ 分钟本地 OCR 一次",
    "Turned off.": "已关闭",
    "Echo companion": "Echo 伴随模式",
    "Companion is on. Echo will check the screen more often and occasionally show a bubble.": "已开启：会提高看屏幕的频率，用气泡偶尔说一句（可随时暂停）",
    "Resumed.": "已恢复",
    "Paused for 30 minutes.": "暂停 30 分钟",
    "Message from Echo": "Echo 主动发言",
    "No check-in": "这次没说",
    "Echo decided to wait for a better moment.": "判断现在不适合打扰",
    "Dream is reviewing your memories. You’ll get a notification when it finishes.": "开始 Dream 提炼，完成后会再通知你",
    "Dream complete": "Dream 完成",
    "Dream failed": "Dream 失败",
    "See data/logs/echo.err.log for details.": "看日志 data/logs/echo.err.log",
    "Proactive assistance is on.": "主动服务已开启",
    "Proactive assistance paused.": "主动服务已暂停",
    "Copied": "已复制",
    "Service restart requested.": "已请求重启服务",
    "Companion · %@": "伴随 · %@",
    "Click to chat": "点开细聊",
    "Dismiss bubble": "收起气泡",
    "Bad timing": "时机不合适",
    "Pause interruptions for 30 minutes and remember the timing of this bubble.": "暂缓打扰 30 分钟，并记住这次气泡出现的时段",
]
