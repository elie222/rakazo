import AVFoundation
import Foundation

final class Reader: NSObject, AVAudioPlayerDelegate {
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        if flag { FileHandle.standardOutput.write(Data([1])) }
        exit(flag ? 0 : 1)
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        exit(1)
    }
}

// Only the audio clip crosses this pipe. EOF stops playback if the app exits.
guard let line = readLine(), let audio = Data(base64Encoded: line),
      let player = try? AVAudioPlayer(data: audio) else { exit(1) }
DispatchQueue.global().async {
    _ = readLine()
    exit(1)
}
let reader = Reader()
player.delegate = reader
guard player.play() else { exit(1) }
RunLoop.main.run()
