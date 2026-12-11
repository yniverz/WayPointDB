/* Lens tracker: follows a small area of a picture from one frame to the next.
 *
 * It works on grayscale frames made from any picture the browser can draw (an <img>, a <video>
 * at its current time, an ImageBitmap, a canvas), so photos today and video frames later go
 * through the same code. Boxes are in fractions of the frame (x, y, w, h from 0 to 1), so they
 * do not depend on the size a frame was loaded or shown at.
 *
 * Tracking is template matching with normalized cross-correlation: the area as it looked in the
 * previous frame is searched for around its last position in the next one, at a few sizes (things
 * get bigger or smaller as they come closer or move away). It searches a coarse copy first and
 * then refines at full detail. It reports a failure rather than guessing: when the best match is
 * weak, or when another, distant spot matches about as well. */
(function (global) {
    "use strict";

    const MAX_FRAME_WIDTH = 1920;          // larger frames are scaled down before tracking
    const COARSE_MIN_SIDE = 8;             // the template's short side on the coarse search, in pixels
    const FINE_MIN_SIDE = 24;              // ...and at most this many on the refinement (big boxes are scaled down)
    const SCALES = [0.72, 0.8, 0.89, 1, 1.12, 1.25, 1.4];
    const MIN_SCORE = 0.6;                 // a weaker best match counts as lost
    const MIN_MARGIN = 0.04;               // a distant second match this close to the best is ambiguous
    const MIN_DETAIL = 4;                  // the area's contrast (standard deviation, 0-255) needed to track it
    const MIN_BOX_PX = 6;
    const CONTEXT_BELOW = 60;              // boxes smaller than this are followed with the area around them, if need be...
    const CONTEXT_FACTOR = 3;              // ...this many times their size...
    const CONTEXT_MIN_PX = 48;             // ...and at least this wide

    /** A grayscale copy of a picture: {w, h, data: Float32Array of 0-255 luma}. */
    function toGray(source, maxWidth = MAX_FRAME_WIDTH) {
        const sw = source.videoWidth || source.naturalWidth || source.width;
        const sh = source.videoHeight || source.naturalHeight || source.height;
        const f = Math.min(1, maxWidth / sw);
        const w = Math.max(1, Math.round(sw * f)), h = Math.max(1, Math.round(sh * f));
        const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, w, h);
        const rgba = ctx.getImageData(0, 0, w, h).data;
        const data = new Float32Array(w * h);
        for (let i = 0, j = 0; i < data.length; i++, j += 4) data[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
        return { w, h, data };
    }

    /** The area (x, y, w, h in frame pixels, may be fractional) resampled to outW × outH:
     * averaged over the pixels it covers when shrinking, bilinear when not. Outside the frame
     * is NaN, so it never matches. */
    function sample(img, x, y, w, h, outW, outH) {
        const out = new Float32Array(outW * outH);
        const sx = w / outW, sy = h / outH, src = img.data, W = img.w, H = img.h;
        if (sx > 1.5 || sy > 1.5) {
            for (let oy = 0; oy < outH; oy++) {
                const y0 = y + oy * sy, y1 = y0 + sy;
                const iy0 = Math.round(y0), iy1 = Math.max(iy0 + 1, Math.round(y1));
                for (let ox = 0; ox < outW; ox++) {
                    const x0 = x + ox * sx, x1 = x0 + sx;
                    const ix0 = Math.round(x0), ix1 = Math.max(ix0 + 1, Math.round(x1));
                    if (ix0 < 0 || iy0 < 0 || ix1 > W || iy1 > H) { out[oy * outW + ox] = NaN; continue; }
                    let sum = 0;
                    for (let yy = iy0; yy < iy1; yy++) {
                        const row = yy * W;
                        for (let xx = ix0; xx < ix1; xx++) sum += src[row + xx];
                    }
                    out[oy * outW + ox] = sum / ((ix1 - ix0) * (iy1 - iy0));
                }
            }
            return out;
        }
        for (let oy = 0; oy < outH; oy++) {
            const fy = y + (oy + 0.5) * sy - 0.5, iy = Math.floor(fy), ty = fy - iy;
            for (let ox = 0; ox < outW; ox++) {
                const fx = x + (ox + 0.5) * sx - 0.5, ix = Math.floor(fx), tx = fx - ix;
                if (ix < 0 || iy < 0 || ix + 1 >= W || iy + 1 >= H) {
                    // the last row and column: clamp instead of leaving them out
                    if (fx < -0.5 || fy < -0.5 || fx > W - 0.5 || fy > H - 0.5) { out[oy * outW + ox] = NaN; continue; }
                    const cx = Math.min(W - 1, Math.max(0, Math.round(fx))), cy = Math.min(H - 1, Math.max(0, Math.round(fy)));
                    out[oy * outW + ox] = src[cy * W + cx];
                    continue;
                }
                const a = src[iy * W + ix], b = src[iy * W + ix + 1], c = src[(iy + 1) * W + ix], d = src[(iy + 1) * W + ix + 1];
                out[oy * outW + ox] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
            }
        }
        return out;
    }

    /** Zero-mean template with its norm; null when it is flat or partly outside the frame. */
    function prepare(values) {
        let sum = 0;
        for (const v of values) { if (Number.isNaN(v)) return null; sum += v; }
        const mean = sum / values.length, t = new Float32Array(values.length);
        let norm = 0;
        for (let i = 0; i < values.length; i++) { t[i] = values[i] - mean; norm += t[i] * t[i]; }
        return norm > 1e-6 ? { t, norm: Math.sqrt(norm) } : null;
    }

    /** Normalized cross-correlation of a tw × th template over every position of an sw × sh image:
     * a (sw - tw + 1) × (sh - th + 1) map from -1 to 1 (-2 where the image has no data). */
    function ncc(tpl, tw, th, img, sw, sh) {
        const mw = sw - tw + 1, mh = sh - th + 1, n = tw * th;
        const map = new Float32Array(Math.max(0, mw) * Math.max(0, mh)).fill(-2);
        if (mw <= 0 || mh <= 0) return { map, mw: Math.max(0, mw), mh: Math.max(0, mh) };
        // integral images of the values, their squares and of where data is missing
        const iw = sw + 1, s1 = new Float64Array(iw * (sh + 1)), s2 = new Float64Array(iw * (sh + 1)), bad = new Int32Array(iw * (sh + 1));
        for (let y = 0; y < sh; y++) {
            let r1 = 0, r2 = 0, rb = 0;
            for (let x = 0; x < sw; x++) {
                const v = img[y * sw + x];
                if (Number.isNaN(v)) rb++; else { r1 += v; r2 += v * v; }
                const k = (y + 1) * iw + x + 1;
                s1[k] = s1[k - iw] + r1; s2[k] = s2[k - iw] + r2; bad[k] = bad[k - iw] + rb;
            }
        }
        const box = (s, x, y) => s[(y + th) * iw + x + tw] - s[y * iw + x + tw] - s[(y + th) * iw + x] + s[y * iw + x];
        const t = tpl.t;
        for (let y = 0; y < mh; y++) {
            for (let x = 0; x < mw; x++) {
                if (box(bad, x, y) > 0) continue;
                const sum = box(s1, x, y), varSum = box(s2, x, y) - sum * sum / n;
                if (varSum <= 1e-6) { map[y * mw + x] = 0; continue; }
                let dot = 0;
                for (let ty = 0, k = 0; ty < th; ty++) {
                    const row = (y + ty) * sw + x;
                    for (let tx = 0; tx < tw; tx++, k++) dot += t[k] * img[row + tx];
                }
                map[y * mw + x] = dot / (tpl.norm * Math.sqrt(varSum));
            }
        }
        return { map, mw, mh };
    }

    // the offset of a parabola's top through three values, -0.5 to 0.5
    function vertex(a, b, c) {
        const d = a - 2 * b + c;
        return d < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d)) : 0;
    }

    const toPx = (img, b) => ({ x: b.x * img.w, y: b.y * img.h, w: b.w * img.w, h: b.h * img.h });

    /** How much contrast the area has (0-255); too little and there is nothing to follow. */
    function detail(img, box) {
        const p = toPx(img, box);
        const f = Math.max(1, Math.min(p.w, p.h) / FINE_MIN_SIDE);
        const tw = Math.max(2, Math.round(p.w / f)), th = Math.max(2, Math.round(p.h / f));
        const v = sample(img, p.x, p.y, p.w, p.h, tw, th);
        let sum = 0, sq = 0;
        for (const x of v) { sum += x; sq += x * x; }
        return Math.sqrt(Math.max(0, sq / v.length - (sum / v.length) ** 2));
    }

    /** Whether a box can be tracked at all: big enough, inside the frame, with some contrast. */
    function check(img, box) {
        const p = toPx(img, box);
        if (p.w < MIN_BOX_PX || p.h < MIN_BOX_PX) return "too-small";
        if (box.x < 0 || box.y < 0 || box.x + box.w > 1 || box.y + box.h > 1) return "outside";
        if (detail(img, box) < MIN_DETAIL) return "flat";
        return null;
    }

    /**
     * Find the area that is at `box` in `prev` in the frame `next`.
     * Returns {ok, box, score, second, reason}: ok is false when the area could not be found
     * reliably (reason "weak", "ambiguous", "outside" or "flat"); box is the best guess anyway.
     * `search` is how far it may have moved, in multiples of the box's size, at least
     * `minSearch` of the frame's size.
     */
    function track(prev, box, next, opts = {}) {
        const plain = trackBox(prev, box, next, opts);
        if (plain.ok) return plain;
        // A small box (a distant number plate) looks like many other small things. When it is
        // not found on its own, follow the area around it, which has more to recognize, and
        // accept where that puts the box only if the box itself matches well right there.
        const p = toPx(prev, box);
        if (Math.max(p.w, p.h) >= CONTEXT_BELOW) return plain;
        const cw = Math.max(p.w * CONTEXT_FACTOR, CONTEXT_MIN_PX), ch = Math.max(p.h * CONTEXT_FACTOR, cw * 0.5);
        const ctx = { x: (p.x + p.w / 2 - cw / 2) / prev.w, y: (p.y + p.h / 2 - ch / 2) / prev.h, w: cw / prev.w, h: ch / prev.h };
        if (ctx.x < 0 || ctx.y < 0 || ctx.x + ctx.w > 1 || ctx.y + ctx.h > 1) return plain;
        const r = trackBox(prev, ctx, next, opts);
        if (!r.ok) return plain;
        const sx = r.box.w / ctx.w, sy = r.box.h / ctx.h;
        const inner = { x: r.box.x + (box.x - ctx.x) * sx, y: r.box.y + (box.y - ctx.y) * sy, w: box.w * sx, h: box.h * sy };
        const check = trackBox(prev, box, next, { search: 0.3, minSearch: 0, around: inner });
        return check.score >= MIN_SCORE ? { ...check, ok: true, reason: null, second: r.second } : { ...plain, box: inner };
    }

    // `around`: where in the next frame to search (a box like `box`), by default where it was
    function trackBox(prev, box, next, { search = 4, minSearch = 0.22, around = null } = {}) {
        const p = toPx(prev, box);
        const fail = reason => ({ ok: false, box, score: 0, second: 0, reason });
        if (p.w < MIN_BOX_PX / 2 || p.h < MIN_BOX_PX / 2) return fail("outside");

        // ---- coarse: every position in the search area, at every size ----
        const fc = Math.max(1, Math.min(p.w, p.h) / COARSE_MIN_SIDE);
        const ctw = Math.max(3, Math.round(p.w / fc)), cth = Math.max(3, Math.round(p.h / fc));
        const ctpl = prepare(sample(prev, p.x, p.y, p.w, p.h, ctw, cth));
        if (!ctpl) return fail("flat");
        const cx = around ? (around.x + around.w / 2) * prev.w : p.x + p.w / 2, cy = around ? (around.y + around.h / 2) * prev.h : p.y + p.h / 2;
        // the search reaches this far from the old center, in next-frame pixels
        const rx = Math.max(p.w * search, next.w * minSearch), ry = Math.max(p.h * search, next.h * minSearch);
        const sx = next.w / prev.w, sy = next.h / prev.h;  // the frames may differ in size

        let best = null;
        const peaks = [];
        for (const s of SCALES) {
            const bw = p.w * sx * s, bh = p.h * sy * s, step = bw / ctw;  // next-frame pixels per coarse pixel
            const x0 = cx * sx - rx - bw / 2, y0 = cy * sy - ry - bh / 2;
            const sw = Math.round((2 * rx + bw) / step), sh = Math.round((2 * ry + bh) / step);
            const area = sample(next, x0, y0, sw * step, sh * step, sw, sh);
            const { map, mw, mh } = ncc(ctpl, ctw, cth, area, sw, sh);
            for (let y = 0; y < mh; y++) {
                for (let x = 0; x < mw; x++) {
                    const v = map[y * mw + x];
                    if (v <= -1.5) continue;
                    // local maxima only, so the runner-up is a different place and not the best one's neighbor
                    if ((x > 0 && map[y * mw + x - 1] > v) || (x < mw - 1 && map[y * mw + x + 1] >= v)
                        || (y > 0 && map[(y - 1) * mw + x] > v) || (y < mh - 1 && map[(y + 1) * mw + x] >= v)) continue;
                    const peak = { s, v, x: x0 + x * step, y: y0 + y * step, w: bw, h: bh };
                    peaks.push(peak);
                    if (!best || v > best.v) best = peak;
                }
            }
        }
        if (!best) return fail("outside");
        // the best match somewhere else: further than half the box away
        let second = -1;
        for (const q of peaks) {
            if (Math.abs(q.x + q.w / 2 - best.x - best.w / 2) > best.w * 0.6 || Math.abs(q.y + q.h / 2 - best.y - best.h / 2) > best.h * 0.6) {
                if (q.v > second) second = q.v;
            }
        }

        // ---- fine: around the coarse result, at full detail (or what keeps the template small) ----
        const ff = Math.max(1, Math.min(p.w, p.h) / FINE_MIN_SIDE);
        const ftw = Math.max(3, Math.round(p.w / ff)), fth = Math.max(3, Math.round(p.h / ff));
        const ftpl = prepare(sample(prev, p.x, p.y, p.w, p.h, ftw, fth));
        if (!ftpl) return fail("flat");
        let fine = null;
        for (const k of [0.95, 0.975, 1, 1.025, 1.05]) {
            const s = best.s * k, bw = p.w * sx * s, bh = p.h * sy * s, step = bw / ftw;
            const margin = Math.ceil((best.w / ctw) / step) + 2;  // a coarse pixel and a bit, in fine pixels
            const x0 = best.x + (best.w - bw) / 2 - margin * step, y0 = best.y + (best.h - bh) / 2 - margin * step;
            const sw = ftw + 2 * margin, sh = fth + 2 * margin;
            const area = sample(next, x0, y0, sw * step, sh * step, sw, sh);
            const { map, mw, mh } = ncc(ftpl, ftw, fth, area, sw, sh);
            for (let y = 0; y < mh; y++) {
                for (let x = 0; x < mw; x++) {
                    const v = map[y * mw + x];
                    if (fine && v <= fine.v) continue;
                    const at = (dx, dy) => { const xx = x + dx, yy = y + dy; return xx < 0 || yy < 0 || xx >= mw || yy >= mh || map[yy * mw + xx] < -1.5 ? v : map[yy * mw + xx]; };
                    const ox = vertex(at(-1, 0), v, at(1, 0)), oy = vertex(at(0, -1), v, at(0, 1));
                    fine = { v, x: x0 + (x + ox) * step, y: y0 + (y + oy) * step, w: bw, h: bh };
                }
            }
        }
        const found = fine && fine.v >= best.v - 0.05 ? fine : best;
        const out = { x: found.x / next.w, y: found.y / next.h, w: found.w / next.w, h: found.h / next.h };
        const score = Math.max(found.v, best.v);
        const result = { ok: true, box: out, score, second: Math.max(0, second), reason: null };
        if (out.x < -0.02 || out.y < -0.02 || out.x + out.w > 1.02 || out.y + out.h > 1.02) return { ...result, ok: false, reason: "outside" };
        if (score < MIN_SCORE) return { ...result, ok: false, reason: "weak" };
        if (second > score - MIN_MARGIN) return { ...result, ok: false, reason: "ambiguous" };
        return result;
    }

    const api = { toGray, track, check, detail, sample };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.LensTracker = api;
})(typeof window !== "undefined" ? window : globalThis);
