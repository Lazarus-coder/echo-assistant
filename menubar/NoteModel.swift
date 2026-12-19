import Foundation
#if canImport(FoundationModels) && arch(arm64)
import FoundationModels
#endif

// One request per process. Only a validated result may leave on stdout.
@main
enum NoteModel {
    static func main() async {
        #if canImport(FoundationModels) && arch(arm64)
        if #available(macOS 26.0, *) {
            do {
                if let output = try await prepare() {
                    try FileHandle.standardOutput.write(contentsOf: output)
                    return
                }
            } catch {
                // Errors, including refusals, can contain private input or generated text.
            }
            exit(EXIT_FAILURE)
        }
        #endif
        exit(EX_UNAVAILABLE)
    }

    #if canImport(FoundationModels) && arch(arm64)
    @available(macOS 26.0, *)
    private static func prepare() async throws -> Data? {
        let limit = 64 * 1024
        var data = Data()
        while let chunk = try FileHandle.standardInput.read(upToCount: limit + 1 - data.count), !chunk.isEmpty {
            data.append(chunk)
            guard data.count <= limit else { return nil }
        }
        let input = try JSONDecoder().decode([String: String].self, from: data)
        let ahead = input["mode"] == "ahead"
        guard input.count == (ahead ? 3 : 2),
              let instruction = input["instruction"], !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let prompt = input["prompt"], !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        guard SystemLanguageModel.default.isAvailable else { exit(EX_UNAVAILABLE) }

        // The schema is also visible to the model. Match the trusted instructions,
        // so an English schema cannot steer a Chinese project into an English reply.
        let chinese = instruction.range(of: #"\p{Han}"#, options: .regularExpression) != nil
        let decision, kindHint, textHint: String
        if chinese {
            decision = ahead ? "只有用户必须先做决定时才为 true，此时跳过。" : "用户必须先做决定时才为 true，此时只问一个问题。"
            kindHint = ahead ? "沟通选 draft，任务选 checklist，不确定选 skip。" : "沟通选 draft，任务选 checklist，缺少关键信息选 question。"
            textHint = "正文使用简体中文。消息不含标题或署名。清单每行一步，共两到四步。"
        } else {
            decision = ahead ? "True if a decision is needed before producing useful work. In that case skip." : "True only if the note explicitly says the user still has to make a choice. If true, ask them one question instead of drafting."
            kindHint = ahead ? "Draft for a message, checklist for a task, skip for uncertainty." : "Draft for a message, checklist for a task, question for an essential missing detail."
            textHint = "Ready-to-use plain text without headings. Put each checklist step on its own line."
        }
        let kinds = ahead ? ["draft", "checklist", "skip"] : ["draft", "checklist", "question"]
        let schema = try GenerationSchema(root: .init(name: "Preparation", properties: [
            .init(name: "needsDecision", description: decision, schema: .init(type: Bool.self)),
            .init(name: "kind", description: kindHint, schema: .init(name: "Kind", anyOf: kinds)),
            .init(name: "text", description: textHint, schema: .init(type: String.self)),
        ]), dependencies: [])
        let session = LanguageModelSession(instructions: instruction)
        let response = try await session.respond(to: prompt, schema: schema,
                                                 options: .init(sampling: .greedy, maximumResponseTokens: 420))
        guard response.content.isComplete else { return nil }
        let needsDecision = try response.content.value(Bool.self, forProperty: "needsDecision")
        let kind = try response.content.value(String.self, forProperty: "kind")
        if ahead && (kind == "skip" || needsDecision) {
            return try JSONEncoder().encode(["kind": "skip", "text": ""])
        }
        guard !needsDecision || kind == "question" else { return nil }
        let text = try response.content.value(String.self, forProperty: "text").trimmingCharacters(in: .whitespacesAndNewlines)
        guard kinds.contains(kind), (1...1200).contains(text.utf16.count),
              !text.unicodeScalars.contains(where: { $0.properties.isBidiControl ||
                  ($0.properties.generalCategory == .control && $0 != "\n" && $0 != "\t") }) else { return nil }
        return try JSONEncoder().encode(["kind": kind, "text": text])
    }
    #endif
}
