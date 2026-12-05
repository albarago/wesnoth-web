#!/usr/bin/env python3
"""Summarize completed paired Chromium first-playable-turn measurements."""
import json
from pathlib import Path
from statistics import median

here = Path(__file__).resolve().parent
report = json.loads((here / 'bench-load.json').read_text())
rows = report['results']
pairs = {}
for row in rows:
    pairs.setdefault(row['pair'], {})[row['cache']] = row
complete = [pair for pair in pairs.values() if 'warm' in pair and 'cold' in pair]
summary = {'completedPairs': len(complete), 'plannedPairs': report['pairCount']}
for phase in ('cold', 'warm'):
    values = [pair[phase] for pair in complete]
    if values:
        summary[phase] = {'samples': len(values)}
        for key in ('timeToFirstHumanTurnMs', 'networkWireBytes', 'resourceRequests'):
            series = [s[key] for s in values]
            summary[phase][key] = {'median': median(series), 'min': min(series), 'max': max(series)}
lines = ['# Time to the first playable human turn', '',
    'The packaged 1.18.8 client starts a seeded offline Isar’s Cross game through its stock command-line options. Side 1 is human and uses Loyalists. Sides 2–4 use vanilla AI. A read-only application plugin reports the first Game input-loop slice on turn 1. The driver acknowledges the initial objectives prompt every 250 ms while the fixture starts. The screenshot shows the human leader and the enabled End Turn button. This path excludes lobby setup and scenario selection.', '',
    f"Completed {len(complete)} of {report['pairCount']} planned pairs.", '',
    '| Pair | Cold seconds | Warm seconds | Cold transfer (bytes) | Warm transfer (bytes) | Cold / warm resource requests |',
    '| ---: | ---: | ---: | ---: | ---: | ---: |']
for n, pair in sorted(pairs.items()):
    if len(pair) != 2:
        continue
    c, w = pair['cold'], pair['warm']
    lines.append(f"| {n} | {c['timeToFirstHumanTurnMs']/1000:.3f} | {w['timeToFirstHumanTurnMs']/1000:.3f} | {c['networkWireBytes']:,} | {w['networkWireBytes']:,} | {c['resourceRequests']} / {w['resourceRequests']} |")
if len(complete) >= 5:
    c, w = (summary[name]['timeToFirstHumanTurnMs'] for name in ('cold', 'warm'))
    lines += ['', f"Median cold first-turn time was **{c['median']/1000:.3f} s** (range {c['min']/1000:.3f}–{c['max']/1000:.3f} s). The immediate same-process warm median was **{w['median']/1000:.3f} s** (range {w['min']/1000:.3f}–{w['max']/1000:.3f} s)."]
lines += ['', 'Times use navigation start to the stock game callback on the browser clock. Bytes are Chromium CDP `Network.loadingFinished.encodedDataLength` summed over this origin, including encoded HTTP response bytes observed by CDP. Each cold run starts a fresh persistent profile. The paired warm run reuses that profile, process, and tab and requests the identical URL. All pairs use the shipped `distribution/serve.py`, independent of the running demo. The four 185-byte warm responses are HTTP revalidations and the `.data` pack is separately cached by Emscripten in IndexedDB. `bench-load.json` includes per-resource browser-visible status and bytes. CDP can surface a merged 200 cached response status after a 304 on the wire.', '']
detail_file = here / 'bench-pair-detail.json'
if detail_file.exists():
    detail = json.loads(detail_file.read_text())['visits']
    if len(detail) == 2:
        http = detail[1]['resources']
        assert all(item.get('wireStatus') == 304 for item in http)
        assert next(iter(detail[1]['packageResults'].values()))['fromCache']
        lines += [f"An independent, instrumented repeat of the same throttled cold/warm pair captured Chromium’s `Network.responseReceivedExtraInfo` headers. The warm run reported the actual HTTP 304 on all {len(http)} requests ({detail[1]['bytes']} total wire bytes) and an IndexedDB `.data` hit. The navigation and Wasm resources appeared as status 200 to the page. These diagnostics are in `bench-pair-detail.json` and are excluded from the five-pair summary.", '']
return_file = here / 'bench-return.json'
if return_file.exists():
    returning = json.loads(return_file.read_text())
    if len(returning['visits']) == 2:
        prime, relaunch = returning['visits']
        assert not next(iter(prime['packageResults'].values()))['fromCache']
        assert next(iter(relaunch['packageResults'].values()))['fromCache']
        disk_hits = sum(bool(r.get('fromDiskCache')) for r in relaunch['resources'])
        input_result = relaunch['input']
        summary['supplementalRelaunch'] = {'turnOneMs': relaunch['turnOneMs'], 'networkWireBytes': relaunch['bytes'], 'input': input_result}
        lines += ['## Fresh-process return and input', '',
            f"One independent return visit primed an isolated profile, shut down Chromium completely, and relaunched it on the same profile and URL. CDP applied the same 25 Mbps / 50 ms settings on return. The first-turn marker fired at **{relaunch['turnOneMs']/1000:.3f} s**. Chromium reported {disk_hits} of {len(relaunch['resources'])} HTTP resources served from its disk cache, consuming **{relaunch['bytes']:,} wire bytes**. The server supplies a Last-Modified validator with no Cache-Control directive on all five paths (`bench-headers.json`). These single-visit diagnostics are outside the five-pair median.", '',
            'The shipped `wesnoth.data.js` sets `Module.preloadResults[PACKAGE_NAME].fromCache` from the presence of matching package metadata. On a hit it reads the package from the `PACKAGES` object store through `fetchCachedPackage`. The prime reported `fromCache: false` and the relaunched process reported `fromCache: true`. Both identified the same seven-chunk package in `EM_PRELOAD_CACHE`. The returned package record establishes the fifth asset’s source when it generates zero HTTP requests.', '',
            f"A trusted mouse pointer event at ({input_result['pointer']['x']}, {input_result['pointer']['y']}) clicked the canvas End Turn button {input_result['turnOneToPointerMs']/1000:.3f} s after the first-turn marker. The stock Game observer recorded human turn 2 **{input_result['pointerToTurnTwoMs']/1000:.3f} s after the click**. This fixture sets the stock no-moves end-turn confirmation preference to off, so the first click completes the turn. See `bench-return-turn2.png`, `bench-return.json` and `bench-return.mjs`.", '']
lines += ['## Scope and reproduction', '',
    'CDP reports a 25,000,000-bit/s download and upload limit with 50-ms latency and no CPU throttling. Chromium runs headless at 1280×720 with ANGLE SwiftShader on the M5. The stock intro is automated. Browser autoplay and software-rendering performance can differ on a physical display. The shipped server serves identity HTTP on loopback. This measurement excludes production TLS, CDN caching and Brotli. Other project verification jobs shared this machine.', '',
    'Run `node preview/bench-load.mjs --smoke`, `node preview/bench-load.mjs`, `node preview/bench-return.mjs`, `node preview/bench-return.mjs --same-process --throttle-prime` and `python3 preview/bench-summary.py`. The smoke test uses an unthrottled fresh profile. `bench-music-replay.json` separately records the opt-in package delivering original audio and matching the native replay. The canonical release and live services are read-only inputs.']
(here / 'bench-summary.json').write_text(json.dumps(summary, indent=2) + '\n')
(here / 'bench-results.md').write_text('\n'.join(lines) + '\n')
print(json.dumps(summary))
