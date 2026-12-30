import Foundation

struct OcrBBox: Decodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct OcrWordResult: Decodable {
    let text: String
    let bbox: OcrBBox
}

struct OcrLineResult: Decodable {
    let text: String
    let block_id: Int
    let bbox: OcrBBox?
    let words: [OcrWordResult]
}

struct OcrResponse: Decodable {
    let id: Int?
    let ok: Bool
    let text: String?
    let error: String?
    let lines: [OcrLineResult]?
}

/// Manages a long-lived `python3 -m core.daemon --serve` process over stdin/stdout JSON lines
/// so Chrome's ScreenAI library stays warm in memory for instant OCR.
final class OcrClient {
    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutPipe: Pipe?
    private var nextId = 1
    private var buffer = Data()
    private var pending: [Int: (Result<OcrResponse, Error>) -> Void] = [:]
    private let queue = DispatchQueue(label: "io.github.khakan.screenlens.ocrclient")

    private func resolveRepoRoot() -> URL? {
        if let envRoot = ProcessInfo.processInfo.environment["SCREENLENS_ROOT"] {
            let url = URL(fileURLWithPath: envRoot)
            if FileManager.default.fileExists(atPath: url.appendingPathComponent("core/daemon.py").path) {
                return url
            }
        }

        // Walk upward from current directory and executable path to locate `core/daemon.py`.
        var candidates: [URL] = [
            URL(fileURLWithPath: FileManager.default.currentDirectoryPath),
            Bundle.main.bundleURL,
            Bundle.main.executableURL?.deletingLastPathComponent(),
        ].compactMap { $0 }

        if let res = Bundle.main.resourceURL {
            candidates.insert(res, at: 0)
        }

        for start in candidates {
            var cur = start
            for _ in 0..<8 {
                if FileManager.default.fileExists(atPath: cur.appendingPathComponent("core/daemon.py").path) {
                    return cur
                }
                let parent = cur.deletingLastPathComponent()
                if parent.path == cur.path { break }
                cur = parent
            }
        }
        return nil
    }

    private func ensureRunning() throws {
        if let proc = process, proc.isRunning {
            return
        }

        guard let repoRoot = resolveRepoRoot() else {
            throw NSError(
                domain: "ScreenLens",
                code: 1,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "Could not locate ScreenLens core/daemon.py. Set SCREENLENS_ROOT or run from the repo."
                ]
            )
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        proc.arguments = ["python3", "-m", "core.daemon", "--serve"]
        proc.currentDirectoryURL = repoRoot

        var env = ProcessInfo.processInfo.environment
        env["PYTHONPATH"] = repoRoot.path
        env["PYTHONUNBUFFERED"] = "1"
        proc.environment = env

        let inPipe = Pipe()
        let outPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                self?.queue.async { self?.handleExit("OCR daemon closed stdout.") }
                return
            }
            self?.queue.async { self?.handleOutput(data) }
        }

        proc.terminationHandler = { [weak self] _ in
            self?.queue.async { self?.handleExit("OCR daemon exited unexpectedly.") }
        }

        try proc.run()
        self.process = proc
        self.stdinPipe = inPipe
        self.stdoutPipe = outPipe
    }

    private func handleOutput(_ data: Data) {
        buffer.append(data)
        while let newlineIndex = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer.subdata(in: 0..<newlineIndex)
            buffer.removeSubrange(0...newlineIndex)
            guard !lineData.isEmpty else { continue }
            do {
                let resp = try JSONDecoder().decode(OcrResponse.self, from: lineData)
                if let id = resp.id, let completion = pending.removeValue(forKey: id) {
                    if resp.ok {
                        completion(.success(resp))
                    } else {
                        let err = NSError(
                            domain: "ScreenLens",
                            code: 2,
                            userInfo: [NSLocalizedDescriptionKey: resp.error ?? "Unknown OCR error"]
                        )
                        completion(.failure(err))
                    }
                }
            } catch {
                NSLog("[ScreenLens] Failed to decode daemon response: \(error)")
            }
        }
    }

    private func handleExit(_ reason: String) {
        process = nil
        stdinPipe = nil
        stdoutPipe = nil
        buffer.removeAll()
        let err = NSError(domain: "ScreenLens", code: 3, userInfo: [NSLocalizedDescriptionKey: reason])
        for (_, cb) in pending {
            cb(.failure(err))
        }
        pending.removeAll()
    }

    func ocrRegion(
        imagePath: String,
        crop: CGRect,
        stageSize: CGSize,
        mode: String,
        completion: @escaping (Result<OcrResponse, Error>) -> Void
    ) {
        queue.async {
            do {
                try self.ensureRunning()
            } catch {
                DispatchQueue.main.async { completion(.failure(error)) }
                return
            }

            let id = self.nextId
            self.nextId += 1

            let payload: [String: Any] = [
                "id": id,
                "cmd": "ocr",
                "image_path": imagePath,
                "crop": [
                    "x": crop.origin.x,
                    "y": crop.origin.y,
                    "width": crop.size.width,
                    "height": crop.size.height,
                ],
                "stage_size": [
                    "width": stageSize.width,
                    "height": stageSize.height,
                ],
                "mode": mode,
            ]

            do {
                var wire = try JSONSerialization.data(withJSONObject: payload)
                wire.append(0x0A)
                self.pending[id] = { result in
                    DispatchQueue.main.async { completion(result) }
                }
                self.stdinPipe?.fileHandleForWriting.write(wire)
            } catch {
                self.pending.removeValue(forKey: id)
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    func shutdown() {
        queue.async {
            if let data = "{\"id\":0,\"cmd\":\"quit\"}\n".data(using: .utf8) {
                self.stdinPipe?.fileHandleForWriting.write(data)
            }
            self.process?.terminate()
            self.handleExit("App shutting down.")
        }
    }
}
