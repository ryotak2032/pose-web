/* 解析結果PDF（端末内だけで生成。外部ライブラリなし）。
 * A4ページをcanvasに描いてJPEGとして埋め込む方式。日本語はcanvas描画
 * なのでフォント埋め込み問題がなく、200dpi相当で文字も鮮明。
 *
 * デザイン方針（2026-12-12 ユーザー指摘で全面見直し）:
 * Web版の見た目をそのまま印刷したようなPDFにする。
 * - サイトと同じMaterialトークン（配色・角丸カード・ピルチップ・極性色）
 * - 余白は8px刻みのスケールで統一。カード内パディングは56px
 * - 枠の高さは固定せず、テキストを実測してから描く
 *   （固定高さだと文字量で下が空いたり詰まったりして崩れるため）
 * - 日本語の行間は1.6前後。見出しだけがページ末に残らないよう
 *   次のブロックと一緒に改ページ判定する
 * - 場面カードはWebデスクトップと同じ2列グリッド
 */
import { FONT_STACK, wrapText, eventTableRows, isOut, fmtVal, rangeText } from './render.js';
import { APP } from './config.js';

export const PDF_TOKENS = {
  primary: '#0B57D0',
  primaryContainer: '#D3E3FD',
  onPrimaryContainer: '#041E49',
  background: '#F8F9FA',
  surface: '#FFFFFF',
  surfaceContainerLow: '#F0F4F9',
  surfaceContainer: '#E9EEF6',
  onSurface: '#1F1F1F',
  onSurfaceVariant: '#444746',
  outline: '#747775',
  outlineVariant: '#C4C7C5',
  good: '#146C2E',
  goodBg: '#D3E8D2',
  goodDark: '#0D4D20',
  bad: '#B3261E',
  badBg: '#F9DEDC',
  badDark: '#7A1A14',
  infoBg: '#D3E3FD',
};

const PAGE_W = 1654; // A4 210mm @200dpi
const PAGE_H = 2339; // A4 297mm @200dpi
const MARGIN = 120; // 約15mm
const CONTENT_W = PAGE_W - MARGIN * 2;
const FOOTER_H = 96; // フッター分の確保
const CARD_PAD = 56;
const CARD_R = 48;
const SECTION_GAP = 64; // セクション間
const BLOCK_GAP = 36; // カード間

/* 文字サイズ（200dpi換算。36px ≒ 13pt） */
const FS = {
  title: 92, h2: 46, h3: 38, body: 36, small: 32, caption: 28,
  table: 32, tableHead: 28, chip: 29,
};
const LH = 1.6; // 日本語本文の行間

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function makePage() {
  const c = document.createElement('canvas');
  c.width = PAGE_W; c.height = PAGE_H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = PDF_TOKENS.background;
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  ctx.textBaseline = 'top';
  return { canvas: c, ctx, y: MARGIN };
}

function setFont(ctx, size, weight = 400) {
  ctx.font = `${weight} ${size}px ${FONT_STACK}`;
}

function text(ctx, str, x, y, { size = FS.body, weight = 400, color = PDF_TOKENS.onSurface } = {}) {
  setFont(ctx, size, weight);
  ctx.fillStyle = color;
  ctx.fillText(str, x, y);
  return ctx.measureText(str).width;
}

function measureWidth(ctx, str, size, weight = 400) {
  setFont(ctx, size, weight);
  return ctx.measureText(str).width;
}

/* 折り返し行を返す（描画前の実測用） */
function linesOf(ctx, str, maxW, size, weight = 400) {
  setFont(ctx, size, weight);
  return wrapText(ctx, str, maxW);
}

function blockH(lineCount, size, lh = LH) {
  return Math.round(lineCount * size * lh);
}

/* 折り返しテキストを描き、消費した高さを返す */
function wrapped(ctx, str, x, y, maxW, opts = {}) {
  const size = opts.size || FS.body;
  const lh = opts.lh || LH;
  const lines = linesOf(ctx, str, maxW, size, opts.weight || 400);
  lines.forEach((ln, i) => text(ctx, ln, x, y + Math.round(i * size * lh), opts));
  return blockH(lines.length, size, lh);
}

/* 白カード（柔らかい影＋細い枠）。Webの .card と同じ見え方 */
function card(ctx, x, y, w, h, { fill = PDF_TOKENS.surface, stroke = true, radius = CARD_R } = {}) {
  ctx.save();
  ctx.shadowColor = 'rgba(31,31,31,0.10)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 8;
  rr(ctx, x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();
  if (stroke) {
    rr(ctx, x, y, w, h, radius);
    ctx.strokeStyle = PDF_TOKENS.outlineVariant;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

function chipWidth(ctx, label) {
  return Math.round(measureWidth(ctx, label, FS.chip, 500)) + 72;
}

/* ピルチップ（ドット＋ラベル）。Webの .chip と同じ */
function chip(ctx, label, x, y, tone) {
  const h = 56;
  const w = chipWidth(ctx, label);
  const bg = tone === 'good' ? PDF_TOKENS.goodBg
    : tone === 'bad' ? PDF_TOKENS.badBg : PDF_TOKENS.infoBg;
  const fg = tone === 'good' ? PDF_TOKENS.goodDark
    : tone === 'bad' ? PDF_TOKENS.badDark : PDF_TOKENS.onPrimaryContainer;
  rr(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = bg; ctx.fill();
  ctx.beginPath();
  ctx.arc(x + 30, y + h / 2, 8, 0, Math.PI * 2);
  ctx.fillStyle = tone === 'good' ? PDF_TOKENS.good
    : tone === 'bad' ? PDF_TOKENS.bad : PDF_TOKENS.primary;
  ctx.fill();
  // チップ高さに対して文字の上下中心が合うよう、字面の高さ分だけ下げる
  text(ctx, label, x + 50, y + Math.round((h - FS.chip) / 2) + 1,
    { size: FS.chip, weight: 500, color: fg });
  return w;
}

/* 順位バッジ（Webの .rank-badge）。1位はprimary、2位以降は淡い面 */
function rankBadge(ctx, rank, x, y) {
  const label = `${rank}位`;
  const size = 30;
  const h = 52;
  const w = Math.round(measureWidth(ctx, label, size, 700)) + 44;
  rr(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = rank === 1 ? PDF_TOKENS.primary : PDF_TOKENS.surfaceContainer;
  ctx.fill();
  text(ctx, label, x + 22, y + Math.round((h - size) / 2) + 1,
    { size, weight: 700, color: rank === 1 ? '#FFFFFF' : PDF_TOKENS.onSurfaceVariant });
  return w;
}

function hairline(ctx, x, y, w, color = PDF_TOKENS.surfaceContainer) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.stroke();
}

/* 表。cols: [{w, align}], rows: [[{text,color,weight}|string, ...], ...]
 * Webの table.stats と同じ：見出しは小さく淡色、行の区切りは淡い線、
 * 見出し下だけ少し濃い線。セル内パディングは左右16px。 */
/* 行の高さを実測する（wrap指定の列は折り返して行が伸びる） */
function tableRowHeights(ctx, cols, header, rows, opts = {}) {
  const rowH = opts.rowH || 70;
  const size = opts.size || FS.table;
  const padX = opts.padX ?? 16;
  const heightOf = (cells, isHeader) => {
    let maxLines = 1;
    cells.forEach((cell, i) => {
      if (!cols[i].wrap) return;
      const str = typeof cell === 'string' ? cell : cell.text;
      const weight = isHeader ? 500 : (typeof cell === 'object' && cell.weight) || 400;
      const fs = isHeader ? (opts.headSize || FS.tableHead) : size;
      maxLines = Math.max(maxLines,
        linesOf(ctx, str, cols[i].w - padX * 2, fs, weight).length);
    });
    return maxLines <= 1 ? rowH
      : Math.max(rowH, Math.round(maxLines * size * 1.45) + 24);
  };
  return [heightOf(header, true), ...rows.map((r) => heightOf(r, false))];
}

function tableHeight(ctx, cols, header, rows, opts = {}) {
  return tableRowHeights(ctx, cols, header, rows, opts).reduce((a, h) => a + h, 0);
}

function drawTable(ctx, x, y, cols, header, rows, opts = {}) {
  const size = opts.size || FS.table;
  const headSize = opts.headSize || FS.tableHead;
  const padX = opts.padX ?? 16;
  const totalW = cols.reduce((a, c) => a + c.w, 0);
  const heights = tableRowHeights(ctx, cols, header, rows, opts);
  let cy = y;
  const drawRow = (cells, isHeader, rowH) => {
    let cx = x;
    cells.forEach((cell, i) => {
      const col = cols[i];
      const str = typeof cell === 'string' ? cell : cell.text;
      const color = isHeader ? PDF_TOKENS.onSurfaceVariant
        : (typeof cell === 'object' && cell.color) || PDF_TOKENS.onSurface;
      const weight = isHeader ? 500 : (typeof cell === 'object' && cell.weight) || 400;
      const fs = isHeader ? headSize : size;
      if (col.wrap) {
        const lines = linesOf(ctx, str, col.w - padX * 2, fs, weight);
        const textH = Math.round(lines.length * fs * 1.45);
        lines.forEach((ln, li) => {
          text(ctx, ln, cx + padX,
            cy + Math.round((rowH - textH) / 2) + li * Math.round(fs * 1.45),
            { size: fs, weight, color });
        });
      } else {
        const tw = measureWidth(ctx, str, fs, weight);
        const tx = col.align === 'right' ? cx + col.w - tw - padX : cx + padX;
        text(ctx, str, tx, cy + Math.round((rowH - fs) / 2) + 1,
          { size: fs, weight, color });
      }
      cx += col.w;
    });
    cy += rowH;
    hairline(ctx, x, cy, totalW,
      isHeader ? PDF_TOKENS.outlineVariant : PDF_TOKENS.surfaceContainer);
  };
  drawRow(header, true, heights[0]);
  rows.forEach((r, i) => drawRow(r, false, heights[i + 1]));
  return cy;
}

/* セクション見出し（Webの .card h2）。描画後のyを返す */
function sectionTitle(ctx, str, x, y) {
  text(ctx, str, x, y, { size: FS.h2, weight: 500 });
  return y + Math.round(FS.h2 * 1.3) + 28;
}
const SECTION_TITLE_H = Math.round(FS.h2 * 1.3) + 28;

/* 解析結果をA4ページ群（canvas配列）に描く。
 * eventImages: 場面カードのcanvas（eventsと同じ順、無ければnull） */
export function drawReportPages({ mode, result, eventImages = [], dateText }) {
  const T = PDF_TOKENS;
  const pages = [];
  let page = makePage();
  pages.push(page);
  const ctx = () => page.ctx;
  const bottomLimit = PAGE_H - MARGIN - FOOTER_H;
  /* h が入らなければ改ページ。ページ先頭では改ページしない */
  const ensure = (h) => {
    if (page.y > MARGIN && page.y + h > bottomLimit) {
      page = makePage();
      pages.push(page);
    }
  };
  const innerW = CONTENT_W - CARD_PAD * 2;

  /* --- ヘッダー（サイトと同じ：eyebrow → 大きな名前 → 補足） --- */
  ctx().font = `700 30px ${FONT_STACK}`;
  ctx().fillStyle = T.primary;
  try { ctx().letterSpacing = '10px'; } catch { /* 非対応でも可 */ }
  ctx().fillText('SPRINT & KICK', MARGIN, page.y);
  try { ctx().letterSpacing = '0px'; } catch { /* noop */ }
  page.y += 64;
  let hx = MARGIN;
  hx += text(ctx(), 'Form ', hx, page.y, { size: FS.title, weight: 600 });
  hx += text(ctx(), 'Analyzer', hx, page.y, { size: FS.title, weight: 600, color: T.primary });
  text(ctx(), ` v${APP.version}`, hx, page.y + 8,
    { size: 34, weight: 500, color: T.onSurfaceVariant });
  page.y += Math.round(FS.title * 1.18) + 20;
  const modeLabel = mode === 'kick' ? 'キック' : 'スプリント';
  text(ctx(), `${modeLabel}の解析結果　${dateText}`, MARGIN, page.y,
    { size: FS.body, color: T.onSurfaceVariant });
  page.y += blockH(1, FS.body) + 48;

  /* --- 意識ポイント（primary-container面。Webの .cue-box と同じ中央寄せ） --- */
  {
    const cueSize = 64;
    const cueLines = linesOf(ctx(), result.cue || '', innerW, cueSize, 500);
    const descLines = result.cueDesc
      ? linesOf(ctx(), result.cueDesc, Math.min(innerW, 1180), FS.small) : [];
    const h = 52 + 30 + 16 // 上パディング＋ラベル＋間隔
      + blockH(cueLines.length, cueSize, 1.4)
      + (descLines.length ? 24 + blockH(descLines.length, FS.small, 1.7) : 0)
      + 52;
    ensure(h + BLOCK_GAP);
    card(ctx(), MARGIN, page.y, CONTENT_W, h,
      { fill: T.primaryContainer, stroke: false, radius: 56 });
    let cy = page.y + 52;
    // ラベルは中央・字間あり（Web .cue-label）
    const label = '意識ポイント';
    ctx().font = `600 30px ${FONT_STACK}`;
    try { ctx().letterSpacing = '3px'; } catch { /* noop */ }
    const lw = ctx().measureText(label).width + 3 * label.length;
    ctx().fillStyle = T.onPrimaryContainer;
    ctx().fillText(label, MARGIN + (CONTENT_W - lw) / 2, cy);
    try { ctx().letterSpacing = '0px'; } catch { /* noop */ }
    cy += 30 + 16;
    for (const ln of cueLines) {
      const w = measureWidth(ctx(), ln, cueSize, 500);
      text(ctx(), ln, MARGIN + (CONTENT_W - w) / 2, cy,
        { size: cueSize, weight: 500, color: T.onPrimaryContainer });
      cy += Math.round(cueSize * 1.4);
    }
    if (descLines.length) {
      cy += 24;
      const descW = Math.min(innerW, 1180);
      const dx = MARGIN + (CONTENT_W - descW) / 2;
      for (const ln of descLines) {
        text(ctx(), ln, dx, cy, { size: FS.small, color: T.onPrimaryContainer });
        cy += Math.round(FS.small * 1.7);
      }
    }
    page.y += h + BLOCK_GAP;
  }

  /* --- いい点 / 悪い点（白カードの中に、区切り線つきで並べる） --- */
  const notes = result.notes || [];
  if (notes.length) {
    const rows = notes.map((n) => {
      const tone = n.chip === 'いい点' ? 'good' : n.chip === '悪い点' ? 'bad' : 'info';
      const textW = innerW - chipWidth(ctx(), (n.chip === 'いい点' || n.chip === '悪い点' ? '👍 ' : '') + n.chip) - 28;
      const lines = linesOf(ctx(), n.text, textW, FS.body, 500);
      return { n, tone, lines, h: Math.max(56, blockH(lines.length, FS.body)) };
    });
    const cardH = CARD_PAD * 2
      + rows.reduce((a, r) => a + r.h, 0)
      + (rows.length - 1) * 44; // 区切り線の上下余白
    ensure(cardH + BLOCK_GAP);
    card(ctx(), MARGIN, page.y, CONTENT_W, cardH);
    let cy = page.y + CARD_PAD;
    rows.forEach((r, i) => {
      if (i > 0) {
        cy += 22;
        hairline(ctx(), MARGIN + CARD_PAD, cy, innerW);
        cy += 22;
      }
      const chipIcon = r.n.chip === 'いい点' ? '👍 ' : r.n.chip === '悪い点' ? '🙅‍♂️ ' : '';
      const cw = chip(ctx(), chipIcon + r.n.chip, MARGIN + CARD_PAD, cy, r.tone);
      const color = r.tone === 'good' ? T.good : r.tone === 'bad' ? T.bad : T.onSurface;
      r.lines.forEach((ln, li) => {
        text(ctx(), ln, MARGIN + CARD_PAD + cw + 28,
          cy + li * Math.round(FS.body * LH) + 2,
          { size: FS.body, weight: 500, color });
      });
      cy += r.h;
    });
    page.y += cardH + BLOCK_GAP;
  }

  /* --- 課題の順位とおすすめドリル --- */
  const issues = (result.guidance && result.guidance.issues) || [];
  if (issues.length) {
    // 見出し＋最初のカードが一緒に入るかで改ページ判定（見出し孤立防止）
    const firstH = issueCardHeight(ctx(), issues[0], 0, innerW);
    ensure(SECTION_TITLE_H + firstH + BLOCK_GAP);
    page.y = sectionTitle(ctx(), '課題の順位とおすすめドリル', MARGIN, page.y);
    issues.forEach((g, gi) => {
      const h = issueCardHeight(ctx(), g, gi, innerW);
      ensure(h + BLOCK_GAP);
      drawIssueCard(ctx(), g, gi, MARGIN, page.y, CONTENT_W);
      page.y += h + BLOCK_GAP;
    });
    page.y += SECTION_GAP - BLOCK_GAP;
  }

  /* --- 数値 --- */
  if (mode === 'sprint') {
    const toneCell = (v, range, str) => ({
      text: str,
      color: range && v !== null && v !== undefined
        ? (isOut(v, range) ? T.bad : T.good) : T.onSurface,
      weight: range && v !== null && v !== undefined ? 700 : 400,
    });
    const rows = (result.summaryRows || []).map((r) => [
      r.label,
      r.holdL ? { text: '判定保留', color: T.onSurfaceVariant }
        : toneCell(r.L, r.range, fmtVal(r.L, r.unit, r.signed)),
      r.single ? '—' : r.holdR ? { text: '判定保留', color: T.onSurfaceVariant }
        : toneCell(r.R, r.range, fmtVal(r.R, r.unit, r.signed)),
      r.rangeText || rangeText(r.range, r.unit),
    ]);
    for (const r of result.extraRows || []) {
      rows.push([r.label,
        r.hold ? { text: '判定保留', color: T.onSurfaceVariant }
          : toneCell(r.value, r.range, fmtVal(r.value, r.unit)),
        '—', rangeText(r.range, r.unit)]);
    }
    const cols = [{ w: 470, wrap: true }, { w: 250, align: 'right' },
      { w: 300, align: 'right' }, { w: 282, align: 'right' }];
    const cardH = CARD_PAD * 2 + tableHeight(ctx(), cols, ['項目', 'L', 'R', '目安'], rows);
    ensure(SECTION_TITLE_H + cardH + BLOCK_GAP);
    page.y = sectionTitle(ctx(), '数値', MARGIN, page.y);
    card(ctx(), MARGIN, page.y, CONTENT_W, cardH);
    drawTable(ctx(), MARGIN + CARD_PAD, page.y + CARD_PAD,
      cols, ['項目', 'L', 'R', '目安'], rows);
    page.y += cardH + SECTION_GAP;
  } else if (result.kick) {
    const k = result.kick;
    ensure(SECTION_TITLE_H + 320);
    page.y = sectionTitle(ctx(), '数値', MARGIN, page.y);
    // 主指標（Webの .kick-speed / .kick-main と同じ2面）。
    // カード高さは固定せず中身を実測する（固定300pxでは左カードの
    // 最下行が下端に張り付き、右カードの行間も詰まって重なって見えた。
    // 2026-12-12 ユーザーPDF指摘）。テキストはカード内幅で折り返す。
    const halfW = (CONTENT_W - BLOCK_GAP) / 2;
    const heroPad = 48;
    const heroInnerW = halfW - heroPad * 2;
    const mainRows = [
      ['最後の一歩の速さ', k.lastStepSpeed !== null ? k.lastStepSpeed.toFixed(1) + ' m/s' : '—'],
      ['軸足のすね角度', k.supportShin !== null ? Math.round(k.supportShin) + '°' : '—'],
      ['蹴った足', `${k.sideLabel}（${k.trials}回）`],
      ['撮影角度', k.angleLabel],
    ];
    const rangeText2 = k.estBall ? `${k.estBall.low}〜${k.estBall.high} km/h` : '';
    const footText = `足の速さ ${k.swingSpeedMs !== null ? k.swingSpeedMs.toFixed(1) : '—'} m/s`;
    const leftH = heroPad * 2 + 44 /* 見出し */ + 16
      + (k.estBall
        ? 104 /* 大きな数値 */ + 14
          + blockH(linesOf(ctx(), rangeText2, heroInnerW, FS.small).length, FS.small, 1.45)
          + 6
          + blockH(linesOf(ctx(), footText, heroInnerW, FS.small).length, FS.small, 1.45)
        : 76 /* 判定保留 */);
    const rowPitch = 76;
    const rightH = heroPad * 2 + rowPitch * (mainRows.length - 1) + 44;
    const headH = Math.max(leftH, rightH);
    ensure(headH + BLOCK_GAP);
    card(ctx(), MARGIN, page.y, halfW, headH,
      { fill: T.primaryContainer, stroke: false, radius: 44 });
    card(ctx(), MARGIN + halfW + BLOCK_GAP, page.y, halfW, headH,
      { fill: T.surfaceContainerLow, stroke: false, radius: 44 });
    let cy = page.y + heroPad;
    text(ctx(), '推定キック速度', MARGIN + heroPad, cy,
      { size: FS.small, weight: 500, color: T.onPrimaryContainer });
    cy += 44 + 16;
    if (k.estBall) {
      let vx = MARGIN + heroPad;
      vx += text(ctx(), `約${k.estBall.center}`, vx, cy,
        { size: 88, weight: 500, color: T.onPrimaryContainer });
      text(ctx(), ' km/h', vx, cy + 36,
        { size: 36, weight: 500, color: T.onPrimaryContainer });
      cy += 104 + 14;
      cy += wrapped(ctx(), rangeText2, MARGIN + heroPad, cy, heroInnerW,
        { size: FS.small, color: T.onPrimaryContainer, lh: 1.45 }) + 6;
      wrapped(ctx(), footText, MARGIN + heroPad, cy, heroInnerW,
        { size: FS.small, color: T.onPrimaryContainer, lh: 1.45 });
    } else {
      text(ctx(), '判定保留', MARGIN + heroPad, cy,
        { size: 56, weight: 500, color: T.onPrimaryContainer });
    }
    let my = page.y + heroPad + 4;
    for (const [label, value] of mainRows) {
      text(ctx(), label, MARGIN + halfW + BLOCK_GAP + heroPad, my,
        { size: FS.small, color: T.onSurfaceVariant });
      const vw = measureWidth(ctx(), value, 38, 500);
      text(ctx(), value, MARGIN + CONTENT_W - heroPad - vw, my - 4,
        { size: 38, weight: 500 });
      my += rowPitch;
    }
    page.y += headH + BLOCK_GAP;
    const prevNote = k.hasPrev
      ? '前回比は同じ側の前回記録との差です。'
      : '前回の記録はありません。次回から変化が見られます。';
    page.y += wrapped(ctx(), prevNote, MARGIN, page.y, CONTENT_W,
      { size: FS.small, color: T.onSurfaceVariant }) + 28;

    const rows = (result.summaryRows || []).map((r) => [
      r.label,
      r.holdText ? { text: r.holdText, color: T.onSurfaceVariant }
        : fmtVal(r.value, r.unit) + (r.reference ? '（参考）' : ''),
      r.holdText || r.diff === null || r.diff === undefined ? '—'
        : (r.diff > 0 ? '+' : '') + (Number.isInteger(r.diff) ? r.diff : r.diff.toFixed(1)) + (r.unit || ''),
      { text: r.note || '', color: T.onSurfaceVariant },
    ]);
    const cols = [{ w: 400, wrap: true }, { w: 260, align: 'right' },
      { w: 170, align: 'right' }, { w: 472, wrap: true }];
    const tableOpts = { size: 29, headSize: 26, rowH: 64 };
    const cardH = CARD_PAD * 2
      + tableHeight(ctx(), cols, ['項目', '値（中央値）', '前回比', '見方'], rows, tableOpts);
    ensure(cardH + BLOCK_GAP);
    card(ctx(), MARGIN, page.y, CONTENT_W, cardH);
    drawTable(ctx(), MARGIN + CARD_PAD, page.y + CARD_PAD,
      cols, ['項目', '値（中央値）', '前回比', '見方'], rows, tableOpts);
    page.y += cardH + BLOCK_GAP;

    if (k.chain) {
      const jLines = linesOf(ctx(), k.chain.judgment, innerW, 38, 500);
      const peakText = 'ピークの時刻（インパクト比）：'
        + k.chain.peaks.map((p) => `${p.label} ${p.ms}ms`).join('／');
      const pLines = linesOf(ctx(), peakText, innerW, FS.small);
      const chainH = CARD_PAD * 2 + blockH(jLines.length, 38, 1.5)
        + 20 + blockH(pLines.length, FS.small);
      ensure(SECTION_TITLE_H + chainH + BLOCK_GAP);
      page.y = sectionTitle(ctx(), '力の伝わり', MARGIN, page.y);
      card(ctx(), MARGIN, page.y, CONTENT_W, chainH);
      let jy = page.y + CARD_PAD;
      jy += wrapped(ctx(), k.chain.judgment, MARGIN + CARD_PAD, jy, innerW,
        { size: 38, weight: 500, lh: 1.5 }) + 20;
      wrapped(ctx(), peakText, MARGIN + CARD_PAD, jy, innerW,
        { size: FS.small, color: T.onSurfaceVariant });
      page.y += chainH + SECTION_GAP;
    } else {
      page.y += SECTION_GAP - BLOCK_GAP;
    }
  }

  /* --- 場面ごとのチェック（Webデスクトップと同じ2列グリッド） --- */
  const events = result.events || [];
  if (events.length) {
    const colW = (CONTENT_W - BLOCK_GAP) / 2;
    const cards = events.map((ev, i) => sceneCardLayout(ctx(), ev, eventImages[i], result, colW));
    ensure(SECTION_TITLE_H + Math.max(cards[0].h, (cards[1] || cards[0]).h));
    page.y = sectionTitle(ctx(), '場面ごとのチェック', MARGIN, page.y);
    for (let i = 0; i < cards.length; i += 2) {
      const pair = cards.slice(i, i + 2);
      const rowH = Math.max(...pair.map((c) => c.h));
      ensure(rowH + BLOCK_GAP);
      pair.forEach((c, j) => {
        drawSceneCard(ctx(), c, MARGIN + j * (colW + BLOCK_GAP), page.y, colW, rowH);
      });
      page.y += rowH + BLOCK_GAP;
    }
  }

  /* --- フッター（区切り線＋左に名前、右にページ番号） --- */
  pages.forEach((p, i) => {
    const fy = PAGE_H - MARGIN - 8;
    hairline(p.ctx, MARGIN, fy - 36, CONTENT_W, PDF_TOKENS.outlineVariant);
    text(p.ctx, `Sprint & Kick Form Analyzer v${APP.version}`, MARGIN, fy,
      { size: FS.caption, color: T.onSurfaceVariant });
    const pn = `${i + 1} / ${pages.length}`;
    const pw = measureWidth(p.ctx, pn, FS.caption);
    text(p.ctx, pn, MARGIN + CONTENT_W - pw, fy,
      { size: FS.caption, color: T.onSurfaceVariant });
  });
  return pages.map((p) => p.canvas);
}

/* 課題カードの中身（行の組み立て）。上位2件は詳細、3位以降は簡潔 */
function issueLines(g, gi) {
  if (gi < 2) {
    return [
      { label: '課題', value: `${g.label}${g.valueText ? `（${g.valueText}）` : ''}`, head: true },
      { label: 'おすすめドリル', value: g.drill },
      { label: '意識ポイント', value: `「${g.point}」` },
      ...(g.pointDesc ? [{ value: g.pointDesc, variant: true }] : []),
      { label: '次回チェックする数値', value: g.checkText },
      { label: '動きの目安', value: g.guide, variant: true },
      ...(g.dont ? [{ label: 'やらないこと', value: g.dont, variant: true }] : []),
    ];
  }
  return [
    { label: '課題', value: `${g.label}${g.valueText ? `（${g.valueText}）` : ''}`, head: true },
    { label: '次回チェックする数値', value: g.checkText, variant: true },
  ];
}

function issueLineText(l) {
  return l.label ? `${l.label}：${l.value}` : l.value;
}

function issueCardHeight(ctx, g, gi, innerW) {
  const lines = issueLines(g, gi);
  let h = 44 * 2; // 上下パディング
  lines.forEach((l, i) => {
    const size = l.head ? 38 : l.variant ? FS.small : FS.body;
    // 先頭行は順位バッジの分だけ幅が狭い
    const w = innerW - (i === 0 ? 150 : 0);
    h += blockH(linesOf(ctx, issueLineText(l), w, size, l.head ? 500 : 400).length, size, 1.65);
    if (i < lines.length - 1) h += 10;
  });
  return h;
}

function drawIssueCard(ctx, g, gi, x, y, w) {
  const T = PDF_TOKENS;
  const rank = g.rank || gi + 1;
  const innerW = w - CARD_PAD * 2;
  const h = issueCardHeight(ctx, g, gi, innerW);
  card(ctx, x, y, w, h, { fill: T.surfaceContainerLow, stroke: false, radius: 44 });
  const lines = issueLines(g, gi);
  let cy = y + 44;
  lines.forEach((l, i) => {
    const size = l.head ? 38 : l.variant ? FS.small : FS.body;
    const weight = l.head ? 500 : 400;
    const color = l.variant ? T.onSurfaceVariant : T.onSurface;
    let tx = x + CARD_PAD;
    let maxW = innerW;
    if (i === 0) {
      const bw = rankBadge(ctx, rank, tx, cy + 2);
      tx += bw + 20;
      maxW = innerW - bw - 20;
    }
    cy += wrapped(ctx, issueLineText(l), tx, cy, maxW,
      { size, weight, color, lh: 1.65 });
    if (i < lines.length - 1) cy += 10;
  });
  return h;
}

/* 場面カードのレイアウト計算（描画前に高さを確定させる） */
function sceneCardLayout(ctx, ev, img, result, colW) {
  const pad = 40;
  const innerW = colW - pad * 2;
  // 画像は等倍（カード画像の画角のまま、切り取り・拡大なし）
  const imgH = img ? Math.round(colW * img.height / img.width) : 0;
  const lineSize = 30;
  const lineRows = (ev.lines || []).map((line, li) => {
    const lines = linesOf(ctx, line, innerW - 32, lineSize);
    return { line, lines, tone: (ev.lineTones || [])[li] || 'neutral' };
  });
  const linesH = lineRows.reduce(
    (a, r) => a + blockH(r.lines.length, lineSize) + 14, 0) - (lineRows.length ? 14 : 0);
  const timeLabel = `${ev.timeS.toFixed(1)}秒`;
  const titleLines = linesOf(ctx, ev.label,
    innerW - measureWidth(ctx, timeLabel, FS.caption) - 24, 36, 500);
  const titleH = blockH(titleLines.length, 36, 1.35);
  const rows = eventTableRows(ev, result.metricFn);
  const tableH = tableHeight(ctx,
    [{ w: 200 }, { w: 120 }, { w: 120 }, { w: 160 }],
    ['項目', 'L', 'R', '目安'],
    rows.map((r) => [r.label, r.lText, r.rText, r.rangeText]), { rowH: 56 });
  const h = imgH + 36 + titleH + 20 + linesH + 28 + tableH + 40;
  return { ev, img, imgH, pad, innerW, lineRows, rows, h, titleLines, titleH, timeLabel };
}

function drawSceneCard(ctx, c, x, y, w, h) {
  const T = PDF_TOKENS;
  card(ctx, x, y, w, h, { radius: 44 });
  let cy = y;
  if (c.img) {
    // 画像はカード上部に全面（Webの .ev canvas と同じ）。上だけ角丸
    ctx.save();
    ctx.beginPath();
    try {
      ctx.roundRect(x, y, w, c.imgH, [44, 44, 0, 0]);
    } catch {
      ctx.roundRect(x, y, w, c.imgH, 44);
    }
    ctx.clip();
    ctx.drawImage(c.img, x, y, w, c.imgH);
    ctx.restore();
    cy += c.imgH;
  }
  cy += 36;
  const tx = x + c.pad;
  c.titleLines.forEach((ln, li) => {
    text(ctx, ln, tx, cy + li * Math.round(36 * 1.35), { size: 36, weight: 500 });
  });
  const timeW = measureWidth(ctx, c.timeLabel, FS.caption);
  text(ctx, c.timeLabel, tx + c.innerW - timeW, cy + 6,
    { size: FS.caption, color: T.onSurfaceVariant });
  cy += c.titleH + 20;
  for (const r of c.lineRows) {
    const color = r.tone === 'good' ? T.good : r.tone === 'bad' ? T.bad : T.onSurface;
    const barH = blockH(r.lines.length, 30);
    ctx.fillStyle = r.tone === 'good' ? T.good
      : r.tone === 'bad' ? T.bad : T.outlineVariant;
    ctx.fillRect(tx, cy + 6, 6, barH - 10);
    r.lines.forEach((ln, li) => {
      text(ctx, ln, tx + 32, cy + li * Math.round(30 * LH),
        { size: 30, color });
    });
    cy += barH + 14;
  }
  if (c.lineRows.length) cy -= 14;
  cy += 28;
  const cellOf = (str, tone, red) => ({
    text: str,
    color: (tone === 'bad' || red) ? T.bad : tone === 'good' ? T.good : T.onSurface,
    weight: tone || red ? 700 : 400,
  });
  const labelW = Math.round(c.innerW * 0.30);
  const valW = Math.round(c.innerW * 0.19);
  drawTable(ctx, tx, cy,
    [{ w: labelW }, { w: valW, align: 'right' }, { w: valW, align: 'right' },
      { w: c.innerW - labelW - valW * 2, align: 'right' }],
    ['項目', 'L', 'R', '目安'],
    c.rows.map((r) => [r.label, cellOf(r.lText, r.toneL, r.redL),
      cellOf(r.rText, r.toneR, r.redR), r.rangeText]),
    { rowH: 56, size: 27, headSize: 25, padX: 8 });
}
/* canvasページ群をPDF（JPEG埋め込み）に組み立てる */
export async function canvasesToPdfBlob(canvases) {
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (data) => {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    parts.push(bytes);
    length += bytes.length;
  };
  const jpegs = [];
  for (const c of canvases) {
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
    jpegs.push(new Uint8Array(await blob.arrayBuffer()));
  }
  // オブジェクト番号: 1=Catalog, 2=Pages, 3..=Page/Content/Image の組
  const pageObj = (i) => 3 + i * 3;
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const obj = (num, body) => {
    offsets[num] = length;
    push(`${num} 0 obj\n`);
    if (typeof body === 'function') body(); else push(body);
    push('\nendobj\n');
  };
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${canvases.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${canvases.length} >>`);
  canvases.forEach((c, i) => {
    const imgObj = pageObj(i) + 2;
    const contentObj = pageObj(i) + 1;
    obj(pageObj(i),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] `
      + `/Resources << /XObject << /Im${i} ${imgObj} 0 R >> >> /Contents ${contentObj} 0 R >>`);
    const content = `q 595.28 0 0 841.89 0 0 cm /Im${i} Do Q`;
    obj(contentObj, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    obj(imgObj, () => {
      push(`<< /Type /XObject /Subtype /Image /Width ${c.width} /Height ${c.height} `
        + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode `
        + `/Length ${jpegs[i].length} >>\nstream\n`);
      push(jpegs[i]);
      push('\nendstream');
    });
  });
  const xrefAt = length;
  const count = 3 + canvases.length * 3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) {
    push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}

export function pdfFilename(mode, date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `_${p(date.getHours())}${p(date.getMinutes())}`;
  return `フォーム分析結果_${mode === 'kick' ? 'キック' : 'スプリント'}_${stamp}.pdf`;
}
