import CoreGraphics
import Foundation

@main
enum RegionPicker {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        guard CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() else { return }
        try? selectRegion { raw in
            let child = Process()
            child.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            child.arguments = ["-i", "-s", "-x", "-t", "png", raw.path]
            child.environment = [:]
            child.standardInput = FileHandle.nullDevice
            child.standardOutput = FileHandle.nullDevice
            child.standardError = FileHandle.nullDevice
            try child.run()
            let stop = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .global())
            stop.setEventHandler { if child.isRunning { child.terminate() } }
            stop.resume()
            child.waitUntilExit()
            stop.cancel()
            if !FileManager.default.fileExists(atPath: raw.path) {
                return false
            }
            guard child.terminationStatus == 0 else { throw CocoaError(.fileReadNoPermission) }
            return true
        }
    }
}
