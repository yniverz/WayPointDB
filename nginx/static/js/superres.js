/* Multi-frame super-resolution: one finer picture of an area from several frames of it.
 *
 * Each frame samples the area on a slightly different pixel grid. Lined up precisely and
 * merged onto a finer grid, the frames fill in detail no single one has, and their noise
 * averages out. That needs alignment to a fraction of a pixel, so the boxes from the tracker
 * are only the starting point: every frame is fitted onto the sharpest one (the reference)
 * with an affine warp and a brightness/contrast correction by Gauss-Newton (Lucas-Kanade),
 * first on blurred copies to pull in from a few pixels away, then on sharp ones.
 * Frames that do not fit well are left out.
 *
 * The fitted frames' pixels are then spread onto the finer grid, each by its own footprint
 * (a frame that showed the area small has big pixels), and averaged. A second pass weighs
 * down pixels that disagree with the first result (a reflection, a wiper, a misfit), and a
 * light unsharp mask undoes some of the blur of the merge.
 *
 * Pictures are {w, h, data: RGBA bytes} (ImageData works), boxes fractions of them. */
(function (global) {
    "use strict";

    const MARGIN = 0.12;          // context around the box in the result, as a share of its size
    const MAX_ALIGN_WIDTH = 480;  // the alignment grid is at most this wide
    const MAX_OUT_WIDTH = 1400;
    const MIN_REL_SIZE = 0.35;    // frames whose box is smaller than this share of the largest add little
    const CANDIDATES = 4;         // frames tried as the reference
    const MIN_FIT = 0.8;          // correlation after alignment below which a frame is left out
    const ROBUST_K = 24;          // pixel difference (0-255) at which a sample counts half in the second pass
    const STAGES = [2, 0.7];
    const IBP_ITERATIONS = 20, IBP_STEP = 1;  // back-projection rounds, and how much of each correction is taken
    const MAX_ERR = 40;           // differences above this (0-255) are capped in back-projection
    const SHARPEN = 0;            // unsharp mask after back-projection (0 for none)      // blur in alignment-grid pixels for the coarse and the fine fit

    function toGray(img) {
        const out = new Float32Array(img.w * img.h), d = img.data;
        for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
        return out;
    }

    function blur(src, w, h, sigma) {
        if (sigma < 0.3) return src;
        const r = Math.ceil(sigma * 3), k = [];
        let sum = 0;
        for (let i = -r; i <= r; i++) { const v = Math.exp(-i * i / (2 * sigma * sigma)); k.push(v); sum += v; }
        for (let i = 0; i < k.length; i++) k[i] /= sum;
        const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                let s = 0;
                for (let i = -r; i <= r; i++) s += k[i + r] * src[y * w + Math.min(w - 1, Math.max(0, x + i))];
                tmp[y * w + x] = s;
            }
        }
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                let s = 0;
                for (let i = -r; i <= r; i++) s += k[i + r] * tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x];
                out[y * w + x] = s;
            }
        }
        return out;
    }

    // bilinear at a point in pixel coordinates (pixel i covers i to i + 1); NaN outside
    function at(src, w, h, x, y) {
        x -= 0.5; y -= 0.5;
        if (x < -0.5 || y < -0.5 || x > w - 0.5 || y > h - 0.5) return NaN;
        x = Math.min(w - 1, Math.max(0, x)); y = Math.min(h - 1, Math.max(0, y));
        const ix = Math.min(w - 2, Math.floor(x)), iy = Math.min(h - 2, Math.floor(y));
        if (ix < 0 || iy < 0) return src[Math.round(y) * w + Math.round(x)];
        const tx = x - ix, ty = y - iy, i = iy * w + ix;
        return (src[i] * (1 - tx) + src[i + 1] * tx) * (1 - ty) + (src[i + w] * (1 - tx) + src[i + w + 1] * tx) * ty;
    }

    function solve(H, b) {
        const n = b.length, M = H.map((row, i) => [...row, b[i]]);
        for (let c = 0; c < n; c++) {
            let p = c;
            for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
            if (Math.abs(M[p][c]) < 1e-12) return null;
            [M[c], M[p]] = [M[p], M[c]];
            for (let r = 0; r < n; r++) {
                if (r === c) continue;
                const f = M[r][c] / M[c][c];
                for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
            }
        }
        return M.map((row, i) => row[n] / row[i]);
    }

    /* A warp maps the alignment grid into a frame: for grid point (u, v), relative to the
     * grid's center (cu, cv), x = p0·u + p1·v + p2 and y = p3·u + p4·v + p5 in frame pixels. */
    function initialWarp(frame, grid) {
        const k = 1 + 2 * MARGIN, b = frame.box, W = frame.img.w, H = frame.img.h;
        return [
            k * b.w * W / grid.w, 0, (b.x + b.w / 2) * W,
            0, k * b.h * H / grid.h, (b.y + b.h / 2) * H,
        ];
    }

    const warp = (p, u, v) => [p[0] * u + p[1] * v + p[2], p[3] * u + p[4] * v + p[5]];

    // the reference's values on the grid, blurred by sigma grid pixels
    function template(ref, grid, sigma) {
        const scale = Math.sqrt(Math.abs(ref.p[0] * ref.p[4] - ref.p[1] * ref.p[3]));
        const src = blur(ref.gray, ref.img.w, ref.img.h, sigma * scale);
        const T = new Float32Array(grid.w * grid.h);
        for (let v = 0; v < grid.h; v++) {
            for (let u = 0; u < grid.w; u++) {
                const [x, y] = warp(ref.p, u + 0.5 - grid.w / 2, v + 0.5 - grid.h / 2);
                T[v * grid.w + u] = at(src, ref.img.w, ref.img.h, x, y);
            }
        }
        return T;
    }

    // Gauss-Newton fit of a frame's warp and brightness onto the template; returns the correlation
    function fit(frame, grid, T, sigma, iterations) {
        const scale = Math.sqrt(Math.abs(frame.p[0] * frame.p[4] - frame.p[1] * frame.p[3]));
        const W = frame.img.w, H = frame.img.h, src = blur(frame.gray, W, H, sigma * scale);
        const n = grid.w * grid.h, val = new Float32Array(n), gx = new Float32Array(n), gy = new Float32Array(n);
        let corr = 0;
        for (let it = 0; it < iterations; it++) {
            const p = frame.p;
            let sv = 0, st = 0, svv = 0, stt = 0, svt = 0, m = 0;
            for (let v = 0, i = 0; v < grid.h; v++) {
                for (let u = 0; u < grid.w; u++, i++) {
                    const [x, y] = warp(p, u + 0.5 - grid.w / 2, v + 0.5 - grid.h / 2);
                    const c = at(src, W, H, x, y), t = T[i];
                    val[i] = c;
                    if (Number.isNaN(c) || Number.isNaN(t)) continue;
                    gx[i] = (at(src, W, H, x + 1, y) - at(src, W, H, x - 1, y)) / 2;
                    gy[i] = (at(src, W, H, x, y + 1) - at(src, W, H, x, y - 1)) / 2;
                    sv += c; st += t; svv += c * c; stt += t * t; svt += c * t; m++;
                }
            }
            if (m < n * 0.5) return 0;  // mostly outside the frame
            const cov = svt - sv * st / m, varV = svv - sv * sv / m, varT = stt - st * st / m;
            if (varV <= 1e-6 || varT <= 1e-6) return 0;
            corr = cov / Math.sqrt(varV * varT);
            const g = cov / varV, b = (st - g * sv) / m;
            frame.gain = g;
            frame.bias = b;
            const Hm = Array.from({ length: 6 }, () => new Array(6).fill(0)), rhs = new Array(6).fill(0);
            for (let v = 0, i = 0; v < grid.h; v++) {
                const vv = v + 0.5 - grid.h / 2;
                for (let u = 0; u < grid.w; u++, i++) {
                    const c = val[i], t = T[i];
                    if (Number.isNaN(c) || Number.isNaN(t) || Number.isNaN(gx[i]) || Number.isNaN(gy[i])) continue;
                    const uu = u + 0.5 - grid.w / 2, r = g * c + b - t;
                    const J = [g * gx[i] * uu, g * gx[i] * vv, g * gx[i], g * gy[i] * uu, g * gy[i] * vv, g * gy[i]];
                    for (let a = 0; a < 6; a++) {
                        rhs[a] -= J[a] * r;
                        for (let c2 = a; c2 < 6; c2++) Hm[a][c2] += J[a] * J[c2];
                    }
                }
            }
            for (let a = 0; a < 6; a++) for (let c2 = 0; c2 < a; c2++) Hm[a][c2] = Hm[c2][a];
            const dp = solve(Hm, rhs);
            if (!dp) return corr;
            for (let a = 0; a < 6; a++) frame.p[a] += dp[a];
            // done when the corners move by less than a hundredth of a pixel
            const reach = Math.abs(dp[2]) + Math.abs(dp[5]) + (Math.abs(dp[0]) + Math.abs(dp[3])) * grid.w / 2 + (Math.abs(dp[1]) + Math.abs(dp[4])) * grid.h / 2;
            if (reach < 0.01) break;
        }
        return corr;
    }

    // every frame pixel that lands on the output grid: where, its corrected color, and how big it is there
    function samplesOf(frames, grid, S) {
        const OW = grid.w * S, OH = grid.h * S, groups = [];
        for (const f of frames) {
            const p = f.p, det = p[0] * p[4] - p[1] * p[3];
            // frame pixels -> grid: the inverse warp
            const i0 = p[4] / det, i1 = -p[1] / det, i3 = -p[3] / det, i4 = p[0] / det;
            const footprint = S / Math.sqrt(Math.abs(det));       // one frame pixel, in output pixels
            const sigma = Math.max(0.55, 0.45 * footprint), r = Math.ceil(2 * sigma);
            const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([a, b]) => warp(p, a * grid.w / 2, b * grid.h / 2));
            const x0 = Math.max(0, Math.floor(Math.min(...corners.map(c => c[0]))) - 2), x1 = Math.min(f.img.w, Math.ceil(Math.max(...corners.map(c => c[0]))) + 2);
            const y0 = Math.max(0, Math.floor(Math.min(...corners.map(c => c[1]))) - 2), y1 = Math.min(f.img.h, Math.ceil(Math.max(...corners.map(c => c[1]))) + 2);
            const U = [], V = [], C = [];
            const d = f.img.data, g = f.gain, b = f.bias;
            for (let y = y0; y < y1; y++) {
                for (let x = x0; x < x1; x++) {
                    const dx = x + 0.5 - p[2], dy = y + 0.5 - p[5];
                    const u = (i0 * dx + i1 * dy + grid.w / 2) * S - 0.5, v = (i3 * dx + i4 * dy + grid.h / 2) * S - 0.5;
                    if (u < -r || v < -r || u > OW - 1 + r || v > OH - 1 + r) continue;
                    const k = (y * f.img.w + x) * 4;
                    U.push(u); V.push(v); C.push(g * d[k] + b, g * d[k + 1] + b, g * d[k + 2] + b);
                }
            }
            groups.push({ U: Float32Array.from(U), V: Float32Array.from(V), C: Float32Array.from(C), weight: f.weight, sigma, r });
        }
        return groups;
    }

    // calls fn(o, w) for the output pixels under a sample, w its Gaussian weight; returns the weights' sum
    function taps(u, v, sigma, r, OW, OH, fn) {
        const s2 = 2 * sigma * sigma;
        let sum = 0;
        for (let oy = Math.max(0, Math.ceil(v - r)); oy <= Math.min(OH - 1, Math.floor(v + r)); oy++) {
            for (let ox = Math.max(0, Math.ceil(u - r)); ox <= Math.min(OW - 1, Math.floor(u + r)); ox++) {
                const w = Math.exp(-((ox - u) ** 2 + (oy - v) ** 2) / s2);
                sum += w;
                fn(oy * OW + ox, w);
            }
        }
        return sum;
    }

    // the samples spread onto the grid and averaged; `estimate` weighs down ones that disagree with it
    function splat(groups, OW, OH, estimate) {
        const acc = new Float32Array(OW * OH * 3), wsum = new Float32Array(OW * OH);
        for (const g of groups) {
            for (let i = 0; i < g.U.length; i++) {
                const R = g.C[i * 3], G = g.C[i * 3 + 1], B = g.C[i * 3 + 2];
                let wf = g.weight;
                if (estimate) {
                    const ex = Math.min(OW - 1, Math.max(0, Math.round(g.U[i]))), ey = Math.min(OH - 1, Math.max(0, Math.round(g.V[i]))), e = (ey * OW + ex) * 3;
                    const diff = (Math.abs(R - estimate[e]) + Math.abs(G - estimate[e + 1]) + Math.abs(B - estimate[e + 2])) / 3;
                    wf /= 1 + (diff / ROBUST_K) ** 2;
                }
                taps(g.U[i], g.V[i], g.sigma, g.r, OW, OH, (o, w) => {
                    w *= wf;
                    acc[o * 3] += w * R; acc[o * 3 + 1] += w * G; acc[o * 3 + 2] += w * B;
                    wsum[o] += w;
                });
            }
        }
        const out = new Float32Array(OW * OH * 3);
        for (let o = 0; o < OW * OH; o++) {
            const w = wsum[o];
            for (let c = 0; c < 3; c++) out[o * 3 + c] = w > 1e-6 ? acc[o * 3 + c] / w : NaN;
        }
        return out;
    }

    /* Iterative back-projection: from the estimate, predict what every frame pixel should have
     * seen (the estimate averaged over that pixel's footprint), and push the differences back
     * onto the estimate. Repeated, this undoes the blur the averaging left; differences are
     * capped, so a few bad samples cannot pull the result far. */
    function backProject(X, groups, OW, OH, iterations, step) {
        const corr = new Float32Array(OW * OH * 3), cw = new Float32Array(OW * OH);
        const pred = [0, 0, 0];
        for (let it = 0; it < iterations; it++) {
            corr.fill(0);
            cw.fill(0);
            for (const g of groups) {
                for (let i = 0; i < g.U.length; i++) {
                    pred[0] = pred[1] = pred[2] = 0;
                    const sum = taps(g.U[i], g.V[i], g.sigma, g.r, OW, OH, (o, w) => {
                        pred[0] += w * X[o * 3]; pred[1] += w * X[o * 3 + 1]; pred[2] += w * X[o * 3 + 2];
                    });
                    if (sum < 1e-6) continue;
                    const e0 = clampErr(g.C[i * 3] - pred[0] / sum), e1 = clampErr(g.C[i * 3 + 1] - pred[1] / sum), e2 = clampErr(g.C[i * 3 + 2] - pred[2] / sum);
                    taps(g.U[i], g.V[i], g.sigma, g.r, OW, OH, (o, w) => {
                        w *= g.weight / sum;
                        corr[o * 3] += w * e0; corr[o * 3 + 1] += w * e1; corr[o * 3 + 2] += w * e2;
                        cw[o] += w;
                    });
                }
            }
            for (let o = 0; o < OW * OH; o++) {
                if (cw[o] < 1e-6) continue;
                for (let c = 0; c < 3; c++) X[o * 3 + c] = Math.min(255, Math.max(0, X[o * 3 + c] + step * corr[o * 3 + c] / cw[o]));
            }
        }
        return X;
    }
    const clampErr = e => Math.max(-MAX_ERR, Math.min(MAX_ERR, e));

    // the reference alone, resampled onto the output grid (what one photo shows, enlarged)
    function single(ref, grid, S) {
        const OW = grid.w * S, OH = grid.h * S, out = new Float32Array(OW * OH * 3), d = ref.img.data, W = ref.img.w, H = ref.img.h;
        const chans = [0, 1, 2].map(c => { const a = new Float32Array(W * H); for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + c]; return a; });
        for (let y = 0; y < OH; y++) {
            for (let x = 0; x < OW; x++) {
                const [fx, fy] = warp(ref.p, (x + 0.5) / S - grid.w / 2, (y + 0.5) / S - grid.h / 2);
                for (let c = 0; c < 3; c++) out[(y * OW + x) * 3 + c] = at(chans[c], W, H, fx, fy);
            }
        }
        return out;
    }

    function sharpen(img, w, h, sigma, amount) {
        const out = new Float32Array(img.length);
        for (let c = 0; c < 3; c++) {
            const ch = new Float32Array(w * h);
            for (let i = 0; i < ch.length; i++) ch[i] = img[i * 3 + c];
            const soft = blur(ch, w, h, sigma);
            for (let i = 0; i < ch.length; i++) out[i * 3 + c] = ch[i] + amount * (ch[i] - soft[i]);
        }
        return out;
    }

    function toRGBA(img, w, h, fallback) {
        const out = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < w * h; i++) {
            for (let c = 0; c < 3; c++) {
                const v = img[i * 3 + c];
                out[i * 4 + c] = Number.isNaN(v) ? (fallback ? fallback[i * 3 + c] : 0) : v;
            }
            out[i * 4 + 3] = 255;
        }
        return { w, h, data: out };
    }

    /**
     * frames: [{img: {w, h, data}, box: {x, y, w, h} as fractions of img, weight?}]
     * Returns {combined, single, used, skipped, scale} with combined and single as {w, h, data}
     * (single: the sharpest frame alone at the same size), or null with fewer than two usable frames.
     * opts.iterations: back-projection rounds, opts.sharpen: unsharp mask strength, opts.scale: upscaling (default: 3, less for big areas).
     */
    function combine(input, opts = {}) {
        const frames = input.map(f => ({ ...f, weight: f.weight || 1, gray: toGray(f.img), gain: 1, bias: 0 }));
        if (!frames.length) return null;
        const size = f => Math.sqrt(f.box.w * f.img.w * f.box.h * f.img.h);
        const largest = Math.max(...frames.map(size));
        const big = frames.filter(f => size(f) >= largest * MIN_REL_SIZE);

        // Fit every frame onto a reference: the sharpest frame, unless most others do not fit it
        // (a box that was placed badly); then the next sharpest, up to a few.
        const k = 1 + 2 * MARGIN;
        const alignTo = ref => {
            // the alignment grid: the reference's own resolution, limited in width
            const rw = ref.box.w * ref.img.w * k, rh = ref.box.h * ref.img.h * k, gs = Math.min(1, MAX_ALIGN_WIDTH / rw);
            const grid = { w: Math.max(8, Math.round(rw * gs)), h: Math.max(8, Math.round(rh * gs)) };
            for (const f of big) f.p = initialWarp(f, grid);
            const templates = STAGES.map(sigma => template(ref, grid, sigma));
            const fits = new Map([[ref, { p: ref.p, gain: 1, bias: 0, fit: 1 }]]);
            for (const f of big) {
                if (f === ref) continue;
                f.gain = 1; f.bias = 0;
                let corr = 0;
                STAGES.forEach((sigma, i) => { corr = fit(f, grid, templates[i], sigma, i === 0 ? 25 : 30); });
                if (corr >= MIN_FIT) fits.set(f, { p: f.p.slice(), gain: f.gain, bias: f.bias, fit: corr });
            }
            return { ref, grid, fits };
        };
        const candidates = big.slice().sort((a, b) => size(b) - size(a)).slice(0, CANDIDATES);
        let best = null;
        for (const ref of candidates) {
            const a = alignTo(ref);
            if (!best || a.fits.size > best.fits.size) best = a;
            if (a.fits.size >= Math.max(2, big.length * 0.6)) break;
        }
        const { ref, grid } = best;
        const used = [...best.fits.keys()];
        for (const f of used) Object.assign(f, best.fits.get(f));
        for (const f of used) f.weight *= f.fit * f.fit * Math.min(1, size(f) / size(ref) * 1.5);

        const S = opts.scale || Math.max(2, Math.min(3, Math.floor(MAX_OUT_WIDTH / grid.w)));
        const OW = grid.w * S, OH = grid.h * S;
        const one = single(ref, grid, S);
        const groups = samplesOf(used, grid, S);
        let result = splat(groups, OW, OH, null);
        if (used.length > 2) result = splat(groups, OW, OH, result);
        for (let i = 0; i < result.length; i++) if (Number.isNaN(result[i])) result[i] = one[i];
        const iterations = opts.iterations == null ? IBP_ITERATIONS : opts.iterations;
        if (iterations > 0) result = backProject(result, groups, OW, OH, iterations, IBP_STEP);
        const amount = opts.sharpen == null ? SHARPEN : opts.sharpen;
        if (amount > 0) result = sharpen(result, OW, OH, 0.5 * S, amount);
        return {
            combined: toRGBA(result, OW, OH, one),
            single: toRGBA(one, OW, OH, null),
            used: used.length,
            skipped: frames.length - used.length,
            scale: S,
            // where the result lies in the reference frame, for checking
            reference: { index: frames.indexOf(ref), warp: ref.p.slice(), grid },
        };
    }

    const api = { combine };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.SuperRes = api;
})(typeof window !== "undefined" ? window : globalThis);
