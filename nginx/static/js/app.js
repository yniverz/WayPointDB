/* WayPointDB shared page behaviour. The theme itself is applied by an inline script in <head> to avoid a flash. */

(function () {
    "use strict";

    // ---------- Theme ----------

    const THEMES = ["auto", "light", "dark"];
    const THEME_LABELS = { auto: "Theme: system", light: "Theme: light", dark: "Theme: dark" };

    function storedTheme() {
        try {
            return localStorage.getItem("theme") || "auto";
        } catch (e) {
            return "auto";
        }
    }

    function applyTheme(theme) {
        const dark = theme === "dark" || (theme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
        document.documentElement.setAttribute("data-bs-theme", dark ? "dark" : "light");
        document.querySelectorAll("[data-theme-toggle]").forEach(button => {
            button.title = THEME_LABELS[theme];
            button.setAttribute("aria-label", THEME_LABELS[theme]);
            button.dataset.theme = theme;
        });
        document.dispatchEvent(new CustomEvent("themechange"));
    }

    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        if (storedTheme() === "auto") applyTheme("auto");
    });

    // ---------- Toasts ----------

    function notify(message, type = "info", timeout = 5000) {
        let stack = document.querySelector(".toast-stack");
        if (!stack) {
            stack = document.createElement("div");
            stack.className = "toast-stack";
            stack.setAttribute("role", "status");
            stack.setAttribute("aria-live", "polite");
            document.body.appendChild(stack);
        }
        const toast = document.createElement("div");
        toast.className = "toast-item " + type;
        if (message instanceof Node) toast.appendChild(message);
        else toast.textContent = message;
        stack.appendChild(toast);
        if (timeout) setTimeout(() => toast.remove(), timeout);
        return toast;
    }

    // ---------- Requests ----------

    // POST form fields and return the JSON reply; shows a toast and throws on errors.
    async function postForm(url, fields) {
        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
            body: new URLSearchParams(fields),
        });
        let data = null;
        try {
            data = await response.json();
        } catch (e) {
            // Not JSON, e.g. a redirect to the login page.
        }
        if (!response.ok) {
            const message = (data && data.error) || `Request failed (${response.status})`;
            notify(message, "error");
            throw new Error(message);
        }
        return data;
    }

    function setTraceId(traceId) {
        fetch("/set_trace_id", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ trace_id: traceId }),
        }).then(() => location.reload());
    }

    // ---------- Formatting ----------

    function formatDuration(seconds) {
        if (seconds == null || !isFinite(seconds)) return "–";
        seconds = Math.max(0, Math.round(seconds));
        const d = Math.floor(seconds / 86400);
        const h = Math.floor((seconds % 86400) / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = seconds % 60;
        if (d) return `${d}d ${h}h`;
        if (h) return `${h}h ${m}m`;
        if (m) return `${m}m ${s}s`;
        return `${s}s`;
    }

    function formatDateTime(iso) {
        if (!iso) return "–";
        return new Date(iso).toLocaleString(undefined, {
            year: "numeric", month: "short", day: "numeric",
            hour: "2-digit", minute: "2-digit", second: "2-digit",
        });
    }

    // ---------- Version check ----------

    function isVersionNewer(remote, local) {
        const parse = v => v.replace(/^v/, "").split(".").map(Number);
        const r = parse(remote), l = parse(local);
        for (let i = 0; i < 3; i++) {
            if ((r[i] || 0) !== (l[i] || 0)) return (r[i] || 0) > (l[i] || 0);
        }
        return false;
    }

    function checkVersion() {
        const versionElem = document.getElementById("versionText");
        if (!versionElem) return;
        const localVersion = versionElem.textContent.trim();
        fetch("https://api.github.com/repos/yniverz/WayPointDB/releases/latest")
            .then(response => response.ok ? response.json() : Promise.reject())
            .then(data => {
                const remoteVersion = (data.tag_name || "").trim();
                if (remoteVersion && isVersionNewer(remoteVersion, localVersion)) {
                    const link = document.createElement("a");
                    link.href = "https://github.com/yniverz/WayPointDB/releases/latest";
                    link.target = "_blank";
                    link.rel = "noopener";
                    link.textContent = `${remoteVersion} is available`;
                    versionElem.append(" · ", link.cloneNode(true));

                    const message = document.createElement("span");
                    message.append("A new version of WayPointDB is out: ", link);
                    notify(message, "info", 8000);
                } else if (remoteVersion && remoteVersion !== localVersion) {
                    versionElem.textContent += " (unreleased)";
                }
            })
            .catch(() => {});
    }

    // ---------- Backdrop ----------

    // A copy of the last logged-in user's backdrop is kept in this browser for the login page.
    const BACKDROP_KEY = "loginBackdrop";
    const BACKDROP_TIME_KEY = "loginBackdropSaved";
    const BACKDROP_OPT_OUT_KEY = "loginBackdropOff";
    const BACKDROP_REFRESH_MS = 6 * 60 * 60 * 1000;
    // Local storage holds about 5 MB per site; larger images are not kept.
    const BACKDROP_MAX_LENGTH = 3 * 1024 * 1024;

    function storage(action) {
        try {
            return action(localStorage);
        } catch (e) {
            return null;
        }
    }

    function backdropOnLogin() {
        return storage(s => s.getItem(BACKDROP_OPT_OUT_KEY)) !== "1";
    }

    function forgetBackdrop() {
        storage(s => {
            s.removeItem(BACKDROP_KEY);
            s.removeItem(BACKDROP_TIME_KEY);
        });
    }

    function setBackdropOnLogin(on) {
        storage(s => on ? s.removeItem(BACKDROP_OPT_OUT_KEY) : s.setItem(BACKDROP_OPT_OUT_KEY, "1"));
        if (on) {
            storage(s => s.removeItem(BACKDROP_TIME_KEY));
            rememberBackdrop(document.querySelector(".backdrop[data-src]")?.dataset.src);
        } else {
            forgetBackdrop();
        }
    }

    function rememberBackdrop(src) {
        if (!src || !backdropOnLogin()) return;
        const saved = Number(storage(s => s.getItem(BACKDROP_TIME_KEY)) || 0);
        if (Date.now() - saved < BACKDROP_REFRESH_MS) return;

        fetch(src)
            .then(response => response.status === 200 ? response.blob() : Promise.reject())
            .then(blob => new Promise(resolve => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.readAsDataURL(blob);
            }))
            .then(dataUrl => {
                if (dataUrl.length > BACKDROP_MAX_LENGTH) return;
                storage(s => {
                    s.setItem(BACKDROP_KEY, dataUrl);
                    s.setItem(BACKDROP_TIME_KEY, String(Date.now()));
                });
            })
            .catch(() => {});
    }

    function showBackdrop(backdrop, src) {
        const image = new Image();
        image.onload = () => {
            backdrop.style.backgroundImage = `url("${src}")`;
            backdrop.classList.add("loaded");
        };
        image.src = src;
    }

    function loadBackdrop() {
        const backdrop = document.querySelector(".backdrop");
        if (!backdrop) return;

        if (backdrop.hasAttribute("data-cached")) {
            const cached = backdropOnLogin() ? storage(s => s.getItem(BACKDROP_KEY)) : null;
            if (cached) showBackdrop(backdrop, cached);
            return;
        }

        showBackdrop(backdrop, backdrop.dataset.src);
        rememberBackdrop(backdrop.dataset.src);
    }

    // ---------- Smooth map zoom ----------

    // Leaflet zooms in whole steps, and only after the wheel has stopped for a
    // moment. This replaces its wheel zoom with a continuous one: trackpad
    // scrolling and pinching follow the fingers frame by frame (macOS supplies
    // the momentum), a mouse wheel glides to where it points. Zoom levels are no
    // longer rounded, so the map stays at whatever zoom the gesture ended on.
    function installSmoothZoom(L) {
        const PINCH_RATE = 1 / (100 * Math.LN2); // a pinch arrives as ctrl+wheel with deltaY = -100·ln(scale)
        const SCROLL_RATE = 1 / 150;             // zoom levels per pixel of two-finger scrolling
        const WHEEL_RATE = 1 / 100;              // zoom levels per pixel of a mouse wheel (a notch is ~100 px)
        const WHEEL_STEP = [1 / 3, 1];           // smallest and largest zoom change of one wheel notch
        const WHEEL_GLIDE_MS = 55;               // how quickly a mouse wheel zoom catches up with its target (~250 ms to settle)
        const END_DELAY_MS = 160;                // a gesture ends this long after its last event
        const NEW_STREAM_MS = 300;               // a pause this long starts a new stream of wheel events

        // Mouse wheels jump by whole notches; trackpads send many small pixel deltas.
        function looksLikeMouseWheel(e) {
            if (e.deltaMode !== 0) return true;                       // lines or pages: a wheel
            if (e.deltaX !== 0) return false;                         // sideways movement: a trackpad
            if (typeof e.wheelDeltaY === "number" && e.wheelDeltaY !== 0) {
                if (Math.abs(e.wheelDeltaY + 3 * e.deltaY) < 1) return false; // trackpads on macOS report wheelDelta = -3·delta
                if (e.wheelDeltaY % 120 === 0) return true;
            }
            if (e.deltaY % 4.000244140625 === 0) return true;         // a mouse wheel in Chrome on macOS
            return Math.abs(e.deltaY) >= 50 && Number.isInteger(e.deltaY);
        }

        const SmoothZoom = L.Handler.extend({
            addHooks() {
                const container = this._map.getContainer();
                this._listeners = {
                    wheel: e => this._onWheel(e),
                    gesturestart: e => this._onGestureStart(e),
                    gesturechange: e => this._onGestureChange(e),
                    gestureend: e => this._onGestureEnd(e),
                };
                for (const [type, fn] of Object.entries(this._listeners)) {
                    container.addEventListener(type, fn, { passive: false });
                }
                this._map.on("dragstart", this._finish, this);
                this._active = false;
            },

            removeHooks() {
                const container = this._map.getContainer();
                for (const [type, fn] of Object.entries(this._listeners)) container.removeEventListener(type, fn);
                this._map.off("dragstart", this._finish, this);
                this._finish();
            },

            // ----- input -----

            _onWheel(e) {
                e.preventDefault();
                if (this._pinching) return;  // Safari reports the same pinch as gesture events
                const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this._map.getSize().y : 1);
                if (!px) return;

                const now = performance.now();
                if (e.ctrlKey) {
                    this._kind = "pinch";
                } else if (this._kind === "pinch" || !this._lastWheel || now - this._lastWheel > NEW_STREAM_MS) {
                    this._kind = looksLikeMouseWheel(e) ? "wheel" : "scroll";
                }
                this._lastWheel = now;

                let dz;
                if (this._kind === "pinch") {
                    dz = -px * PINCH_RATE;
                } else if (this._kind === "scroll") {
                    dz = -px * SCROLL_RATE;
                } else {
                    dz = -Math.sign(px) * Math.min(WHEEL_STEP[1], Math.max(WHEEL_STEP[0], Math.abs(px) * WHEEL_RATE));
                }

                this._begin(e);
                this._glide = this._kind === "wheel";
                this._setTarget(this._target + dz);
            },

            // Safari on macOS: pinching is reported as gesture events with an absolute scale.
            _onGestureStart(e) {
                e.preventDefault();
                this._begin(e);
                this._pinching = true;
                this._glide = false;
                this._pinchBase = this._target;
            },

            _onGestureChange(e) {
                e.preventDefault();
                if (!this._pinching) return;
                this._setAnchor(e);
                this._setTarget(this._pinchBase + Math.log2(e.scale));
            },

            _onGestureEnd(e) {
                e.preventDefault();
                this._pinching = false;
                this._scheduleEnd();
            },

            // ----- zooming -----

            _begin(e) {
                const map = this._map;
                if (!this._active) {
                    map._stop();
                    // let a running button or double-click zoom animation finish at once
                    if (map._animatingZoom && map._onZoomTransitionEnd) map._onZoomTransitionEnd();
                    this._active = true;
                    this._moved = false;
                    this._zoom = this._target = this._applied = map.getZoom();
                }
                this._setAnchor(e);
            },

            // The point under the cursor stays where it is while zooming.
            _setAnchor(e) {
                const map = this._map;
                this._anchorPx = map.mouseEventToContainerPoint(e);
                this._anchorLatLng = map.containerPointToLatLng(this._anchorPx);
            },

            _setTarget(zoom) {
                const map = this._map;
                this._target = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), zoom));
                if (!this._frame) this._frame = L.Util.requestAnimFrame(this._step, this);
                this._scheduleEnd();
            },

            _step() {
                this._frame = null;
                const map = this._map;
                if (!this._active) return;
                if (map.getZoom() !== this._applied) {  // something else moved the map meanwhile
                    this._active = false;
                    return;
                }

                const now = performance.now();
                let zoom = this._target;
                if (this._glide) {
                    const dt = Math.min(64, Math.max(4, now - (this._lastFrame || now - 16)));
                    zoom = this._zoom + (this._target - this._zoom) * (1 - Math.exp(-dt / WHEEL_GLIDE_MS));
                    if (Math.abs(this._target - zoom) < 0.01) zoom = this._target;
                }
                this._lastFrame = now;

                if (zoom !== this._zoom) {
                    this._zoom = zoom;
                    const offset = this._anchorPx.subtract(map.getSize().divideBy(2));
                    const center = map.unproject(map.project(this._anchorLatLng, zoom).subtract(offset), zoom);
                    if (!this._moved) {
                        map._moveStart(true, false);
                        this._moved = true;
                    }
                    // "pinch" lets tile layers scale what they have and load new tiles only when the level changes
                    map._move(center, zoom, { pinch: true, round: false });
                    this._applied = map.getZoom();
                }

                if (this._zoom !== this._target) this._frame = L.Util.requestAnimFrame(this._step, this);
                else this._lastFrame = null;
            },

            _scheduleEnd() {
                clearTimeout(this._endTimer);
                this._endTimer = setTimeout(() => {
                    if (this._frame || this._pinching) this._scheduleEnd();
                    else this._finish();
                }, END_DELAY_MS);
            },

            _finish() {
                clearTimeout(this._endTimer);
                if (this._frame) L.Util.cancelAnimFrame(this._frame);
                this._frame = null;
                this._lastFrame = null;
                this._pinching = false;
                if (!this._active) return;
                this._active = false;
                if (this._moved && this._map.getZoom() === this._applied) {
                    // a last plain move so tile layers tidy up, then the usual end events
                    this._map._move(this._map.getCenter(), this._map.getZoom());
                    this._map._moveEnd(true);
                }
            },
        });

        L.Map.mergeOptions({ scrollWheelZoom: false, smoothZoom: true, zoomSnap: 0 });
        L.Map.addInitHook("addHandler", "smoothZoom", SmoothZoom);

        // The heat layer only redraws when a move ends; in between, scale it along with the map.
        if (L.HeatLayer) {
            const proto = L.HeatLayer.prototype;
            const onAdd = proto.onAdd, onRemove = proto.onRemove, reset = proto._reset;
            L.HeatLayer.include({
                onAdd(map) {
                    onAdd.call(this, map);
                    // the plugin scales its canvas around the middle; the map's zoom math scales around the corner
                    this._canvas.style.transformOrigin = "0 0";
                    map.on("zoom", this._followZoom, this);
                },
                onRemove(map) {
                    map.off("zoom", this._followZoom, this);
                    onRemove.call(this, map);
                },
                _reset() {
                    reset.call(this);
                    this._drawnAt = { zoom: this._map.getZoom(), topLeft: this._map.containerPointToLatLng([0, 0]) };
                },
                // during a smooth zoom: the map has already moved
                _followZoom() {
                    if (!this._drawnAt || !this._canvas) return;
                    const map = this._map;
                    L.DomUtil.setTransform(this._canvas, map.latLngToLayerPoint(this._drawnAt.topLeft),
                        map.getZoomScale(map.getZoom(), this._drawnAt.zoom));
                },
                // the animated zoom of the +/- buttons and double-click: the map moves when it ends
                _animateZoom(e) {
                    if (!this._drawnAt || !this._canvas) return;
                    const map = this._map;
                    L.DomUtil.setTransform(this._canvas, map._latLngToNewLayerPoint(this._drawnAt.topLeft, e.zoom, e.center),
                        map.getZoomScale(e.zoom, this._drawnAt.zoom));
                },
            });
        }
    }

    if (window.L && L.Map) installSmoothZoom(L);

    // ---------- Wiring ----------

    document.addEventListener("DOMContentLoaded", () => {
        applyTheme(storedTheme());

        document.querySelectorAll("[data-theme-toggle]").forEach(button => {
            button.addEventListener("click", () => {
                const next = THEMES[(THEMES.indexOf(storedTheme()) + 1) % THEMES.length];
                try { localStorage.setItem("theme", next); } catch (e) { /* not persisted */ }
                applyTheme(next);
            });
        });

        document.querySelectorAll("[data-sidebar-toggle]").forEach(button => {
            button.addEventListener("click", () => document.body.classList.toggle("sidebar-open"));
        });

        const traceSelect = document.getElementById("traceSelect");
        if (traceSelect) traceSelect.addEventListener("change", () => setTraceId(traceSelect.value));

        // Forms with data-confirm ask before submitting (for destructive actions).
        document.querySelectorAll("form[data-confirm]").forEach(form => {
            form.addEventListener("submit", event => {
                if (!confirm(form.dataset.confirm)) event.preventDefault();
            });
        });

        loadBackdrop();
        checkVersion();
    });

    window.WP = { notify, postForm, setTraceId, formatDuration, formatDateTime, backdropOnLogin, setBackdropOnLogin };
})();
