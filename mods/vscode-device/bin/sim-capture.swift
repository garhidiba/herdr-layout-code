import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

private let annexBStartCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

private struct Options {
  var title: String?
  var maxSize: Int = 1080
  var fps: Int = 24
  var bitrate: Int = 2_500_000

  static func parse(_ args: [String]) -> Options {
    var opts = Options()
    var i = 0
    while i < args.count {
      let arg = args[i]
      switch arg {
      case "--title":
        i += 1
        if i < args.count { opts.title = args[i] }
      case "--max-size":
        i += 1
        if i < args.count, let v = Int(args[i]) { opts.maxSize = max(64, v) }
      case "--fps":
        i += 1
        if i < args.count, let v = Int(args[i]) { opts.fps = min(60, max(1, v)) }
      case "--bitrate":
        i += 1
        if i < args.count, let v = Int(args[i]) { opts.bitrate = max(100_000, v) }
      default:
        break
      }
      i += 1
    }
    return opts
  }
}

private func writeStderr(_ message: String) {
  if let data = "\(message)\n".data(using: .utf8) {
    try? FileHandle.standardError.write(contentsOf: data)
  }
}

private func scaledEvenDimensions(for frame: CGRect, maxSize: Int) -> (width: Int, height: Int) {
  let rawW = max(1.0, frame.width)
  let rawH = max(1.0, frame.height)
  let longest = max(rawW, rawH)
  let scale = longest > Double(maxSize) ? Double(maxSize) / longest : 1.0
  let w = max(64, Int(rawW * scale) & ~1)
  let h = max(64, Int(rawH * scale) & ~1)
  return (w, h)
}

private func selectSimulatorWindow(from windows: [SCWindow], titleQuery: String?) -> SCWindow? {
  let simWindows = windows.filter {
    $0.owningApplication?.bundleIdentifier == "com.apple.iphonesimulator"
      && $0.frame.width > 100
      && $0.frame.height > 100
  }
  guard !simWindows.isEmpty else { return nil }

  if let query = titleQuery, !query.isEmpty {
    let matches = simWindows.filter { ($0.title ?? "").localizedCaseInsensitiveContains(query) }
    if let onScreenMatch = matches.first(where: { $0.isOnScreen }) {
      return onScreenMatch
    }
    if let anyMatch = matches.first {
      return anyMatch
    }
    if simWindows.count == 1 {
      return simWindows[0]
    }
    return nil
  }

  return simWindows.first(where: { $0.isOnScreen }) ?? simWindows.first
}

private final class H264Encoder: @unchecked Sendable {
  private let lock = NSLock()
  private var session: VTCompressionSession?
  private var invalidated = false
  private let onPipeClosed: @Sendable () -> Void

  init(width: Int, height: Int, fps: Int, bitrate: Int, onPipeClosed: @escaping @Sendable () -> Void) throws {
    self.onPipeClosed = onPipeClosed
    var created: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      width: Int32(width),
      height: Int32(height),
      codecType: kCMVideoCodecType_H264,
      encoderSpecification: nil,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: compressionOutputCallback,
      refcon: Unmanaged.passUnretained(self).toOpaque(),
      compressionSessionOut: &created
    )
    guard status == noErr, let created else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [
        NSLocalizedDescriptionKey: "VTCompressionSessionCreate failed (\(status))"
      ])
    }
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 2))
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
    VTCompressionSessionPrepareToEncodeFrames(created)
    self.session = created
  }

  func encode(sampleBuffer: CMSampleBuffer) {
    guard CMSampleBufferIsValid(sampleBuffer),
          let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
      return
    }
    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let duration = CMSampleBufferGetDuration(sampleBuffer)
    lock.lock()
    let activeSession = invalidated ? nil : session
    lock.unlock()
    guard let activeSession else { return }
    VTCompressionSessionEncodeFrame(
      activeSession,
      imageBuffer: imageBuffer,
      presentationTimeStamp: pts,
      duration: duration,
      frameProperties: nil,
      sourceFrameRefcon: nil,
      infoFlagsOut: nil
    )
  }

  fileprivate func handleEncodedSample(_ sampleBuffer: CMSampleBuffer) {
    var output = Data()

    var isKeyframe = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
       let first = attachments.first,
       let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
      isKeyframe = !notSync
    }

    if isKeyframe, let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) {
      var paramCount = 0
      CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        formatDesc,
        parameterSetIndex: 0,
        parameterSetPointerOut: nil,
        parameterSetSizeOut: nil,
        parameterSetCountOut: &paramCount,
        nalUnitHeaderLengthOut: nil
      )
      for idx in 0..<paramCount {
        var ptr: UnsafePointer<UInt8>?
        var size = 0
        let psStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          formatDesc,
          parameterSetIndex: idx,
          parameterSetPointerOut: &ptr,
          parameterSetSizeOut: &size,
          parameterSetCountOut: nil,
          nalUnitHeaderLengthOut: nil
        )
        if psStatus == noErr, let ptr, size > 0 {
          output.append(contentsOf: annexBStartCode)
          output.append(ptr, count: size)
        }
      }
    }

    if let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) {
      var totalLength = 0
      var dataPointer: UnsafeMutablePointer<CChar>?
      let bbStatus = CMBlockBufferGetDataPointer(
        blockBuffer,
        atOffset: 0,
        lengthAtOffsetOut: nil,
        totalLengthOut: &totalLength,
        dataPointerOut: &dataPointer
      )
      if bbStatus == kCMBlockBufferNoErr, let dataPointer {
        var offset = 0
        let naluHeaderLen = 4
        while offset + naluHeaderLen <= totalLength {
          var rawLen: UInt32 = 0
          memcpy(&rawLen, dataPointer.advanced(by: offset), naluHeaderLen)
          let naluLen = Int(CFSwapInt32BigToHost(rawLen))
          offset += naluHeaderLen
          guard naluLen > 0, offset + naluLen <= totalLength else { break }
          output.append(contentsOf: annexBStartCode)
          let bytesPtr = UnsafeRawPointer(dataPointer.advanced(by: offset)).assumingMemoryBound(to: UInt8.self)
          output.append(bytesPtr, count: naluLen)
          offset += naluLen
        }
      }
    }

    guard !output.isEmpty else { return }
    do {
      try FileHandle.standardOutput.write(contentsOf: output)
    } catch {
      onPipeClosed()
    }
  }

  func invalidate() {
    lock.lock()
    guard !invalidated else {
      lock.unlock()
      return
    }
    invalidated = true
    let activeSession = session
    session = nil
    lock.unlock()
    if let activeSession {
      VTCompressionSessionCompleteFrames(activeSession, untilPresentationTimeStamp: .invalid)
      VTCompressionSessionInvalidate(activeSession)
    }
  }
}

private let compressionOutputCallback: VTCompressionOutputCallback = { refcon, _, status, _, sampleBuffer in
  guard status == noErr,
        let refcon,
        let sampleBuffer,
        CMSampleBufferDataIsReady(sampleBuffer) else {
    return
  }
  let encoder = Unmanaged<H264Encoder>.fromOpaque(refcon).takeUnretainedValue()
  encoder.handleEncodedSample(sampleBuffer)
}

private final class StreamOutputHandler: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  private let encoder: H264Encoder
  private let onStop: @Sendable () -> Void

  init(encoder: H264Encoder, onStop: @escaping @Sendable () -> Void) {
    self.encoder = encoder
    self.onStop = onStop
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen else { return }
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let statusRaw = attachments.first?[.status] as? Int,
          let status = SCFrameStatus(rawValue: statusRaw),
          status == .complete else {
      return
    }
    encoder.encode(sampleBuffer: sampleBuffer)
  }

  func stream(_ stream: SCStream, didStopWithError error: any Error) {
    writeStderr("ERR_STREAM: \(error.localizedDescription)")
    onStop()
  }
}

private final class StopSignal: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Void, Never>?
  private var triggered = false

  func wait() async {
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
      lock.lock()
      if triggered {
        lock.unlock()
        cont.resume()
      } else {
        continuation = cont
        lock.unlock()
      }
    }
  }

  func trigger() {
    lock.lock()
    triggered = true
    let cont = continuation
    continuation = nil
    lock.unlock()
    cont?.resume()
  }
}

@main
struct SimCapture {
  static func main() async {
    signal(SIGPIPE, SIG_IGN)
    let opts = Options.parse(Array(CommandLine.arguments.dropFirst()))

    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    } catch {
      writeStderr("ERR_PERMISSION: \(error.localizedDescription)")
      Foundation.exit(2)
    }

    guard let targetWindow = selectSimulatorWindow(from: content.windows, titleQuery: opts.title) else {
      writeStderr("ERR_NO_WINDOW: No matching Simulator window found")
      Foundation.exit(3)
    }

    let dims = scaledEvenDimensions(for: targetWindow.frame, maxSize: opts.maxSize)
    let filter = SCContentFilter(desktopIndependentWindow: targetWindow)
    let config = SCStreamConfiguration()
    config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    config.width = dims.width
    config.height = dims.height
    config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(opts.fps))
    config.queueDepth = 3
    config.showsCursor = false
    if #available(macOS 14.0, *) {
      config.ignoreShadowsSingleWindow = true
    }

    let stopSignal = StopSignal()
    let signalStop: @Sendable () -> Void = {
      stopSignal.trigger()
    }

    let encoder: H264Encoder
    do {
      encoder = try H264Encoder(width: dims.width, height: dims.height, fps: opts.fps, bitrate: opts.bitrate, onPipeClosed: signalStop)
    } catch {
      writeStderr("ERR_ENCODER: \(error.localizedDescription)")
      Foundation.exit(1)
    }

    let handler = StreamOutputHandler(encoder: encoder, onStop: signalStop)
    let stream = SCStream(filter: filter, configuration: config, delegate: handler)
    let captureQueue = DispatchQueue(label: "com.herdr.sim-capture.video", qos: .userInteractive)

    do {
      try stream.addStreamOutput(handler, type: .screen, sampleHandlerQueue: captureQueue)
      try await stream.startCapture()
    } catch {
      encoder.invalidate()
      let nsErr = error as NSError
      if nsErr.domain == SCStreamErrorDomain && nsErr.code == SCStreamError.userDeclined.rawValue {
        writeStderr("ERR_PERMISSION: \(error.localizedDescription)")
        Foundation.exit(2)
      }
      writeStderr("ERR_CAPTURE: \(error.localizedDescription)")
      Foundation.exit(1)
    }

    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let sigintSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    let sigtermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    sigintSource.setEventHandler(handler: signalStop)
    sigtermSource.setEventHandler(handler: signalStop)
    sigintSource.resume()
    sigtermSource.resume()

    await stopSignal.wait()

    sigintSource.cancel()
    sigtermSource.cancel()
    try? await stream.stopCapture()
    encoder.invalidate()
    Foundation.exit(0)
  }
}
