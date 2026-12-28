import SwiftUI

@main
struct StqrChessApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    var body: some View {
        VStack(spacing: 16) {
            Text("♞ StqrChess")
                .font(.largeTitle.bold())
            Text("This app only carries the Safari extension.\nYou never need to open it.")
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            Text("Enable it in:\nSettings → Safari → Extensions → StqrChess\nThen open chess.com in Safari.")
                .multilineTextAlignment(.center)
                .padding()
        }
        .padding()
    }
}
