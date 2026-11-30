"use strict";

// Per-player mosaic audio: a finished mosaic carries one audio track per player in
// P1–P12 order, and selecting a player plays that player's track. Each backend exposes
// the same small interface — count, select(trackIndex | -1), sync(), destroy() — so the
// mosaic does not care where the tracks come from:
//   - NativeMosaicAudio: the browser exposes the file's tracks (Safari's audioTracks,
//     including HLS alternate renditions there).
//   - HlsMosaicAudio: hls.js alternate audio renditions. A Streamplace video that keeps
//     all twelve source tracks as HLS audio renditions switches through this path.
//   - Mp4MosaicAudio: other browsers cannot pick a track out of a local file, so the MP4
//     is demuxed here and the chosen track streams through Media Source Extensions into
//     a hidden <audio> kept in step with the (muted) mosaic video.

class NativeMosaicAudio {
  constructor(video, tracks) {
    this.video = video;
    this.tracks = tracks;
  }

  get count() {
    return this.tracks.length;
  }

  select(index) {
    for (let i = 0; i < this.tracks.length; i++) this.tracks[i].enabled = i === index;
    this.video.muted = index < 0;
  }

  sync() {}

  destroy() {
    this.video.muted = true;
  }
}

class HlsMosaicAudio {
  constructor(video, hls) {
    this.video = video;
    this.hls = hls;
  }

  get count() {
    return this.hls.audioTracks.length;
  }

  select(index) {
    if (index >= 0 && this.hls.audioTrack !== index) this.hls.audioTrack = index;
    this.video.muted = index < 0;
  }

  sync() {}

  destroy() {
    this.video.muted = true;
  }
}

// ---------- MP4 demuxing ----------
const MP4_MAX_MOOV_BYTES = 256 * 1024 * 1024;

function mp4Type(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1),
    view.getUint8(offset + 2), view.getUint8(offset + 3));
}

// Yields { type, offset, start, end }: offset is the box header, start its payload.
function* mp4Boxes(view, start = 0, end = view.byteLength) {
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset), header = 8;
    if (size === 1) {
      if (offset + 16 > end) return;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return;
    yield { type: mp4Type(view, offset + 4), offset, start: offset + header, end: offset + size };
    offset += size;
  }
}

function mp4Child(view, box, ...path) {
  let current = box;
  for (const type of path) {
    let found = null;
    for (const child of mp4Boxes(view, current.start, current.end)) {
      if (child.type === type) { found = child; break; }
    }
    if (!found) return null;
    current = found;
  }
  return current;
}

async function readFileBytes(file, start, end) {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

// Walks top-level box headers so the moov is found before or after a multi-GB mdat
// without reading the media data.
async function readMp4Moov(file) {
  let offset = 0, first = true;
  while (offset + 8 <= file.size) {
    const head = await readFileBytes(file, offset, Math.min(offset + 16, file.size));
    const view = new DataView(head.buffer);
    let size = view.getUint32(0), header = 8;
    const type = mp4Type(view, 4);
    if (first && type !== "ftyp") return null;
    first = false;
    if (size === 1) {
      if (head.length < 16) return null;
      size = Number(view.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - offset;
    }
    if (size < header) return null;
    if (type === "moov") {
      if (size > MP4_MAX_MOOV_BYTES || offset + size > file.size) return null;
      return new DataView((await readFileBytes(file, offset, offset + size)).buffer);
    }
    offset += size;
  }
  return null;
}

function mp4TimescaleOf(view, box) {
  return view.getUint32(box.start + (view.getUint8(box.start) === 1 ? 20 : 12));
}

function mp4AacCodec(view, esds) {
  let p = esds.start + 4;
  const descriptor = () => {
    const tag = view.getUint8(p++);
    for (let i = 0; i < 4; i++) if (!(view.getUint8(p++) & 0x80)) break;
    return tag;
  };
  try {
    if (descriptor() !== 3) return null;
    p += 2;
    const flags = view.getUint8(p++);
    if (flags & 0x80) p += 2;
    if (flags & 0x40) p += 1 + view.getUint8(p);
    if (flags & 0x20) p += 2;
    if (descriptor() !== 4) return null;
    const objectType = view.getUint8(p);
    p += 13;
    if (objectType !== 0x40) return `mp4a.${objectType.toString(16)}`;
    if (descriptor() !== 5) return "mp4a.40.2";
    const first = view.getUint8(p);
    let audioObjectType = first >> 3;
    if (audioObjectType === 31) audioObjectType = 32 + (((first & 7) << 3) | (view.getUint8(p + 1) >> 5));
    return `mp4a.40.${audioObjectType}`;
  } catch {
    return null;
  }
}

// Presentation offset from the first edit: AAC encoders prime with ~1024 samples that
// the edit list skips, and an empty edit delays the track.
function mp4EditOffset(view, trak, movieTimescale, timescale) {
  const elst = mp4Child(view, trak, "edts", "elst");
  if (!elst) return 0;
  const wide = view.getUint8(elst.start) === 1, count = view.getUint32(elst.start + 4);
  let delay = 0;
  for (let i = 0, p = elst.start + 8; i < count; i++, p += wide ? 20 : 12) {
    const duration = wide ? Number(view.getBigUint64(p)) : view.getUint32(p);
    const mediaTime = wide ? Number(view.getBigInt64(p + 8)) : view.getInt32(p + 4);
    if (mediaTime === -1) delay += duration / movieTimescale;
    else return delay - mediaTime / timescale;
  }
  return delay;
}

// The moov's AAC tracks in file order, which the generated command writes as P1–P12.
function parseMp4AudioTracks(moov) {
  const root = { start: 0, end: moov.byteLength };
  const mvhd = mp4Child(moov, root, "moov", "mvhd");
  const moovBox = mp4Child(moov, root, "moov");
  if (!mvhd || !moovBox) return [];
  const movieTimescale = mp4TimescaleOf(moov, mvhd);
  const tracks = [];
  for (const trak of mp4Boxes(moov, moovBox.start, moovBox.end)) {
    if (trak.type !== "trak") continue;
    const hdlr = mp4Child(moov, trak, "mdia", "hdlr");
    if (!hdlr || mp4Type(moov, hdlr.start + 8) !== "soun") continue;
    const mdhd = mp4Child(moov, trak, "mdia", "mdhd");
    const stbl = mp4Child(moov, trak, "mdia", "minf", "stbl");
    const stsd = stbl && mp4Child(moov, stbl, "stsd");
    if (!mdhd || !stsd) return [];
    const entry = mp4Boxes(moov, stsd.start + 8, stsd.end).next().value;
    if (!entry || entry.type !== "mp4a") return [];
    const version = moov.getUint16(entry.start + 8);
    const childStart = entry.start + 28 + (version === 1 ? 16 : version === 2 ? 36 : 0);
    const esds = mp4Child(moov, { start: childStart, end: entry.end }, "esds");
    const codec = esds && mp4AacCodec(moov, esds);
    const tables = {
      stts: mp4Child(moov, stbl, "stts"),
      stsc: mp4Child(moov, stbl, "stsc"),
      stsz: mp4Child(moov, stbl, "stsz"),
      chunks: mp4Child(moov, stbl, "co64") || mp4Child(moov, stbl, "stco"),
    };
    if (!codec || Object.values(tables).some(box => !box)) return [];
    const timescale = mp4TimescaleOf(moov, mdhd);
    tracks.push({
      codec,
      timescale,
      offset: mp4EditOffset(moov, trak, movieTimescale, timescale),
      stsd: new Uint8Array(moov.buffer, moov.byteOffset + stsd.offset, stsd.end - stsd.offset),
      ...tables,
    });
  }
  return tracks;
}

// Expands one track's sample tables: file offset, size, and decode time per sample.
// times has one extra entry, the track's end.
function mp4TrackSamples(view, track) {
  const { stts, stsc, stsz, chunks } = track;
  const fixedSize = view.getUint32(stsz.start + 4), count = view.getUint32(stsz.start + 8);
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixedSize || view.getUint32(stsz.start + 12 + 4 * i);

  const wide = chunks.type === "co64", chunkCount = view.getUint32(chunks.start + 4);
  const offsets = new Float64Array(count);
  const entries = view.getUint32(stsc.start + 4);
  let sample = 0;
  for (let e = 0; e < entries && sample < count; e++) {
    const base = stsc.start + 8 + 12 * e;
    const perChunk = view.getUint32(base + 4);
    const lastChunk = e + 1 < entries ? view.getUint32(base + 12) - 1 : chunkCount;
    for (let chunk = view.getUint32(base) - 1; chunk < lastChunk && sample < count; chunk++) {
      let offset = wide ? Number(view.getBigUint64(chunks.start + 8 + 8 * chunk))
        : view.getUint32(chunks.start + 8 + 4 * chunk);
      for (let k = 0; k < perChunk && sample < count; k++) {
        offsets[sample] = offset;
        offset += sizes[sample++];
      }
    }
  }

  const times = new Float64Array(count + 1);
  let time = 0, index = 0;
  for (let e = 0, entriesTts = view.getUint32(stts.start + 4); e < entriesTts; e++) {
    const run = view.getUint32(stts.start + 8 + 8 * e), delta = view.getUint32(stts.start + 12 + 8 * e);
    for (let k = 0; k < run && index < count; k++, time += delta) times[index++] = time;
  }
  times.fill(time, index);
  return { count, sizes, offsets, times };
}

// ---------- fragmented MP4 writing ----------
function mp4Concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function mp4Box(type, ...parts) {
  const out = mp4Concat([new Uint8Array(8), ...parts]);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  return out;
}

function mp4U32(...values) {
  const out = new Uint8Array(4 * values.length), view = new DataView(out.buffer);
  values.forEach((value, i) => view.setUint32(4 * i, value));
  return out;
}

function mp4FullBox(type, version, flags, ...parts) {
  return mp4Box(type, mp4U32((version << 24 | flags) >>> 0), ...parts);
}

const MP4_MATRIX = mp4U32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// One-track audio init segment that reuses the source's sample description verbatim.
function mp4AudioInitSegment(track) {
  const ascii = text => Uint8Array.from(text, c => c.charCodeAt(0));
  const empty = type => mp4FullBox(type, 0, 0, mp4U32(0));
  return mp4Concat([
    mp4Box("ftyp", ascii("isom"), mp4U32(0x200), ascii("isomiso6mp41")),
    mp4Box("moov",
      mp4FullBox("mvhd", 0, 0, mp4U32(0, 0, track.timescale, 0, 0x10000), Uint8Array.of(1, 0, 0, 0),
        new Uint8Array(8), MP4_MATRIX, new Uint8Array(24), mp4U32(2)),
      mp4Box("trak",
        mp4FullBox("tkhd", 0, 3, mp4U32(0, 0, 1, 0, 0), new Uint8Array(8), Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0),
          MP4_MATRIX, mp4U32(0, 0)),
        mp4Box("mdia",
          mp4FullBox("mdhd", 0, 0, mp4U32(0, 0, track.timescale, 0), Uint8Array.of(0x55, 0xc4, 0, 0)),
          mp4FullBox("hdlr", 0, 0, mp4U32(0), ascii("soun"), new Uint8Array(12), ascii("SoundHandler\0")),
          mp4Box("minf",
            mp4FullBox("smhd", 0, 0, new Uint8Array(4)),
            mp4Box("dinf", mp4FullBox("dref", 0, 0, mp4U32(1), mp4FullBox("url ", 0, 1))),
            mp4Box("stbl", track.stsd, empty("stts"), empty("stsc"),
              mp4FullBox("stsz", 0, 0, mp4U32(0, 0)), empty("stco"))))),
      mp4Box("mvex", mp4FullBox("trex", 0, 0, mp4U32(1, 1, 0, 0, 0)))),
  ]);
}

function mp4AudioMediaSegment(sequence, baseTime, durations, sizes, data) {
  const entries = new Uint8Array(8 * sizes.length), view = new DataView(entries.buffer);
  for (let i = 0; i < sizes.length; i++) {
    view.setUint32(8 * i, durations[i]);
    view.setUint32(8 * i + 4, sizes[i]);
  }
  const tfdt = mp4FullBox("tfdt", 1, 0, mp4U32(Math.floor(baseTime / 2 ** 32), baseTime % 2 ** 32));
  const moof = mp4Box("moof",
    mp4FullBox("mfhd", 0, 0, mp4U32(sequence)),
    mp4Box("traf",
      mp4FullBox("tfhd", 0, 0x20000, mp4U32(1)),
      tfdt,
      // Flags: data offset, per-sample duration, per-sample size.
      mp4FullBox("trun", 0, 0x301, mp4U32(sizes.length, 0), entries)));
  // trun's data offset follows moof(8) mfhd(16) traf(8) tfhd(16) tfdt(20) and trun's
  // header, version/flags, and sample count (16): it points past the mdat header.
  new DataView(moof.buffer).setUint32(84, moof.length + 8);
  return mp4Concat([moof, mp4Box("mdat", data)]);
}

// ---------- MSE playback ----------
const MP4_AUDIO_SEGMENT_SECONDS = 4;
const MP4_AUDIO_READ_GAP = 64 * 1024;   // read across other tracks' data up to this gap
const MP4_AUDIO_DRIFT_SECONDS = 0.1;

class Mp4MosaicAudio {
  // Resolves null unless the file is an MP4 whose audio tracks this browser's MSE plays.
  static async open(file, video, onMessage) {
    if (typeof MediaSource === "undefined") return null;
    let tracks;
    try {
      const moov = await readMp4Moov(file);
      if (!moov) return null;
      tracks = parseMp4AudioTracks(moov);
      if (!tracks.length) return null;
      tracks.moov = moov;
    } catch {
      return null;
    }
    if (!tracks.every(track => MediaSource.isTypeSupported(`audio/mp4; codecs="${track.codec}"`))) return null;
    return new Mp4MosaicAudio(file, tracks, video, onMessage);
  }

  constructor(file, tracks, video, onMessage) {
    this.file = file;
    this.tracks = tracks;
    this.video = video;
    this.onMessage = onMessage;
    this.audio = document.createElement("audio");
    this.audio.preload = "auto";
    this.token = 0;
    this.index = -1;
    this.track = null;
    this.samples = null;
    this.mediaSource = null;
    this.objectUrl = null;
    this.sourceBuffer = null;
    this.sequence = 0;
    this.appendedEnd = null;
    this.pumping = null;
    this.target = 0;
    this.playing = false;
    for (const event of ["timeupdate", "seeking", "waiting"]) this.audio.addEventListener(event, () => this.pump());
  }

  get count() {
    return this.tracks.length;
  }

  select(index) {
    if (index === this.index) return;
    this.index = index;
    this.stop();
    if (index >= 0 && index < this.tracks.length) this.start(index);
  }

  // target is mosaic video time; playing means the mosaic should be running.
  sync(target, playing) {
    this.target = target;
    this.playing = playing;
    this.apply();
  }

  destroy() {
    this.index = -1;
    this.stop();
  }

  stop() {
    this.token++;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.mediaSource = this.sourceBuffer = this.track = this.samples = null;
    this.appendedEnd = null;
  }

  start(index) {
    const token = this.token, track = this.tracks[index];
    const mediaSource = new MediaSource();
    this.track = track;
    this.samples = mp4TrackSamples(this.tracks.moov, track);
    this.mediaSource = mediaSource;
    this.objectUrl = URL.createObjectURL(mediaSource);
    mediaSource.addEventListener("sourceopen", async () => {
      if (token !== this.token) return;
      try {
        const sourceBuffer = mediaSource.addSourceBuffer(`audio/mp4; codecs="${track.codec}"`);
        sourceBuffer.timestampOffset = track.offset;
        await this.update(sourceBuffer, buffer => buffer.appendBuffer(mp4AudioInitSegment(track)));
        if (token !== this.token) return;
        mediaSource.duration = this.presentation(this.samples.count);
        this.sourceBuffer = sourceBuffer;
        this.apply();
      } catch (error) {
        if (token === this.token) this.onMessage?.(`Could not play this player's audio track: ${error.message}`);
      }
    }, { once: true });
    this.audio.src = this.objectUrl;
  }

  apply() {
    if (!this.sourceBuffer) return;
    const audio = this.audio, video = this.video;
    const running = this.playing && !video.paused && !video.seeking;
    const clock = running ? video.currentTime : this.target;
    audio.playbackRate = video.playbackRate;
    const drift = Math.abs(audio.currentTime - clock);
    if (!audio.seeking && drift > (running ? MP4_AUDIO_DRIFT_SECONDS : 0.001)) audio.currentTime = clock;
    if (running && clock < this.presentation(this.samples.count)) {
      if (audio.paused) audio.play().catch(error => {
        if (error.name === "NotAllowedError") this.onMessage?.("Audio is ready; press Play again if the browser blocked it.");
      });
    } else if (!audio.paused) {
      audio.pause();
    }
    this.pump();
  }

  presentation(sample) {
    return this.samples.times[sample] / this.track.timescale + this.track.offset;
  }

  // Index of the sample playing at a presentation time.
  sampleAt(seconds) {
    const ticks = (seconds - this.track.offset) * this.track.timescale, times = this.samples.times;
    let low = 0, high = this.samples.count;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (times[mid] <= ticks) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  update(sourceBuffer, action) {
    return new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const fail = () => { cleanup(); reject(new Error("the browser rejected the audio data")); };
      const cleanup = () => {
        sourceBuffer.removeEventListener("updateend", done);
        sourceBuffer.removeEventListener("error", fail);
      };
      sourceBuffer.addEventListener("updateend", done);
      sourceBuffer.addEventListener("error", fail);
      try {
        action(sourceBuffer);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  // Keeps a short window around the playhead buffered: the selected track alone is read
  // from the file, a few seconds at a time, and older audio is evicted.
  async pump() {
    const token = this.token, sourceBuffer = this.sourceBuffer;
    if (!sourceBuffer || this.pumping === token) return;
    this.pumping = token;
    try {
      let previous = -1;
      while (token === this.token) {
        const time = this.audio.currentTime, buffered = sourceBuffer.buffered;
        if (buffered.length && buffered.start(0) < time - 30) {
          await this.update(sourceBuffer, buffer => buffer.remove(0, time - 10));
          continue;
        }
        const ahead = 15 + 5 * Math.max(1, this.audio.playbackRate);
        let next = null;
        for (let range = 0; range < buffered.length; range++) {
          const start = buffered.start(range), end = buffered.end(range);
          if (start > time + 0.25 || time > end + 0.25) continue;
          next = end >= time + ahead ? -1 : this.continuation(end);
          break;
        }
        if (next === -1) break;
        if (next === null) next = this.sampleAt(time);
        // Stop if an append did not extend the buffer, rather than re-reading it forever.
        if (next >= this.samples.count || next === previous) break;
        previous = next;
        const end = Math.max(next + 1, Math.min(this.samples.count,
          this.sampleAt(this.presentation(next) + MP4_AUDIO_SEGMENT_SECONDS)));
        const segment = await this.segment(next, end);
        if (token !== this.token) break;
        await this.update(sourceBuffer, buffer => buffer.appendBuffer(segment));
        this.appendedEnd = end;
      }
    } catch (error) {
      if (token === this.token) this.onMessage?.(`Could not play this player's audio track: ${error.message}`);
    } finally {
      if (this.pumping === token) this.pumping = null;
    }
  }

  continuation(bufferedEnd) {
    if (this.appendedEnd !== null && Math.abs(this.presentation(this.appendedEnd) - bufferedEnd) < 0.05) {
      return this.appendedEnd;
    }
    return this.sampleAt(bufferedEnd);
  }

  async segment(first, end) {
    const { offsets, sizes, times } = this.samples;
    const reads = [];
    let read = null;
    for (let i = first; i < end; i++) {
      const start = offsets[i];
      if (read && start >= read.end && start - read.end <= MP4_AUDIO_READ_GAP) {
        read.end = start + sizes[i];
        read.last = i;
      } else {
        reads.push(read = { start, end: start + sizes[i], first: i, last: i });
      }
    }
    const buffers = await Promise.all(reads.map(range => readFileBytes(this.file, range.start, range.end)));
    const data = new Uint8Array(sizes.subarray(first, end).reduce((total, size) => total + size, 0));
    let position = 0;
    reads.forEach((range, r) => {
      for (let i = range.first; i <= range.last; i++) {
        const at = offsets[i] - range.start;
        data.set(buffers[r].subarray(at, at + sizes[i]), position);
        position += sizes[i];
      }
    });
    const durations = new Uint32Array(end - first);
    for (let i = first; i < end; i++) durations[i - first] = times[i + 1] - times[i];
    return mp4AudioMediaSegment(++this.sequence, times[first], durations, sizes.subarray(first, end), data);
  }
}
