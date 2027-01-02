# Wesnoth Web changelog

This follows the browser port from its first stock 1.18.8 prototype. Source hashes identify the game changes. The [upstream changelog](../changelog.md) covers the desktop game. The [test record](verification/README.md) gives the evidence and scope of each check.

## January 1, 2027 · `cc969a6e6601`

- **Export Files** and **Import Files** replace the save-only buttons on the title screen. Export saved games, editor maps and add-ons as ZIPs, and import them on another device. Exports leave out `_server.pbl`, which can hold a password. An import that doesn't fit in browser storage leaves your existing files unchanged. Also in Development 1.19.30, as `538a8d85990c`. `cc969a6e`

## December 29, 2026 · `70b4c8f28761`

- Tapping an enemy now shows how far it can move on its next turn, as hovering does with a mouse. It used to show only the moves the enemy had left, usually none. `70b4c8f2`

## December 28, 2026 · `b7ff8717b8f6`

- Added **Send** and **Cancel** to chat on touch devices, in the lobby and in the message bar during a match. The keyboard's return key sends too. `e4f56f63`
- Double-tapping a castle hex opens the recruit list when your leader is on a keep. With that leader selected, a second tap on a castle hex recruits. Drag to move there. `2caa74b6`
- Tapping a selected unit again now shows it as deselected. `9575fcfa`
- Made saving, importing and leaving the page more reliable. A save is confirmed once the browser has stored it, a failed save can be retried or downloaded, damaged import archives are rejected, and a language that won't download no longer holds up startup. `9685526c`
- Recovered the picture when the browser drops the graphics context, and enlarged the engine stack to fix a crash when opening some Help pages. `267a8b77`, `652fd663`
- Fixed volume, looping and memory use for sound and music. `2cf624e2`
- Showed the server's reason after a kick. Rejoin is offered only when the connection was lost. `8ad7537c`
- The relay limits connections and memory per player address, so one client can't exhaust it. Its services also have memory limits.
- The build and its browser check now fail on real errors. `b7ff8717`

## December 25, 2026 · `5afa652b4939`

- Fixed End Turn, Menu and the other in-game buttons going dead after entering or leaving fullscreen, or resizing the window, while a dialog was open. The rebuilt buttons were attached to the dialog and stopped responding when it closed. `5afa652b`

## December 18, 2026 · `03dcd834a630`

- Kept multiplayer connected when a phone sleeps or you switch apps. The page wraps the relay WebSocket in a resumable tunnel (`wesnoth-resume.1`) that acknowledges data by byte offset, retransmits what the other side missed, and reconnects when the page is visible or the network returns. The relay holds the game connection for up to 10 minutes. Older relays fall back to the plain tunnel. `e6a792b5`
- Made touch input on the map tap-first. Tap a unit to select it. Tap it again, a hex it can't reach, or an empty part of the sidebar to deselect. Tap a destination to preview the route and tap again to move. Tapping an enemy offers the hexes you can attack from, best first. A two-finger tap cancels, and a ring shows long-press progress. `111b4ee6`
- Fixed a crash with the message "cannot call stop without calling start first". Looping sound effects scheduled their stop before starting. `03dcd834`
- The relay in `browser/relay` now matches the hosted relay, including the resume protocol and its tests.

## December 17, 2026 · `9b4a0013225e`

- Offered to rejoin the running match after a browser disconnect. Wesnoth looks the match up in the lobby and asks you to choose when more than one match has the same name. `1e9c7908`, `206051d1`, `9b4a0013`

## December 9, 2026 · Version chooser

- Added a Wesnoth-themed launcher for Stable 1.18.8 and Development 1.19.30. The development client uses SDL3 and keeps its saves, preferences, add-ons and multiplayer lobby separate from stable. `7e7345d33c47`

- Fixed ZIP export and import for the 1.19 save directory. On startup the development client recovers files imported by the previous build and keeps both saves when names collide. `648562f52bb8`
- Routed development add-on downloads through the 1.19 server, preserved the player's address in its local lobby, and gave development tabs their own maintenance session. The dashboard still counts both editions. The launcher can retry a failed availability check, keeps query settings across redirects and links to both source archives. [Audit and test results](verification/version-chooser-audit.md)

## December 6, 2026 · `9752bba67c4e`

- Wait for IndexedDB before confirming a manual save. If the browser rejects the write, Wesnoth shows an error and you can retry from the open game.

## December 4, 2026 · `2100d6baddbe`

- Made the touch text editor a high-contrast toolbar anchored to the visible browser viewport. On iPad, the input and its Done and Cancel buttons stay above the docked keyboard as Safari pans or shrinks the page. The editor also accommodates floating keyboards and narrow layouts. `2100d6ba`
- Added the Wesnoth crest when saving the browser game from Safari with Add to Dock on Mac or Add to Home Screen on iPhone and iPad. Startup requests a screen wake lock where supported, retries transient asset failures, and reacquires the lock when the tab returns to the foreground. `963f6db6`
- Resume an interrupted game-data download from the bytes already received. The loader validates the resumed range and preserves the first fragment across a temporary disconnect within the same page. On the hosted site a version-pinned Brotli download can resume with an uncompressed range. A completed package is reused from the browser cache. `bd404f81`
- Rendered the game at Retina density while preserving logical menu sizes and pointer and touch coordinates. A 1440×900 desktop viewport can now use a 2880×1800 framebuffer. Density follows display changes, with a 2× cap and a pixel budget. Use `?retina=0` to force the lower-density mode. `cfc2aceb`, `430d5cee`, `6f330fef`
- Fixed the multiplayer lobby crash exposed after installing a required add-on. A game that disappeared while the lobby was reopening could leave the row visibility mask shorter than the displayed list. The rebuild now removes stale games before constructing rows. Runtime crashes show a **Reload game** button and safely hand off committed browser data. `659954b8`, `c8a0aaf5`

## December 2, 2026 · Faster startup and better touch controls

- Showed the negotiated first-download size, transferred megabytes, recent download speed and package progress. The estimate follows the encoding served by the host. `cc303fcb`, `a8950ed1`
- Moved the original soundtrack to on-demand 64 kbps Opus downloads. Localized catalogs download when selected, persist the language immediately, and fall back to parent translations where appropriate. Catalog validation includes the Welsh plural rule. `5fbb0fe9`, `e6640dcd`, `8c9532b5`, `ffc9c24c`
- Added touch movement and attack preview, gesture cancellation, fullscreen play controls and two-finger map zoom. `90d11eb8` through `92dfa19c`
- Added a versioned, same-origin HTTPS route for official add-on downloads on hosts that provide it, with native-protocol fallback. Fixed a Wasm allocation mismatch while unpacking add-ons. `68c67feb`, `ca293f75`
- The first public source snapshot was `ffc9c24c8830`. The community branch added a build wrapper, a loopback relay, source archive verification and the stock desktop replay fixture. `791eb742`

## December 1, 2026 · First playable 1.18.8 port

- Backported the Emscripten client to stock 1.18.8 and packaged the engine and LZ4 game data. Added IndexedDB-backed user data, save import and export, and browser multiplayer through a WebSocket-to-stock-server relay. Validated the same replay against stock desktop playback. `d8f5eb63`, `1e8a11eb`, `8b6d1552`
- Made Fit to Window responsive on desktop and centered smaller selected resolutions, including 800×540 and 1280×720. Preserved fixed settings across reload and fullscreen, recovered after fullscreen denial, and mapped touch coordinates from a centered 16:9 phone view to the full game layout. `799aaabd`, `611dcb22`, `fe5d3f13`
- Adapted Preferences, version reporting, clipboard and path copying for browsers. Fixed Friends selection and hotkey capture, defaults and older bindings, added touch text entry, and kept unapplied logging changes from leaking through Cancel. `13bc381b` through `aea1092e`
- Saved add-on changes before acknowledging installation and allowed a failed save to be retried. Serialized playing tabs around the shared data, registered live sessions on supported hosts, and delayed a normal Quit or reload until saves were committed. `6f67bc4f` through `34a64a13`
- Put the stock title art and a loading bar on screen while the game downloads and starts, then enabled the game menu when the engine was ready. Multiplayer Sign Up opens in a separate tab. `add26ea1`, `13197069`

## Hosted service and add-on compatibility

- The deployment gained an active-tab count and uses session tracking to defer maintenance while people are playing. The game source and browser tests in this repo cover the client side of that integration.
- The Secret Wars 1.18 port was published separately through Wesnoth’s add-on server. It exercised an old WML conversion, a native-to-browser saved game and add-on compatibility against a stock native client. See the [test record](verification/README.md#deployment-and-add-ons) for the run and limits.
