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
