/* =====================================================================
 * metrics.js — フレームごとの指標計算（純粋関数）
 *
 * pose-app/scripts/pose_estimation.py の計測部を移植。
 * 入力は pose.js が返す frames 配列:
 *   [{ t, lm: {name:{x,y,vis}} | null, crop:{x0,y0,box} }]
 *   lm はクロップ内正規化座標（0..1）。crop は元動画ピクセル座標。
 *
 * 座標系は Python 版に合わせ、クロップを 960x960 とみなして計算する
 * （lm_* はクロップ正規化、hip_mid / leg_len は 960 空間のピクセル、
 *   hip_full は元動画のピクセル）。
 * ===================================================================== */

export const LM_IDX = {
  nose: 0, l_sh: 11, r_sh: 12, l_el: 13, r_el: 14, l_wr: 15, r_wr: 16,
  l_hip: 23, r_hip: 24, l_knee: 25, r_knee: 26, l_ank: 27, r_ank: 28,
  l_heel: 29, r_heel: 30, l_foot: 31, r_foot: 32,
};
export const LM_NAMES = Object.keys(LM_IDX);
export const JOINTS = {
  l: { hip: 23, knee: 25, ank: 27, sh: 11, el: 13, wr: 15 },
  r: { hip: 24, knee: 26, ank: 28, sh: 12, el: 14, wr: 16 },
};
export const OUT = 960;

/* 左右の脚ラベル入れ替わり補正。
 * MediaPipeは脚が交差する場面で左右を取り違えることがある
 * （2026-12-12 実映像で、途中で左足と右足が入れ替わった）。
 * 前フレームの足首・膝位置への近さで割り当て直し、
 * 入れ替えた方が明らかに近い場合だけ脚ランドマークを交換する。
 * lm はクロップ内正規化座標。戻り値は補正後の lm（新規オブジェクト）。 */
const LEG_KEYS = ['hip', 'knee', 'ank', 'heel', 'foot'];
export function correctLegSwap(prevLm, lm) {
  if (!prevLm || !lm) return lm;
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const need = ['l_ank', 'r_ank', 'l_knee', 'r_knee'];
  if (!need.every((k) => prevLm[k] && lm[k])) return lm;
  // 前フレームで両足が十分離れているときだけ判定する
  if (d(prevLm.l_ank, prevLm.r_ank) < 0.04) return lm;
  const keep = d(prevLm.l_ank, lm.l_ank) + d(prevLm.r_ank, lm.r_ank)
    + d(prevLm.l_knee, lm.l_knee) + d(prevLm.r_knee, lm.r_knee);
  const swap = d(prevLm.l_ank, lm.r_ank) + d(prevLm.r_ank, lm.l_ank)
    + d(prevLm.l_knee, lm.r_knee) + d(prevLm.r_knee, lm.l_knee);
  if (!(swap < keep * 0.6)) return lm;
  const out = { ...lm };
  for (const k of LEG_KEYS) {
    const l = lm['l_' + k], r = lm['r_' + k];
    if (l && r) { out['l_' + k] = r; out['r_' + k] = l; }
  }
  return out;
}

/* ---------- 数値ユーティリティ（common.py 移植） ---------- */
export function fnum(row, key) {
  const v = row ? row[key] : null;
  return (typeof v === 'number' && isFinite(v)) ? v : null;
}
export function col(rows, key) {
  return rows.map((r) => { const v = fnum(r, key); return v === null ? NaN : v; });
}
export function finiteVals(a) { return a.filter((v) => isFinite(v)); }
export function median(a) {
  const v = finiteVals(a).slice().sort((x, y) => x - y);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
export function mean(a) {
  const v = finiteVals(a);
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}
export function percentile(a, q) {
  const v = finiteVals(a).slice().sort((x, y) => x - y);
  if (!v.length) return NaN;
  if (v.length === 1) return v[0];
  const pos = (q / 100) * (v.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}
export function smoothArr(v, win = 5) {
  const out = new Array(v.length);
  for (let i = 0; i < v.length; i++) {
    const seg = [];
    for (let j = Math.max(0, i - win); j <= Math.min(v.length - 1, i + win); j++) {
      if (isFinite(v[j])) seg.push(v[j]);
    }
    out[i] = seg.length ? mean(seg) : NaN;
  }
  return out;
}
export function medAt(rows, i, key, win = 2) {
  const vals = [];
  for (let j = Math.max(0, i - win); j <= Math.min(rows.length - 1, i + win); j++) {
    const v = fnum(rows[j], key);
    if (v !== null) vals.push(v);
  }
  return vals.length ? median(vals) : null;
}
export function strictPeaks(v, win, minProm, minVal = null) {
  const peaks = [];
  for (let i = 0; i < v.length; i++) {
    if (!isFinite(v[i])) continue;
    const lo = Math.max(0, i - win), hi = Math.min(v.length, i + win + 1);
    let mx = -Infinity, lmin = Infinity, rmin = Infinity;
    for (let j = lo; j < hi; j++) if (isFinite(v[j]) && v[j] > mx) mx = v[j];
    if (mx !== v[i]) continue;
    for (let a = lo; a <= i; a++) if (isFinite(v[a]) && v[a] < lmin) lmin = v[a];
    for (let b = i; b < hi; b++) if (isFinite(v[b]) && v[b] < rmin) rmin = v[b];
    if (v[i] - Math.max(lmin, rmin) < minProm) continue;
    if (minVal !== null && v[i] < minVal) continue;
    peaks.push(i);
  }
  return peaks;
}
export function interp(a) {
  const n = a.length, idx = [];
  for (let i = 0; i < n; i++) if (isFinite(a[i])) idx.push(i);
  const out = a.slice();
  if (idx.length < 2) return out;
  for (let k = 0; k < n; k++) {
    if (isFinite(out[k])) continue;
    let prev = null, next = null;
    for (const m of idx) { if (m < k) prev = m; if (m > k) { next = m; break; } }
    if (prev === null) out[k] = a[next];
    else if (next === null) out[k] = a[prev];
    else out[k] = a[prev] + (a[next] - a[prev]) * (k - prev) / (next - prev);
  }
  return out;
}
export function movingAvg(a, k) {
  const n = a.length, out = new Array(n), half = Math.floor(k / 2);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i - half; j < i - half + k; j++) s += a[Math.max(0, Math.min(n - 1, j))];
    out[i] = s / k;
  }
  return out;
}
export function gradient(a) {
  const n = a.length, out = new Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - 1), hi = Math.min(n - 1, i + 1);
    out[i] = (a[hi] - a[lo]) / Math.max(1, hi - lo);
  }
  return out;
}

/* ---------- 角度・距離 ---------- */
export function angleDeg(a, b, c) {
  const v1x = a[0] - b[0], v1y = a[1] - b[1], v2x = c[0] - b[0], v2y = c[1] - b[1];
  const n = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
  if (!n) return NaN;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / n));
  return Math.acos(cos) * 180 / Math.PI;
}
export function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;

/* ---------- 進行方向 ---------- */
export function hipFullOf(fr) {
  if (!fr.lm) return null;
  const hx = (fr.lm.l_hip.x + fr.lm.r_hip.x) / 2;
  const hy = (fr.lm.l_hip.y + fr.lm.r_hip.y) / 2;
  return [fr.crop.x0 + hx * fr.crop.box, fr.crop.y0 + hy * fr.crop.box];
}
/* 仮方向: 腰の始点→終点の変位（Python版の track centers 相当） */
export function directionFromHipFull(frames) {
  const pts = frames.map(hipFullOf).filter((p) => p !== null);
  if (pts.length < 2) return 1;
  return pts[pts.length - 1][0] >= pts[0][0] ? 1 : -1;
}
/* 本方向: 動作区間内の腰の変位（歩き戻しで符号が反転しない） */
export function directionFromSegments(rows, segments) {
  const hx = col(rows, 'hip_full_x');
  if (segments && segments.length) {
    let disp = 0;
    for (const [a, b] of segments) {
      const seg = finiteVals(hx.slice(a, b));
      if (seg.length >= 2) disp += seg[seg.length - 1] - seg[0];
    }
    return disp >= 0 ? 1 : -1;
  }
  const v = finiteVals(hx);
  return (v.length && v[v.length - 1] >= v[0]) ? 1 : -1;
}

/* ---------- 計測行の構築（pose_estimation.py の指標定義を移植） ----------
 * 符号の約束（direction = 進行方向。+1: 左→右、-1: 右→左）:
 *   thigh_lift: 0=真下、90=水平、前方ほど正
 *   shin_angle: 0=垂直、負=後ろに寝ている（トレーリング）
 *   trunk_lean: 前傾が正
 *   *_x_rel_*: 前方が正
 */
export function buildRows(frames, direction) {
  const rows = [];
  frames.forEach((fr, i) => {
    const row = { frame: i, time_s: Math.round(fr.t * 1000) / 1000,
      time_actual_s: Math.round((typeof fr.tActual === 'number' ? fr.tActual : fr.t) * 1000) / 1000 };
    if (fr.lm) {
      const P = {};
      for (const k of LM_NAMES) {
        P[k] = [fr.lm[k].x * OUT, fr.lm[k].y * OUT];
        row['lm_' + k + '_x'] = Math.round(fr.lm[k].x * 10000) / 10000;
        row['lm_' + k + '_y'] = Math.round(fr.lm[k].y * 10000) / 10000;
      }
      const hipMid = [(P.l_hip[0] + P.r_hip[0]) / 2, (P.l_hip[1] + P.r_hip[1]) / 2];
      const shMid = [(P.l_sh[0] + P.r_sh[0]) / 2, (P.l_sh[1] + P.r_sh[1]) / 2];
      const leg = dist(P.l_hip, P.l_knee) + dist(P.l_knee, P.l_ank);
      const torso = dist(shMid, hipMid);
      row.hip_mid_x = r1(hipMid[0]); row.hip_mid_y = r1(hipMid[1]);
      row.hip_full_x = r1(fr.crop.x0 + hipMid[0] * fr.crop.box / OUT);
      row.hip_full_y = r1(fr.crop.y0 + hipMid[1] * fr.crop.box / OUT);
      row.trunk_lean_deg = r1(Math.atan2(direction * (shMid[0] - hipMid[0]), hipMid[1] - shMid[1]) * 180 / Math.PI);
      row.leg_len_px = r1(leg);
      row.leg_full_px = r1(leg * fr.crop.box / OUT);
      if (torso) {
        row.shoulder_width_ratio = r3(Math.abs(P.l_sh[0] - P.r_sh[0]) / torso);
        row.hip_width_ratio = r3(Math.abs(P.l_hip[0] - P.r_hip[0]) / torso);
      }
      row.neck_angle_deg = r1(angleDeg(P.nose, shMid, hipMid));
      if (leg) row.hip_height_norm = r3(hipMid[1] / leg);
      for (const [side, s] of [['left', 'l'], ['right', 'r']]) {
        const hip = s + '_hip', knee = s + '_knee', ank = s + '_ank', foot = s + '_foot';
        const sh = s + '_sh', el = s + '_el', wr = s + '_wr';
        row[side + '_ankle_x'] = r1(P[ank][0]);
        row[side + '_ankle_y'] = r1(P[ank][1]);
        // 元動画ピクセル座標の足首位置。クロップ追従で平坦化しないため
        // 接地/離地の判定はこちらを使う（クロップ内座標は使わない）。
        row[side + '_ankle_full_x'] = r1(fr.crop.x0 + P[ank][0] * fr.crop.box / OUT);
        row[side + '_ankle_full_y'] = r1(fr.crop.y0 + P[ank][1] * fr.crop.box / OUT);
        row[side + '_foot_full_y'] = row[side + '_ankle_full_y'];
        // キック分析用: 元動画ピクセル座標（速度・軸足位置・骨盤の傾きに使う）
        const full = (k) => [r1(fr.crop.x0 + P[k][0] * fr.crop.box / OUT),
                             r1(fr.crop.y0 + P[k][1] * fr.crop.box / OUT)];
        const [hipFx, hipFy] = full(hip), [kneeFx, kneeFy] = full(knee);
        const [footFx, footFy] = full(foot);
        row[side + '_hip_full_x'] = hipFx; row[side + '_hip_full_y'] = hipFy;
        row[side + '_knee_full_x'] = kneeFx; row[side + '_knee_full_y'] = kneeFy;
        row[side + '_toe_full_x'] = footFx; row[side + '_toe_full_y'] = footFy;
        row[side + '_knee_angle_deg'] = r1(angleDeg(P[hip], P[knee], P[ank]));
        row[side + '_hip_angle_deg'] = r1(angleDeg(P[sh], P[hip], P[knee]));
        row[side + '_ankle_angle_deg'] = r1(angleDeg(P[knee], P[ank], P[foot]));
        row[side + '_thigh_lift_deg'] = r1(Math.atan2(direction * (P[knee][0] - P[hip][0]), P[knee][1] - P[hip][1]) * 180 / Math.PI);
        row[side + '_shin_angle_deg'] = r1(Math.atan2(direction * (P[ank][0] - P[knee][0]), P[ank][1] - P[knee][1]) * 180 / Math.PI);
        row[side + '_foot_y'] = r1(P[ank][1]);
        row[side + '_ankle_visibility'] = Math.round((fr.lm[ank].vis || 0) * 100) / 100;
        row[side + '_elbow_angle_deg'] = r1(angleDeg(P[sh], P[el], P[wr]));
        row[side + '_upper_arm_angle_deg'] = r1(Math.atan2(direction * (P[el][0] - P[sh][0]), P[el][1] - P[sh][1]) * 180 / Math.PI);
        row[side + '_forearm_angle_deg'] = r1(Math.atan2(direction * (P[wr][0] - P[el][0]), P[wr][1] - P[el][1]) * 180 / Math.PI);
        if (leg) {
          row[side + '_foot_x_rel_hip_norm'] = r3(direction * (P[ank][0] - hipMid[0]) / leg);
          row[side + '_wrist_x_rel_hip_norm'] = r3(direction * (P[wr][0] - hipMid[0]) / leg);
          row[side + '_wrist_y_rel_hip_norm'] = r3((P[wr][1] - hipMid[1]) / leg);
          row[side + '_wrist_x_rel_shoulder_norm'] = r3(direction * (P[wr][0] - P[sh][0]) / leg);
          row[side + '_shoulder_x_rel_hip_norm'] = r3(direction * (P[sh][0] - hipMid[0]) / leg);
          row[side + '_shoulder_y_rel_hip_norm'] = r3((hipMid[1] - P[sh][1]) / leg);
          row[side + '_hip_y_rel_mid_norm'] = r3((P[hip][1] - hipMid[1]) / leg);
        }
      }
      if (leg) {
        row.shoulder_separation_norm = r3(direction * (P.l_sh[0] - P.r_sh[0]) / leg);
        row.hip_separation_norm = r3(direction * (P.l_hip[0] - P.r_hip[0]) / leg);
        row.head_x_rel_shoulder_norm = r3(direction * (P.nose[0] - shMid[0]) / leg);
      }
    }
    rows.push(row);
  });
  return rows;
}

/* 最初に人物が検出されたフレーム番号（骨格再生の初期表示用） */
export function firstDetectedIndex(frames) {
  for (let i = 0; i < frames.length; i++) {
    if (frames[i] && frames[i].lm) return i;
  }
  return 0;
}

/* ---------- 人物探索クロップの制御（純粋関数・テスト可能） ----------
 * 状態遷移:
 *   search … 画面全体を覆う探索クロップを順に試す（端から入る人物も拾う）
 *   track  … 腰中心を追うクロップで追従する
 *   track で missLimit フレーム連続未検出 → search に戻る（再探索）
 * next() が返すクロップで推論し、結果を update(lm) で返す。
 * lm はクロップ内正規化座標 {name:{x,y,vis}} または null。
 */
export function searchCrops(W, H) {
  // 小さいクロップ（人物が大きく写る）から順に、画面全体を覆う位置を試す。
  // 広い画角で人物が小さい映像でも、端の人物を拾えるようにする。
  const minWH = Math.min(W, H);
  const crops = [];
  for (const box of [Math.round(minWH * 0.55), Math.round(minWH)]) {
    if (W >= H) {
      const xs = [0, Math.round((W - box) / 2), W - box];
      for (const x of [...new Set(xs)]) crops.push({ x0: x, y0: Math.round((H - box) / 2), box });
    } else {
      const ys = [0, Math.round((H - box) / 2), H - box];
      for (const y of [...new Set(ys)]) crops.push({ x0: Math.round((W - box) / 2), y0: y, box });
    }
  }
  return crops;
}

export function createCropTracker(W, H, opts = {}) {
  const missLimit = opts.missLimit ?? 15;
  const minWH = Math.min(W, H);
  const searches = searchCrops(W, H);
  let mode = 'search';
  let searchIdx = 0;
  let misses = 0;
  let box = Math.round(minWH * 0.55);
  let center = [W / 2, H * 0.45];
  let current = searches[0];

  function clampCrop(cx, cy, b) {
    const bb = Math.max(16, Math.min(Math.round(b), W, H));
    return {
      x0: Math.max(0, Math.min(W - bb, Math.round(cx - bb / 2))),
      y0: Math.max(0, Math.min(H - bb, Math.round(cy - bb / 2))),
      box: bb,
    };
  }
  return {
    get mode() { return mode; },
    next() {
      if (mode === 'search') {
        current = searches[searchIdx % searches.length];
        searchIdx++;
      } else {
        current = clampCrop(center[0], center[1], box);
      }
      return current;
    },
    update(lm) {
      if (!lm) {
        misses++;
        if (mode === 'track' && misses >= missLimit) {
          mode = 'search';
          searchIdx = 0;
          misses = 0;
        }
        return;
      }
      misses = 0;
      const hipFull = [
        current.x0 + ((lm.l_hip.x + lm.r_hip.x) / 2) * current.box,
        current.y0 + ((lm.l_hip.y + lm.r_hip.y) / 2) * current.box,
      ];
      if (mode === 'search') {
        // 初検出: その場で追従に切り替える
        center = hipFull;
        const ys = ['nose', 'l_ank', 'r_ank', 'l_foot', 'r_foot'].map((k) => lm[k].y);
        const ph = (Math.max(...ys) - Math.min(...ys)) * current.box;
        box = ph > 0
          ? Math.max(minWH * 0.30, Math.min(minWH * 0.90, ph * 1.55))
          : Math.round(minWH * 0.55);
        mode = 'track';
        return;
      }
      center = [0.5 * center[0] + 0.5 * hipFull[0], 0.5 * center[1] + 0.5 * hipFull[1]];
      const ys = ['nose', 'l_ank', 'r_ank', 'l_foot', 'r_foot'].map((k) => lm[k].y);
      const ph = (Math.max(...ys) - Math.min(...ys)) * current.box;
      if (ph > 0) {
        const target = Math.max(minWH * 0.30, Math.min(minWH * 0.90, ph * 1.55));
        box = Math.round(box * 0.85 + target * 0.15);
      }
    },
  };
}

/* ランドマークを元動画の正規化座標（0..1）へ変換（描画用） */
export function fullLandmarks(fr, videoW, videoH) {
  if (!fr.lm) return null;
  const out = {};
  for (const k of LM_NAMES) {
    out[k] = [
      (fr.crop.x0 + fr.lm[k].x * fr.crop.box) / videoW,
      (fr.crop.y0 + fr.lm[k].y * fr.crop.box) / videoH,
    ];
  }
  return out;
}
