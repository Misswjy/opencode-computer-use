import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import VideoToolbox

private struct StreamFailure: Error {
    let code: String
    let reason: String
}

private final class Output {
    private let lock = NSLock()
    private var binaryStarted = false

    func fail(_ code: String, _ reason: String) -> Never {
        if binaryStarted {
            FileHandle.standardError.write(Data("stream failed: \(code): \(reason)\n".utf8))
            exit(1)
        }
        let data = try! JSONSerialization.data(withJSONObject: ["code": code, "reason": reason])
        var line = data
        line.append(0x0a)
        lock.lock()
        FileHandle.standardOutput.write(line)
        lock.unlock()
        exit(1)
    }

    func message(_ type: UInt8, _ payload: Data) {
        binaryStarted = true
        let length = UInt32(payload.count + 1)
        var frame = Data(capacity: 4 + Int(length))
        frame.append(UInt8((length >> 24) & 0xff))
        frame.append(UInt8((length >> 16) & 0xff))
        frame.append(UInt8((length >> 8) & 0xff))
        frame.append(UInt8(length & 0xff))
        frame.append(type)
        frame.append(payload)
        lock.lock()
        do {
            try FileHandle.standardOutput.write(contentsOf: frame)
        } catch {
            exit(1)
        }
        lock.unlock()
    }

    func json(_ type: UInt8, _ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        message(type, data)
    }
}

private func fitDimensions(_ sourceWidth: CGFloat, _ sourceHeight: CGFloat, _ maxWidth: Int, _ maxHeight: Int) -> (Int, Int) {
    guard sourceWidth > 0, sourceHeight > 0 else { return (maxWidth & ~1, maxHeight & ~1) }
    let ratio = min(CGFloat(maxWidth) / sourceWidth, CGFloat(maxHeight) / sourceHeight, 1)
    let width = max(2, Int((sourceWidth * ratio).rounded(.down)) & ~1)
    let height = max(2, Int((sourceHeight * ratio).rounded(.down)) & ~1)
    return (width, height)
}

private final class H264Encoder {
    private let output: Output
    private let width: Int
    private let height: Int
    private let fps: Int
    private var session: VTCompressionSession?
    private let stateLock = NSLock()
    private var forceKey = false
    private var lastFormat: CMFormatDescription?

    init(width: Int, height: Int, fps: Int, bitrateKbps: Int, output: Output) throws {
        self.output = output
        self.width = width
        self.height = height
        self.fps = fps
        var created: VTCompressionSession?
        let attributes = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange] as CFDictionary
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault, width: Int32(width), height: Int32(height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: nil,
            imageBufferAttributes: attributes, compressedDataAllocator: nil,
            outputCallback: encoderCallback, refcon: Unmanaged.passUnretained(self).toOpaque(),
            compressionSessionOut: &created
        )
        guard status == noErr, let created else {
            throw StreamFailure(code: "stream_unavailable", reason: "无法创建 VideoToolbox H.264 编码会话（\(status)）。")
        }
        session = created
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: max(1, fps)))
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 1))
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrateKbps * 1000))
        let limits = [NSNumber(value: bitrateKbps * 1000 / 8), NSNumber(value: 1)] as CFArray
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
        VTCompressionSessionPrepareToEncodeFrames(created)
    }

    deinit {
        if let session {
            VTCompressionSessionInvalidate(session)
        }
    }

    func requestKeyframe() {
        stateLock.lock()
        forceKey = true
        stateLock.unlock()
    }

    func setBitrate(kbps: Int) {
        let clamped = min(12_000, max(200, kbps))
        guard let session else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: clamped * 1000))
        let limits = [NSNumber(value: clamped * 1000 / 8), NSNumber(value: 1)] as CFArray
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
    }

    func encode(pixelBuffer: CVPixelBuffer, pts: CMTime) {
        guard let session else { return }
        stateLock.lock()
        let key = forceKey
        forceKey = false
        stateLock.unlock()
        var properties: CFDictionary?
        if key {
            properties = [kVTEncodeFrameOptionKey_ForceKeyFrame as String: kCFBooleanTrue] as CFDictionary
        }
        let status = VTCompressionSessionEncodeFrame(
            session, imageBuffer: pixelBuffer, presentationTimeStamp: pts, duration: .invalid,
            frameProperties: properties, sourceFrameRefcon: nil, infoFlagsOut: nil
        )
        if status != noErr {
            FileHandle.standardError.write(Data("encode failed: \(status)\n".utf8))
        }
    }

    fileprivate func handle(status: OSStatus, sampleBuffer: CMSampleBuffer?) {
        guard status == noErr, let sampleBuffer, sampleBuffer.isValid,
              let format = CMSampleBufferGetFormatDescription(sampleBuffer),
              let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        stateLock.lock()
        let formatChanged = lastFormat == nil || !CFEqual(format, lastFormat!)
        if formatChanged { lastFormat = format }
        stateLock.unlock()
        if formatChanged {
            sendParameterSets(format)
        }
        var length = 0
        var pointer: UnsafeMutablePointer<Int8>?
        let result = CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &pointer)
        guard result == kCMBlockBufferNoErr, let pointer, length > 0 else { return }
        let avcc = Data(bytes: pointer, count: length)
        let pts = CMSampleBufferGetOutputPresentationTimeStamp(sampleBuffer)
        let micros = max(0, pts.convertScale(1_000_000, method: .roundTowardZero).value)
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]]
        let notSync = attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false
        var payload = Data(capacity: 9 + avcc.count)
        var timestamp = UInt64(micros).bigEndian
        withUnsafeBytes(of: &timestamp) { payload.append(contentsOf: $0) }
        payload.append(notSync ? 0 : 1)
        payload.append(avcc)
        output.message(2, payload)
    }

    private func sendParameterSets(_ format: CMFormatDescription) {
        var count = 0
        var headerLength: Int32 = 0
        let countStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
            parameterSetCountOut: &count, nalUnitHeaderLengthOut: &headerLength
        )
        guard countStatus == noErr, count > 0 else { return }
        var sets: [String] = []
        for index in 0..<count {
            var pointer: UnsafePointer<UInt8>?
            var size = 0
            let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil
            )
            guard status == noErr, let pointer, size > 0 else { continue }
            sets.append(Data(bytes: pointer, count: size).base64EncodedString())
        }
        if !sets.isEmpty {
            output.json(3, ["parameterSets": sets])
        }
    }
}

private let encoderCallback: VTCompressionOutputCallback = { refcon, _, status, _, sampleBuffer in
    guard let refcon else { return }
    let encoder = Unmanaged<H264Encoder>.fromOpaque(refcon).takeUnretainedValue()
    encoder.handle(status: status, sampleBuffer: sampleBuffer)
}

private final class ScreenStreamer: NSObject, SCStreamOutput, SCStreamDelegate {
    private let encoder: H264Encoder
    private let output: Output
    private let queue: DispatchQueue
    private let bufferLock = NSLock()
    private var latestBuffer: CVPixelBuffer?

    init(encoder: H264Encoder, output: Output, queue: DispatchQueue) {
        self.encoder = encoder
        self.output = output
        self.queue = queue
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, sampleBuffer.isValid else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[String: Any]],
           let first = attachments.first,
           let raw = first[SCStreamFrameInfo.status.rawValue] as? Int,
           let status = SCFrameStatus(rawValue: raw),
           status != .complete && status != .started {
            return
        }
        guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        bufferLock.lock()
        latestBuffer = imageBuffer
        bufferLock.unlock()
        encoder.encode(pixelBuffer: imageBuffer, pts: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    // 静态画面不会产生新的 complete 帧；新接收端请求关键帧时立刻用缓存画面补发一帧。
    func requestKeyframe() {
        queue.async { [weak self] in
            guard let self else { return }
            self.encoder.requestKeyframe()
            self.bufferLock.lock()
            let buffer = self.latestBuffer
            self.bufferLock.unlock()
            guard let buffer else { return }
            self.encoder.encode(pixelBuffer: buffer, pts: CMClockGetTime(CMClockGetHostTimeClock()))
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        FileHandle.standardError.write(Data("stream stopped: \(error.localizedDescription)\n".utf8))
        exit(1)
    }
}

private func withShareableContent() -> SCShareableContent? {
    let semaphore = DispatchSemaphore(value: 0)
    var content: SCShareableContent?
    var failure: Error?
    SCShareableContent.getWithCompletionHandler { value, error in
        content = value
        failure = error
        semaphore.signal()
    }
    semaphore.wait()
    if let failure {
        FileHandle.standardError.write(Data("shareable content failed: \(failure.localizedDescription)\n".utf8))
        return nil
    }
    return content
}

func runStream(_ args: [String]) -> Never {
    // CoreGraphics/WindowServer must be initialized before desktop-independent window filters.
    _ = NSApplication.shared
    let output = Output()
    let mode = args.first ?? ""
    let numericStart = mode == "stream-display" ? 2 : 3
    guard args.count == numericStart + 4,
          mode == "stream-window" || (mode == "stream-display" && args[1] == "primary"),
          let fps = Int(args[numericStart]), let maxWidth = Int(args[numericStart + 1]),
          let maxHeight = Int(args[numericStart + 2]), let bitrateKbps = Int(args[numericStart + 3]) else {
        output.fail("invalid_arguments", "Expected stream-window <pid> <windowId> <fps> <maxWidth> <maxHeight> <bitrateKbps> or stream-display primary <fps> <maxWidth> <maxHeight> <bitrateKbps>.")
    }
    guard fps >= 1, fps <= 30, maxWidth >= 320, maxWidth <= 1280, maxHeight >= 240, maxHeight <= 720,
          maxWidth % 2 == 0, maxHeight % 2 == 0, bitrateKbps >= 200, bitrateKbps <= 12_000 else {
        output.fail("invalid_arguments", "视频流参数超出范围：fps 为 1–30，宽高须为偶数且不超过 1280×720，码率 200–12000 kbps。")
    }
    guard CGPreflightScreenCaptureAccess() else {
        output.fail("system_permission_missing", "运行 OpenCode 服务的宿主缺少屏幕录制权限。")
    }
    guard let content = withShareableContent() else {
        output.fail("stream_unavailable", "无法读取可共享的屏幕内容。")
    }
    let filter: SCContentFilter
    switch mode {
    case "stream-window":
        guard let pid = pid_t(args[1]), pid > 0, let windowID = CGWindowID(args[2]), windowID != kCGNullWindowID else {
            output.fail("invalid_arguments", "无效的窗口流目标。")
        }
        guard let window = content.windows.first(where: {
            $0.windowID == windowID && $0.owningApplication?.processID == pid
        }) else {
            output.fail("window_not_visible", "目标窗口不存在、已关闭，或不属于指定应用。")
        }
        filter = SCContentFilter(desktopIndependentWindow: window)
    case "stream-display":
        let displayID = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
            output.fail("stream_unavailable", "无法定位主屏。")
        }
        filter = SCContentFilter(display: display, excludingWindows: [])
    default:
        output.fail("invalid_arguments", "未知的视频流模式。")
    }
    let scale = CGFloat(filter.pointPixelScale)
    let contentRect = filter.contentRect
    let (width, height) = fitDimensions(contentRect.width * scale, contentRect.height * scale, maxWidth, maxHeight)
    let encoder: H264Encoder
    do {
        encoder = try H264Encoder(width: width, height: height, fps: fps, bitrateKbps: bitrateKbps, output: output)
    } catch let failure as StreamFailure {
        output.fail(failure.code, failure.reason)
    } catch {
        output.fail("stream_unavailable", error.localizedDescription)
    }
    output.json(1, [
        "codec": "h264", "width": width, "height": height, "fps": fps,
        "bitrateKbps": bitrateKbps, "profileLevelId": "42e01f",
        "sourceWidth": Double(contentRect.width), "sourceHeight": Double(contentRect.height),
        "pointPixelScale": Double(scale),
    ])
    let configuration = SCStreamConfiguration()
    configuration.width = width
    configuration.height = height
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    configuration.scalesToFit = true
    configuration.preservesAspectRatio = true
    configuration.showsCursor = true
    configuration.queueDepth = 5
    configuration.streamName = "opencode-computer-use"
    let queue = DispatchQueue(label: "local.computer-use.stream", qos: .userInteractive)
    let streamer = ScreenStreamer(encoder: encoder, output: output, queue: queue)
    let stream = SCStream(filter: filter, configuration: configuration, delegate: streamer)
    do {
        try stream.addStreamOutput(streamer, type: .screen, sampleHandlerQueue: queue)
    } catch {
        output.fail("stream_unavailable", "无法添加视频流输出：\(error.localizedDescription)。")
    }
    let semaphore = DispatchSemaphore(value: 0)
    var startFailure: Error?
    stream.startCapture { error in
        startFailure = error
        semaphore.signal()
    }
    semaphore.wait()
    if let startFailure {
        output.fail("stream_unavailable", "无法开始屏幕采集：\(startFailure.localizedDescription)。")
    }
    // Parent can request an immediate keyframe with "key\n" or terminate cleanly with "quit\n".
    DispatchQueue.global(qos: .utility).async {
        while let line = readLine() {
            let command = line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if command == "key" {
                streamer.requestKeyframe()
            } else if command == "quit" {
                exit(0)
            } else if command.hasPrefix("bitrate ") {
                if let kbps = Int(command.dropFirst("bitrate ".count).trimmingCharacters(in: .whitespaces)) {
                    encoder.setBitrate(kbps: kbps)
                }
            }
        }
        exit(0)
    }
    withExtendedLifetime((streamer, stream, encoder)) { dispatchMain() }
}
