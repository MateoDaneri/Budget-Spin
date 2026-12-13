import Foundation
import PDFKit

private let maxPdfBytes = 4_194_304
private let maxPages = 5
private let maxTotalChars = 40_000
private let lineYTolerance: CGFloat = 3.0
private let segmentGapThreshold: CGFloat = 18.0

private struct TextSegment: Encodable {
    let page: Int
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let text: String
}

private struct ExtractedDocument: Encodable {
    let pageWidth: Double
    let pageHeight: Double
    let segments: [TextSegment]
}

private struct WordItem {
    let origIndex: Int
    let minX: CGFloat
    let maxX: CGFloat
    let minY: CGFloat
    let maxY: CGFloat
    let midY: CGFloat
    let text: String
}

private func fail(_ message: String) -> Never {
    if let data = "\(message)\n".data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
    exit(2)
}

private func round2(_ value: CGFloat) -> Double {
    (Double(value) * 100.0).rounded() / 100.0
}

private func readBoundedStdin() -> Data {
    let stdin = FileHandle.standardInput
    var data = Data()
    let chunkSize = 65_536
    while data.count <= maxPdfBytes {
        let chunk = stdin.readData(ofLength: chunkSize)
        if chunk.isEmpty {
            break
        }
        data.append(chunk)
        if data.count > maxPdfBytes {
            fail("PDF exceeds maximum allowed size.")
        }
    }
    if data.isEmpty {
        fail("Empty PDF input.")
    }
    return data
}

private func hasPdfHeader(_ data: Data) -> Bool {
    let prefix: [UInt8] = [0x25, 0x50, 0x44, 0x46, 0x2D] // %PDF-
    guard data.count >= prefix.count else { return false }
    return data.prefix(prefix.count).elementsEqual(prefix)
}

private func normalizeSegmentText(_ raw: String) -> String {
    let components = raw.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
    return components.joined(separator: " ")
}

private func isWhitespaceCodeUnit(_ unit: unichar) -> Bool {
    guard let scalar = UnicodeScalar(unit) else { return false }
    return CharacterSet.whitespacesAndNewlines.contains(scalar)
}

private func extractSegments(from page: PDFPage, pageNumber: Int, bounds: CGRect, runningCharCount: inout Int) -> [TextSegment] {
    guard let pageString = page.string else {
        return []
    }
    let nsString = pageString as NSString
    let count = nsString.length
    runningCharCount += count
    if runningCharCount > maxTotalChars {
        fail("PDF text exceeds maximum character bound.")
    }

    guard let fullSelection = page.selection(for: bounds) else {
        return []
    }

    var words: [WordItem] = []
    let origin = bounds.origin

    // Use PDFSelection ranges + page.selection(for: NSRange) so indices stay strictly
    // aligned with PDFKit's text range space (avoiding characterBounds(at:) newline drift).
    for lineSel in fullSelection.selectionsByLine() {
        let rangeCount = lineSel.numberOfTextRanges(on: page)
        for rIdx in 0..<rangeCount {
            let range = lineSel.range(at: rIdx, on: page)
            if range.location == NSNotFound || range.length <= 0 {
                continue
            }
            let rangeEnd = min(count, range.location + range.length)
            var cursor = range.location
            while cursor < rangeEnd {
                while cursor < rangeEnd && isWhitespaceCodeUnit(nsString.character(at: cursor)) {
                    cursor += 1
                }
                let wordStart = cursor
                while cursor < rangeEnd && !isWhitespaceCodeUnit(nsString.character(at: cursor)) {
                    cursor += 1
                }
                let wordLen = cursor - wordStart
                if wordLen <= 0 {
                    continue
                }
                let wordRange = NSRange(location: wordStart, length: wordLen)
                guard let wordSel = page.selection(for: wordRange) else {
                    continue
                }
                let rect = wordSel.bounds(for: page)
                if rect.isNull || rect.isInfinite || (rect.width <= 0 && rect.height <= 0) {
                    continue
                }
                let rawWord = wordSel.string ?? nsString.substring(with: wordRange)
                let cleanWord = normalizeSegmentText(rawWord)
                if cleanWord.isEmpty {
                    continue
                }
                let normMinX = rect.minX - origin.x
                let normMaxX = rect.maxX - origin.x
                let normMinY = rect.minY - origin.y
                let normMaxY = rect.maxY - origin.y
                words.append(WordItem(
                    origIndex: wordStart,
                    minX: normMinX,
                    maxX: normMaxX,
                    minY: normMinY,
                    maxY: normMaxY,
                    midY: (normMinY + normMaxY) * 0.5,
                    text: cleanWord
                ))
            }
        }
    }

    // Group words into horizontal lines by midY tolerance.
    var lines: [[WordItem]] = []
    var lineMidYs: [CGFloat] = []

    for word in words {
        var matchedLine: Int?
        for i in 0..<lineMidYs.count {
            if abs(word.midY - lineMidYs[i]) <= lineYTolerance {
                matchedLine = i
                break
            }
        }
        if let idx = matchedLine {
            lines[idx].append(word)
            let n = CGFloat(lines[idx].count)
            lineMidYs[idx] = ((lineMidYs[idx] * (n - 1)) + word.midY) / n
        } else {
            lines.append([word])
            lineMidYs.append(word.midY)
        }
    }

    var keyedSegments: [(lineY: Double, seg: TextSegment)] = []
    for lineIdx in 0..<lines.count {
        var line = lines[lineIdx]
        let canonicalLineY = round2(lineMidYs[lineIdx])
        line.sort { a, b in
            if a.minX != b.minX { return a.minX < b.minX }
            return a.origIndex < b.origIndex
        }
        var current: [WordItem] = []

        func flushCurrent() {
            guard let first = current.first else { return }
            var minX = first.minX
            var maxX = first.maxX
            var minY = first.minY
            var maxY = first.maxY
            var parts: [String] = [first.text]
            for i in 1..<current.count {
                let cur = current[i]
                minX = min(minX, cur.minX)
                maxX = max(maxX, cur.maxX)
                minY = min(minY, cur.minY)
                maxY = max(maxY, cur.maxY)
                parts.append(cur.text)
            }
            let normalized = normalizeSegmentText(parts.joined(separator: " "))
            if !normalized.isEmpty {
                keyedSegments.append((
                    lineY: canonicalLineY,
                    seg: TextSegment(
                        page: pageNumber,
                        x: round2(minX),
                        y: round2(minY),
                        w: round2(max(0, maxX - minX)),
                        h: round2(max(0, maxY - minY)),
                        text: normalized
                    )
                ))
            }
            current.removeAll(keepingCapacity: true)
        }

        for word in line {
            if let prev = current.last {
                let gap = word.minX - prev.maxX
                if gap >= segmentGapThreshold {
                    flushCurrent()
                }
            }
            current.append(word)
        }
        flushCurrent()
    }

    // Strict weak ordering: canonical lineY descending, then x ascending.
    keyedSegments.sort { a, b in
        if a.lineY != b.lineY {
            return a.lineY > b.lineY
        }
        if a.seg.x != b.seg.x {
            return a.seg.x < b.seg.x
        }
        return a.seg.text < b.seg.text
    }
    return keyedSegments.map { $0.seg }
}

let pdfData = readBoundedStdin()
guard hasPdfHeader(pdfData) else {
    fail("Input does not start with %PDF-.")
}
guard let doc = PDFDocument(data: pdfData) else {
    fail("Could not open PDF document.")
}
if doc.isLocked {
    fail("Locked PDF documents are not supported.")
}
let pageCount = doc.pageCount
if pageCount < 1 || pageCount > maxPages {
    fail("PDF page count out of supported range.")
}

private var pageWidth: CGFloat = 0
private var pageHeight: CGFloat = 0
private var allSegments: [TextSegment] = []
private var totalChars = 0

for index in 0..<pageCount {
    guard let page = doc.page(at: index) else {
        fail("Missing PDF page.")
    }
    if page.rotation != 0 {
        fail("Rotated PDF pages are not supported.")
    }
    let bounds = page.bounds(for: .cropBox)
    if bounds.width <= 0 || bounds.height <= 0 {
        fail("Invalid PDF page bounds.")
    }
    if index == 0 {
        pageWidth = bounds.width
        pageHeight = bounds.height
    }
    let pageSegments = extractSegments(from: page, pageNumber: index + 1, bounds: bounds, runningCharCount: &totalChars)
    allSegments.append(contentsOf: pageSegments)
}

private let output = ExtractedDocument(
    pageWidth: round2(pageWidth),
    pageHeight: round2(pageHeight),
    segments: allSegments
)

let encoder = JSONEncoder()
encoder.outputFormatting = [.sortedKeys]
do {
    let encoded = try encoder.encode(output)
    FileHandle.standardOutput.write(encoded)
    FileHandle.standardOutput.write(Data([0x0A]))
} catch {
    fail("Failed to encode extracted PDF JSON.")
}
