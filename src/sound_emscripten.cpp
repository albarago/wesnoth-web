/*
	Copyright (C) 2003 - 2025
	by David White <dave@whitevine.net>
	Part of the Battle for Wesnoth Project https://www.wesnoth.org/

	This program is free software; you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation; either version 2 of the License, or
	(at your option) any later version.
	This program is distributed in the hope that it will be useful,
	but WITHOUT ANY WARRANTY.

	See the COPYING file for more details.
*/

#ifdef __EMSCRIPTEN__

#include "sound_emscripten.hpp"
#include <emscripten.h>

// ---------------------------------------------------------------------------
// JS-side Web Audio state and functions, injected via EM_JS.
//
// State lives on Module._webAudio to survive across EM_JS calls.
// AudioContext is created lazily on first play().
// Decoded AudioBuffers are cached by filename in a Map.
//
// A context can be "suspended" or, on iOS, "interrupted". Resume it from any state
// except "running" and "closed".
// ---------------------------------------------------------------------------

// Initialize the Web Audio state object on Module (idempotent).
EM_JS(void, wa_ensure_init, (), {
	if (Module._webAudio) return;
	Module._webAudio = {
		ctx: null,
		masterGain: null,
		source: null,
		sourceGain: null,
		playing: false,
		fading: false,
		enginePaused: false,  // the engine paused the music; the page must not resume it
		volume: 1.0,
		fadeTimer: 0,
		cache: new Map(),     // least recently used first
		retryAfter: new Map(),
		request: null,
		pending: false,
		playGen: 0
	};

	// A decoded song takes about 23 MB per minute. Keep the named one for looping, and
	// others only while they fit in a small budget meant for short victory and defeat tunes.
	Module._webAudio.trimCache = function(keep) {
		var wa = Module._webAudio;
		var budget = 24 * 1024 * 1024;
		Array.from(wa.cache.keys()).reverse().forEach(function(name) {
			if (name === keep) return;
			var buffer = wa.cache.get(name);
			budget -= buffer.length * buffer.numberOfChannels * 4;
			if (budget < 0) wa.cache["delete"](name);
		});
	};

	// Stop the current source and let go of its decoded samples.
	Module._webAudio.dropSource = function() {
		var wa = Module._webAudio;
		var source = wa.source;
		wa.source = null;
		if (source) {
			source.onended = null;
			try { source.stop(); } catch(e) {}
			source.disconnect();
			wa.sourceGain.disconnect();
			wa.sourceGain = null;
		}
		if (wa.fadeTimer) { clearTimeout(wa.fadeTimer); wa.fadeTimer = 0; }
		wa.fading = false;
	};
});

EM_JS(void, wa_play, (const char* name_ptr, const uint8_t* data, int len, int fade_ms), {
	var wa = Module._webAudio;

	// Lazy-create AudioContext.
	if (!wa.ctx) {
		wa.ctx = new (window.AudioContext || window.webkitAudioContext)();
		wa.masterGain = wa.ctx.createGain();
		wa.masterGain.gain.value = wa.volume;
		wa.masterGain.connect(wa.ctx.destination);
	}

	// Starting a track ends a pause, as in SDL_mixer. A blocked resume is retried by the
	// page on the next user gesture.
	wa.enginePaused = false;
	if (wa.ctx.state !== "running" && wa.ctx.state !== "closed") {
		wa.ctx.resume()["catch"](function() {});
	}

	var name = UTF8ToString(name_ptr);
	var gen = ++wa.playGen;
	wa.pending = false;
	if (wa.request) { wa.request.abort(); wa.request = null; }

	function startPlayback(decoded) {
		// Guard against stale decode callbacks for superseded tracks.
		if (wa.playGen !== gen) return;

		wa.dropSource();

		var source = wa.ctx.createBufferSource();
		var gain = wa.ctx.createGain();
		source.buffer = decoded;
		source.connect(gain);
		gain.connect(wa.masterGain);

		// Fade in or immediate.  Volume is handled by masterGain;
		// per-source gain is only used for fade ramps (target 1.0).
		if (fade_ms > 0) {
			gain.gain.setValueAtTime(0, wa.ctx.currentTime);
			gain.gain.linearRampToValueAtTime(
				1.0, wa.ctx.currentTime + fade_ms / 1000.0
			);
			wa.fading = true;
			wa.fadeTimer = setTimeout(function() {
				wa.fading = false;
				wa.fadeTimer = 0;
			}, fade_ms);
		} else {
			gain.gain.setValueAtTime(1.0, wa.ctx.currentTime);
			wa.fading = false;
		}

		source.onended = function() {
			// Only mark not-playing if this is still the current source.
			if (wa.source === source) {
				wa.dropSource();
				wa.playing = wa.pending;
			}
		};

		source.start();
		wa.source = source;
		wa.sourceGain = gain;
		wa.playing = true;
	}

	// Release the previous song before decoding this one.
	wa.trimCache(name);

	// Check JS-side decoded AudioBuffer cache.
	if (wa.cache.has(name)) {
		// Move the track to the most recently used end.
		var cached = wa.cache.get(name);
		wa.cache["delete"](name);
		wa.cache.set(name, cached);
		startPlayback(cached);
		return;
	}

	// A failed remote track stays silent briefly. This avoids refetching a
	// missing file each time the music thinker revisits the same playlist.
	if ((wa.retryAfter.get(name) || 0) > Date.now()) {
		wa.playing = !!wa.source;
		return;
	}

	// Mark as playing before async decode so music_thinker doesn't
	// schedule another track during the decode gap.
	wa.playing = true;
	wa.pending = true;

	// Opus packages keep the stock Vorbis metadata and the published asset hash.
	// Full packages and user add-ons still supply their original bytes directly.
	var marker = "WESNOTH-OPUS-OGG-V1:";
	var tagSize = marker.length + 64;
	var tag = len >= tagSize ? String.fromCharCode.apply(null, HEAPU8.subarray(data + len - tagSize, data + len)) : "";
	var digest = tag.slice(marker.length);
	var encoded;
	if (tag.startsWith(marker) && /^[a-f0-9]{64}$/.test(digest)) {
		var path = new URL("music/" + digest + ".ogg", document.baseURI);
		var controller = new AbortController();
		wa.request = controller;
		// Subresource Integrity uses Base64-encoded SHA-256 bytes.
		var hashBytes = digest.match(/../g).map(function(pair) { return parseInt(pair, 16); });
		var integrity = "sha256-" + btoa(String.fromCharCode.apply(null, hashBytes));
		encoded = fetch(path, {mode: "same-origin", redirect: "error", integrity: integrity, signal: controller.signal}).then(function(response) {
			if (!response.ok) throw Error("HTTP " + response.status);
			return response.arrayBuffer();
		});
	} else {
		encoded = Promise.resolve(HEAPU8.slice(data, data + len).buffer);
	}
	var cache = wa.cache;
	encoded.then(function(bytes) {
		if (wa.playGen !== gen) return null;
		return wa.ctx.decodeAudioData(bytes);
	}).then(function(decoded) {
		if (!decoded || wa.playGen !== gen) return;
		wa.request = null;
		wa.pending = false;
		wa.retryAfter.delete(name);
		// Do not cache a track read before the cache was flushed.
		if (wa.cache === cache) {
			cache.set(name, decoded);
			wa.trimCache(name);
		}
		startPlayback(decoded);
	})["catch"](function(err) {
		if (wa.playGen !== gen) return;
		wa.request = null;
		wa.pending = false;
		wa.retryAfter.set(name, Date.now() + 30000);
		wa.dropSource();
		wa.playing = false;
		console.error("[Web Audio] could not play " + name + ":", err);
	});
});

EM_JS(void, wa_halt, (), {
	var wa = Module._webAudio;
	if (!wa) return;
	++wa.playGen; // invalidate any pending decode callbacks
	wa.pending = false;
	if (wa.request) { wa.request.abort(); wa.request = null; }
	wa.dropSource();
	wa.playing = false;
});

EM_JS(void, wa_fade_out, (int ms), {
	var wa = Module._webAudio;
	if (!wa || !wa.playing) return;
	++wa.playGen;
	wa.pending = false;
	if (wa.request) { wa.request.abort(); wa.request = null; }
	if (!wa.source || !wa.sourceGain) { wa.playing = false; return; }

	var now = wa.ctx.currentTime;
	wa.sourceGain.gain.cancelScheduledValues(now);
	wa.sourceGain.gain.setValueAtTime(wa.sourceGain.gain.value, now);
	wa.sourceGain.gain.linearRampToValueAtTime(0, now + ms / 1000.0);
	wa.fading = true;

	if (wa.fadeTimer) clearTimeout(wa.fadeTimer);
	// Stop the source after fade completes.
	var src = wa.source;
	wa.fadeTimer = setTimeout(function() {
		wa.fading = false;
		wa.fadeTimer = 0;
		if (wa.source === src) {
			wa.dropSource();
			wa.playing = false;
		}
	}, ms);
});

EM_JS(int, wa_is_playing, (), {
	var wa = Module._webAudio;
	return (wa && wa.playing) ? 1 : 0;
});

EM_JS(int, wa_is_fading, (), {
	var wa = Module._webAudio;
	return (wa && wa.fading) ? 1 : 0;
});

EM_JS(void, wa_pause, (), {
	var wa = Module._webAudio;
	if (wa && wa.ctx && wa.ctx.state !== "closed") {
		wa.enginePaused = true;
		wa.ctx.suspend()["catch"](function() {});
	}
});

EM_JS(void, wa_resume, (), {
	var wa = Module._webAudio;
	if (!wa) return;
	wa.enginePaused = false;
	if (wa.ctx && wa.ctx.state !== "running" && wa.ctx.state !== "closed") {
		wa.ctx.resume()["catch"](function() {});
	}
});

EM_JS(void, wa_flush_cache, (), {
	// Decodes still running keep a reference to the old maps and leave the new ones alone.
	if (Module._webAudio) {
		Module._webAudio.cache = new Map();
		Module._webAudio.retryAfter.clear();
	}
	if (Module._webAudioSfx) {
		Module._webAudioSfx.cache = new Map();
	}
});

EM_JS(void, wa_set_volume, (double vol01), {
	var wa = Module._webAudio;
	wa.volume = vol01;
	if (wa.masterGain) {
		wa.masterGain.gain.setValueAtTime(vol01, wa.ctx.currentTime);
	}
});

EM_JS(double, wa_get_volume, (), {
	var wa = Module._webAudio;
	return wa ? wa.volume : 1.0;
});

// ---------------------------------------------------------------------------
// C++ wrapper implementations
// ---------------------------------------------------------------------------

namespace sound {
namespace emscripten {

void play(const char* filename, const uint8_t* data, std::size_t len, int fade_in_ms)
{
	wa_ensure_init();
	wa_play(filename, data, static_cast<int>(len), fade_in_ms);
}

void halt()
{
	wa_halt();
}

void fade_out(int ms)
{
	wa_fade_out(ms);
}

bool is_playing()
{
	return wa_is_playing() != 0;
}

bool is_fading()
{
	return wa_is_fading() != 0;
}

void pause()
{
	wa_pause();
}

void resume()
{
	wa_resume();
}

void set_volume(int vol)
{
	// SDL volume is 0-128 (MIX_MAX_VOLUME=128), map to 0.0-1.0
	double v = (vol < 0) ? 0.0 : (vol > 128) ? 1.0 : vol / 128.0;
	// The volume is set at startup, before the first track creates the state.
	wa_ensure_init();
	wa_set_volume(v);
}

int get_volume()
{
	return static_cast<int>(wa_get_volume() * 128.0);
}

void flush_cache()
{
	wa_flush_cache();
}

} // namespace emscripten
} // namespace sound

// ---------------------------------------------------------------------------
// SFX bypass — plays sound effects via Web Audio AudioBufferSourceNode,
// immune to main-thread JSPI stalls that starve ScriptProcessorNode.
// ---------------------------------------------------------------------------

// Channel ranges matching C++ constants in sound.cpp anonymous namespace:
//   bell=0, timer=1, sources=2-9, UI=10-11, FX=12-31
// Groups: SOUND_SOURCES=0, SOUND_BELL=1, SOUND_TIMER=2, SOUND_UI=3, SOUND_FX=4

EM_JS(void, wa_sfx_ensure_init, (), {
	if (Module._webAudioSfx) return;

	// Share AudioContext with music bypass if available, else create new.
	var ctx;
	if (Module._webAudio && Module._webAudio.ctx) {
		ctx = Module._webAudio.ctx;
	} else {
		ctx = new (window.AudioContext || window.webkitAudioContext)();
	}

	// Per-group GainNodes (indexed by group enum value).
	var groupGain = [];
	for (var g = 0; g < 5; g++) {
		var gn = ctx.createGain();
		gn.connect(ctx.destination);
		groupGain.push(gn);
	}

	// Channel-to-group mapping (32 channels).
	var channelGroup = new Int32Array(32);
	channelGroup[0] = 1;  // bell -> SOUND_BELL
	channelGroup[1] = 2;  // timer -> SOUND_TIMER
	for (var i = 2; i <= 9; i++) channelGroup[i] = 0;   // sources -> SOUND_SOURCES
	for (var i = 10; i <= 11; i++) channelGroup[i] = 3;  // UI -> SOUND_UI
	for (var i = 12; i <= 31; i++) channelGroup[i] = 4;  // FX -> SOUND_FX

	// Channel range per group: [start, end] inclusive.
	var groupRange = [
		[2, 9],    // SOUND_SOURCES
		[0, 0],    // SOUND_BELL
		[1, 1],    // SOUND_TIMER
		[10, 11],  // SOUND_UI
		[12, 31]   // SOUND_FX
	];

	Module._webAudioSfx = {
		ctx: ctx,
		groupGain: groupGain,
		channelGroup: channelGroup,
		groupRange: groupRange,
		channels: new Array(32).fill(null),  // reserved or playing sound per channel
		finishedQueue: [],
		cache: new Map(),                    // least recently used first
		maxCache: 64
	};

	// Free a channel. A sound that is still decoding finds its slot gone and never starts.
	Module._webAudioSfx.release = function(ch) {
		var sfx = Module._webAudioSfx;
		var slot = sfx.channels[ch];
		if (!slot) return;
		sfx.channels[ch] = null;
		sfx.finishedQueue.push(ch);
		if (slot.source) {
			slot.source.onended = null;
			try { slot.source.stop(); } catch(e) {}
			slot.distGain.disconnect();
		}
	};
});

EM_JS(void, wa_sfx_play, (const char* name_ptr, const uint8_t* data, int len,
                           int ch, int group, int distance, int repeats,
                           int fadein_ms, int loop_ms), {
	var sfx = Module._webAudioSfx;
	var ctx = sfx.ctx;

	// Resume if the browser blocked or interrupted the context.
	if (ctx.state !== "running" && ctx.state !== "closed") {
		ctx.resume()["catch"](function() {});
	}

	// Reserve the channel now. Decoding is asynchronous, and until it ends another sound
	// must not pick this channel, and halting the channel must cancel this sound.
	if (sfx.channels[ch]) {
		sfx.release(ch);
		sfx.finishedQueue.pop();  // the channel changes hands, it does not become free
	}
	var slot = { source: null, fadeGain: null, distGain: null, distance: distance };
	sfx.channels[ch] = slot;

	var name = UTF8ToString(name_ptr);

	function fail(err) {
		if (sfx.channels[ch] === slot) sfx.release(ch);
		console.error("[Web Audio SFX] could not play " + name + ":", err);
	}

	function startPlayback(decoded) {
		if (sfx.channels[ch] !== slot) return;
		var source = ctx.createBufferSource();
		var fadeGain = ctx.createGain();
		var distGain = ctx.createGain();

		source.buffer = decoded;
		source.connect(fadeGain);
		fadeGain.connect(distGain);
		distGain.connect(sfx.groupGain[group]);

		// Distance attenuation: 0 = full volume, 255 = silent.
		var dist01 = 1.0 - (slot.distance / 255.0);
		distGain.gain.setValueAtTime(dist01, ctx.currentTime);

		// Fade in.
		if (fadein_ms > 0) {
			fadeGain.gain.setValueAtTime(0, ctx.currentTime);
			fadeGain.gain.linearRampToValueAtTime(
				1.0, ctx.currentTime + fadein_ms / 1000.0);
		} else {
			fadeGain.gain.setValueAtTime(1.0, ctx.currentTime);
		}

		// Looping. A scheduled stop may only be set after start(); browsers throw
		// InvalidStateError for stop() on a source that has not started.
		var stopAfter = 0;
		if (loop_ms > 0) {
			// A time limit repeats the sound until it expires, whatever the repeat count.
			source.loop = true;
			stopAfter = loop_ms / 1000.0;
		} else if (repeats === -1) {
			source.loop = true;
		} else if (repeats > 0) {
			source.loop = true;
			// Play repeats+1 times total via scheduled stop.
			stopAfter = decoded.duration * (repeats + 1);
		}

		slot.source = source;
		slot.fadeGain = fadeGain;
		slot.distGain = distGain;

		source.onended = function() {
			if (sfx.channels[ch] === slot) sfx.release(ch);
		};

		var startedAt = ctx.currentTime;
		source.start(startedAt);
		if (stopAfter > 0) {
			source.stop(startedAt + stopAfter);
		}
	}

	// Check decoded AudioBuffer cache.
	var cache = sfx.cache;
	if (cache.has(name)) {
		// Move the sound to the most recently used end.
		var cached = cache.get(name);
		cache["delete"](name);
		cache.set(name, cached);
		try { startPlayback(cached); } catch(e) { fail(e); }
		return;
	}

	// Copy bytes from WASM heap (heap may move during async decode).
	var buf = new Uint8Array(HEAPU8.buffer, data, len).slice();

	ctx.decodeAudioData(buf.buffer).then(function(decoded) {
		// Do not cache a sound read before the cache was flushed.
		if (sfx.cache === cache) {
			cache.set(name, decoded);
			while (cache.size > sfx.maxCache) {
				cache["delete"](cache.keys().next().value);
			}
		}
		startPlayback(decoded);
	})["catch"](fail);
});

EM_JS(void, wa_sfx_halt_channel, (int ch), {
	var sfx = Module._webAudioSfx;
	if (sfx) sfx.release(ch);
});

EM_JS(void, wa_sfx_halt_group, (int group), {
	var sfx = Module._webAudioSfx;
	if (!sfx) return;
	var range = sfx.groupRange[group];
	if (!range) return;
	for (var ch = range[0]; ch <= range[1]; ch++) sfx.release(ch);
});

EM_JS(void, wa_sfx_set_distance, (int ch, int distance), {
	var sfx = Module._webAudioSfx;
	if (!sfx) return;
	var slot = sfx.channels[ch];
	if (!slot) return;
	slot.distance = distance;  // used at the start if the sound is still decoding
	if (slot.source) {
		var dist01 = 1.0 - (distance / 255.0);
		slot.distGain.gain.setValueAtTime(dist01, sfx.ctx.currentTime);
	}
});

EM_JS(void, wa_sfx_set_group_volume, (int group, double vol01), {
	var sfx = Module._webAudioSfx;
	if (!sfx) return;
	sfx.groupGain[group].gain.setValueAtTime(vol01, sfx.ctx.currentTime);
});

EM_JS(int, wa_sfx_is_channel_playing, (int ch), {
	var sfx = Module._webAudioSfx;
	return (sfx && sfx.channels[ch] !== null) ? 1 : 0;
});

EM_JS(int, wa_sfx_drain_finished, (), {
	var sfx = Module._webAudioSfx;
	if (!sfx || sfx.finishedQueue.length === 0) return -1;
	return sfx.finishedQueue.shift();
});

EM_JS(int, wa_sfx_find_free_channel, (int group), {
	var sfx = Module._webAudioSfx;
	if (!sfx) return -1;
	var range = sfx.groupRange[group];
	if (!range) return -1;
	for (var ch = range[0]; ch <= range[1]; ch++) {
		if (sfx.channels[ch] === null) return ch;
	}
	return -1;
});

// ---------------------------------------------------------------------------
// C++ wrappers for SFX bypass
// ---------------------------------------------------------------------------

namespace sound {
namespace emscripten {
namespace sfx {

void play(const char* filename, const uint8_t* data, std::size_t len,
          int channel, int group, int distance, int repeats,
          int fadein_ms, int loop_ms)
{
	wa_sfx_ensure_init();
	wa_sfx_play(filename, data, static_cast<int>(len),
	             channel, group, distance, repeats, fadein_ms, loop_ms);
}

void halt_channel(int channel)
{
	wa_sfx_ensure_init();
	wa_sfx_halt_channel(channel);
}

void halt_group(int group)
{
	wa_sfx_ensure_init();
	wa_sfx_halt_group(group);
}

void set_distance(int channel, int distance)
{
	wa_sfx_ensure_init();
	wa_sfx_set_distance(channel, distance);
}

void set_group_volume(int group, int vol)
{
	wa_sfx_ensure_init();
	double v = (vol < 0) ? 0.0 : (vol > 128) ? 1.0 : vol / 128.0;
	wa_sfx_set_group_volume(group, v);
}

bool is_channel_playing(int channel)
{
	return wa_sfx_is_channel_playing(channel) != 0;
}

int drain_finished()
{
	return wa_sfx_drain_finished();
}

int find_free_channel(int group)
{
	wa_sfx_ensure_init();
	return wa_sfx_find_free_channel(group);
}

} // namespace sfx
} // namespace emscripten
} // namespace sound

#endif // __EMSCRIPTEN__
