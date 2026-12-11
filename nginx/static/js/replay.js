/* Replay: move through a trace's time like a film.
 *
 * A tape of clock time runs along the bottom with the playhead in the middle; it shows
 * the speed as a graph, the photos as ticks and stretches without data as shaded gaps,
 * and it scrolls endlessly in both directions. Above it the map follows the position
 * at the playhead and, when photos are nearby, the picture taken at that moment.
 *
 * Data is loaded as needed: the track in time tiles (fine ones around the playhead, coarser
 * ones for a zoomed-out tape), photos a page at a time, and the nearest data before and after
 * the playhead, to cross long stretches without data. */
(function () {
    "use strict";

    const root = document.getElementById("replay");
    if (!root) return;
    const cfg = JSON.parse(root.dataset.config);

    const PAGE = 300;                     // photos per request
    const LOAD_AHEAD_PHOTOS = 60;         // load the next page of photos when this close to the loaded edge
    const GAP_MS = 2 * 60e3;              // data further apart than this leaves a gap
    const PHOTO_NEAR_MS = 7 * 864e5;      // without a photo this close, the map takes the picture's place
    const PLAY_SKIP_WAIT_MS = 1500;       // while playing, jump across a gap that would take longer than this
    const PLAY_GAP_LINGER_MS = 400;       // ...after showing the moment before it for this long
    const SPAN_DEFAULT = 10 * 60e3;       // visible part of the tape
    const SPAN_MIN = 20e3, SPAN_MAX = 60 * 864e5;
    const FLING_DECAY_MS = 325;
    const FULL_RES_IDLE_MS = 400;
    const URL_IDLE_MS = 600;
    const PRELOAD = 10, CACHE_RADIUS = 40;
    const POSITION_GAP_MS = 10 * 60e3;    // no position between points further apart
    const LINE_GAP_MS = 30 * 60e3;        // the track line breaks between points further apart
    const TILE_SIZES = [30 * 60e3, 3 * 36e5, 864e5, 7 * 864e5, 28 * 864e5];
    const FINE_TILE_POINTS = 2000, TILE_POINTS = 1500;
    const MAX_TILE_REQUESTS = 4;

    const SPEED_STOPS = [
        { kmh: 0, color: [0, 200, 83] },
        { kmh: 15, color: [0, 184, 212] },
        { kmh: 30, color: [170, 0, 255] },
        { kmh: 50, color: [255, 193, 7] },
        { kmh: 100, color: [255, 61, 0] },
    ];

    const $ = id => document.getElementById(id);
    const view = $("rp-img"), canvas = $("rp-tape"), mapEl = $("rp-map"), mapFrame = $("rp-map-frame");
    const timeEl = $("rp-time"), dateEl = $("rp-date"), noteEl = $("rp-note"), speedEl = $("rp-speed"), speedDot = $("rp-speed-dot");
    const photoChip = $("rp-photo-chip"), photoChipText = $("rp-photo-chip-text");
    const dataChip = $("rp-data-chip"), dataChipText = $("rp-data-chip-text");
    const playButton = $("rp-play"), speedSelect = $("rp-speed-select"), originalLink = $("rp-original"), gotoInput = $("rp-goto");
    const pictureEl = $("rp-picture"), boxEl = $("rp-box"), lensEl = $("rp-lens"), lensCanvas = $("rp-lens-canvas"), lensInfo = $("rp-lens-info");
    const enhanceButton = $("rp-lens-enhance"), enhanceDialog = $("rp-enhance");
    const lensButton = $("rp-lens-button"), lensChip = $("rp-lens-chip"), lensChipText = $("rp-lens-chip-text"), lensFix = $("rp-lens-fix"), lensStopButton = $("rp-lens-stop");
    const photoUrl = (id, w) => root.dataset.photoUrl.replace(/0$/, id) + (w ? `?w=${w}` : "");

    // ---------- state ----------

    let t = cfg.start, span = SPAN_DEFAULT;
    let velocity = 0, playing = false, direction = 1;
    let lastFrame = 0, lastMoveAt = 0, dirty = true, urlWritten = true;

    let photos = [], byId = new Map(), more = { back: true, fwd: true }, loading = { back: null, fwd: null }, photoGen = 0;
    let shown = null, shownFull = false;
    const cache = new Map();
    let photoMode = cfg.hasPhotos;

    let track = [];                       // [ms, lat, lng, reported m/s or null, speed m/s or null], oldest first
    const tiles = new Set(), tilesDone = new Set();
    let tileRequests = 0, trackFailed = false, trackDrawTimer = null;

    let neighbors = null, neighborsPending = false, neighborsTimer = null;

    let map = null, renderer = null, trackLayer = null, dot = null, followed = false, userPannedAt = 0;
    let colors = {};

    // ---------- helpers ----------

    function lastAtOrBefore(arr, time, key) {
        let lo = 0, hi = arr.length - 1, res = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (key(arr[mid]) <= time) { res = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return res;
    }
    const indexAt = time => lastAtOrBefore(photos, time, p => p.t);
    const trackIndexAt = time => lastAtOrBefore(track, time, p => p[0]);

    function duration(ms) {
        const m = Math.round(Math.abs(ms) / 60e3);
        if (m < 1) return `${Math.max(1, Math.round(Math.abs(ms) / 1e3))} s`;
        if (m < 60) return `${m} min`;
        const h = Math.floor(m / 60);
        if (h < 48) return `${h} h ${m % 60} min`;
        const d = Math.round(h / 24);
        return d < 60 ? `${d} days` : `${Math.round(d / 30)} months`;
    }

    function distanceM(a, b) {
        const R = 6371e3, rad = Math.PI / 180;
        const dLat = (b[1] - a[1]) * rad, dLng = (b[2] - a[2]) * rad;
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
        return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    }

    function speedColor(kmh) {
        if (kmh == null) return colors.muted || "#8a8580";
        kmh = Math.max(0, kmh);
        for (let i = 1; i < SPEED_STOPS.length; i++) {
            if (kmh <= SPEED_STOPS[i].kmh) {
                const a = SPEED_STOPS[i - 1], b = SPEED_STOPS[i];
                const f = (kmh - a.kmh) / (b.kmh - a.kmh);
                const c = a.color.map((v, k) => Math.round(v + (b.color[k] - v) * f));
                return `rgb(${c[0]},${c[1]},${c[2]})`;
            }
        }
        return `rgb(${SPEED_STOPS[SPEED_STOPS.length - 1].color.join(",")})`;
    }

    function readColors() {
        const style = getComputedStyle(document.documentElement);
        const v = name => style.getPropertyValue(name).trim();
        colors = { text: v("--text"), muted: v("--text-muted"), border: v("--border-strong"), accent: v("--accent"), bg: v("--surface") };
    }

    const fmtTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const fmtDate = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const fmtTick = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
    const fmtTickSec = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
    const fmtMonth = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

    function localInputValue(ms) {
        const d = new Date(ms), p = n => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    // ---------- photos ----------

    function mergePhotos(rows) {
        let added = 0;
        for (const [id, ms, src] of rows) {
            if (byId.has(id)) continue;
            const photo = { id, t: ms, src };
            byId.set(id, photo);
            photos.push(photo);
            added++;
        }
        if (added) {
            photos.sort((a, b) => a.t - b.t || a.id - b.id);
            dirty = true;
        }
        return added;
    }

    function resetPhotos() {
        photoGen++;
        photos = [];
        byId = new Map();
        more = { back: true, fwd: true };
        loading = { back: null, fwd: null };
    }

    // a page of photos after (or before) `from`, by default the loaded edge
    function loadPhotos(dir, from) {
        if (!cfg.hasPhotos || loading[dir] || !more[dir]) return;
        const edge = from != null ? from : dir === "fwd" ? photos[photos.length - 1]?.t : photos[0]?.t;
        if (edge == null) return;
        const gen = photoGen;
        loading[dir] = fetch(`${root.dataset.timelineUrl}?${dir === "fwd" ? "after" : "before"}=${Math.round(edge)}&limit=${PAGE}`)
            .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
            .then(res => {
                if (gen !== photoGen) return;
                const added = mergePhotos(res.photos);
                more[dir] = res.more && (added > 0 || from != null);
            })
            .catch(err => {
                console.error("Could not load photos:", err);
                if (gen === photoGen) more[dir] = false;
            })
            .finally(() => {
                if (gen === photoGen) loading[dir] = null;
                dirty = true;
            });
    }

    function ensurePhotos() {
        if (!cfg.hasPhotos) return;
        if (!photos.length) {
            if (!loading.fwd && !loading.back && more.fwd && more.back) {
                loadPhotos("fwd", t);
                loadPhotos("back", t);
            }
            return;
        }
        // after a jump far from the loaded photos, start again around the playhead
        const far = Math.max(span * 2, 36e5);
        if ((t < photos[0].t - far && more.back) || (t > photos[photos.length - 1].t + far && more.fwd)) {
            resetPhotos();
            loadPhotos("fwd", t);
            loadPhotos("back", t);
            return;
        }
        const i = indexAt(t);
        if (more.fwd && (i > photos.length - LOAD_AHEAD_PHOTOS || t + span > photos[photos.length - 1].t)) loadPhotos("fwd");
        if (more.back && (i < LOAD_AHEAD_PHOTOS || t - span < photos[0].t)) loadPhotos("back");
    }

    function picture(photo) {
        let img = cache.get(photo.id);
        if (!img) {
            img = new Image();
            img.decoding = "async";
            img.src = photoUrl(photo.id, 960);
            cache.set(photo.id, img);
        }
        return img;
    }

    function preload(index) {
        for (let k = 1; k <= PRELOAD; k++) {
            const p = photos[index + k * direction];
            if (p) picture(p);
        }
        if (cache.size > CACHE_RADIUS * 2 + PRELOAD) {
            const lo = photos[Math.max(0, index - CACHE_RADIUS)], hi = photos[Math.min(photos.length - 1, index + CACHE_RADIUS)];
            for (const [id, img] of cache) {
                const p = byId.get(id);
                if (!p || !lo || p.t < lo.t || p.t > hi.t) {
                    if (p !== shown) img.src = "";  // cancels a download still running
                    cache.delete(id);
                }
            }
        }
    }

    function showPhoto(photo) {
        if (photo === shown) return;
        shown = photo;
        shownFull = false;
        if (!photo) return;
        originalLink.href = photoUrl(photo.id);
        const img = picture(photo);
        // keep the previous picture up until the new one is there, so it never flashes empty
        const swap = () => { if (shown === photo) view.src = img.src; };
        if (img.complete && img.naturalWidth) swap();
        else img.addEventListener("load", swap, { once: true });
    }

    function showFullResolution() {
        if (!photoMode || !shown || shownFull || playing) return;
        shownFull = true;
        const photo = shown, full = new Image();
        full.src = photoUrl(photo.id);
        full.addEventListener("load", () => { if (shown === photo && !playing) view.src = full.src; }, { once: true });
    }

    // Is a photo within a week? Any known photo that close says yes; no needs the photos around the
    // playhead (loaded ones that enclose it, or the nearest ones from the server).
    function updatePhotoMode() {
        if (!cfg.hasPhotos) return false;
        if (!photos.length && (loading.fwd || loading.back)) return photoMode;
        const i = indexAt(t);
        const known = [photos[i], photos[i + 1]].filter(Boolean).map(p => p.t);
        if (neighbors) known.push(...[neighbors.prevPhoto, neighbors.nextPhoto].filter(v => v != null));
        if (known.some(ms => Math.abs(ms - t) <= PHOTO_NEAR_MS)) return true;
        const enclosed = (i >= 0 || !more.back) && (i < photos.length - 1 || !more.fwd);
        const fresh = neighbors && Math.abs(neighbors.t - t) < 36e5;
        return enclosed || fresh ? false : photoMode;
    }

    // ---------- track ----------

    function mergeTrack(points) {
        if (!points.length) return;
        const all = track.concat(points.map(p => [p[0], p[1], p[2], p[3], null])).sort((a, b) => a[0] - b[0]);
        track = all.filter((p, i) => i === 0 || p[0] !== all[i - 1][0]);
        // the reported speed, else the distance from the point before over the time between them
        for (let i = 0; i < track.length; i++) {
            const p = track[i], q = track[i - 1];
            if (p[3] != null) p[4] = p[3];
            else p[4] = q && p[0] > q[0] && p[0] - q[0] <= POSITION_GAP_MS ? distanceM(q, p) / ((p[0] - q[0]) / 1000) : null;
        }
        scheduleTrackDraw();
        dirty = true;
    }

    function tileSizeFor(s) {
        return TILE_SIZES.find(size => size >= s) || TILE_SIZES[TILE_SIZES.length - 1];
    }

    function requestTile(size, index) {
        const key = `${size}:${index}`;
        if (tiles.has(key) || tileRequests >= MAX_TILE_REQUESTS) return;
        tiles.add(key);
        const from = index * size, to = from + size - 1;
        if (cfg.last == null || to < cfg.first || from > cfg.last) {  // outside the data
            tilesDone.add(key);
            return;
        }
        tileRequests++;
        fetch(`${root.dataset.trackUrl}?from=${from}&to=${to}&max=${size === TILE_SIZES[0] ? FINE_TILE_POINTS : TILE_POINTS}`)
            .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
            .then(res => {
                trackFailed = false;
                tilesDone.add(key);
                mergeTrack(res.points);
            })
            .catch(err => {
                console.error("Could not load the track:", err);
                tiles.delete(key);
                trackFailed = true;
            })
            .finally(() => {
                tileRequests--;
                dirty = true;
            });
    }

    function ensureTrack() {
        // full detail around the playhead, nearest first: position, speed and gaps come from these
        const fine = TILE_SIZES[0], here = Math.floor(t / fine);
        for (const k of [0, 1, -1, 2, -2]) requestTile(fine, here + k);
        // the visible tape and a screen either side, in tiles about as long as the tape
        const size = tileSizeFor(span);
        if (size !== fine) {
            for (let i = Math.floor((t - span * 1.5) / size); i <= Math.floor((t + span * 1.5) / size); i++) requestTile(size, i);
        }
    }

    const fineTileDone = time => tilesDone.has(`${TILE_SIZES[0]}:${Math.floor(time / TILE_SIZES[0])}`);

    function speedAt(time) {
        const i = trackIndexAt(time), a = track[i], b = track[i + 1];
        if (!a) return null;
        if (!b || b[0] - a[0] > POSITION_GAP_MS) return time - a[0] < 30e3 ? a[4] : null;
        if (a[4] == null || b[4] == null) return a[4] != null ? a[4] : b[4];
        return a[4] + (b[4] - a[4]) * (time - a[0]) / (b[0] - a[0]);
    }

    function positionAt(time) {
        const i = trackIndexAt(time), a = track[i], b = track[i + 1];
        if (!a || !b) {
            const p = a || b;
            return p && Math.abs(time - p[0]) < POSITION_GAP_MS / 2 ? [p[1], p[2]] : null;
        }
        if (b[0] - a[0] > POSITION_GAP_MS) return null;
        const f = (time - a[0]) / (b[0] - a[0]);
        return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    }

    // ---------- the nearest data and photos, from the server ----------

    function ensureNeighbors() {
        if (neighbors && Math.abs(t - neighbors.t) < Math.max(span / 4, 60e3)) return;
        if (neighborsPending) return;
        clearTimeout(neighborsTimer);
        neighborsTimer = setTimeout(() => {
            neighborsPending = true;
            fetch(`${root.dataset.neighborsUrl}?t=${Math.round(t)}`)
                .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
                .then(res => { neighbors = res; })
                .catch(err => console.error("Could not load the nearest data:", err))
                .finally(() => { neighborsPending = false; dirty = true; });
        }, playing ? 0 : 150);
    }

    // inside the stretch the server reported as free of data
    const inKnownGap = time => neighbors && (neighbors.prev == null || neighbors.prev <= time) && (neighbors.next == null || neighbors.next > time);

    function prevData(time) {
        if (inKnownGap(time)) return neighbors.prev;
        const i = indexAt(time), j = trackIndexAt(time);
        const a = i >= 0 ? photos[i].t : null, b = j >= 0 ? track[j][0] : null;
        return a == null ? b : b == null ? a : Math.max(a, b);
    }

    function nextData(time) {
        if (inKnownGap(time)) return neighbors.next;
        const p = photos[indexAt(time) + 1], q = track[trackIndexAt(time) + 1];
        const a = p ? p.t : null, b = q ? q[0] : null;
        return a == null ? b : b == null ? a : Math.min(a, b);
    }

    function nextPhotoAfter(time) {
        const p = photos[indexAt(time) + 1];
        if (p) return p.t;
        return neighbors && neighbors.nextPhoto != null && neighbors.nextPhoto > time ? neighbors.nextPhoto : null;
    }


    // ---------- magnifier ----------
    //
    // A box drawn on the picture is shown large in the lens and followed from frame to frame by
    // LensTracker. The playhead only goes where the box was found: at the first frame it could
    // not follow (the area was lost, or another spot looks the same) the tape stops, so scrubbing
    // can never go on with a wrong box. The box can be placed there by hand, and following goes on.
    //
    // Frames come from `frames`, which serves the photos. A video source answers the same
    // questions (the frame at a time, the one beside a frame, how far apart two frames are, and a
    // drawable picture of a frame: an <img>, or a <video> seeked to it) to get the same magnifier.

    const LENS_AHEAD = 6;             // frames followed ahead of the playhead, each way
    const LENS_PAD = 0.3;             // context around the box in the lens, as a share of its longer side
    const LENS_CROP_MAX = 900;        // crops kept for the lens are at most this wide
    const LENS_FRAME_CACHE = 4;       // decoded frames kept for tracking
    const LENS_MIN_DRAW_PX = 8;
    const LOST_REASONS = {
        weak: "no good match", ambiguous: "another spot looks the same", outside: "it left the picture",
        flat: "too little detail", load: "the picture did not load",
    };

    const frames = {
        at(time) { const i = indexAt(time); return i >= 0 ? photos[i] : null; },
        index(frame) {
            let i = indexAt(frame.t);
            while (i >= 0 && photos[i].id !== frame.id && photos[i].t === frame.t) i--;
            return i >= 0 && photos[i].id === frame.id ? i : -1;
        },
        // the next frame each way: undefined while it is still loading, null at the end
        beside(frame, dir) {
            const i = frames.index(frame);
            if (i < 0) return undefined;
            const n = photos[i + dir];
            if (n) return n;
            return more[dir > 0 ? "fwd" : "back"] ? undefined : null;
        },
        // frames from a to b (negative when b is before a); 0 when unknown
        distance(a, b) {
            const i = frames.index(a), j = frames.index(b);
            return i < 0 || j < 0 ? 0 : j - i;
        },
        same: (a, b) => !!a && !!b && a.id === b.id,
        key: frame => frame.id,
        load(frame) {
            return new Promise((resolve, reject) => {
                const img = new Image();
                img.decoding = "async";
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error(`Could not load photo ${frame.id}`));
                img.src = photoUrl(frame.id);
            });
        },
    };

    let lens = null;                  // {boxes: key -> {box, crop, score, manual}, lo, hi, lost: {1, -1}, busy, fixing, blockedAt}
    let lensDrawing = false, lensDrawn = null, lensDrawStart = null, lensNote = "", lensGen = 0;
    let lensShown = null, lensChipLost = null;
    const lensFrames = new Map();     // key -> Promise of {img, gray}, oldest first

    function lensFrame(frame) {
        const key = frames.key(frame);
        let entry = lensFrames.get(key);
        if (entry) lensFrames.delete(key);
        else {
            entry = frames.load(frame).then(img => ({ img, gray: LensTracker.toGray(img) }));
            entry.catch(() => { if (lensFrames.get(key) === entry) lensFrames.delete(key); });
        }
        lensFrames.set(key, entry);
        while (lensFrames.size > LENS_FRAME_CACHE) lensFrames.delete(lensFrames.keys().next().value);
        return entry;
    }

    // the box with some context around it, cut from the full picture and kept small
    function lensCrop(img, box) {
        const W = img.naturalWidth || img.videoWidth || img.width, H = img.naturalHeight || img.videoHeight || img.height;
        const bx = box.x * W, by = box.y * H, bw = box.w * W, bh = box.h * H, pad = LENS_PAD * Math.max(bw, bh);
        const x0 = Math.max(0, bx - pad), y0 = Math.max(0, by - pad);
        const x1 = Math.min(W, bx + bw + pad), y1 = Math.min(H, by + bh + pad);
        const cw = Math.max(1, x1 - x0), ch = Math.max(1, y1 - y0), f = Math.min(1, LENS_CROP_MAX / cw);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(cw * f));
        canvas.height = Math.max(1, Math.round(ch * f));
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, x0, y0, cw, ch, 0, 0, canvas.width, canvas.height);
        return { canvas, box: { x: (bx - x0) / cw, y: (by - y0) / ch, w: bw / cw, h: bh / ch } };
    }

    function setLensDrawing(on) {
        lensDrawing = on;
        lensDrawn = lensDrawStart = null;
        lensNote = "";
        root.classList.toggle("lens-drawing", on);
        if (on) setPlaying(false);
        dirty = true;
    }

    function lensStop() {
        lensGen++;
        lens = null;
        lensShown = null;
        lensFrames.clear();
        setLensDrawing(false);
        root.classList.remove("lens-on");
    }

    // a box drawn on a frame: the start of a new magnifier, or the hand-placed box where it was lost
    async function lensPlace(frame, box) {
        const gen = ++lensGen, L = lens;
        let f;
        try { f = await lensFrame(frame); } catch (err) { f = null; }
        if (gen !== lensGen) return;
        if (!f) { lensNote = "The picture did not load"; lensDrawn = null; dirty = true; return; }
        const problem = LensTracker.check(f.gray, box);
        if (problem) {
            lensNote = problem === "flat" ? "Too little detail to follow there: pick an area with more contrast" : "Draw a bigger box";
            lensDrawn = null;
            dirty = true;
            return;
        }
        const entry = { box, crop: lensCrop(f.img, box), score: 1, manual: true, t: frame.t };
        if (L && L.fixing && frames.same(L.fixing.frame, frame)) {
            const dir = L.fixing.dir;
            L.boxes.set(frames.key(frame), entry);
            L[dir > 0 ? "hi" : "lo"] = frame;
            L.lost[dir] = null;
            L.fixing = null;
        } else {
            lensFrames.forEach((v, k) => { if (k !== frames.key(frame)) lensFrames.delete(k); });
            lens = { boxes: new Map([[frames.key(frame), entry]]), lo: frame, hi: frame, lost: {}, busy: false, fixing: null, blockedAt: 0 };
            lensShown = null;
        }
        root.classList.add("lens-on");
        setLensDrawing(false);
    }

    // follow the box one frame further, toward where the playhead is going first
    function lensWork() {
        if (!lens || lens.busy || lens.fixing) return;
        const here = frames.at(t);
        for (const dir of [direction, -direction]) {
            if (lens.lost[dir]) continue;
            const edge = dir > 0 ? lens.hi : lens.lo;
            if (here && frames.distance(here, edge) * dir >= LENS_AHEAD) continue;
            const next = frames.beside(edge, dir);
            if (next) { lensStep(edge, next, dir); return; }
        }
    }

    function lensStep(from, to, dir) {
        const L = lens;
        L.busy = true;
        Promise.all([lensFrame(from), lensFrame(to)])
            .then(([a, b]) => {
                if (lens !== L || L.fixing) return;
                const r = LensTracker.track(a.gray, L.boxes.get(frames.key(from)).box, b.gray);
                if (r.ok) {
                    L.boxes.set(frames.key(to), { box: r.box, crop: lensCrop(b.img, r.box), score: r.score, manual: false, t: to.t });
                    L[dir > 0 ? "hi" : "lo"] = to;
                } else {
                    L.lost[dir] = { frame: to, reason: r.reason, box: r.box };
                    if (playing && dir === direction) setPlaying(false);
                }
            })
            .catch(err => {
                console.error("Could not follow the box:", err);
                if (lens === L) L.lost[dir] = { frame: to, reason: "load" };
            })
            .finally(() => { L.busy = false; dirty = true; });
    }

    // where the playhead may go: as long as a frame with the box is on screen
    function lensLimits() {
        let lo = lens.lo, hi = lens.hi;
        if (lens.fixing) {
            if (lens.fixing.dir > 0) hi = lens.fixing.frame; else lo = lens.fixing.frame;
        }
        const after = frames.beside(hi, 1), before = frames.beside(lo, -1);
        return [before === null ? -Infinity : lo.t, after ? after.t - 1 : after === null ? Infinity : hi.t];
    }

    function placeBox(box, cls) {
        const vr = view.getBoundingClientRect(), pr = pictureEl.getBoundingClientRect();
        if (!box || !vr.width || !view.getAttribute("src")) { boxEl.className = "replay-box"; return; }
        boxEl.className = `replay-box visible ${cls}`;
        boxEl.style.left = `${vr.left - pr.left + box.x * vr.width}px`;
        boxEl.style.top = `${vr.top - pr.top + box.y * vr.height}px`;
        boxEl.style.width = `${box.w * vr.width}px`;
        boxEl.style.height = `${box.h * vr.height}px`;
    }

    function drawLens(entry) {
        const dpr = window.devicePixelRatio || 1, w = lensCanvas.clientWidth, h = lensCanvas.clientHeight;
        if (!w || !h) return;
        lensCanvas.width = Math.round(w * dpr);
        lensCanvas.height = Math.round(h * dpr);
        const ctx = lensCanvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        if (!entry) return;
        const c = entry.crop.canvas, f = Math.min(w / c.width, h / c.height);
        const dw = c.width * f, dh = c.height * f, dx = (w - dw) / 2, dy = (h - dh) / 2;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(c, dx, dy, dw, dh);
        const b = entry.crop.box;
        ctx.strokeStyle = "rgba(255, 212, 0, .55)";
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(dx + b.x * dw - 2, dy + b.y * dh - 2, b.w * dw + 4, b.h * dh + 4);
    }

    function renderLens() {
        lensButton.disabled = !photoMode || !shown;
        lensButton.classList.toggle("active", lensDrawing || !!lens);
        lensButton.setAttribute("aria-pressed", String(lensDrawing || !!lens));
        const here = photoMode ? shown : null;
        const entry = lens && here ? lens.boxes.get(frames.key(here)) : null;
        const lostHere = lens && here ? [lens.lost[direction], lens.lost[-direction]].find(l => l && frames.same(l.frame, here)) : null;

        if (lensDrawn) placeBox(lensDrawn, "drawing");
        else if (entry) placeBox(entry.box, "");
        else if (lostHere && lostHere.box) placeBox(lostHere.box, "lost");
        else placeBox(null);

        if (lens && entry && entry !== lensShown) {
            lensShown = entry;
            drawLens(entry);
        }
        lensEl.style.opacity = lens && !entry ? 0.4 : "";
        lensInfo.textContent = !lens ? "" : !entry ? "Not found here"
            : `${fmtTime.format(here.t)} · ${entry.manual ? "placed by hand" : `match ${Math.round(entry.score * 100)} %`}`;

        // what the magnifier needs: a box to be drawn, or help where it lost the area
        let text = "";
        lensChipLost = null;
        if (lensDrawing) {
            text = lensNote || (lens && lens.fixing ? "Draw the box where the area is in this picture" : "Drag a box around what to magnify");
        } else if (lens && here) {
            for (const dir of [direction, -direction]) {
                const edge = dir > 0 ? lens.hi : lens.lo, lost = lens.lost[dir];
                if (lost && frames.same(edge, here)) {
                    lensChipLost = { ...lost, dir };
                    text = `Lost it in the ${dir > 0 ? "next" : "previous"} photo: ${LOST_REASONS[lost.reason] || lost.reason}`;
                    break;
                }
            }
            if (!text && lens.busy && performance.now() - lens.blockedAt < 1500) text = "Following the area…";
        }
        lensChipText.textContent = text;
        lensChip.classList.toggle("visible", !!text);
        lensFix.hidden = !lensChipLost;
        lensStopButton.lastChild.textContent = lensDrawing ? "Cancel" : "Stop";
        const count = lens ? lens.boxes.size : 0;
        enhanceButton.disabled = count < 2;
        enhanceButton.textContent = count >= 2 ? `Enhance · ${Math.min(count, ENHANCE_MAX_FRAMES)}` : "Enhance";
    }

    function lensCancel() {
        if (lensDrawing) {
            const fixing = lens && lens.fixing;
            if (lens) lens.fixing = null;
            setLensDrawing(false);
            if (fixing) jumpTo(t);  // back onto a frame with the box
            if (!lens) root.classList.remove("lens-on");
        } else if (lens) {
            lensStop();
        }
    }

    function lensToggle() {
        if (lensDrawing || lens) lensCancel();
        else if (photoMode && shown) setLensDrawing(true);
    }

    function lensInput() {
        let rect = null;
        const at = e => ({
            x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
            y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
        });
        pictureEl.addEventListener("pointerdown", e => {
            if (!lensDrawing || e.button !== 0 || e.target.closest("button, a, select, input")) return;
            rect = view.getBoundingClientRect();
            if (!rect.width || !shown) return;
            pictureEl.setPointerCapture(e.pointerId);
            lensDrawStart = { ...at(e), frame: shown };
            lensDrawn = { x: lensDrawStart.x, y: lensDrawStart.y, w: 0, h: 0 };
            lensNote = "";
            dirty = true;
        });
        pictureEl.addEventListener("pointermove", e => {
            if (!lensDrawStart) return;
            const p = at(e), s = lensDrawStart;
            lensDrawn = { x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y) };
            dirty = true;
        });
        const end = () => {
            if (!lensDrawStart) return;
            const box = lensDrawn, frame = lensDrawStart.frame;
            lensDrawStart = null;
            if (!box || box.w * rect.width < LENS_MIN_DRAW_PX || box.h * rect.height < LENS_MIN_DRAW_PX || !frames.same(frame, shown)) {
                lensDrawn = null;
                lensNote = "Drag to draw a box around what to magnify";
                dirty = true;
                return;
            }
            lensPlace(frame, box);
        };
        pictureEl.addEventListener("pointerup", end);
        pictureEl.addEventListener("pointercancel", end);

        lensButton.addEventListener("click", lensToggle);
        $("rp-lens-close").addEventListener("click", lensStop);
        enhanceButton.addEventListener("click", enhance);
        $("rp-enhance-close").addEventListener("click", () => enhanceDialog.close());
        enhanceDialog.addEventListener("click", e => { if (e.target === enhanceDialog) enhanceDialog.close(); });  // the backdrop
        lensStopButton.addEventListener("click", lensCancel);
        lensFix.addEventListener("click", () => {
            if (!lens || !lensChipLost) return;
            lens.fixing = { frame: lensChipLost.frame, dir: lensChipLost.dir };
            setLensDrawing(true);
            jumpTo(lensChipLost.frame.t);
        });
        new ResizeObserver(() => { lensShown = null; dirty = true; }).observe(lensEl);
        new ResizeObserver(() => { dirty = true; }).observe(pictureEl);
    }

    // ---------- enhance: the followed photos merged into one sharper picture ----------

    const ENHANCE_MAX_FRAMES = 40;    // the photos nearest the playhead, at most

    function enhanceFrames() {
        if (!lens) return [];
        return [...lens.boxes.values()]
            .sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))
            .slice(0, ENHANCE_MAX_FRAMES);
    }

    function showCanvas(canvas, img) {
        canvas.width = img.w;
        canvas.height = img.h;
        canvas.getContext("2d").putImageData(new ImageData(img.data, img.w, img.h), 0, 0);
    }

    function enhance() {
        const entries = enhanceFrames();
        if (entries.length < 2 || enhanceDialog.open) return;
        setPlaying(false);
        const info = $("rp-enhance-info"), caption = $("rp-enhance-caption"), singleCaption = $("rp-enhance-single-caption"), download = $("rp-enhance-download");
        info.textContent = `Combining ${entries.length} photos…`;
        caption.textContent = singleCaption.textContent = "";
        download.hidden = true;
        for (const id of ["rp-enhance-combined", "rp-enhance-single"]) { const c = $(id); c.width = c.height = 0; }
        enhanceDialog.showModal();
        // let the dialog appear before the work starts
        setTimeout(() => {
            let res = null;
            try {
                res = SuperRes.combine(entries.map(e => {
                    const c = e.crop.canvas;
                    const data = c.getContext("2d").getImageData(0, 0, c.width, c.height);
                    return { img: { w: c.width, h: c.height, data: data.data }, box: e.crop.box, weight: e.manual ? 1 : Math.max(0.3, e.score) };
                }));
            } catch (err) {
                console.error("Could not combine the photos:", err);
            }
            if (!res) { info.textContent = "Could not combine these photos."; return; }
            const combinedCanvas = $("rp-enhance-combined"), singleCanvas = $("rp-enhance-single");
            combinedCanvas.closest("figure").hidden = !res.combined;
            if (res.combined) showCanvas(combinedCanvas, res.combined);
            showCanvas(singleCanvas, res.single);
            const span = entries.reduce((a, e) => [Math.min(a[0], e.t), Math.max(a[1], e.t)], [Infinity, -Infinity]);
            info.textContent = `${fmtTime.format(span[0])} – ${fmtTime.format(span[1])} · ${res.scale}× enlarged`;
            const left = res.skipped ? ` (${res.skipped} left out: they did not line up)` : "";
            if (res.combined) {
                caption.textContent = `Combined from ${res.used} photos${left}` + (res.gain != null ? ` · predicts a left-out photo ${Math.round(res.gain * 100)} % better than the sharpest photo alone` : "");
                singleCaption.textContent = "The sharpest single photo, enlarged the same way";
            } else if (res.used < 3) {
                singleCaption.textContent = `Only ${res.used} photo${res.used === 1 ? "" : "s"} lined up${left}, too few to combine. This is the sharpest one, enlarged.`;
            } else {
                singleCaption.textContent = `Combining ${res.used} photos${left} did not bring out more than the sharpest photo shows, so here is that photo, enlarged. Photos where the car moves less between shots, or more of them, combine better.`;
            }
            const shownCanvas = res.combined ? combinedCanvas : singleCanvas;
            shownCanvas.toBlob(blob => {
                if (!blob) return;
                if (download.href) URL.revokeObjectURL(download.href);
                download.href = URL.createObjectURL(blob);
                download.download = `waypointdb-enhanced-${localInputValue(t).replace(/[:T]/g, "-")}.png`;
                download.hidden = false;
            }, "image/png");
        }, 30);
    }

    // where the playhead can go with the magnifier on: [from, to] in ms, ends at the data's edges
    function lensRange() {
        if (!lens) return null;
        const [lo, hi] = lensLimits();
        return [Math.max(lo, cfg.first != null ? cfg.first : lo), Math.min(hi, cfg.last != null ? cfg.last : hi)];
    }

    // the range on the map's track
    let lensHighlight = null, lensHighlightKey = "";
    function updateLensHighlight() {
        const range = lensRange();
        const key = range ? `${range[0]}:${range[1]}:${track.length}` : "";
        if (key === lensHighlightKey) return;
        lensHighlightKey = key;
        if (lensHighlight) { lensHighlight.remove(); lensHighlight = null; }
        if (!range || !map) return;
        const latlngs = [], a = positionAt(range[0]), b = positionAt(range[1]);
        if (a) latlngs.push(a);
        for (let i = Math.max(0, trackIndexAt(range[0]) + 1); i < track.length && track[i][0] < range[1]; i++) latlngs.push([track[i][1], track[i][2]]);
        if (b) latlngs.push(b);
        if (latlngs.length < 2) return;
        lensHighlight = L.polyline(latlngs, { color: "#ffd400", weight: 12, opacity: 0.55, lineCap: "round", interactive: false, renderer }).addTo(map);
        lensHighlight.bringToBack();
    }

    // ---------- map ----------

    function initMap() {
        renderer = L.canvas({ padding: 0.5 });
        map = L.map(mapEl, { preferCanvas: true, renderer });
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
            attribution: "&copy; OpenStreetMap contributors", maxZoom: 19,
        }).addTo(map);
        trackLayer = L.featureGroup().addTo(map);
        dot = L.circleMarker([0, 0], { radius: 8, color: "#fff", weight: 3, fillColor: "#d6336c", fillOpacity: 1, interactive: false, renderer });
        map.setView([0, 0], 2);
        // a click on the track jumps to when it was driven
        trackLayer.on("click", e => {
            let best = null, bestD = Infinity;
            for (const p of track) {
                const d = (p[1] - e.latlng.lat) ** 2 + (p[2] - e.latlng.lng) ** 2;
                if (d < bestD) { bestD = d; best = p; }
            }
            if (best) jumpTo(best[0]);
        });
        map.on("dragstart", () => { userPannedAt = performance.now(); });
    }

    function scheduleTrackDraw() {
        if (trackDrawTimer) return;
        trackDrawTimer = setTimeout(() => {
            trackDrawTimer = null;
            drawTrackLayer();
        }, 250);
    }

    // the track in speed colors; consecutive segments of one color are one line
    function drawTrackLayer() {
        if (!map) return;
        trackLayer.clearLayers();
        let run = null;
        const flush = () => {
            if (run && run.latlngs.length > 1) L.polyline(run.latlngs, { color: run.color, weight: 4, opacity: 0.9, renderer }).addTo(trackLayer);
            run = null;
        };
        for (let i = 0; i < track.length - 1; i++) {
            const a = track[i], b = track[i + 1];
            if (b[0] - a[0] > LINE_GAP_MS) { flush(); continue; }
            const color = speedColor(a[4] == null ? null : Math.round(a[4] * 3.6 / 5) * 5);
            if (!run || run.color !== color) {
                flush();
                run = { color, latlngs: [[a[1], a[2]]] };
            }
            run.latlngs.push([b[1], b[2]]);
        }
        flush();
        if (map.hasLayer(dot)) dot.bringToFront();
    }

    function updateMap(moving) {
        const pos = positionAt(t);
        mapFrame.classList.toggle("no-position", !pos);
        mapFrame.dataset.note = trackFailed && !track.length ? "The track could not be loaded" : "No position at this time";
        if (!pos) {
            dot.remove();
            return;
        }
        dot.setLatLng(pos);
        if (!map.hasLayer(dot)) dot.addTo(map);
        if (!followed) {
            map.setView(pos, Math.max(map.getZoom(), 15), { animate: false });
            followed = true;
        } else if (performance.now() - userPannedAt > 3000 && !map.getBounds().pad(-0.25).contains(pos)) {
            map.panTo(pos, { animate: !moving, duration: 0.3 });
        }
    }

    // ---------- tape ----------

    const TICK_STEPS = [1e3, 5e3, 10e3, 30e3, 60e3, 5 * 60e3, 10 * 60e3, 30 * 60e3, 36e5, 3 * 36e5, 6 * 36e5, 12 * 36e5, 864e5, 7 * 864e5];
    const SPEED_SCALES = [30, 60, 100, 150, 200, 300];

    function localMidnight(ms) {
        const d = new Date(ms);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
    }

    function drawTape() {
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        const pxPerMs = w / span, t0 = t - span / 2, t1 = t + span / 2;
        const x = ms => (ms - t0) * pxPerMs;
        const graphTop = 22, photoBand = 14, graphBottom = h - photoBand - 6;
        ctx.font = "11px Inter, system-ui, sans-serif";

        // stretches without data: points and photos merged; thinned-out tiles get a coarser threshold
        const gapMin = Math.max(GAP_MS, span / 150);
        const times = [];
        const ti0 = Math.max(0, trackIndexAt(t0)), ti1 = Math.min(track.length - 1, trackIndexAt(t1) + 1);
        for (let i = ti0; i <= ti1 && i < track.length; i++) times.push(track[i][0]);
        const pi0 = Math.max(0, indexAt(t0)), pi1 = Math.min(photos.length - 1, indexAt(t1) + 1);
        for (let i = pi0; i <= pi1 && i < photos.length; i++) times.push(photos[i].t);
        times.sort((a, b) => a - b);
        const before = prevData(t0), after = nextData(t1);
        if (before != null && (!times.length || before < times[0])) times.unshift(before);
        if (after != null && (!times.length || after > times[times.length - 1])) times.push(after);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const shade = (xa, xb, alpha) => {
            ctx.globalAlpha = alpha;
            ctx.fillStyle = colors.muted;
            ctx.fillRect(xa, graphTop - 4, xb - xa, h - graphTop);
            ctx.globalAlpha = 1;
        };
        const known = fineTileDone(t) || inKnownGap(t) || track.length > 0;
        if (known) {
            const edges = [cfg.first != null ? cfg.first : -Infinity].concat(times, [cfg.last != null ? cfg.last : Infinity]);
            for (let i = 0; i < edges.length - 1; i++) {
                const a = edges[i], b = edges[i + 1];
                if (b - a <= gapMin || b < t0 || a > t1) continue;
                const xa = Math.max(0, x(a)), xb = Math.min(w, x(b));
                shade(xa, xb, 0.1);
                const label = `no data · ${duration(b - a)}`;
                if (isFinite(b - a) && xb - xa > ctx.measureText(label).width + 16) {
                    ctx.fillStyle = colors.muted;
                    ctx.fillText(label, (xa + xb) / 2, (graphTop + graphBottom) / 2);
                }
            }
        }
        // before the first and after the last data of the trace
        if (cfg.first != null && x(cfg.first) > 0) shade(0, Math.min(w, x(cfg.first)), 0.22);
        if (cfg.last != null && x(cfg.last) < w) shade(Math.max(0, x(cfg.last)), w, 0.22);

        // speed graph: per pixel column the highest speed, on a scale that fits the visible part
        const cols = [];
        let maxKmh = 0;
        for (let i = ti0; i <= ti1 && i < track.length; i++) {
            const p = track[i];
            if (p[4] == null) continue;
            const px = Math.round(x(p[0])), kmh = p[4] * 3.6;
            const last = cols[cols.length - 1];
            if (last && last.px === px) {
                if (kmh > last.kmh) last.kmh = kmh;
                last.t = p[0];
            } else cols.push({ px, kmh, t: p[0] });
            if (px >= 0 && px <= w && kmh > maxKmh) maxKmh = kmh;
        }
        const scale = SPEED_SCALES.find(s => s >= maxKmh) || Math.ceil(maxKmh / 100) * 100;
        const y = kmh => graphBottom - Math.min(1, kmh / scale) * (graphBottom - graphTop);
        ctx.globalAlpha = 0.5;
        ctx.strokeStyle = colors.border;
        ctx.setLineDash([2, 4]);
        ctx.beginPath();
        ctx.moveTo(0, graphTop + 0.5);
        ctx.lineTo(w, graphTop + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        ctx.fillStyle = colors.muted;
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText(`${scale} km/h`, w - 6, graphTop + 3);
        const lineGap = Math.max(POSITION_GAP_MS, span / 100);
        for (let i = 0; i < cols.length - 1; i++) {
            const a = cols[i], b = cols[i + 1];
            if (b.t - a.t > lineGap) continue;
            // a soft area under the line, and the line in speed colors
            ctx.globalAlpha = 0.18;
            ctx.fillStyle = speedColor(a.kmh);
            ctx.beginPath();
            ctx.moveTo(a.px, graphBottom);
            ctx.lineTo(a.px, y(a.kmh));
            ctx.lineTo(b.px, y(b.kmh));
            ctx.lineTo(b.px, graphBottom);
            ctx.closePath();
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.strokeStyle = speedColor(a.kmh);
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(a.px, y(a.kmh));
            ctx.lineTo(b.px, y(b.kmh));
            ctx.stroke();
        }
        ctx.lineWidth = 1;

        // photos: one mark each along the bottom
        ctx.fillStyle = colors.accent;
        let prevX = -1;
        for (let i = pi0; i <= pi1 && i < photos.length; i++) {
            const px = Math.round(x(photos[i].t));
            if (px === prevX || px < 0 || px > w) continue;
            prevX = px;
            ctx.fillRect(px, h - photoBand - 2, 1, photoBand);
        }

        // with the magnifier on: where the box was followed, so where the playhead can go
        const range = lensRange();
        if (range) {
            const xa = Math.max(0, x(range[0])), xb = Math.min(w, x(range[1]));
            if (xb > xa) {
                ctx.fillStyle = "rgba(255, 212, 0, .16)";
                ctx.fillRect(xa, graphTop - 4, Math.max(1, xb - xa), h - graphTop + 4);
                ctx.fillStyle = "#ffd400";
                ctx.fillRect(xa, h - 4, Math.max(2, xb - xa), 4);
            }
            ctx.fillStyle = "#ff5a36";
            for (const dir of [1, -1]) {
                const lost = lens.lost[dir];
                if (!lost) continue;
                const px = x(lost.frame.t);
                if (px >= -2 && px <= w + 2) ctx.fillRect(Math.round(px) - 1, graphTop - 4, 3, h - graphTop + 4);
            }
        }

        // clock ticks and labels along the top
        const step = TICK_STEPS.find(s => s * pxPerMs >= 90) || TICK_STEPS[TICK_STEPS.length - 1];
        const zoneOffset = new Date(t).getTimezoneOffset() * 60e3;  // ticks line up with local time
        let tick = step >= 864e5 ? localMidnight(t0) : Math.floor((t0 - zoneOffset) / step) * step + zoneOffset;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        for (; tick <= t1; tick += step) {
            const px = x(tick), d = new Date(tick);
            const midnight = d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
            ctx.fillStyle = colors.border;
            ctx.globalAlpha = midnight ? 1 : 0.6;
            ctx.fillRect(Math.round(px), midnight ? 0 : 14, 1, midnight ? h : 6);
            ctx.globalAlpha = 1;
            ctx.fillStyle = midnight ? colors.text : colors.muted;
            const label = step >= 7 * 864e5 ? fmtMonth.format(tick) : midnight || step >= 864e5 ? fmtDay.format(tick) : (step < 60e3 ? fmtTickSec : fmtTick).format(tick);
            ctx.fillText(label, px + 4, 12);
        }
    }

    // ---------- the loop ----------

    function clamp(time) {
        if (cfg.first != null) time = Math.max(time, cfg.first - span * 0.25);
        if (cfg.last != null) time = Math.min(time, cfg.last + span * 0.25);
        return time;
    }

    function moveTo(time) {
        let clamped = clamp(time);
        if (lens) {
            // not past a frame the magnifier has not followed the box into
            const [lo, hi] = lensLimits(), gated = Math.min(hi, Math.max(lo, clamped));
            if (gated !== clamped) {
                lens.blockedAt = performance.now();
                if (playing && lens.lost[gated < clamped ? 1 : -1]) setPlaying(false);
                clamped = gated;
            }
        }
        if (clamped !== time) velocity = 0;
        if (clamped === t) return;
        direction = clamped > t ? 1 : -1;
        t = clamped;
        lastMoveAt = performance.now();
        urlWritten = false;
        dirty = true;
    }

    function jumpTo(time) {
        velocity = 0;
        moveTo(time);
    }

    function frame(now) {
        const dt = Math.min(64, now - (lastFrame || now));
        lastFrame = now;

        if (playing) {
            const speed = parseFloat(speedSelect.value);
            let next = t + dt * speed;
            const prev = prevData(t), following = nextData(t);
            if (following == null) {
                if (cfg.last == null || t >= cfg.last) { setPlaying(false); next = t; }
            } else if (
                // only real gaps are skipped; everything else plays at the chosen speed
                following - (prev != null ? prev : -Infinity) > GAP_MS
                && (following - t) / speed > PLAY_SKIP_WAIT_MS
                && (prev == null || (t - prev) / speed > PLAY_GAP_LINGER_MS)
            ) {
                next = following;
            }
            moveTo(next);
            direction = 1;
        } else if (velocity) {
            moveTo(t + velocity * dt);
            velocity *= Math.exp(-dt / FLING_DECAY_MS);
            if (Math.abs(velocity * 16) < span / 4000) velocity = 0;
        }

        if (dirty) {
            dirty = false;
            render(now);
        } else if (!playing && now - lastMoveAt > FULL_RES_IDLE_MS) {
            showFullResolution();
        }
        if (!urlWritten && !playing && now - lastMoveAt > URL_IDLE_MS) writeUrl();
        requestAnimationFrame(frame);
    }

    function render(now) {
        ensureTrack();
        ensurePhotos();
        ensureNeighbors();

        const mode = updatePhotoMode();
        if (mode !== photoMode) {
            photoMode = mode;
            root.classList.toggle("no-photos", !photoMode);
        }

        drawTape();

        const date = new Date(t);
        timeEl.textContent = fmtTime.format(date);
        dateEl.textContent = fmtDate.format(date);
        const speed = speedAt(t);
        speedEl.textContent = speed == null ? "–" : Math.round(speed * 3.6);
        speedDot.style.background = speedColor(speed == null ? null : speed * 3.6);

        // the picture: the last photo at or before the playhead, dimmed when it is older than a gap
        const i = indexAt(t);
        if (photoMode) {
            const photo = i >= 0 ? photos[i] : photos[0];
            showPhoto(photo || null);
            if (i >= 0) preload(i);
            noteEl.textContent = photo && photo.src ? photo.src : "";
            const stale = !photo || i < 0 || t - photo.t > GAP_MS;
            root.classList.toggle("photo-stale", stale);
            const nextPhoto = nextPhotoAfter(t);
            if (stale) {
                const parts = [];
                if (photo && i >= 0) parts.push(`last photo ${duration(t - photo.t)} ago`);
                if (nextPhoto != null) parts.push(`next in ${duration(nextPhoto - t)}`);
                photoChipText.textContent = parts.join(" · ") || "No photos here";
            }
            photoChip.classList.toggle("visible", stale);
            $("rp-next-photo").hidden = nextPhoto == null;
        } else {
            noteEl.textContent = "";
            root.classList.remove("photo-stale");
        }
        originalLink.hidden = !photoMode || !shown;

        // a stretch without any data: say how long, and offer to cross it
        const prev = prevData(t), next = nextData(t);
        const certain = inKnownGap(t) || fineTileDone(t);
        const gap = certain && (prev == null || t - prev > GAP_MS) && (next == null || next - t > GAP_MS);
        if (gap) {
            const parts = ["No data"];
            if (prev != null) parts.push(`last ${duration(t - prev)} ago`);
            if (next != null) parts.push(`next in ${duration(next - t)}`);
            dataChipText.textContent = parts.join(" · ");
        }
        dataChip.classList.toggle("visible", gap);
        $("rp-skip").hidden = next == null;

        lensWork();
        renderLens();
        updateLensHighlight();

        updateMap(now - lastMoveAt < 150);
        if (document.activeElement !== gotoInput && now - lastMoveAt > 200) gotoInput.value = localInputValue(t);
    }

    function writeUrl() {
        urlWritten = true;
        const url = new URLSearchParams(location.search);
        url.delete("point_id");
        url.delete("photo_id");
        url.set("t", Math.round(t));
        history.replaceState({}, "", `${location.pathname}?${url}`);
    }

    // ---------- input ----------

    function setPlaying(on) {
        playing = on;
        velocity = 0;
        root.classList.toggle("playing", on);
        playButton.setAttribute("aria-label", on ? "Pause" : "Play");
        playButton.title = on ? "Pause (space)" : "Play (space)";
        if (on) {
            shownFull = false;
            if (cfg.last != null && t >= cfg.last) jumpTo(cfg.first);  // at the end: start over
        }
    }

    // with photos nearby step photo by photo, otherwise by a tenth of the tape
    function step(delta) {
        setPlaying(false);
        if (photoMode && photos.length) {
            const i = indexAt(t);
            const target = delta > 0 ? photos[i + 1] : (i >= 0 && t - photos[i].t > 500 ? photos[i] : photos[i - 1]);
            if (target) jumpTo(target.t);
        } else {
            jumpTo(t + delta * span / 10);
        }
    }

    function zoomTape(factor) {
        span = Math.min(SPAN_MAX, Math.max(SPAN_MIN, span * factor));
        dirty = true;
    }

    const msPerPx = () => span / Math.max(1, canvas.clientWidth);

    // drag the tape or the picture: drag left to go forward, flick to coast
    function dragHandler(el) {
        let start = null, samples = [];
        el.addEventListener("pointerdown", e => {
            // buttons on top (skip) must get their click: capturing the pointer would take it
            if (e.button !== 0 || e.target.closest("button, a, select, input")) return;
            if (el === pictureEl && lensDrawing) return;  // drawing a box, not scrubbing
            el.setPointerCapture(e.pointerId);
            start = { x: e.clientX, t, moved: false };
            samples = [[performance.now(), e.clientX]];
            velocity = 0;
            if (playing) setPlaying(false);
        });
        el.addEventListener("pointermove", e => {
            if (!start) return;
            if (Math.abs(e.clientX - start.x) > 3) start.moved = true;
            moveTo(start.t - (e.clientX - start.x) * msPerPx());
            samples.push([performance.now(), e.clientX]);
            if (samples.length > 6) samples.shift();
        });
        const end = e => {
            if (!start) return;
            const now = performance.now();
            const recent = samples.filter(s => now - s[0] < 100);
            if (start.moved && recent.length > 1) {
                const [ta, xa] = recent[0], [tb, xb] = recent[recent.length - 1];
                if (tb > ta) velocity = -(xb - xa) / (tb - ta) * msPerPx();
            } else if (!start.moved && el === canvas) {
                const rect = canvas.getBoundingClientRect();  // a click on the tape jumps there
                jumpTo(t + (e.clientX - rect.left - rect.width / 2) * msPerPx());
            }
            start = null;
        };
        el.addEventListener("pointerup", end);
        el.addEventListener("pointercancel", end);
    }

    // on the picture any scroll moves through time; on the tape only a sideways one does, and
    // scrolling up and down zooms the tape
    function onWheel(e) {
        e.preventDefault();
        velocity = 0;
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientWidth : 1;
        if (e.ctrlKey) {
            zoomTape(Math.exp(e.deltaY * unit * 0.01));  // pinch: zoom the tape
            return;
        }
        if (e.currentTarget === canvas && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            zoomTape(Math.exp(e.deltaY * unit * 0.003));
            return;
        }
        if (playing) setPlaying(false);
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        moveTo(t + delta * unit * msPerPx());
    }

    // Safari reports a trackpad pinch as gesture events
    let pinchBase = null;
    function onGesture(e) {
        e.preventDefault();
        if (e.type === "gesturestart") pinchBase = span;
        else if (e.type === "gesturechange" && pinchBase) {
            span = Math.min(SPAN_MAX, Math.max(SPAN_MIN, pinchBase / e.scale));
            dirty = true;
        } else pinchBase = null;
    }

    function onKey(e) {
        if (e.target.closest && e.target.closest("select, input, textarea")) return;
        if (enhanceDialog.open) return;
        switch (e.key) {
            case " ": setPlaying(!playing); break;
            case "ArrowRight": step(1); break;
            case "ArrowLeft": step(-1); break;
            case "+": case "=": zoomTape(1 / 1.5); break;
            case "-": zoomTape(1.5); break;
            case "m": case "M": lensToggle(); break;
            case "e": case "E": enhance(); break;
            case "Escape": if (!lensDrawing && !lens) return; lensCancel(); break;
            default: return;
        }
        e.preventDefault();
    }

    // ---------- start ----------

    readColors();
    const legend = document.getElementById("speed-scale");
    if (legend) legend.style.background = `linear-gradient(90deg, ${SPEED_STOPS.map((s, i) => `rgb(${s.color.join(",")}) ${i / (SPEED_STOPS.length - 1) * 100}%`).join(", ")})`;
    initMap();

    lensInput();
    for (const el of [canvas, pictureEl]) {
        dragHandler(el);
        el.addEventListener("wheel", onWheel, { passive: false });
        ["gesturestart", "gesturechange", "gestureend"].forEach(type => el.addEventListener(type, onGesture, { passive: false }));
    }
    document.addEventListener("keydown", onKey);
    // space toggles playing; keep a focused button from also reacting to it
    document.addEventListener("keyup", e => { if (e.key === " " && e.target.closest && e.target.closest("button")) e.preventDefault(); });
    playButton.addEventListener("click", () => setPlaying(!playing));
    $("rp-prev").addEventListener("click", () => step(-1));
    $("rp-next").addEventListener("click", () => step(1));
    $("rp-zoom-in").addEventListener("click", () => zoomTape(1 / 1.5));
    $("rp-zoom-out").addEventListener("click", () => zoomTape(1.5));
    $("rp-skip").addEventListener("click", () => { const next = nextData(t); if (next != null) jumpTo(next); });
    $("rp-next-photo").addEventListener("click", () => { const next = nextPhotoAfter(t); if (next != null) jumpTo(next); });
    gotoInput.addEventListener("change", () => {
        const ms = new Date(gotoInput.value).getTime();
        if (!isNaN(ms)) { setPlaying(false); jumpTo(ms); gotoInput.blur(); }
    });
    document.addEventListener("themechange", () => { readColors(); dirty = true; scheduleTrackDraw(); });
    new ResizeObserver(() => { dirty = true; map.invalidateSize(); }).observe(mapEl);
    new ResizeObserver(() => { dirty = true; }).observe(canvas);

    requestAnimationFrame(frame);
})();
