/* =====================================================================
 * fps.js — 動画ファイルからのfps自動判定
 *
 * MP4/MOV はコンテナ（moov>trak>mdia の mdhd timescale と
 * minf>stbl>stts のサンプル間隔）を読んで正確な再生fpsを出す。
 * WebM 等で読めない場合は requestVideoFrameCallback の
 * mediaTime 差分から推定する（app.js 側）。
 *
 * 注意: ここで分かるのは「再生fps」で、スローモーション動画の
 * 「撮影fps」ではない。撮影fpsと違う場合は手動選択が正しい。
 * ===================================================================== */

/* ボックス列を走査して {type, start, size, headerSize} を返す。
 * start はバッファ先頭基準。size はヘッダ込み。 */
function walkBoxes(buf, start, end) {
  const view = new DataView(buf);
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(
      view.getUint8(pos + 4), view.getUint8(pos + 5),
      view.getUint8(pos + 6), view.getUint8(pos + 7));
    let header = 8;
    if (size === 1) { // 64bit largesize
      const hi = view.getUint32(pos + 8), lo = view.getUint32(pos + 12);
      size = hi * 4294967296 + lo;
      header = 16;
    } else if (size === 0) { // ファイル末尾まで
      size = end - pos;
    }
    if (size < header) break;
    boxes.push({ type, start: pos, size, header });
    pos += size;
  }
  return boxes;
}

function findChild(buf, parent, type) {
  return walkBoxes(buf, parent.start + parent.header, parent.start + parent.size)
    .find((b) => b.type === type) || null;
}

/* trak が映像トラックか（hdlr の handler_type === 'vide'）。
 * hdlr が無い場合は映像とみなす（判定材料がないため）。 */
function isVideoTrak(buf, trak) {
  const mdia = findChild(buf, trak, 'mdia');
  if (!mdia) return false;
  const hdlr = findChild(buf, mdia, 'hdlr');
  if (!hdlr) return true;
  const view = new DataView(buf);
  const p = hdlr.start + hdlr.header + 8; // version/flags(4) + pre_defined(4)
  if (p + 4 > hdlr.start + hdlr.size) return true;
  const handler = String.fromCharCode(
    view.getUint8(p), view.getUint8(p + 1), view.getUint8(p + 2), view.getUint8(p + 3));
  return handler === 'vide';
}

/* moov ボックスを含むバッファから映像トラックのfpsを計算する。
 * 戻り値: { fps, samples, timescale } | null
 * fps = 総サンプル数 / 総時間（stts の count×delta 合計 / timescale）。
 * 可変フレームレートでも平均fpsになる。 */
export function fpsFromMoov(buf, moov) {
  const view = new DataView(buf);
  const traks = walkBoxes(buf, moov.start + moov.header, moov.start + moov.size)
    .filter((b) => b.type === 'trak');
  for (const trak of traks) {
    if (!isVideoTrak(buf, trak)) continue;
    const mdia = findChild(buf, trak, 'mdia');
    if (!mdia) continue;
    const mdhd = findChild(buf, mdia, 'mdhd');
    const minf = findChild(buf, mdia, 'minf');
    if (!mdhd || !minf) continue;
    const stbl = findChild(buf, minf, 'stbl');
    if (!stbl) continue;
    const stts = findChild(buf, stbl, 'stts');
    if (!stts) continue;

    // mdhd: version 0 は timescale が +12、version 1 は +20（ヘッダ除く）
    const version = view.getUint8(mdhd.start + mdhd.header);
    const tsOff = mdhd.start + mdhd.header + (version === 1 ? 20 : 12);
    if (tsOff + 4 > mdhd.start + mdhd.size) continue;
    const timescale = view.getUint32(tsOff);
    if (!timescale) continue;

    // stts: version/flags(4) + entry_count(4) + (count, delta) の並び
    let p = stts.start + stts.header + 4;
    if (p + 4 > stts.start + stts.size) continue;
    const entries = view.getUint32(p);
    p += 4;
    let samples = 0, totalDelta = 0;
    for (let i = 0; i < entries; i++) {
      if (p + 8 > stts.start + stts.size) break;
      const count = view.getUint32(p);
      const delta = view.getUint32(p + 4);
      samples += count;
      totalDelta += count * delta;
      p += 8;
    }
    if (!samples || !totalDelta) continue;
    const fps = samples * timescale / totalDelta;
    if (fps > 1 && fps < 2000) return { fps, samples, timescale };
  }
  return null;
}

/* バッファ全体（moov を含む前提）からfpsを読む。 */
export function parseMp4Fps(buf) {
  if (!buf || buf.byteLength < 8) return null;
  const moov = walkBoxes(buf, 0, buf.byteLength).find((b) => b.type === 'moov');
  if (!moov) return null;
  return fpsFromMoov(buf, moov);
}

/* ファイルから moov を探してfpsを読む。
 * 先頭だけ読んでボックス配置を確認し、moov が後方（iPhoneのmov等）
 * にあればその範囲だけ追加で読む。全体は読み込まない。 */
export async function detectFpsFromFile(file) {
  try {
    const headSize = Math.min(file.size, 1024 * 1024);
    const head = await file.slice(0, headSize).arrayBuffer();
    const boxes = walkBoxes(head, 0, head.byteLength);
    const moovInHead = boxes.find((b) => b.type === 'moov');
    if (moovInHead && moovInHead.start + moovInHead.size <= head.byteLength) {
      return fpsFromMoov(head, moovInHead);
    }
    // トップレベルボックスを辿って moov の位置を特定する
    let pos = 0;
    const view = new DataView(head);
    while (pos + 8 <= head.byteLength) {
      let size = view.getUint32(pos);
      const type = String.fromCharCode(
        view.getUint8(pos + 4), view.getUint8(pos + 5),
        view.getUint8(pos + 6), view.getUint8(pos + 7));
      let header = 8;
      if (size === 1) {
        size = view.getUint32(pos + 8) * 4294967296 + view.getUint32(pos + 12);
        header = 16;
      } else if (size === 0) {
        size = file.size - pos;
      }
      if (size < header) break;
      if (type === 'moov') {
        const readSize = Math.min(size, 32 * 1024 * 1024);
        const buf = await file.slice(pos, pos + readSize).arrayBuffer();
        const moov = { type, start: 0, size: readSize, header };
        return fpsFromMoov(buf, moov);
      }
      pos += size;
      if (pos >= file.size) break;
      if (pos + 8 > head.byteLength) {
        // 次のボックスヘッダが先頭読みの範囲外: そこだけ読む
        const next = await file.slice(pos, Math.min(file.size, pos + 16)).arrayBuffer();
        if (next.byteLength < 8) break;
        const nv = new DataView(next);
        let nsize = nv.getUint32(0);
        const ntype = String.fromCharCode(
          nv.getUint8(4), nv.getUint8(5), nv.getUint8(6), nv.getUint8(7));
        let nheader = 8;
        if (nsize === 1 && next.byteLength >= 16) {
          nsize = nv.getUint32(8) * 4294967296 + nv.getUint32(12);
          nheader = 16;
        } else if (nsize === 0) {
          nsize = file.size - pos;
        }
        if (nsize < nheader) break;
        if (ntype === 'moov') {
          const readSize = Math.min(nsize, 32 * 1024 * 1024);
          const buf = await file.slice(pos, pos + readSize).arrayBuffer();
          return fpsFromMoov(buf, { type: ntype, start: 0, size: readSize, header: nheader });
        }
        pos += nsize;
        // ループ継続のため head の走査は打ち切り（残りは moov が
        // 末尾にある典型配置のみ想定し、末尾探索にフォールバック）
        break;
      }
    }
    // フォールバック: 末尾 16MB から moov を探す
    const tailSize = Math.min(file.size, 16 * 1024 * 1024);
    const tailStart = file.size - tailSize;
    const tail = await file.slice(tailStart, file.size).arrayBuffer();
    const tailBoxes = walkBoxes(tail, 0, tail.byteLength);
    const moov = tailBoxes.find((b) => b.type === 'moov');
    if (moov) return fpsFromMoov(tail, moov);
    return null;
  } catch (e) {
    return null;
  }
}

/* 検出fpsを選択肢（30/60/120/240）の最も近いものに寄せる（比で判定）。 */
export function snapFps(fps, options = [30, 60, 120, 240]) {
  if (!fps || !isFinite(fps) || fps <= 0) return null;
  let best = options[0], bestRatio = Infinity;
  for (const o of options) {
    const ratio = Math.max(fps / o, o / fps);
    if (ratio < bestRatio) { bestRatio = ratio; best = o; }
  }
  return best;
}

/* 実時間でのサンプリングレート（1秒あたり何サンプルか）。
 * サンプリングは再生時間で等間隔（通常30/秒）。実時間に直すには
 * 撮影fps/再生fps の比が要る。
 * 例: 通常60fps動画（再生60・撮影60）→ 30（等速）
 *     240fpsスローモーション（再生30・撮影240）→ 240
 * 再生fpsが不明な場合は等速とみなす（速さを過大評価しない側）。
 * 従来は撮影fpsをそのまま使っていたため、通常60/120fps動画で
 * 速度・ピッチ・連動msが2〜4倍に膨らんでいた（2026-12-12 実映像で発覚）。 */
export function effectiveSampleFps(sampleFps, captureFps, playbackFps) {
  if (!sampleFps || sampleFps <= 0) return 30;
  if (!captureFps || captureFps <= 0) return sampleFps;
  if (!playbackFps || playbackFps <= 0) return sampleFps;
  return sampleFps * captureFps / playbackFps;
}

/* 解析サンプリングレート（再生時間あたり）。
 * 素材のfpsを上限60まで尊重する（60fps素材は60/秒で読む。
 * 2026-12-12 ユーザー決定）。120/240fps撮影のスローモーションは
 * 全体60/秒（実時間換算では撮影fps比でさらに密になる）。
 * 下限30/秒。 */
export function sampleFpsFor(captureFps, playbackFps) {
  if (captureFps && captureFps >= 120) return 60;
  const native = playbackFps || captureFps || 30;
  return Math.max(30, Math.min(60, Math.round(native)));
}
