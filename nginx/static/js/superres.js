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
    const BTV_RELATIVE = 0.02;    // smoothing per round against noise, as a share of the area's contrast
    const BLUR_STEPS = [0, 0.5, 1, 1.5, 2, 3];  // extra blur tried per frame, in reference pixels
    const MIN_USED = 3;           // fewer frames that line up are not combined
    const HOLD_OUT = 2;           // frames left out in turn to check that combining helps
    const MIN_GAIN = 0.01;        // ...and by how much it must, as a share of the prediction error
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
            groups.push({ U: Float32Array.from(U), V: Float32Array.from(V), C: Float32Array.from(C), weight: f.weight, base: sigma, sx: sigma, sy: sigma, frame: f });
        }
        return groups;
    }

    // calls fn(o, w) for the output pixels under a sample, w its Gaussian weight (sx, sy wide); returns the weights' sum
    function taps(u, v, sx, sy, OW, OH, fn) {
        const ax = 1 / (2 * sx * sx), ay = 1 / (2 * sy * sy), rx = Math.ceil(2 * sx), ry = Math.ceil(2 * sy);
        let sum = 0;
        for (let oy = Math.max(0, Math.ceil(v - ry)); oy <= Math.min(OH - 1, Math.floor(v + ry)); oy++) {
            for (let ox = Math.max(0, Math.ceil(u - rx)); ox <= Math.min(OW - 1, Math.floor(u + rx)); ox++) {
                const w = Math.exp(-((ox - u) ** 2) * ax - (oy - v) ** 2 * ay);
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
                taps(g.U[i], g.V[i], g.base, g.base, OW, OH, (o, w) => {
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
    function backProject(X, groups, OW, OH, iterations, step, lambda) {
        const corr = new Float32Array(OW * OH * 3), cw = new Float32Array(OW * OH);
        const pred = [0, 0, 0];
        for (let it = 0; it < iterations; it++) {
            corr.fill(0);
            cw.fill(0);
            for (const g of groups) {
                for (let i = 0; i < g.U.length; i++) {
                    pred[0] = pred[1] = pred[2] = 0;
                    const sum = taps(g.U[i], g.V[i], g.sx, g.sy, OW, OH, (o, w) => {
                        pred[0] += w * X[o * 3]; pred[1] += w * X[o * 3 + 1]; pred[2] += w * X[o * 3 + 2];
                    });
                    if (sum < 1e-6) continue;
                    const e0 = clampErr(g.C[i * 3] - pred[0] / sum), e1 = clampErr(g.C[i * 3 + 1] - pred[1] / sum), e2 = clampErr(g.C[i * 3 + 2] - pred[2] / sum);
                    taps(g.U[i], g.V[i], g.sx, g.sy, OW, OH, (o, w) => {
                        w *= g.weight / sum;
                        corr[o * 3] += w * e0; corr[o * 3 + 1] += w * e1; corr[o * 3 + 2] += w * e2;
                        cw[o] += w;
                    });
                }
            }
            const reg = btv(X, OW, OH);
            for (let o = 0; o < OW * OH; o++) {
                for (let c = 0; c < 3; c++) {
                    const data = cw[o] < 1e-6 ? 0 : step * corr[o * 3 + c] / cw[o];
                    X[o * 3 + c] = Math.min(255, Math.max(0, X[o * 3 + c] + data - lambda * reg[o * 3 + c]));
                }
            }
        }
        return X;
    }

    /* Bilateral total variation (Farsiu et al.): the direction that makes the picture smoother
     * without blurring its edges, from the signs of its differences to itself shifted by up to
     * two pixels. Subtracting a little of it each round keeps back-projection from turning
     * noise and JPEG blocks into texture. */
    function btv(X, W, H) {
        const out = new Float32Array(X.length), P = 2, alpha = 0.7;
        for (let dy = -P; dy <= P; dy++) {
            for (let dx = 0; dx <= P; dx++) {
                if (dx === 0 && dy <= 0) continue;   // each pair once
                const a = alpha ** (Math.abs(dx) + Math.abs(dy));
                for (let y = Math.max(0, -dy); y < Math.min(H, H - dy); y++) {
                    for (let x = 0; x < W - dx; x++) {
                        const i = (y * W + x) * 3, j = ((y + dy) * W + x + dx) * 3;
                        for (let c = 0; c < 3; c++) {
                            const sgn = Math.sign(X[i + c] - X[j + c]) * a;
                            out[i + c] += sgn;
                            out[j + c] -= sgn;
                        }
                    }
                }
            }
        }
        return out;
    }

    /* How much more blurred each frame is than the reference, across and along (motion blur is
     * mostly one way): the extra Gaussian blur that best predicts the frame's pixels from the
     * reference enlarged onto the output grid. Back-projection then uses that blur for the frame,
     * so a blurred frame adds what it knows (the coarse shapes) and no ghost edges. */
    // how well a picture on the output grid predicts a frame's pixels, at the extra blur that fits best
    function prediction(g, X, OW, OH, S) {
        let best = null;
        const step = Math.max(1, Math.floor(g.U.length / 4000));  // enough samples to judge
        for (const ex of BLUR_STEPS) {
            for (const ey of BLUR_STEPS) {
                const sx = Math.hypot(g.base, ex * S), sy = Math.hypot(g.base, ey * S);
                let err = 0, n = 0;
                for (let i = 0; i < g.U.length; i += step) {
                    let p0 = 0, p1 = 0, p2 = 0;
                    const sum = taps(g.U[i], g.V[i], sx, sy, OW, OH, (o, w) => { p0 += w * X[o * 3]; p1 += w * X[o * 3 + 1]; p2 += w * X[o * 3 + 2]; });
                    if (sum < 1e-6) continue;
                    err += (g.C[i * 3] - p0 / sum) ** 2 + (g.C[i * 3 + 1] - p1 / sum) ** 2 + (g.C[i * 3 + 2] - p2 / sum) ** 2;
                    n++;
                }
                if (n && (!best || err / n < best.err)) best = { err: err / n, ex, ey, sx, sy };
            }
        }
        return best;
    }

    function estimateBlur(groups, X0, OW, OH, S) {
        for (const g of groups) {
            if (g.frame.isRef) continue;
            const best = prediction(g, X0, OW, OH, S);
            if (!best) continue;
            g.sx = best.sx; g.sy = best.sy;
            g.blur = Math.hypot(best.ex, best.ey);
            g.weight /= 1 + g.blur * g.blur;
        }
    }

    // how much detail a frame shows of its box: edge energy over contrast, times its size squared
    // (a frame twice as big at the same blur shows twice the detail each way)
    function sharpness(f) {
        const b = f.box, W = f.img.w, H = f.img.h;
        const x0 = Math.max(1, Math.floor(b.x * W)), x1 = Math.min(W - 1, Math.ceil((b.x + b.w) * W));
        const y0 = Math.max(1, Math.floor(b.y * H)), y1 = Math.min(H - 1, Math.ceil((b.y + b.h) * H));
        const src = blur(f.gray, W, H, 0.6);   // JPEG noise would count as detail
        let g2 = 0, sum = 0, sq = 0, n = 0;
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                const i = y * W + x, v = src[i];
                g2 += ((src[i + 1] - src[i - 1]) / 2) ** 2 + ((src[i + W] - src[i - W]) / 2) ** 2;
                sum += v; sq += v * v; n++;
            }
        }
        const variance = n ? sq / n - (sum / n) ** 2 : 0;
        const side = Math.sqrt((x1 - x0) * (y1 - y0));
        return variance > 1e-6 ? g2 / n / variance * side * side : 0;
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
     * Returns {combined, single, used, skipped, scale, gain} with combined and single as {w, h, data}
     * (single: the sharpest frame alone at the same size). combined is null when fewer than
     * MIN_USED frames line up, or when combining did not predict a left-out frame better than the
     * single frame (gain: how much better it did, as a share).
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
            // the reference blurred to each frame's resolution: a frame that shows the area smaller
            // has less detail, and must not be judged by detail it cannot have
            const templates = new Map();
            const templateFor = (sigma, f) => {
                const scale = Math.sqrt(Math.abs(f.p[0] * f.p[4] - f.p[1] * f.p[3]));  // frame pixels per grid pixel
                const extra = scale < 1 ? 0.5 * Math.sqrt(1 / (scale * scale) - 1) : 0;
                const s2 = Math.round(Math.hypot(sigma, extra) * 10) / 10;
                if (!templates.has(s2)) templates.set(s2, template(ref, grid, s2));
                return templates.get(s2);
            };
            const fits = new Map([[ref, { p: ref.p, gain: 1, bias: 0, fit: 1 }]]);
            for (const f of big) {
                if (f === ref) continue;
                f.gain = 1; f.bias = 0;
                let corr = 0;
                STAGES.forEach((sigma, i) => { corr = fit(f, grid, templateFor(sigma, f), sigma, i === 0 ? 25 : 30); });
                f.lastFit = corr;
                if (corr >= MIN_FIT) fits.set(f, { p: f.p.slice(), gain: f.gain, bias: f.bias, fit: corr });
            }
            return { ref, grid, fits, all: big.map(f => f === ref ? 1 : f.lastFit) };
        };
        for (const f of big) f.sharp = sharpness(f);
        const candidates = big.slice().sort((a, b) => b.sharp - a.sharp).slice(0, CANDIDATES);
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
        ref.isRef = true;

        const S = opts.scale || Math.max(2, Math.min(3, Math.floor(MAX_OUT_WIDTH / grid.w)));
        const OW = grid.w * S, OH = grid.h * S;
        const one = single(ref, grid, S);
        const base = {
            single: toRGBA(one, OW, OH, null),
            used: used.length,
            skipped: frames.length - used.length,
            scale: S,
            // where the result lies in the reference frame, for checking
            reference: { index: frames.indexOf(ref), warp: ref.p.slice(), grid },
            fits: best.all,
        };
        if (used.length < MIN_USED) return { ...base, combined: null };
        const groups = samplesOf(used, grid, S);
        estimateBlur(groups, one, OW, OH, S);
        const iterations = opts.iterations == null ? IBP_ITERATIONS : opts.iterations;
        // smoothing in step with the area's contrast: a dim plate has small differences to keep
        let sum = 0, sq = 0;
        for (const v of one) { sum += v; sq += v * v; }
        const contrast = Math.sqrt(Math.max(0, sq / one.length - (sum / one.length) ** 2));
        const lambda = opts.lambda == null ? BTV_RELATIVE * contrast : opts.lambda;
        const reconstruct = gs => {
            let X = splat(gs, OW, OH, null);
            if (gs.length > 2) X = splat(gs, OW, OH, X);
            for (let i = 0; i < X.length; i++) if (Number.isNaN(X[i])) X[i] = one[i];
            return iterations > 0 ? backProject(X, gs, OW, OH, iterations, IBP_STEP, lambda) : X;
        };

        /* The check that it helps: leave a frame out, combine the rest, and see whether that
         * predicts the left-out frame better than the sharpest frame alone does. A combined
         * picture that does not is no better than the sharpest photo, whatever it looks like. */
        let gain = null;
        if (opts.check !== false) {
            const held = groups.filter(g => !g.frame.isRef).sort((a, b) => b.weight - a.weight).slice(0, HOLD_OUT);
            let errCombined = 0, errSingle = 0;
            for (const h of held) {
                const X = reconstruct(groups.filter(g => g !== h));
                const a = prediction(h, X, OW, OH, S), b = prediction(h, one, OW, OH, S);
                if (a && b) { errCombined += a.err; errSingle += b.err; }
            }
            if (errSingle > 0) {
                gain = 1 - Math.sqrt(errCombined / errSingle);  // how much smaller the prediction error is
                if (gain < MIN_GAIN) return { ...base, combined: null, gain };
            }
        }
        const result = reconstruct(groups);
        const amount = opts.sharpen == null ? SHARPEN : opts.sharpen;
        if (amount > 0) result = sharpen(result, OW, OH, 0.5 * S, amount);
        return { ...base, combined: toRGBA(result, OW, OH, one), gain, blur: groups.map(g => g.blur || 0) };
    }

    const api = { combine };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.SuperRes = api;
})(typeof window !== "undefined" ? window : globalThis);
