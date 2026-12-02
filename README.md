# The Battle for Wesnoth in your browser

[**Play Wesnoth**](https://wesnoth.monterrosa-audio.com/)

I wanted to be able to send a friend one link and play Wesnoth together. This fork runs the 1.18.8 game in a browser. You can play a campaign on your own, bring over a desktop save, or join a private match with someone playing the desktop version.

If you’re new to Wesnoth, try **Campaigns → The South Guard**. A few turns in, save and quit. Come back to the same browser and you can pick up where you left off. The first visit downloads about 243 MB for the four main game files. Music loads a track at a time, and the game downloads translations when you choose a language.

![The first turn of The South Guard, with the player’s units gathered at the keep beside a river](browser/south-guard.jpg)

## What I’ve tried

The check I care about most is whether the browser and desktop agree on what happened in a game. The downloadable build replayed all 623 actions of a stock desktop match in Chromium, Firefox and WebKit. All three reached turn 18 with the same checked game state. [Reproduce the replay](browser/BUILD.md#replay-a-desktop-game)

In two earlier private matches on this port, the browser hosted one game and joined the other. Both games finished, and the two sides recorded the same commands. The player seats used Wesnoth’s built-in AI so the runs could be repeated. An abrupt disconnect caused an out-of-sync error in a separate test. Reconnecting mid-match and playing a full game on a physical phone are still things I’d like help testing. [Browser as guest](browser/verification/private-match-join.json) · [Browser as host](browser/verification/private-match-host.json)

## Build it or try it locally

The playable version is tagged `web-1.18.8-ffc9c24c8830`. The `browser-1.18.8` branch adds the Docker build wrapper, multiplayer relay, and replay test. Start with the build guide if you’d like to make your own copy. [Build and test locally](browser/BUILD.md) · [Tagged game source](https://github.com/albarago/wesnoth-web/tree/web-1.18.8-ffc9c24c8830)

## Feedback

I’m maintaining this as a community fork. If something goes wrong, open an issue here and tell me which browser and device you used, what you clicked, and what happened next. If the build instructions give you trouble, the command and the first error are especially helpful. [Open a browser issue](https://github.com/albarago/wesnoth-web/issues/new?template=browser.yml)

## Credits

The game, art, campaigns, translations and soundtrack are the work of the Wesnoth project and its contributors. Rosebud AI made the original Emscripten port, and `wangyenshu` carried that work forward. I used AI assistance to adapt the port to stable 1.18.8 and develop its browser tests. The upstream README and the original licensing information are in this tree. [Wesnoth](README.upstream.md) · [Rosebud’s original PR](https://github.com/wesnoth/wesnoth/pull/11078) · [wangyenshu’s fork](https://github.com/wangyenshu/wesnoth-wasm) · [Licenses and attribution](copyright)
