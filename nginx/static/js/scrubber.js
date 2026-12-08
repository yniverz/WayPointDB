/* Photo scrubber: flip through a trace's photos along a clock-time timeline, like a film.
 *
 * Opened from a photo on the Photos page. The timeline is real clock time with the
 * playhead in the middle; it scrolls endlessly in both directions, loading photos
 * (and the track for the small map) a page at a time as it gets near the loaded edge.
 * The picture is the last photo taken at or before the playhead. */
(function () {
    "use strict";

    const root = document.getElementById("scrubber");
    if (!root) return;

    const PAGE = 300;                     // photos per request
    const LOAD_AHEAD_PHOTOS = 60;         // load the next page when this close to the loaded edge
    const GAP_MS = 2 * 60e3;              // photos further apart than this leave a gap in the timeline
    const PLAY_SKIP_WAIT_MS = 1500;       // while playing, jump across a gap that would take longer than this
    const PLAY_GAP_LINGER_MS = 400;       // ...after showing the last photo before it for this long
    const SPAN_DEFAULT = 5 * 60e3;        // visible part of the timeline
    const SPAN_MIN = 20e3, SPAN_MAX = 14 * 864e5;
    const FLING_DECAY_MS = 325;           // how quickly a flung timeline slows down
    const FULL_RES_IDLE_MS = 400;         // after standing still this long the full picture is loaded
    const PRELOAD = 10;                   // pictures loaded ahead in the direction of travel
    const CACHE_RADIUS = 40;              // pictures further away than this are dropped
    const TRACK_GAP_MS = 10 * 60e3;       // no position is shown between points further apart
    const FINE_TRACK_MS = 20 * 60e3;      // unthinned track around the playhead, each side

    const $ = id => document.getElementById(id);
    const view = $("sc-img"), canvas = $("sc-timeline"), mapEl = $("sc-map");
    const timeEl = $("sc-time"), dateEl = $("sc-date"), noteEl = $("sc-note");
    const gapEl = $("sc-gap"), gapText = $("sc-gap-text");
    const playButton = $("sc-play"), speedSelect = $("sc-speed"), originalLink = $("sc-original");
    const photoUrl = (id, w) => root.dataset.photoUrl.replace(/0$/, id) + (w ? `?w=${w}` : "");

    // ---------- state ----------

    let open = false;
    let photos = [];                      // {id, t, src}, oldest first
    let byId = new Map();
    let more = { back: true, fwd: true }, loading = { back: null, fwd: null };
    let t = 0, span = SPAN_DEFAULT;
    let velocity = 0;                     // ms of timeline per ms, while a fling coasts
    let playing = false;
    let lastFrame = 0, lastMoveAt = 0, direction = 1, dirty = true;
    let shown = null, shownFull = false;
    const cache = new Map();              // photo id -> Image (thumbnail)

    let map = null, trackLine = null, dot = null;
    let track = [];                       // [ms, lat, lng], oldest first
    let fineRange = null, fineLoading = false, fineTimer = null;
    let trackFailed = false;
    let followed = false;                  // the map has been centred on the track once
    let userPannedAt = 0;                 // the map stops following for a moment after being dragged

    // ---------- helpers ----------

    // index of the last photo at or before time, -1 if none
    function indexAt(time) {
        let lo = 0, hi = photos.length - 1, res = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (photos[mid].t <= time) { res = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return res;
    }

    function trackIndexAt(time) {
        let lo = 0, hi = track.length - 1, res = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (track[mid][0] <= time) { res = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return res;
    }

    function duration(ms) {
        const m = Math.round(ms / 60e3);
        if (m < 60) return `${m} min`;
        const h = Math.floor(m / 60);
        if (h < 48) return `${h} h ${m % 60} min`;
        return `${Math.round(h / 24)} days`;
    }

    const fmtTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const fmtDate = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const fmtTick = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
    const fmtTickSec = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });

    // ---------- loading ----------

    function merge(rows) {
        let added = 0;
        for (const [id, ms, src] of rows) {
            const known = byId.get(id);
            if (known) {
                if (src && !known.src) { known.src = src; dirty = true; }
                continue;
            }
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

    function loadPage(dir) {
        if (loading[dir] || !more[dir] || !photos.length) return;
        const edge = dir === "fwd" ? photos[photos.length - 1].t : photos[0].t;
        const query = `${dir === "fwd" ? "after" : "before"}=${edge}&limit=${PAGE}`;
        loading[dir] = fetch(`${root.dataset.timelineUrl}?${query}`)
            .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
            .then(res => {
                if (!open) return;
                const added = merge(res.photos);
                more[dir] = res.more && added > 0;
                if (res.photos.length) loadTrack(res.photos[0][1] - 5 * 60e3, res.photos[res.photos.length - 1][1] + 5 * 60e3);
            })
            .catch(err => {
                console.error("Could not load photos:", err);
                more[dir] = false;
            })
            .finally(() => {
                loading[dir] = null;
                if (!open) return;
                moveTo(t);      // the end of the trace may just have been found: keep within it
                dirty = true;   // check again whether the next page is needed
            });
    }

    function maybeLoadMore() {
        if (!photos.length) return;
        const i = indexAt(t);
        if (more.fwd && (i > photos.length - LOAD_AHEAD_PHOTOS || t + span > photos[photos.length - 1].t)) loadPage("fwd");
        if (more.back && (i < LOAD_AHEAD_PHOTOS || t - span < photos[0].t)) loadPage("back");
    }

    function mergeTrack(points) {
        if (!points.length) return;
        const all = track.concat(points).sort((a, b) => a[0] - b[0]);
        track = all.filter((p, i) => i === 0 || p[0] !== all[i - 1][0]);
        if (trackLine) trackLine.setLatLngs(track.map(p => [p[1], p[2]]));
        dirty = true;
    }

    function loadTrack(from, to) {
        return fetch(`${root.dataset.trackUrl}?from=${Math.floor(from)}&to=${Math.ceil(to)}`)
            .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
            .then(res => { if (open) { trackFailed = false; mergeTrack(res.points); } })
            .catch(err => {
                console.error("Could not load the track:", err);
                trackFailed = true;
                dirty = true;
            });
    }

    // the coarse track is thinned out over long ranges: fetch it in full around the playhead
    function scheduleFineTrack() {
        if (fineRange && t > fineRange[0] + FINE_TRACK_MS / 4 && t < fineRange[1] - FINE_TRACK_MS / 4) return;
        if (fineLoading) return;
        clearTimeout(fineTimer);
        fineTimer = setTimeout(() => {
            const range = [t - FINE_TRACK_MS, t + FINE_TRACK_MS];
            fineLoading = true;
            loadTrack(range[0], range[1]).finally(() => {
                fineRange = range;
                fineLoading = false;
            });
        }, 200);
    }

    // ---------- pictures ----------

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
        // drop pictures far away from the playhead; clearing src cancels a pending download
        if (cache.size > CACHE_RADIUS * 2 + PRELOAD) {
            const lo = photos[Math.max(0, index - CACHE_RADIUS)], hi = photos[Math.min(photos.length - 1, index + CACHE_RADIUS)];
            for (const [id, img] of cache) {
                const p = byId.get(id);
                if (!p || p.t < lo.t || p.t > hi.t) {
                    if (p !== shown) img.src = "";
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
        // keep the previous picture until the new one is there, so scrubbing never flashes empty
        const swap = () => { if (shown === photo) view.src = img.src; };
        if (img.complete && img.naturalWidth) swap();
        else img.addEventListener("load", swap, { once: true });
    }

    function showFullResolution() {
        if (!shown || shownFull || playing) return;
        shownFull = true;
        const photo = shown, full = new Image();
        full.src = photoUrl(photo.id);
        full.addEventListener("load", () => { if (shown === photo && !playing) view.src = full.src; }, { once: true });
    }

    // ---------- map ----------

    function initMap() {
        if (map || !window.L) return;
        map = L.map(mapEl, { zoomControl: false, attributionControl: true, preferCanvas: true });
        L.control.zoom({ position: "topright" }).addTo(map);
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
            attribution: "&copy; OpenStreetMap contributors", maxZoom: 19,
        }).addTo(map);
        trackLine = L.polyline([], { color: "#3a7bf7", weight: 3, opacity: 0.85 }).addTo(map);
        dot = L.circleMarker([0, 0], { radius: 7, color: "#fff", weight: 2, fillColor: "#f0709a", fillOpacity: 1, interactive: false });
        map.setView([0, 0], 2);
        // a click on the track jumps to the time it was there
        trackLine.on("click", e => {
            let best = null, bestD = Infinity;
            for (const p of track) {
                const d = (p[1] - e.latlng.lat) ** 2 + (p[2] - e.latlng.lng) ** 2;
                if (d < bestD) { bestD = d; best = p; }
            }
            if (best) jumpTo(best[0]);
        });
        map.on("dragstart", () => { userPannedAt = performance.now(); });
    }

    function positionAt(time) {
        const i = trackIndexAt(time);
        if (i < 0 || i >= track.length - 1) {
            const p = track[i];
            return p && Math.abs(time - p[0]) < TRACK_GAP_MS / 2 ? [p[1], p[2]] : null;
        }
        const a = track[i], b = track[i + 1];
        if (b[0] - a[0] > TRACK_GAP_MS) return null;
        const f = (time - a[0]) / (b[0] - a[0]);
        return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    }

    function updateMap(moving) {
        if (!map) return;
        const pos = positionAt(t);
        mapEl.classList.toggle("no-position", !pos);
        mapEl.dataset.note = trackFailed && !track.length ? "The track could not be loaded" : "No position at this time";
        if (!pos) {
            dot.remove();
            return;
        }
        dot.setLatLng(pos);
        if (!map.hasLayer(dot)) dot.addTo(map);
        if (!followed) {
            map.setView(pos, Math.max(map.getZoom(), 14), { animate: false });
            followed = true;
        } else if (performance.now() - userPannedAt > 3000 && !map.getBounds().pad(-0.25).contains(pos)) {
            map.panTo(pos, { animate: !moving, duration: 0.3 });
        }
    }

    // ---------- timeline ----------

    const TICK_STEPS = [1e3, 5e3, 10e3, 30e3, 60e3, 5 * 60e3, 10 * 60e3, 30 * 60e3, 36e5, 3 * 36e5, 6 * 36e5, 12 * 36e5, 864e5];

    function localMidnight(ms) {
        const d = new Date(ms);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
    }

    function drawTimeline() {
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
        const barTop = 22, barH = h - barTop - 6;

        // gaps: stretches without photos
        const first = Math.max(0, indexAt(t0)), last = Math.min(photos.length - 1, indexAt(t1) + 1);
        ctx.fillStyle = "rgba(255,255,255,0.04)";
        ctx.fillRect(0, barTop, w, barH);
        ctx.font = "11px Inter, system-ui, sans-serif";
        ctx.textBaseline = "middle";
        for (let i = first; i < last; i++) {
            const a = photos[i], b = photos[i + 1];
            if (b.t - a.t <= GAP_MS) continue;
            const xa = Math.max(0, x(a.t)), xb = Math.min(w, x(b.t));
            ctx.fillStyle = "rgba(0,0,0,0.45)";
            ctx.fillRect(xa, barTop, xb - xa, barH);
            const label = `no photos · ${duration(b.t - a.t)}`;
            if (xb - xa > ctx.measureText(label).width + 16) {
                ctx.fillStyle = "rgba(255,255,255,0.4)";
                ctx.textAlign = "center";
                ctx.fillText(label, (xa + xb) / 2, barTop + barH / 2);
            }
        }
        // before the first and after the last photo of the trace
        ctx.fillStyle = "rgba(0,0,0,0.6)";
        if (!more.back && photos.length && x(photos[0].t) > 0) ctx.fillRect(0, barTop, x(photos[0].t), barH);
        if (!more.fwd && photos.length && x(photos[photos.length - 1].t) < w) {
            const xe = x(photos[photos.length - 1].t);
            ctx.fillRect(xe, barTop, w - xe, barH);
        }

        // one mark per photo
        ctx.fillStyle = "#f0709a";
        let prevX = -1;
        for (let i = first; i <= last && i < photos.length; i++) {
            const px = Math.round(x(photos[i].t));
            if (px === prevX) continue;
            prevX = px;
            ctx.fillRect(px, barTop + 4, 1, barH - 8);
        }

        // clock ticks and labels
        const step = TICK_STEPS.find(s => s * pxPerMs >= 90) || TICK_STEPS[TICK_STEPS.length - 1];
        const zoneOffset = new Date(t).getTimezoneOffset() * 60e3;  // steps line up with local time
        let tick = step >= 864e5 ? localMidnight(t0) : Math.floor((t0 - zoneOffset) / step) * step + zoneOffset;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        for (; tick <= t1; tick += step) {
            const px = x(tick);
            const midnight = new Date(tick).getHours() === 0 && new Date(tick).getMinutes() === 0;
            ctx.fillStyle = midnight ? "rgba(255,255,255,0.55)" : "rgba(255,255,255,0.22)";
            ctx.fillRect(Math.round(px), midnight ? 0 : 12, 1, midnight ? h : 10);
            ctx.fillStyle = midnight ? "rgba(255,255,255,0.9)" : "rgba(255,255,255,0.6)";
            const label = midnight || step >= 864e5 ? fmtDay.format(tick) : (step < 60e3 ? fmtTickSec : fmtTick).format(tick);
            ctx.fillText(label, px + 4, 11);
        }
    }

    // ---------- the loop ----------

    function frame(now) {
        if (!open) return;
        const dt = Math.min(64, now - (lastFrame || now));
        lastFrame = now;

        if (playing) {
            const speed = parseFloat(speedSelect.value);
            let next = t + dt * speed;
            const i = indexAt(t);
            const current = photos[i], following = photos[i + 1];
            if (!following) {
                if (!more.fwd) { setPlaying(false); next = t; }
                else next = Math.min(next, photos.length ? photos[photos.length - 1].t : t);  // wait for the next page
            } else if (
                // only real gaps (photos further apart than GAP_MS) are skipped; photos a few
                // seconds apart play at the chosen speed however long that takes
                following.t - (current ? current.t : -Infinity) > GAP_MS
                && (following.t - t) / speed > PLAY_SKIP_WAIT_MS
                && (!current || (t - current.t) / speed > PLAY_GAP_LINGER_MS)
            ) {
                next = following.t;  // skip the gap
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
        requestAnimationFrame(frame);
    }

    function clamp(time) {
        if (!photos.length) return time;
        if (!more.back) time = Math.max(time, photos[0].t - span * 0.25);
        if (!more.fwd) time = Math.min(time, photos[photos.length - 1].t + span * 0.25);
        return time;
    }

    function moveTo(time) {
        const clamped = clamp(time);
        if (clamped !== time) velocity = 0;
        if (clamped === t) return;
        direction = clamped > t ? 1 : -1;
        t = clamped;
        lastMoveAt = performance.now();
        dirty = true;
    }

    function jumpTo(time) {
        velocity = 0;
        moveTo(time);
    }

    function render(now) {
        drawTimeline();
        const i = indexAt(t);
        const photo = i >= 0 ? photos[i] : photos[0];
        showPhoto(photo || null);
        if (i >= 0) preload(i);

        const date = new Date(t);
        timeEl.textContent = fmtTime.format(date);
        dateEl.textContent = fmtDate.format(date);
        noteEl.textContent = photo && photo.src ? photo.src : "";

        // in a gap the last picture stays up, dimmed, with a way across
        const next = photos[i + 1];
        const stale = !photo || i < 0 || t - photo.t > GAP_MS;
        root.classList.toggle("in-gap", stale);
        if (stale) {
            const parts = [];
            if (photo && i >= 0) parts.push(`last photo ${duration(t - photo.t)} ago`);
            if (next) parts.push(`next in ${duration(next.t - t)}`);
            gapText.textContent = parts.join(" · ") || "No photos here";
        }
        $("sc-skip").hidden = !next || !stale;

        updateMap(now - lastMoveAt < 150);
        scheduleFineTrack();
        maybeLoadMore();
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
            // at the end of the trace, start over from its first loaded photo
            if (!more.fwd && photos.length && t >= photos[photos.length - 1].t) jumpTo(photos[0].t);
        }
    }

    function stepPhoto(delta) {
        setPlaying(false);
        const i = indexAt(t);
        let target;
        if (delta > 0) target = photos[i + 1];
        else target = i >= 0 && t - photos[i].t > 500 ? photos[i] : photos[i - 1];
        if (target) jumpTo(target.t);
    }

    function zoomTimeline(factor) {
        span = Math.min(SPAN_MAX, Math.max(SPAN_MIN, span * factor));
        dirty = true;
    }

    const msPerPx = () => span / Math.max(1, canvas.clientWidth);

    // dragging the timeline or the picture: drag left to go forward, flick to coast
    function dragHandler(el) {
        let start = null, samples = [];
        el.addEventListener("pointerdown", e => {
            // buttons on top of the picture (skip) must get their click: capturing the pointer would take it
            if (e.button !== 0 || e.target.closest("button, a, select, input")) return;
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
                // a click on the timeline jumps there
                const rect = canvas.getBoundingClientRect();
                jumpTo(t + (e.clientX - rect.left - rect.width / 2) * msPerPx());
            }
            start = null;
        };
        el.addEventListener("pointerup", end);
        el.addEventListener("pointercancel", end);
    }

    function onWheel(e) {
        if (mapEl.contains(e.target)) return;  // the map zooms itself
        e.preventDefault();
        velocity = 0;
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientWidth : 1;
        if (e.ctrlKey) {
            zoomTimeline(Math.exp(e.deltaY * unit * 0.01));  // pinch: zoom the timeline
            return;
        }
        if (playing) setPlaying(false);
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        moveTo(t + delta * unit * msPerPx());
    }

    // Safari reports a trackpad pinch as gesture events
    let pinchBase = null;
    function onGesture(e) {
        if (mapEl.contains(e.target)) return;
        e.preventDefault();
        if (e.type === "gesturestart") pinchBase = span;
        else if (e.type === "gesturechange" && pinchBase) {
            span = Math.min(SPAN_MAX, Math.max(SPAN_MIN, pinchBase / e.scale));
            dirty = true;
        } else pinchBase = null;
    }

    function onKey(e) {
        if (!open || e.target.closest("select, input")) return;
        switch (e.key) {
            case "Escape": close(); break;
            case " ": setPlaying(!playing); break;
            case "ArrowRight": stepPhoto(1); break;
            case "ArrowLeft": stepPhoto(-1); break;
            case "+": case "=": zoomTimeline(1 / 1.5); break;
            case "-": zoomTimeline(1.5); break;
            default: return;
        }
        e.preventDefault();
    }

    // ---------- open / close ----------

    async function openAt(id, ms) {
        open = true;
        photos = [];
        byId = new Map();
        more = { back: true, fwd: true };
        loading = { back: null, fwd: null };
        track = [];
        trackFailed = false;
        fineRange = null;
        followed = false;
        shown = null;
        cache.clear();
        t = ms;
        velocity = 0;
        setPlaying(false);
        merge([[id, ms, null]]);

        root.hidden = false;
        document.body.classList.add("scrubbing");
        view.src = photoUrl(id, 960);
        initMap();
        if (trackLine) trackLine.setLatLngs([]);
        if (map) map.invalidateSize();
        lastFrame = 0;
        dirty = true;
        requestAnimationFrame(frame);
        loadPage("fwd");
        loadPage("back");
        loadTrack(ms - 60 * 60e3, ms + 60 * 60e3);
    }

    function close() {
        open = false;
        setPlaying(false);
        root.hidden = true;
        document.body.classList.remove("scrubbing");
        for (const img of cache.values()) img.src = "";
        cache.clear();
        view.removeAttribute("src");
    }

    // ---------- wiring ----------

    dragHandler(canvas);
    dragHandler($("sc-picture"));
    root.addEventListener("wheel", onWheel, { passive: false });
    ["gesturestart", "gesturechange", "gestureend"].forEach(type => root.addEventListener(type, onGesture, { passive: false }));
    document.addEventListener("keydown", onKey);
    // space toggles playing; keep a focused button from also reacting to it
    document.addEventListener("keyup", e => { if (open && e.key === " " && e.target.closest("button")) e.preventDefault(); });
    playButton.addEventListener("click", () => setPlaying(!playing));
    $("sc-prev").addEventListener("click", () => stepPhoto(-1));
    $("sc-next").addEventListener("click", () => stepPhoto(1));
    $("sc-close").addEventListener("click", close);
    $("sc-zoom-in").addEventListener("click", () => zoomTimeline(1 / 1.5));
    $("sc-zoom-out").addEventListener("click", () => zoomTimeline(1.5));
    $("sc-skip").addEventListener("click", () => {
        const next = photos[indexAt(t) + 1];
        if (next) jumpTo(next.t);
    });
    new ResizeObserver(() => { dirty = true; if (map) map.invalidateSize(); }).observe(root);

    // a plain click on a photo opens the scrubber there; with a modifier key it opens the file as before
    document.querySelectorAll("[data-scrub-id]").forEach(link => link.addEventListener("click", e => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        const ms = Date.parse(link.dataset.scrubTs.replace(/(\.\d{3})\d+/, "$1"));
        openAt(parseInt(link.dataset.scrubId, 10), ms);
    }));

    window.WPScrubber = { openAt, close };
})();
