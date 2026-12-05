import Foundation
import Vision
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.recognitionLanguages = ["en-US"]
try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([request])
let lines = request.results!.compactMap { observation -> [String: Any]? in
    guard let text = observation.topCandidates(1).first?.string else { return nil }
    let b = observation.boundingBox
    return ["text": text, "x": b.midX, "y": 1 - b.midY]
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: lines))
