/* =====================================================================
 * ball.js — 静止ボールの自動検出（軽量・ブラウザ内完結）
 *
 * 考え方: ボールは明るく彩度が低い（白〜薄色）丸い塊であることが多い。
 * 画像を粗い格子に落として「明るく彩度が低い」画素の連結成分を取り、
 * 大きさ・縦横比・充填率（丸さ）・位置（画面下半分寄り）で採点する。
 * 白線・靴・看板などに誤検出しうるため、信頼度が低いときは
 * ユーザーのタップ指定に切り替える（タップが常に優先）。
 *
 * 入力は ImageData 互換 { data, width, height }（RGBA）。
 * 戻り値: { x, y, r, confidence }（x/y/r は画像幅・高さに対する 0..1、
 * r は幅比）または null。
 * ===================================================================== */

export function detectBall(img, opts = {}) {
  if (!img || !img.data || !img.width || !img.height) return null;
  const W = img.width, H = img.height, data = img.data;
  const step = Math.max(1, Math.round(Math.max(W, H) / 480)); // 格子間隔
  const gw = Math.floor(W / step), gh = Math.floor(H / step);
  if (gw < 8 || gh < 8) return null;
  const mask = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const px = gx * step, py = gy * step;
      const i = (py * W + px) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      // 明るく彩度が低い画素（白いボール・薄色のボール）
      if (mx >= 170 && sat <= 0.28) mask[gy * gw + gx] = 1;
    }
  }
  const seen = new Uint8Array(gw * gh);
  const comps = [];
  for (let s = 0; s < gw * gh; s++) {
    if (!mask[s] || seen[s]) continue;
    // BFS で連結成分を取る
    const stack = [s];
    seen[s] = 1;
    let n = 0, sx = 0, sy = 0;
    let minX = gw, maxX = 0, minY = gh, maxY = 0;
    while (stack.length) {
      const c = stack.pop();
      const cx = c % gw, cy = Math.floor(c / gw);
      n++; sx += cx; sy += cy;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const ni = ny * gw + nx;
        if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
      }
    }
    comps.push({ n, cx: sx / n, cy: sy / n, minX, maxX, minY, maxY });
  }
  let best = null;
  for (const c of comps) {
    const bw = (c.maxX - c.minX + 1) * step, bh = (c.maxY - c.minY + 1) * step;
    const diam = Math.max(bw, bh);
    // ボールらしい大きさ: 画面幅の 1.5%〜18%
    if (diam < W * 0.015 || diam > W * 0.18) continue;
    const aspect = bw / bh;
    if (aspect < 0.55 || aspect > 1.8) continue; // 細長いもの（白線など）を除く
    const fill = c.n / ((c.maxX - c.minX + 1) * (c.maxY - c.minY + 1));
    if (fill < 0.45) continue; // 丸い塊でなければ除く
    const x = (c.cx * step) / W, y = (c.cy * step) / H;
    if (y < 0.25) continue; // 画面上部（空・看板）は対象外
    // 採点: 丸さ・充填・下寄り・適度な大きさ
    const roundScore = 1 - Math.min(1, Math.abs(1 - aspect));
    const sizeScore = 1 - Math.min(1, Math.abs(diam / W - 0.06) / 0.12);
    const lowScore = Math.min(1, Math.max(0, (y - 0.3) / 0.5));
    let score = 0.35 * roundScore + 0.3 * fill + 0.15 * sizeScore + 0.2 * lowScore;
    // 人物の近く（opts.near = {x,y} 正規化）があれば近さを加点
    if (opts.near) {
      const d = Math.hypot(x - opts.near.x, (y - opts.near.y) * (H / W));
      score = score * 0.75 + 0.25 * Math.max(0, 1 - d / 0.45);
    }
    if (!best || score > best.confidence) {
      best = { x, y, r: (diam / 2) / W, confidence: Math.round(score * 100) / 100 };
    }
  }
  return best;
}

/* 自動検出をそのまま使ってよい信頼度か（未満ならタップ指定を促す） */
export const BALL_CONF_OK = 0.62;

/* =====================================================================
 * 逆算検出: 「静止していたものがキックされて動き出す」変化から
 * ボールを特定する（2026-12-12 ユーザー提案）。
 *
 * 静止画の見た目で探す detectBall は、背景のボール置き場のような
 * 「ボールっぽい静止物」を拾ってしまう。逆算では、フレーム差分で
 * 動きの塊を追跡し、速く大きく移動したトラック（=蹴られて飛んだ
 * ボール）の開始位置を、動き出す前のボール位置として返す。
 * 動き出し時刻 tMotion はインパクト時刻の強い手がかりになる。
 *
 * 入力: grayFrames = [{ t, gray: Uint8Array, w, h }]（時刻昇順）
 * 戻り値: { x, y, r, confidence, tMotion } または null
 * ===================================================================== */

function motionComponents(mask, w, h) {
  const seen = new Uint8Array(w * h);
  const comps = [];
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let n = 0, sx = 0, sy = 0;
    let minX = w, maxX = 0, minY = h, maxY = 0;
    while (stack.length) {
      const c = stack.pop();
      const cx = c % w, cy = Math.floor(c / w);
      n++; sx += cx; sy += cy;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = ny * w + nx;
          if (mask[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
      }
    }
    comps.push({
      n, cx: sx / n / w, cy: sy / n / h,
      bw: (maxX - minX + 1) / w, bh: (maxY - minY + 1) / h,
    });
  }
  return comps;
}

/* 人物領域マスク: 動くものは人物とボールだけなので、骨格推定の
 * ランドマーク外接矩形（少し広げたもの）を差分から消せば、残った
 * 速い塊がボールになる（2026-12-12 ユーザー提案）。
 * personBoxes = [{ t, x0, y0, x1, y1 }]（正規化座標）。
 * ただしインパクト直後のボールは人物矩形の中にあるため、マスク版は
 * 「どのトラックがボールか」の同定に使い、位置・時刻はマスクなし版の
 * 対応トラック（開始点まで遡れる）から取る。 */
function expandedBox(b) {
  const bw = Math.max(0.01, b.x1 - b.x0), bh = Math.max(0.01, b.y1 - b.y0);
  return {
    x0: Math.max(0, b.x0 - bw * 0.35 - 0.015),
    x1: Math.min(1, b.x1 + bw * 0.35 + 0.015),
    y0: Math.max(0, b.y0 - bh * 0.08 - 0.01),
    y1: Math.min(1, b.y1 + bh * 0.03 + 0.005),
  };
}

export function buildMotionTracks(grayFrames, personBoxes) {
  const w = grayFrames[0].w, h = grayFrames[0].h;
  const aspect = h / w;
  const tracks = [];
  const boxAt = (t) => {
    if (!personBoxes || !personBoxes.length) return null;
    let best = null, bd = Infinity;
    for (const b of personBoxes) {
      const d = Math.abs(b.t - t);
      if (d < bd) { bd = d; best = b; }
    }
    return bd <= 0.25 ? expandedBox(best) : null;
  };
  for (let i = 1; i < grayFrames.length; i++) {
    const prev = grayFrames[i - 1], cur = grayFrames[i];
    if (cur.w !== w || cur.h !== h) continue;
    const mask = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) {
      if (Math.abs(cur.gray[p] - prev.gray[p]) > 28) mask[p] = 1;
    }
    if (personBoxes && personBoxes.length) {
      for (const b of [boxAt(prev.t), boxAt(cur.t)]) {
        if (!b) continue;
        const x0 = Math.floor(b.x0 * w), x1 = Math.ceil(b.x1 * w);
        const y0 = Math.floor(b.y0 * h), y1 = Math.ceil(b.y1 * h);
        for (let yy = Math.max(0, y0); yy < Math.min(h, y1); yy++) {
          mask.fill(0, yy * w + Math.max(0, x0), yy * w + Math.min(w, x1));
        }
      }
    }
    const cand = motionComponents(mask, w, h).filter((c) => {
      const areaRatio = c.n / (w * h);
      return areaRatio > 0.0002 && areaRatio < 0.02 && c.bh < 0.18 && c.bw < 0.18;
    }).sort((a, b) => b.n - a.n);
    const used = new Set();
    for (const c of cand) {
      let best = -1, bestD = Infinity;
      for (let ti = 0; ti < tracks.length; ti++) {
        if (used.has(ti)) continue;
        const tr = tracks[ti];
        const last = tr[tr.length - 1];
        const gap = i - last.i;
        if (gap < 1 || gap > 2) continue;
        let px = last.x, py = last.y;
        if (tr.length >= 2) {
          const p2 = tr[tr.length - 2];
          const dt = Math.max(1, last.i - p2.i);
          px += (last.x - p2.x) / dt * gap;
          py += (last.y - p2.y) / dt * gap;
        }
        const d = Math.hypot(c.cx - px, (c.cy - py) * aspect);
        if (d < bestD) { bestD = d; best = ti; }
      }
      if (best >= 0 && bestD < 0.14) {
        tracks[best].push({ i, t: cur.t, x: c.cx, y: c.cy, n: c.n, bw: c.bw, bh: c.bh });
        used.add(best);
      } else {
        tracks.push([{ i, t: cur.t, x: c.cx, y: c.cy, n: c.n, bw: c.bw, bh: c.bh }]);
      }
    }
  }
  return tracks;
}

export function scoreMotionTracks(tracks, aspect, opts) {
  let best = null;
  for (const tr of tracks) {
    if (tr.length < 4) continue;
    const dur = tr[tr.length - 1].t - tr[0].t;
    if (dur <= 0 || dur > 1.0) continue;
    const disp = Math.hypot(
      tr[tr.length - 1].x - tr[0].x,
      (tr[tr.length - 1].y - tr[0].y) * aspect);
    let path = 0;
    for (let k = 1; k < tr.length; k++) {
      path += Math.hypot(tr[k].x - tr[k - 1].x, (tr[k].y - tr[k - 1].y) * aspect);
    }
    const avgSpeed = path / dur;
    if (disp < 0.15 || avgSpeed < 0.55) continue;
    if (tr[0].y < 0.22) continue;
    let score = disp * Math.min(avgSpeed, 3);
    // 人物の脚のトラックは面積が途中で跳ね上がる（ボールと合流）。
    // ボール単体のトラックは面積が比較的そろう。
    const ns = tr.map((p) => p.n || 0).sort((a, b) => a - b);
    const medN = ns[Math.floor(ns.length / 2)] || 1;
    if (ns[ns.length - 1] / medN > 2.5) score *= 0.45;
    // 静止していた場所から突然動き出すのがボール。開始点付近が
    // 動き出し前から動いていたトラック（人物の脚など）は減点する。
    if (opts.grayFrames && opts.grayFrames.length) {
      const frames = opts.grayFrames;
      const w = frames[0].w, h = frames[0].h;
      const cx = Math.round(tr[0].x * w), cy = Math.round(tr[0].y * h);
      const rad = Math.max(4, Math.round(w * 0.035));
      const acts = [];
      for (let i = 1; i < frames.length; i++) {
        const t = frames[i].t;
        if (t < tr[0].t - 0.65 || t > tr[0].t - 0.1) continue;
        let sum = 0, cnt = 0;
        for (let yy = Math.max(0, cy - rad); yy < Math.min(h, cy + rad); yy++) {
          for (let xx = Math.max(0, cx - rad); xx < Math.min(w, cx + rad); xx++) {
            sum += Math.abs(frames[i].gray[yy * w + xx] - frames[i - 1].gray[yy * w + xx]);
            cnt++;
          }
        }
        if (cnt) acts.push(sum / cnt);
      }
      if (acts.length >= 3) {
        acts.sort((a, b) => a - b);
        const medAct = acts[Math.floor(acts.length / 2)];
        if (medAct > 6) score *= 0.4;
        else if (medAct < 2.5) score *= 1.35;
      }
    }
    const medBw = tr.map((p) => p.bw || 0.05).sort((a, b) => a - b)[Math.floor(tr.length / 2)];
    score *= 0.04 / (0.04 + medBw);
    if (opts.staticCandidates) {
      for (const sc of opts.staticCandidates) {
        const d = Math.hypot(tr[0].x - sc.x, (tr[0].y - sc.y) * aspect);
        if (d < 0.09) { score += 0.18; break; }
      }
    }
    if (!best || score > best.score) best = { tr, score, disp, avgSpeed };
  }
  return best;
}

export function detectBallByMotion(grayFrames, opts = {}) {
  if (!grayFrames || grayFrames.length < 6) return null;
  const w = grayFrames[0].w, h = grayFrames[0].h;
  if (!w || !h) return null;
  const aspect = h / w;
  const plainTracks = buildMotionTracks(grayFrames, null);
  let best = null;
  let personMasked = false;
  if (opts.personBoxes && opts.personBoxes.length) {
    const maskedBest = scoreMotionTracks(
      buildMotionTracks(grayFrames, opts.personBoxes), aspect, { ...opts, grayFrames });
    if (maskedBest) {
      personMasked = true;
      let match = null, matchHits = 0;
      const m0 = maskedBest.tr[0], m1 = maskedBest.tr[maskedBest.tr.length - 1];
      const mvx = m1.x - m0.x, mvy = (m1.y - m0.y) * aspect;
      for (const tr of plainTracks) {
        let hits = 0;
        for (const p of maskedBest.tr) {
          if (tr.some((q) => Math.abs(q.t - p.t) <= 0.08
            && Math.hypot(q.x - p.x, (q.y - p.y) * aspect) < 0.04)) hits++;
        }
        if (hits < 2 || tr[0].t > m0.t + 0.15) continue;
        // 進行方向が合わないトラック（人物がボールの前を横切った等）は除く
        const near = tr.filter((q) => q.t >= m0.t - 0.08 && q.t <= m1.t + 0.08);
        if (near.length >= 2) {
          const vx = near[near.length - 1].x - near[0].x;
          const vy = (near[near.length - 1].y - near[0].y) * aspect;
          const cos = (vx * mvx + vy * mvy)
            / (Math.hypot(vx, vy) * Math.hypot(mvx, mvy) || 1);
          if (cos < 0.5) continue;
        }
        if (hits > matchHits) { matchHits = hits; match = tr; }
      }
      best = (match && matchHits >= 2)
        ? { ...maskedBest, tr: match } : maskedBest;
    }
  }
  if (!best) best = scoreMotionTracks(plainTracks, aspect, { ...opts, grayFrames });
  if (!best) return null;

  const tr = best.tr;
  // 開始点は差分塊の重心（旧位置と新位置の中間付近）なので、
  // 初速の半ステップ分だけ遡って動き出す前の位置とする
  const dt01 = Math.max(0.001, tr[1].t - tr[0].t);
  const vx = (tr[1].x - tr[0].x) / dt01;
  const vy = (tr[1].y - tr[0].y) / dt01;
  let x = Math.max(0, Math.min(1, tr[0].x - vx * dt01 * 0.2));
  let y = Math.max(0, Math.min(1, tr[0].y - vy * dt01 * 0.2));
  // 開始点の差分重心は蹴り足に引っ張られてずれる。動き出し直前の
  // フレームで、開始点近くの明るい塊（静止ボール）を探して補正する。
  {
    const preIdx = tr[0].i - 1;
    const fr = grayFrames[preIdx] || grayFrames[preIdx - 1];
    if (fr) {
      const mask = new Uint8Array(w * h);
      for (let py = 0; py < h; py++) {
        for (let px = 0; px < w; px++) {
          if (Math.abs(px / w - x) > 0.14 || Math.abs(py / h - y) > 0.13) continue;
          if (fr.gray[py * w + px] > 185) mask[py * w + px] = 1;
        }
      }
      const comps = motionComponents(mask, w, h).filter((c) => {
        const areaRatio = c.n / (w * h);
        return areaRatio > 0.0003 && areaRatio < 0.012
          && c.bw < 0.09 && c.bh < 0.12;
      }).sort((a, b) => Math.hypot(a.cx - x, (a.cy - y) * aspect)
        - Math.hypot(b.cx - x, (b.cy - y) * aspect));
      if (comps.length
        && Math.hypot(comps[0].cx - x, (comps[0].cy - y) * aspect) < 0.035) {
        x = comps[0].cx; y = comps[0].cy;
      }
    }
  }
  const areas = tr.map((p) => p.n).sort((a, b) => a - b);
  const medArea = areas[Math.floor(areas.length / 2)];
  const r = Math.max(0.012, Math.min(0.09, Math.sqrt(medArea / Math.PI) / w));
  const confidence = Math.round(Math.min(0.95, 0.55 + best.score * 0.35) * 100) / 100;

  // ボール直接追跡による速度: インパクト直後の数フレームを直線近似する。
  // 最初の1点はモーションブラーで重心がずれるため除く。
  // 速度近似はインパクト直後の数フレームだけ使う。奥行き方向へ
  // 飛ぶと見かけの大きさが縮み、画面上の移動も実速度とずれるため。
  const fitPts = (tr.length >= 5 ? tr.slice(1) : tr).slice(0, 6);
  const linFit = (vals) => {
    const n = fitPts.length;
    const mt = fitPts.reduce((a, p) => a + p.t, 0) / n;
    const mv = vals.reduce((a, v) => a + v, 0) / n;
    let num = 0, den = 0;
    fitPts.forEach((p, k) => { num += (p.t - mt) * (vals[k] - mv); den += (p.t - mt) ** 2; });
    const slope = den > 0 ? num / den : 0;
    const intercept = mv - slope * mt;
    const residual = Math.sqrt(fitPts.reduce(
      (a, p, k) => a + (vals[k] - (intercept + slope * p.t)) ** 2, 0) / n);
    return { slope, residual };
  };
  const fitX = linFit(fitPts.map((p) => p.x));
  const fitY = linFit(fitPts.map((p) => p.y * aspect));
  const velocityNorm = Math.hypot(fitX.slope, fitY.slope); // 画面幅/秒
  const fitResidual = Math.hypot(fitX.residual, fitY.residual);
  // ボール径（画面幅比）: 飛翔中の差分塊の短い方の辺の中央値。
  // 進行方向にはブラーで伸びるため、直交方向の大きさを使う。
  const diams = tr.map((p) => Math.min(p.bw || 0, (p.bh || 0) * aspect))
    .filter((d) => d > 0).sort((a, b) => a - b);
  const diamNorm = diams.length ? diams[Math.floor(diams.length / 2)] : null;
  // ボール径をスケール基準にした速度（5号球=直径約22cm、4号球=約20cm）
  const ballDiameterCm = opts.ballDiameterCm || 22;
  let ballSpeedMs = null;
  if (diamNorm && diamNorm > 0.004 && velocityNorm > 0) {
    const ms = velocityNorm / diamNorm * (ballDiameterCm / 100);
    if (ms >= 3 && ms <= 45) ballSpeedMs = Math.round(ms * 10) / 10;
  }
  // 奥行き・魚眼の検出: 見かけのボール径が追跡中に大きく縮む、
  // または軌道の直線近似残差が大きい場合は、画面奥へ飛んでいる
  // （またはレンズ歪み）可能性が高い。その場合は速度を参考値として
  // 幅を広げて表示する（analysis.js の combineBallSpeed）。
  const diamAt = (p) => Math.min(p.bw || 0, (p.bh || 0) * aspect);
  const head = tr.slice(0, Math.max(1, Math.floor(tr.length / 3))).map(diamAt).filter((d) => d > 0);
  const tail = tr.slice(-Math.max(1, Math.floor(tr.length / 3))).map(diamAt).filter((d) => d > 0);
  const med = (a) => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null;
  const diamHead = med(head), diamTail = med(tail);
  const shrinkRatio = (diamHead && diamTail) ? diamTail / diamHead : 1;
  const depthSuspected = shrinkRatio < 0.85 || fitResidual > 0.02;
  // インパクト定義（2026-12-12 ユーザー決定）: 表示フレームは
  // 「ボールが動く前の最後のフレーム」、インパクト時刻はそのフレームと
  // 最初の動きフレームの境界。tMotion は最初の動きフレーム時刻。
  const tMotion = tr[0].t;
  const tImpactFrame = tr[0].i > 0 ? grayFrames[tr[0].i - 1].t : tMotion;
  return {
    x, y, r, confidence, tMotion, tImpactFrame,
    tImpact: (tImpactFrame + tMotion) / 2, personMasked,
    trackFrames: tr.length, velocityNorm, fitResidual, diamNorm, ballSpeedMs,
    shrinkRatio: Math.round(shrinkRatio * 100) / 100, depthSuspected,
  };
}

/* 検出結果の妥当性チェック（v0.2.9）。
 * ブラウザのフレーム取得がずれた場合、人物の脚や胴体をボールと
 * 誤認することがある。妥当でない場合は誤ったマーカーを出さず、
 * タップ指定に回す。 */
export function isPlausibleBall(m) {
  if (!m) return false;
  if (!(m.x >= 0.02 && m.x <= 0.98)) return false;
  // ボールは地面付近にある（画面上部・最下部は誤検出が多い）
  if (!(m.y >= 0.30 && m.y <= 0.94)) return false;
  if (!(m.r >= 0.008 && m.r <= 0.09)) return false;
  if ((m.trackFrames || 0) < 4) return false;
  if ((m.confidence || 0) < 0.6) return false;
  // 速度近似の残差が大きすぎる追跡は人物の動きを拾っている可能性
  if ((m.fitResidual || 0) > 0.035) return false;
  return true;
}
