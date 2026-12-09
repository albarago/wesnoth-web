# Hosted version chooser audit · December 9, 2026

Stable ran 1.18.8 (`9752bba67c4e`) and Development ran 1.19.30 (`648562f52bb8`). The public Chromium checks selected each edition from the launcher, obtained its session stream, downloaded its pinned build and reached the playable title screen. [Recorded results](version-chooser-audit.json) · [Run the tests](../tests/README.md#version-chooser-and-development-saves)

| Area | Finding and verification |
| --- | --- |
| Development save backups | The original wrapper used `/userdata/saves`. Wesnoth 1.19 writes under `/userdata/sync/saves`. WebKit recovered an old import alongside a same-named native save, exported both in a ZIP and restored their exact contents after reload. |
| Online saves | Two separate WebKit clients played The Hamlets on an isolated stock server for each edition. The host saw a storage failure, retried, closed both tabs and rehosted the saved turn. The restored file matched the original byte for byte on both editions. |
| Add-ons | A real 1.19 AfterLife 1v1v1 request returned HTTP 502 through the stable relay. The edition-aware path returned a 12,109-byte gzip package with the expected WML directory. The test left the public download count alone. |
| Multiplayer | Four temporary players joined the public development lobby and played in two passworded rooms. Each pair exchanged six end-turn commands. Only the pair sharing an address received the stock same-IP warning. Both official servers presented valid TLS and issued the correct series-specific login challenge. |
| Sessions | Development now uses a dedicated lease. A private test closed stable admission while development tabs stayed counted and a new development tab joined. The public dashboard exposes the total and edition counts. |
| Launcher and delivery | Tested a missing development release, an interrupted availability check and a successful retry at mobile and desktop sizes. Query parameters survive the trailing-slash redirects. Credits link to both corresponding source bundles. Both public Wasm routes negotiated Brotli and served the correct MIME type. |
| Existing stable features | Rechecked pinned download recovery after 2 MiB, phone Retina rendering, the iPad touch editor, and six replay-comparison controls. The local gateway, add-on, routing and release-management suites passed. |
| VPS | Reclaimed 5,643,508,459 bytes from six duplicate uploads after comparing every file with its local release archive by SHA-256. Retained the old pinned development assets for open tabs. Checked service health, loopback listeners and both update timers. |

Browser automation ran on macOS with WebKit 27.2 and Chromium 159.0.8154.6. The tablet viewport and keyboard tests used emulation. The stock TLS fixture with a locally issued certificate was skipped. The official multiplayer checks stopped at the login challenge. The multiplayer gameplay tests used the private stock servers and the hosted development lobby. Campaign-by-campaign gameplay and physical iPad or iPhone testing were outside this run.
