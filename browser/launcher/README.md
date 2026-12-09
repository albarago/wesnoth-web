# Wesnoth version chooser

Serve `index.html` at `/`, with the stylesheet, script and artwork at the root paths used by the HTML. Stable opens `/play/` and reads its version from `/maintenance/status`. Development opens `/development/` when `/development/release.json` returns a `gameVersion` in the 1.19 series. The chooser can render while the game is preparing or unavailable.

- World map by Lari Nieminen (zookeeper), re-encoded for this page under GPL-2.0-or-later. [Original](../../data/core/images/maps/titlescreen.webp) · [GPL](../../COPYING)
- Logo by Timo Honkasalo (Sgt. Groovy) under GPL-2.0-or-later. [Original](../../images/misc/logo.png)
- Launcher icon by Severin Glöckner (Shiki/Sevu). [Original](../../packaging/icons/hicolor/512x512/apps/wesnoth-icon.png) · [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)
