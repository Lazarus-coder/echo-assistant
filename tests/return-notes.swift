import AppKit

// swiftc menubar/{EchoBar,CompanionOverlay,ReturnNotes}.swift tests/return-notes.swift -o /tmp/echo-return-test
private final class Notes: URLProtocol {
    static var ids = [UUID().uuidString.lowercased()]
    static let target = ["bundleId": "org.example.Safari", "name": "Safari"]
    static let text = "Check the renewal price before paying."
    static var canPrompt = true
    static var failDelete = false
    static var preparation: [String: String]?
    static var indexes = 0, reads = 0, stops = 0

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        precondition(url.host == "127.0.0.1" && url.port == 1 && url.query == nil)
        precondition(request.value(forHTTPHeaderField: "x-echo-local") == "sample-token")
        let result: [String: Any]
        switch (request.httpMethod!, url.path) {
        case ("GET", "/api/notes/reminders"):
            Self.indexes += 1
            result = ["canPrompt": Self.canPrompt, "reminders": Self.ids.map { ["id": $0, "remindIn": Self.target] as [String: Any] }]
        case ("GET", "/api/notes/" + url.lastPathComponent) where Self.ids.contains(url.lastPathComponent):
            Self.reads += 1
            var note: [String: Any] = ["id": url.lastPathComponent, "remindIn": Self.target, "text": Self.text]
            note["preparation"] = Self.preparation
            result = ["note": note]
        case ("DELETE", let path) where path.hasSuffix("/reminder"):
            let id = url.deletingLastPathComponent().lastPathComponent
            precondition(path == "/api/notes/" + id + "/reminder" && Self.ids.contains(id))
            precondition(request.value(forHTTPHeaderField: "x-echo-request") == "echo")
            Self.stops += 1
            if !Self.failDelete { Self.ids.removeAll { $0 == id } }
            result = ["ok": !Self.failDelete]
        default: fatalError("Unexpected note request")
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: result))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@main
struct ReturnNotesTest {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try "sample-token".write(to: root.appendingPathComponent("local.token"), atomically: true, encoding: .utf8)
        setenv("ECHO_DATA_DIR", root.path, 1)
        setenv("ECHO_PORT", "1", 1)
        _ = NSApplication.shared
        menuLanguage = "en"
        precondition(URLProtocol.registerClass(Notes.self))
        defer { URLProtocol.unregisterClass(Notes.self) }
        let controller = Controller()
        let panel = controller.returnNotes
        var current = "org.example.Safari"
        panel.frontmost = { current }
        func run(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
        func wait(_ condition: () -> Bool, line: UInt = #line) {
            let deadline = Date().addingTimeInterval(4)
            while !condition() && Date() < deadline { run(0.01) }
            precondition(condition(), "Timed out", line: line)
        }
        func change(_ bundle: String) {
            current = bundle
            NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.didActivateApplicationNotification, object: nil)
        }
        func comeBack() { change("org.example.Other"); change("org.example.safari") }
        panel.refresh()
        wait { Notes.indexes == 1 }
        run(0.1)
        change(current)
        run(1.65)
        precondition(!panel.isVisible && Notes.indexes == 1)
        comeBack()
        run(0.1)
        change("org.example.Other")
        run(1.6)
        precondition(!panel.isVisible && Notes.indexes == 1, "A quick switch should do no work")
        Notes.canPrompt = false
        comeBack()
        wait { Notes.indexes == 2 }
        run(0.1)
        precondition(!panel.isVisible && Notes.reads == 0)
        Notes.canPrompt = true
        let old = controller.captureGeneration
        comeBack()
        wait { panel.isVisible }
        precondition(!panel.isKeyWindow && panel.heading.stringValue == "A note for Safari")
        precondition(Notes.reads == 0 && panel.note.string.isEmpty && !controller.canShareCapture(controller.captureGeneration))
        panel.later.performClick(nil)
        precondition(!panel.isVisible && Notes.stops == 0 && !controller.canShareCapture(old))
        precondition(controller.canShareCapture(controller.captureGeneration))
        change(current)
        run(1.65)
        precondition(!panel.isVisible && Notes.indexes == 3)
        comeBack()
        wait { panel.isVisible }
        panel.primary.performClick(nil)
        change("org.example.Other")
        run(0.2)
        precondition(!panel.isVisible && panel.note.string.isEmpty, "Late responses must not reveal text")
        comeBack()
        wait { panel.isVisible }
        panel.primary.performClick(nil)
        wait { panel.note.string == Notes.text }
        precondition(panel.primary.title == "Done" && !controller.canShareCapture(controller.captureGeneration))
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(panel.primary.title == "完成" && panel.later.title == "下次提醒")
        change("org.example.Other")
        precondition(panel.note.string.isEmpty && !panel.isVisible && Notes.stops == 0)
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        Notes.ids += [UUID().uuidString.lowercased(), UUID().uuidString.lowercased()]
        comeBack()
        wait { panel.isVisible }
        precondition(panel.heading.stringValue == "3 notes for Safari")
        panel.primary.performClick(nil)
        wait { panel.note.string == Notes.text }
        precondition(panel.later.title == "Skip for now")
        let deferred = Notes.ids[0]
        panel.later.performClick(nil)
        precondition(panel.heading.stringValue == "2 notes for Safari" && Notes.stops == 0 && panel.note.string.isEmpty)
        panel.primary.performClick(nil)
        wait { panel.note.string == Notes.text }
        Notes.failDelete = true
        panel.primary.performClick(nil)
        wait { panel.primary.isEnabled && Notes.stops == 1 }
        precondition(panel.note.string == Notes.text && panel.heading.stringValue.contains("Couldn’t stop"))
        Notes.failDelete = false
        panel.primary.performClick(nil)
        wait { Notes.stops == 2 && panel.note.string.isEmpty }
        precondition(panel.isVisible && Notes.ids.count == 2 && panel.primary.title == "Show note")
        run(0.1)
        panel.primary.performClick(nil)
        wait { panel.note.string == Notes.text }
        panel.primary.performClick(nil)
        change("org.example.Other")
        wait { Notes.stops == 3 && Notes.ids == [deferred] }
        run(0.2)
        precondition(!panel.isVisible && panel.note.string.isEmpty)
        let draft = "Could you confirm the renewal price?"
        Notes.preparation = ["status": "preparing"]
        let reads = Notes.reads
        comeBack()
        wait { panel.isVisible }
        precondition(Notes.reads == reads && panel.copyButton.isHidden && panel.note.string.isEmpty)
        panel.primary.performClick(nil)
        wait { panel.note.string.contains("preparing") }
        precondition(panel.note.string.contains(Notes.text) && panel.copyButton.isHidden)
        Notes.preparation = ["status": "ready", "kind": "draft", "text": draft]
        wait { panel.note.string.contains(draft) }
        precondition(panel.note.string.contains(Notes.text) && panel.heading.stringValue == "Echo’s draft · Safari")
        precondition(panel.copyButton.title == "Copy draft" && !panel.copyButton.isHidden)
        precondition(panel.later.frame.maxX < panel.copyButton.frame.minX)
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        panel.copyPreparedText(to: board)
        precondition(board.string(forType: .string) == draft)
        controller.applyProfileLanguage(["ok": true, "language": "zh-CN"])
        precondition(panel.heading.stringValue == "Echo 的草稿 · Safari" && panel.note.string.contains("你的随手记"))
        controller.applyProfileLanguage(["ok": true, "language": "en"])
        panel.checkVisit(now: Date().addingTimeInterval(121))
        precondition(!panel.isVisible && panel.note.string.isEmpty && panel.copyButton.isHidden && Notes.stops == 3)
        board.clearContents()
        panel.copyPreparedText(to: board)
        precondition(board.string(forType: .string) == nil)
        Notes.preparation = ["status": "failed"]
        comeBack()
        wait { panel.isVisible }
        panel.primary.performClick(nil)
        wait { panel.note.string.contains("couldn’t prepare") }
        precondition(panel.note.string.contains(Notes.text) && panel.copyButton.isHidden)
        panel.dismiss()
        Notes.preparation = ["status": "preparing"]
        comeBack()
        wait { panel.isVisible }
        panel.primary.performClick(nil)
        wait { panel.note.string.contains("preparing") }
        change("org.example.Other")
        let afterDismissal = Notes.reads
        run(1.2)
        precondition(panel.note.string.isEmpty && Notes.reads == afterDismissal)
        // A change to the server's revision also invalidates a hidden panel.
        Notes.ids.removeAll()
        panel.refresh(force: true)
        run(0.2)
        let before = Notes.indexes
        comeBack()
        panel.refresh()
        run(1.65)
        precondition(Notes.indexes == before && !panel.isVisible, "No activity after the last reminder is stopped")
        print("App return checks passed")
    }
}
