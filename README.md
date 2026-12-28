# StqrChess for iOS (Safari extension)

Safari Web Extension wrapped in a tiny shell app (Apple requires the app
container; you never open the app itself — the extension appears in
Settings → Safari → Extensions). Chess.com only. Touch controls: panel
buttons + extension popup (no keybinds on mobile).

## Build the IPA (cloud Mac, no local Mac needed)

1. Push this folder to a GitHub repo (public = free Actions minutes).
2. GitHub Actions (`Build unsigned IPA`) builds it on a macOS runner and
   uploads `StqrChess.ipa` as a workflow artifact.
3. Download the artifact from the Actions run page.

## Install on iPhone (free Apple ID, AltStore)

1. On the Windows PC: install AltStore (altstore.io) and run AltServer.
2. On the iPhone: install AltStore from AltServer (same WiFi), trust the
   developer certificate (Settings → General → VPN & Device Management).
3. In AltStore: My Apps → + → pick the downloaded `StqrChess.ipa`.
4. On iPhone: Settings → Safari → Extensions → enable **StqrChess**,
   allow on chess.com.
5. Play chess.com in **Safari** (extensions cannot hook the chess.com app).
   The 7-day free signing expiry auto-refreshes while AltServer runs on
   the PC on the same Wi-Fi.

## Layout

- `project.yml` — XcodeGen spec (app + Safari extension targets)
- `Sources/App/` — the shell app (SwiftUI placeholder screen)
- `Sources/Extension/` — the extension itself: manifest, content script
  (chess.com DOM board reader), local engine, popup, icons
- `.github/workflows/build-ipa.yml` — cloud build → unsigned IPA artifact

Desktop Chrome/Edge version lives separately in `../StqrChess`.

## Caveats

- The CI build was authored without a Mac available to test on. If the
  first Actions run fails, the log line will say what's wrong — fix and re-push.
- Mobile chess.com DOM differs slightly from desktop; the reader has a
  geometric fallback, but a first-run check on a real game is worthwhile.
