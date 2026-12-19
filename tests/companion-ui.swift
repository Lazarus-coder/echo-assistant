import AppKit
import Foundation
import JavaScriptCore

// swiftc menubar/EchoBar.swift menubar/CompanionOverlay.swift menubar/ReturnNotes.swift tests/companion-ui.swift -o /tmp/echo-companion-ui-test
private final class BubblePollFixture: URLProtocol {
    static let received = DispatchSemaphore(value: 0)
    static var expectedSince = ""

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: true)!
        precondition(parts.host == "127.0.0.1" && parts.port == 1)
        precondition(request.value(forHTTPHeaderField: "x-echo-local") == "native-test-token")
        precondition(request.httpMethod == "GET" && parts.path == "/api/companion/pending")
        precondition(parts.queryItems == [URLQueryItem(name: "since", value: Self.expectedSince)])
        client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
        Self.received.signal()
    }
    override func stopLoading() {}
}

private final class NoteFixture: URLProtocol {
    enum Reply { case full, invalidReminder, wrongApp, confirmed }
    static var reply = Reply.full
    static var preparationStatus: String?
    static var attempts = [NSDictionary]()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        precondition(request.url?.absoluteString == "http://127.0.0.1:1/api/notes" && request.httpMethod == "POST")
        precondition(request.value(forHTTPHeaderField: "x-echo-local") == "native-test-token")
        precondition(request.value(forHTTPHeaderField: "x-echo-request") == "echo")
        let stream = request.httpBodyStream ?? InputStream(data: request.httpBody ?? Data())
        stream.open()
        defer { stream.close() }
        var note = try! JSONSerialization.jsonObject(with: stream) as! [String: Any]
        let preparing = note["prepare"] != nil
        if preparing { precondition(note["prepare"] as? Bool == true && note["remindIn"] != nil) }
        precondition(note.count == (preparing ? 4 : note["remindIn"] == nil ? 2 : 3) && UUID(uuidString: note["id"] as! String) != nil)
        Self.attempts.append(note as NSDictionary)
        note.removeValue(forKey: "prepare")
        if let status = Self.preparationStatus { note["preparation"] = ["status": status] }
        note["createdAt"] = Date().ISO8601Format()
        if Self.reply == .wrongApp { note["remindIn"] = ["bundleId": "test.wrong", "name": "Wrong app"] }
        let status = Self.reply == .full ? 409 : Self.reply == .invalidReminder ? 400 : 200
        let result: [String: Any] = status == 200 ? ["note": note] : ["error": status == 409 ? "notes_full" : "invalid_note_reminder"]
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: result))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@main
struct CompanionUITest {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let data = root.appendingPathComponent("custom profile")
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try "native-test-token\n".write(to: data.appendingPathComponent("local.token"), atomically: true, encoding: .utf8)
        setenv("ECHO_ROOT", root.path, 1)
        setenv("ECHO_DATA_DIR", data.path, 1)
        setenv("ECHO_PORT", "1", 1)
        let first = try temporaryCaptureFile(), second = try temporaryCaptureFile()
        let spool = data.appendingPathComponent("spool", isDirectory: true)
        precondition(first.deletingLastPathComponent().path == spool.path && first != second)
        let permissions = try FileManager.default.attributesOfItem(atPath: spool.path)[.posixPermissions] as? NSNumber
        precondition(permissions?.intValue == 0o700)
        try FileManager.default.removeItem(at: spool)
        try FileManager.default.createSymbolicLink(at: spool, withDestinationURL: root)
        precondition((try? temporaryCaptureFile()) == nil, "Capture directories must stay within this profile")
        let controller = Controller()
        precondition(URLProtocol.registerClass(BubblePollFixture.self))
        BubblePollFixture.expectedSince = controller.bubbleSince
        controller.pollBubbles()
        precondition(BubblePollFixture.received.wait(timeout: .now() + 5) == .success)
        URLProtocol.unregisterClass(BubblePollFixture.self)

        let start = Date()
        precondition(controller.recordCaptureIfDue(companion: false, force: false, now: start))
        for second in stride(from: 0, to: 300, by: 20) {
            precondition(controller.recordCaptureIfDue(companion: true, force: false, now: start.addingTimeInterval(Double(second))))
        }
        precondition(!controller.recordCaptureIfDue(companion: false, force: false, now: start.addingTimeInterval(299)))
        precondition(controller.recordCaptureIfDue(companion: false, force: false, now: start.addingTimeInterval(300)))

        _ = NSApplication.shared
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(humanAge(nil) == "从未")
        let offline = controller.statusMenu(hasScreenPermission: false)
        precondition(offline.item(withTitle: "打开 Echo") != nil && offline.item(withTitle: "重启 Echo 服务") != nil)
        precondition(menuText("Recent: %@", "%@ opaque") == "最近：%@ opaque")
        controller.applyProfileLanguage(nil)
        precondition(menuLanguage == "zh-CN", "Keep the last profile language when offline")
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        precondition(humanAge(nil) == "Never")
        precondition(notesURL.host == "127.0.0.1" && notesURL.port == 1 && notesURL.query == "notes=1")
        controller.summary = Summary(["ok": true, "lastPreview": "private preview", "reminderRevision": 42])
        precondition(controller.summary.reminderRevision == 42)
        let menu = controller.statusMenu(hasScreenPermission: false)
        menu.update()
        precondition(menu.items.prefix(3).map { $0.title } == ["Open Echo", "Quick Note", "Notes on this Mac"])
        precondition(menu.item(withTitle: "Prepared for you") == nil)
        precondition(menu.item(withTitle: "Notes on this Mac")?.action == #selector(Controller.openNotes))
        precondition(!menu.items.contains { $0.title.contains("private preview") || $0.title.contains("Grant Screen Recording") })
        let details = menu.item(withTitle: "Activity and service")!
        precondition(details.isEnabled && details.submenu?.item(withTitle: "Recent: private preview") != nil)
        controller.summary.companionOn = true
        let enabled = controller.statusMenu(hasScreenPermission: false)
        precondition(enabled.item(withTitle: "Pause companion for 30 minutes") != nil)
        precondition(enabled.items.contains { $0.title.contains("Grant Screen Recording") })
        precondition(catchupURL.host == "127.0.0.1" && catchupURL.port == 1 && catchupURL.query == "catchup=1")
        controller.summary = Summary(["ok": true, "aheadReady": true, "lastPreview": "private draft"])
        let ready = controller.statusMenu(hasScreenPermission: true)
        ready.update()
        let prepared = ready.item(withTitle: "Prepared for you")!
        precondition(prepared.isEnabled && prepared.action == #selector(Controller.openCatchup) && prepared.target === controller)
        precondition(!ready.items.contains { $0.title.contains("private draft") } && controller.summary.unread == 0)
        let badge = glyph(unread: 0, aheadReady: true)
        precondition(badge.isTemplate && badge.tiffRepresentation != glyph(unread: 0).tiffRepresentation)
        precondition(!glyph(unread: 1, aheadReady: true).isTemplate)
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(controller.statusMenu(hasScreenPermission: true).item(withTitle: "为你准备好了") != nil)
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        controller.summary = Summary(["ok": true, "aheadReady": false])
        precondition(controller.statusMenu(hasScreenPermission: true).item(withTitle: "Prepared for you") == nil)
        controller.summary = Summary(nil)
        precondition(menuText("Recent: %@", "原文 100%") == "Recent: 原文 100%")
        precondition(URLProtocol.registerClass(NoteFixture.self))
        let generation = controller.captureGeneration
        controller.quickNote()
        let panel = controller.notePanel!
        var saved = 0
        panel.onSaved = { saved += 1 }
        precondition(panel.isVisible && panel.firstResponder === panel.editor && panel.title == "Quick Note")
        precondition(!controller.canShareCapture(controller.captureGeneration))
        func key(_ characters: String, code: UInt16, modifiers: NSEvent.ModifierFlags = []) -> NSEvent {
            NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0,
                             windowNumber: panel.windowNumber, context: nil, characters: characters,
                             charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
        }
        panel.editor.insertText("  A private note", replacementRange: NSRange(location: 0, length: 0))
        panel.editor.keyDown(with: key("\r", code: 36))
        precondition(panel.editor.string == "  A private note\n" && NoteFixture.attempts.isEmpty)
        panel.editor.insertText("第二行🌱  ", replacementRange: panel.editor.selectedRange())
        panel.editor.keyDown(with: key("\u{1B}", code: 53))
        precondition(!panel.isVisible && !controller.canShareCapture(generation))
        precondition(controller.canShareCapture(controller.captureGeneration))
        controller.quickNote()
        precondition(controller.notePanel === panel && panel.editor.string.hasPrefix("  A private"))
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(panel.title == "随手记" && panel.saveButton.isEnabled)
        func waitForSave() {
            let deadline = Date().addingTimeInterval(3)
            while !panel.editor.isEditable && Date() < deadline {
                RunLoop.current.run(until: Date().addingTimeInterval(0.01))
            }
            precondition(panel.editor.isEditable)
        }
        precondition(panel.performKeyEquivalent(with: key("\r", code: 36, modifiers: .command)))
        panel.saveNote()
        waitForSave()
        precondition(panel.isVisible && panel.editor.string.hasPrefix("  A private") && panel.status.stringValue.contains("已满"))
        precondition(NoteFixture.attempts.count == 1 && NoteFixture.attempts[0]["text"] as? String == "A private note\n第二行🌱")
        precondition(NoteFixture.attempts[0]["remindIn"] == nil && saved == 0)
        NoteFixture.reply = .confirmed
        panel.saveNote()
        waitForSave()
        precondition(NoteFixture.attempts.count == 2 && NoteFixture.attempts[0] == NoteFixture.attempts[1])
        precondition(!panel.isVisible && panel.editor.string.isEmpty && !panel.saveButton.isEnabled && saved == 1)
        panel.editor.string = String(repeating: "🌱", count: 2000)
        panel.editor.didChangeText()
        precondition(panel.saveButton.isEnabled)
        panel.editor.string += "x"
        panel.editor.didChangeText()
        precondition(!panel.saveButton.isEnabled)
        panel.saveNote()
        precondition(panel.editor.isEditable && NoteFixture.attempts.count == 2)
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        let mail = NoteTarget(bundleId: "test.Mail", name: "Mail")
        let editor = NoteTarget(bundleId: "test.Editor", name: "Editor")
        controller.quickNote()
        panel.prepareTargets(current: mail, running: [editor, mail, NoteTarget(bundleId: "test.--", name: "Invalid"),
                                                     NoteTarget(bundleId: "test.bad", name: "Unsafe\u{202E}"),
                                                     NoteTarget(bundleId: "test.invisible", name: "\u{200D}")])
        let picker = panel.targetPicker
        precondition(picker.isEnabled && picker.numberOfItems == 3 && picker.indexOfSelectedItem == 0)
        precondition(picker.title == "Remind me in…" && picker.item(at: 1)?.title == "Mail (current app)")
        func selectApp(_ index: Int) {
            picker.menu?.performActionForItem(at: index)
            precondition(picker.indexOfSelectedItem == index && panel.firstResponder === panel.editor)
        }
        panel.editor.string = "  Review my draft  "
        panel.editor.didChangeText()
        selectApp(1)
        selectApp(0)
        precondition(picker.title == "Remind me in…")
        selectApp(1)
        panel.cancelOperation(nil)
        controller.quickNote()
        panel.prepareTargets(current: editor, running: [editor])
        precondition(picker.selectedItem?.representedObject as? NoteTarget == mail && picker.title == "Remind me in Mail")
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(picker.title == "切换到 Mail 时提醒" && picker.item(at: 1)?.title == "Editor（当前应用）")
        NoteFixture.reply = .wrongApp
        panel.saveNote()
        precondition(!picker.isEnabled)
        waitForSave()
        precondition(panel.isVisible && panel.editor.string == "  Review my draft  " && saved == 1 && picker.isEnabled)
        precondition(NoteFixture.attempts[2]["remindIn"] as? [String: String] == ["bundleId": mail.bundleId, "name": mail.name])
        selectApp(1)
        panel.saveNote()
        waitForSave()
        precondition(NoteFixture.attempts[2]["id"] as? String != NoteFixture.attempts[3]["id"] as? String)
        precondition(NoteFixture.attempts[3]["remindIn"] as? [String: String] == ["bundleId": editor.bundleId, "name": editor.name])
        precondition(picker.selectedItem?.representedObject as? NoteTarget == editor && saved == 1)
        NoteFixture.reply = .invalidReminder
        panel.saveNote()
        waitForSave()
        precondition(panel.status.stringValue.contains("取消提醒") && panel.editor.string == "  Review my draft  ")
        precondition(NoteFixture.attempts[3] == NoteFixture.attempts[4] && saved == 1)
        NoteFixture.reply = .confirmed
        panel.saveNote()
        waitForSave()
        precondition(NoteFixture.attempts[4] == NoteFixture.attempts[5] && saved == 2)
        precondition(!panel.isVisible && panel.editor.string.isEmpty && picker.indexOfSelectedItem == 0)
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        precondition(picker.title == "Remind me in…")
        precondition(NoteFixture.attempts.allSatisfy { $0["prepare"] == nil })
        let prepare = panel.prepareButton
        func newDraft() {
            controller.quickNote()
            panel.prepareTargets(current: mail, running: [editor])
            panel.editor.string = "Draft a reply about the deadline."
            panel.editor.didChangeText()
            precondition(!prepare.isEnabled && prepare.state == .off && panel.prepareDisclosure.isHidden)
            selectApp(1)
            precondition(prepare.isEnabled && prepare.state == .off && panel.status.stringValue == "Only on this Mac")
        }
        newDraft()
        precondition(panel.performKeyEquivalent(with: key("P", code: 35, modifiers: [.command, .shift])))
        precondition(prepare.state == .on && !panel.prepareDisclosure.isHidden && !panel.status.stringValue.contains("Only on"))
        for word in ["this note", "app name", "configured model", "remote", "draft", "checklist", "question", "Apple’s on-device model"] {
            precondition(panel.prepareDisclosure.stringValue.contains(word))
        }
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(prepare.state == .on && panel.prepareDisclosure.stringValue.contains("远程") && panel.status.stringValue != "仅存本机")
        precondition(panel.prepareDisclosure.stringValue.contains("Apple 的设备端模型"))
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        selectApp(2)
        precondition(prepare.state == .off && panel.prepareDisclosure.isHidden)
        prepare.performClick(nil)
        panel.editor.string = "  \n"
        panel.editor.didChangeText()
        precondition(!prepare.isEnabled && prepare.state == .off && panel.prepareDisclosure.isHidden)
        panel.editor.string = "Prepare a checklist."
        panel.editor.didChangeText()
        precondition(prepare.isEnabled && prepare.state == .off)
        NoteFixture.reply = .full
        panel.saveNote()
        waitForSave()
        let ordinary = NoteFixture.attempts.last!
        precondition(ordinary["prepare"] == nil)
        prepare.performClick(nil)
        panel.saveNote()
        precondition(!prepare.isEnabled && !panel.prepareDisclosure.isHidden)
        waitForSave()
        let requested = NoteFixture.attempts.last!
        precondition(requested["prepare"] as? Bool == true && requested["id"] as? String != ordinary["id"] as? String)
        precondition(prepare.state == .on && panel.editor.string == "Prepare a checklist." && saved == 2)
        panel.cancelOperation(nil)
        controller.quickNote()
        panel.prepareTargets(current: mail, running: [mail])
        precondition(prepare.state == .on && picker.selectedItem?.representedObject as? NoteTarget == editor)
        NoteFixture.reply = .confirmed
        NoteFixture.preparationStatus = "unexpected"
        panel.saveNote()
        waitForSave()
        precondition(panel.isVisible && saved == 2 && prepare.state == .on && NoteFixture.attempts.last == requested)
        NoteFixture.preparationStatus = "preparing"
        panel.saveNote()
        waitForSave()
        precondition(NoteFixture.attempts.last == requested && saved == 3 && !panel.isVisible)
        precondition(prepare.state == .off && panel.prepareDisclosure.isHidden && panel.editor.string.isEmpty)
        for status in ["ready", "failed"] {
            newDraft()
            prepare.performClick(nil)
            NoteFixture.preparationStatus = status
            panel.saveNote()
            waitForSave()
            precondition(!panel.isVisible && prepare.state == .off && panel.editor.string.isEmpty)
        }
        newDraft()
        panel.saveNote()
        waitForSave()
        precondition(panel.isVisible && !panel.editor.string.isEmpty && saved == 5, "Unexpected preparation cannot confirm an ordinary note")
        prepare.performClick(nil)
        NoteFixture.preparationStatus = nil
        panel.saveNote()
        waitForSave()
        precondition(panel.isVisible && panel.status.stringValue.contains("Reminder saved") && panel.status.stringValue.contains("unavailable"))
        precondition(saved == 6 && !panel.saveButton.isEnabled && prepare.state == .off && panel.editor.string.isEmpty)
        panel.cancelOperation(nil)
        URLProtocol.unregisterClass(NoteFixture.self)
        let token = "test-'\"\\\n</script>😀"
        let authScript = OverlayController.miniAuthScript(origin: "http://127.0.0.1:8787", token: token)!
        for (origin, pathname, allowed) in [
            ("http://127.0.0.1:8787", "/mini.html", true),
            ("http://127.0.0.1:8788", "/mini.html", false),
            ("https://example.com", "/mini.html", false),
            ("http://127.0.0.1:8787.evil.example", "/mini.html", false),
            ("http://127.0.0.1:8787", "/other.html", false),
        ] {
            let context = JSContext()!
            context.evaluateScript("var window = {}; var location = {};")
            context.objectForKeyedSubscript("location").setValue(origin, forProperty: "origin")
            context.objectForKeyedSubscript("location").setValue(pathname, forProperty: "pathname")
            context.evaluateScript(authScript)
            precondition(context.exception == nil, "Native credential must be safely serialized as JavaScript")
            let value = context.objectForKeyedSubscript("window").forProperty("__echoLocalToken")!
            precondition(allowed ? value.toString() == token : value.isUndefined, "Native credential must be restricted to the exact mini origin and path")
        }
        precondition(OverlayController.miniAuthScript(origin: "http://127.0.0.1:8787", token: "") == nil)
        for raw in ["http://127.0.0.1:8787/?conv=test", "https://example.com/source"] {
            precondition(OverlayController.browserURL(URL(string: raw))?.absoluteString == raw, "HTTP(S) links should open in the browser")
        }
        for raw in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hello", "echo://test"] {
            precondition(OverlayController.browserURL(URL(string: raw)) == nil, "Non-web link schemes must be rejected")
        }
        let bubble = Bubble(id: "test", scenario: "code", topic: "test", text: "test", why: "")

        let opened = BubbleCard(bubble: bubble)
        var opens = 0
        var expires = 0
        opened.onOpen = { opens += 1 }
        opened.onSelfDismiss = { expires += 1 }
        opened.perform(NSSelectorFromString("openTapped"))
        opened.perform(NSSelectorFromString("openTapped"))
        opened.expire()
        precondition(opens == 1 && expires == 0, "Opening a card must resolve it once and prevent expiry")

        let dismissed = BubbleCard(bubble: bubble)
        var dismissals = 0
        dismissed.onDismiss = { reason in precondition(reason == "menu_bubble"); dismissals += 1 }
        dismissed.onSelfDismiss = { expires += 1 }
        dismissed.perform(NSSelectorFromString("dismissTapped"))
        dismissed.perform(NSSelectorFromString("dismissTapped"))
        dismissed.expire()
        precondition(dismissals == 1 && expires == 0, "Dismissing a card must resolve it once and prevent expiry")

        let mistimed = BubbleCard(bubble: bubble)
        var reasons = [String]()
        mistimed.onDismiss = { reasons.append($0) }
        mistimed.onSelfDismiss = { expires += 1 }
        mistimed.perform(NSSelectorFromString("wrongTimeTapped"))
        mistimed.perform(NSSelectorFromString("dismissTapped"))
        mistimed.expire()
        precondition(reasons == ["wrong_time"] && expires == 0)

        let hovered = BubbleCard(bubble: bubble)
        hovered.onSelfDismiss = { expires += 1 }
        let enter = NSEvent.enterExitEvent(
            with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil
        )!
        let exit = NSEvent.enterExitEvent(
            with: .mouseExited, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil
        )!
        hovered.mouseEntered(with: enter)
        RunLoop.current.run(until: Date().addingTimeInterval(12.2))
        precondition(expires == 0, "A hovered card must stay visible past the normal timeout")
        hovered.mouseExited(with: exit)
        RunLoop.current.run(until: Date().addingTimeInterval(12.2))
        precondition(expires == 1, "A card must resume auto-hide after the pointer leaves")
        hovered.expire()
        precondition(expires == 1, "An expired card must not send duplicate feedback")
        print("Companion UI regressions passed, including Quick Note shortcuts, safe retries and screen privacy.")
    }
}
