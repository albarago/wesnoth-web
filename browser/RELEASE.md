# Wesnoth 1.18.8 in the browser

I wanted to be able to send someone a Wesnoth campaign and have them playing the same evening. The [browser changelog](CHANGELOG.md) traces the first public build through the current release. You can play a few turns of The South Guard, close the tab and pick up your save in the same browser later. [Play in your browser](https://wesnoth.monterrosa-audio.com/)

The game source for this build is `2100d6baddbe`, based on upstream 1.18.8. The four main startup files transfer about 243 MB on the live site. Music streams a track at a time, and translations download when you choose a language.

For a local copy, download the `.tar.gz` and its `.sha256` file. From your downloads directory, run the following commands. Python 3 serves the game at `http://127.0.0.1:8040`.

```sh
shasum -a 256 -c wesnoth-web-1.18.8-2100d6baddbe.tar.gz.sha256
tar -xzf wesnoth-web-1.18.8-2100d6baddbe.tar.gz
cd wesnoth-web-1.18.8-2100d6baddbe
python3 serve.py
```

The archive includes the playable files, corresponding source, dependency notices, a multiplayer relay and a recipe for building the stock server. On Linux, `sha256sum -c` also works for the checksum step. The fork’s default branch has the maintained build and test instructions. [Browser port and issue tracker](https://github.com/albarago/wesnoth-web)

Thanks to the Wesnoth contributors who made the game, to the Rosebud team for the Emscripten port, and to `wangyenshu` for the build fixes this version draws on.
