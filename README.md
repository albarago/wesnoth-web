# The Battle for Wesnoth in the browser

Play Stable 1.18.8 or Development 1.19.30 in a browser. This is a community-maintained fork. [Choose a version](https://wesnoth.monterrosa-audio.com/) · [Build and test locally](browser/BUILD.md) · [Report a browser issue](https://github.com/albarago/wesnoth-web/issues)

The stable build uses source commit `9752bba67c4e`. Development uses its own browser storage and multiplayer lobby. [Development source](https://github.com/albarago/wesnoth-web/tree/browser-1.19.30) · [Version chooser source](browser/launcher) · [Browser changelog](browser/CHANGELOG.md) · [Test suite](browser/tests/README.md)

The port builds on Rosebud AI’s Emscripten work and the downstream build fixes by `wangyenshu`. [Original port](https://github.com/wesnoth/wesnoth/pull/11078) · [Downstream fork](https://github.com/wangyenshu/wesnoth-wasm) · [Upstream game README](README.upstream.md)

## Save and resume an online match

Use **Menu → Save Game** during play. The save stays in browser storage for this site on your device. Open the same browser profile or installed Home Screen app to find it again.

If the original match is still running, rejoin it from the server lobby. If it has ended, connect to the same multiplayer server, choose **Create Game → Load Game**, and select your save. This creates a new room for the other players to join.

For a backup or to move the save to another device, choose **Export Saves** from the title screen and keep the downloaded ZIP. Open **Import Saves** on the other device and choose that ZIP.
