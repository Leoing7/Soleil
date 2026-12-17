import Foundation

/// Splits a byte stream into lines. Not thread-safe; guard with a lock.
struct LineAccumulator {
    static let maxLineLength = 64 * 1024

    private let discardOversizedLines: Bool
    private var buffer = Data()
    private var discardingLine = false

    init(discardOversizedLines: Bool = false) {
        self.discardOversizedLines = discardOversizedLines
    }

    /// Appends bytes and returns every completed line (without the newline).
    mutating func append(_ data: Data) -> [String] {
        buffer.append(data)
        var lines: [String] = []
        var lineStart = buffer.startIndex
        var index = buffer.startIndex
        while index < buffer.endIndex {
            if buffer[index] == 0x0A {
                if !discardOversizedLines || (!discardingLine && index - lineStart <= Self.maxLineLength) {
                    lines.append(Self.decode(buffer[lineStart..<index]))
                }
                discardingLine = false
                lineStart = buffer.index(after: index)
            }
            index = buffer.index(after: index)
        }
        if lineStart > buffer.startIndex {
            buffer.removeSubrange(buffer.startIndex..<lineStart)
        }
        if discardingLine || buffer.count > Self.maxLineLength {
            if discardOversizedLines {
                discardingLine = true
            } else {
                lines.append(Self.decode(buffer))
            }
            buffer.removeAll()
        }
        return lines
    }

    /// Returns the unterminated remainder, if any.
    mutating func flush() -> [String] {
        guard !buffer.isEmpty else { return [] }
        defer { buffer.removeAll() }
        return [Self.decode(buffer)]
    }

    static func decode(_ bytes: Data) -> String {
        var line = String(decoding: bytes, as: UTF8.self)
        if line.hasSuffix("\r") { line.removeLast() }
        return line
    }
}

/// Keeps the most recent `capacity` elements.
struct RingBuffer<Element> {
    let capacity: Int
    private var storage: [Element] = []
    private var head = 0

    init(capacity: Int) {
        precondition(capacity > 0)
        self.capacity = capacity
        storage.reserveCapacity(capacity)
    }

    mutating func append(_ element: Element) {
        if storage.count < capacity {
            storage.append(element)
        } else {
            storage[head] = element
            head = (head + 1) % capacity
        }
    }

    var elements: [Element] {
        guard storage.count == capacity, head > 0 else { return storage }
        return Array(storage[head...]) + Array(storage[..<head])
    }
}
