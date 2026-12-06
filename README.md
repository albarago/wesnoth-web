# The Battle for Wesnoth in the browser

Play Wesnoth 1.18.8 in a browser, or build and run it on your own machine. This is a community-maintained fork. [Play the game](https://wesnoth.monterrosa-audio.com/) · [Build and test locally](browser/BUILD.md) · [Report a browser issue](https://github.com/albarago/wesnoth-web/issues)

The hosted game build uses source commit `9752bba67c4e`. The original public snapshot is tagged `web-1.18.8-ffc9c24c8830`. [Browser changelog](browser/CHANGELOG.md) · [Test suite and reproduction](browser/tests/README.md) · [Recorded test results](browser/verification/README.md)

The port builds on Rosebud AI’s Emscripten work and the downstream build fixes by `wangyenshu`. [Original port](https://github.com/wesnoth/wesnoth/pull/11078) · [Downstream fork](https://github.com/wangyenshu/wesnoth-wasm) · [Upstream game README](README.upstream.md)

## Save and resume an online match

Use **Menu → Save Game** during play. The save stays in browser storage for this site on your device. Open the same browser profile or installed Home Screen app to find it again.

If the original match is still running, rejoin it from the server lobby. If it has ended, connect to the same multiplayer server, choose **Create Game → Load Game**, and select your save. This creates a new room for the other players to join.

For a backup or to move the save to another device, choose **Export Saves** from the title screen and keep the downloaded ZIP. Open **Import Saves** on the other device and choose that ZIP.
