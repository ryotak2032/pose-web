---
version: alpha
name: pose-web Google Material
description: Google / Material のデザイン言語によるフォーム分析ツールのデザインシステム。見やすさ最優先、青は操作要素のみ、データの色は機能色として固定。

colors:
  primary: "#0B57D0"
  on-primary: "#FFFFFF"
  primary-container: "#D3E3FD"
  on-primary-container: "#041E49"
  accent: "#4285F4"
  surface: "#FFFFFF"
  background: "#F8F9FA"
  surface-container-low: "#F0F4F9"
  surface-container: "#E9EEF6"
  on-surface: "#1F1F1F"
  on-surface-variant: "#444746"
  outline: "#747775"
  outline-variant: "#C4C7C5"
  inverse-surface: "#1F1F1F"
  inverse-on-surface: "#F8F9FA"
  error: "#B3261E"
  data-out-of-range: "#D93A2B"
  data-left: "#2E9E57"
  data-right: "#E67E22"
  data-torso: "#1F2A44"

typography:
  display:
    fontFamily: '"Google Sans", "Roboto", system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif'
    fontSize: 40px
    fontWeight: 500
    lineHeight: 1.15
  headline:
    fontFamily: '"Google Sans", "Roboto", system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif'
    fontSize: 22px
    fontWeight: 500
    lineHeight: 1.3
  hero-cue:
    fontFamily: '"Google Sans", "Roboto", system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif'
    fontSize: 30px
    fontWeight: 500
    lineHeight: 1.4
  body:
    fontFamily: '"Google Sans", "Roboto", system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif'
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: '"Google Sans", "Roboto", system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif'
    fontSize: 15px
    fontWeight: 500
    lineHeight: 1.4
  caption:
    fontFamily: '"Google Sans", "Roboto", system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.6

rounded:
  card: 28px
  inner: 24px
  field: 12px
  choice: 16px
  full: 9999px

spacing:
  xs: 8px
  sm: 12px
  md: 16px
  lg: 24px
  xl: 28px
  section: 40px

motion:
  standard:
    duration: 200ms
    timingFunction: "cubic-bezier(0.2, 0, 0, 1)"
  reveal:
    duration: 450ms
    timingFunction: "cubic-bezier(0.2, 0, 0, 1)"

components:
  button-filled:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    height: 48px
    padding: "0 24px"
  button-tonal:
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    height: 48px
    padding: "0 24px"
  choice-chip-selected:
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
    typography: "{typography.label}"
    rounded: "{rounded.choice}"
    height: 48px
    padding: "0 20px"
  choice-chip:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label}"
    rounded: "{rounded.choice}"
    height: 48px
    padding: "0 20px"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.card}"
    padding: "{spacing.xl}"
  cue-hero:
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
    typography: "{typography.hero-cue}"
    rounded: "{rounded.card}"
    padding: "30px 24px"
  chip:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "5px 14px"
---

# pose-web デザインシステム

## Overview

Google / Material のデザイン言語を基準に採用する（v0.1.3〜。それ以前は Apple 風）。
出典は Google のデザインキット一式：gemini-frontend-design スキル（意図のある階層・
装飾に頼らない）、DESIGN.md 仕様（本ファイルの形式）、Atmospheric Glass 例
（トークン役割の付け方）、modern-web-guidance（現代 CSS の動きとフォールバック）、
a11y-debugging（コントラスト・タップ領域・キーボード操作）、web.dev Learn Responsive
Design（モバイルファースト）。

このツールは実用ツールなので、マーケティング用の大きなヒーローは置かず、
開いてすぐ動画を入れられる画面にする。主役は結果画面の「意識ポイント」で、
primary-container の大きな面に大きく表示する。

## Colors

- **Primary（#0B57D0）**：操作要素・リンク・進捗だけに使う。白文字との
  コントラスト比は 6.39:1。
- **Primary container（#D3E3FD）**：選択中の種目、意識ポイントの面、トーナルボタン。
  文字は on-primary-container（#041E49、12.57:1）。
- **Accent（#4285F4）**：Google blue。コントラストが足りないため本文・小さい
  文字には使わず、スライダー等の大きな装飾要素のみ。
- **Surface / Background**：カードは白（#FFFFFF）、ページ背景は #F8F9FA、
  補助面は surface-container-low（#F0F4F9）。
- **On-surface（#1F1F1F）**：本文。白地で 16.48:1。
- **On-surface-variant（#444746）**：補足文。白地で 9.39:1、
  surface-container-low 上で 8.51:1。
- **データの機能色（変更しない）**：目安外の赤 #D93A2B（白地 4.57:1）、
  骨格は胴体紺 #1F2A44／左緑 #2E9E57／右オレンジ #E67E22／関節赤。
  青をデータ表示に使わないことで、操作と判定を混同させない。

## Typography

Google Sans / Roboto を先頭に置くが、外部フォントは読み込まない
（オフライン・プライバシー維持）。無い環境では system-ui と
Hiragino / Noto Sans JP に落ちる。数値は tabular-nums で桁を揃える。
本文は 16px を基本とし、13px 未満の文字は使わない。

## Layout

最大幅 980px、8px グリッド。カード間 20px、カード内余白 28px
（モバイル 20px）。集計表は狭い画面ではカード内で横スクロールし、
ページ全体は横スクロールさせない。イベントカードは
auto-fill グリッド（最小 280px）で、モバイルでは1列になる。

## Elevation & Depth

Material の控えめな影（elevation 1）をカードに、ホバー時のボタンに
elevation 2 を使う。ガラス風のぼかしや強いグラデーションは使わない
（Atmospheric Glass 例の「面の役割で階層を作る」考え方だけを採用し、
見た目は明るい Material 面に置き換えた）。

## Shapes

カード 28px、内側のカード・イベントカード 24px、ボタンと見出しチップは
ピル（9999px）、入力・セレクトは 12px。選択UI（種目・撮影fps・
撮影角度・蹴る足）は、1つの角丸を線で仕切るセグメンテッドではなく、
角丸長方形（16px）のチップを 8px 間隔で複数並べてタップで選ぶ形にする
（2026-12-12 ユーザー指摘）。選択中は primary-container 面、未選択は
surface 面＋ outline の枠線。狭い画面では折り返し、横スクロールさせない。

## Motion

Material standard easing `cubic-bezier(0.2, 0, 0, 1)`。
結果セクションは表示時に 450ms でふわりと現れる（rise-in）。
ボタン・進捗バーは 200–300ms の遷移。`prefers-reduced-motion`
ではアニメーションとスムーズスクロールを止める。動きは
transform / opacity のみで、対応していないブラウザでも表示は壊れない。

## Voice & Content Strategy

ユーザー向けの言葉は平易に保つ：「おすすめドリル」「意識ポイント」
「動きの目安」「次回チェックする数値」。開発者用語を画面に出さない。
数値は結論ではなく「次に試すことの根拠」として提示する。

## Components

- **Filled button**：主な操作（動画ダウンロード、骨格再生）。
- **Tonal button**：補助操作（CSV保存、別の動画、中止）。
- **Choice chip**：種目・撮影fps・撮影角度・蹴る足の選択。角丸長方形の
  チップを間隔をあけて並べ、タップで選ぶ。実体はラジオボタン
  （`radiogroup`）で、矢印キーでも切り替えられる。
- **Drop zone（種目共通）**：スプリント／キックで切り替えない。タブ切替で
  ドロップ面を差し替えたり再描画したりせず、選択した動画も残す（2026-12-12
  ユーザー指摘）。種目だけの設定はドロップ面の外に追加表示する。
- **Ball confirm**：キックのボール位置確認。自動検出の丸を黄色で示し、
  タップで修正できる。信頼度が低ければタップ指定を促す。
- **Kick headline**：推定キック速度（幅つき）を primary-container 面に大きく、
  主指標（最後の一歩の速さ・軸足のすね角度）を並べる。目安は出さず前回比を示す。
- **Chain chart**：股関節→膝→足のピーク順序を折れ線で見せ、一言判定を添える。
- **Drop zone**：破線枠の大きな面。クリック・ドロップに加え
  キーボード（Enter / Space）でもファイルを選べる。
- **Progress**：primary-container のトラックに primary のバー。
  `role="progressbar"` と `aria-valuenow` を更新する。
- **Cue hero**：意識ポイントを primary-container 面に大きく表示。
- **Chip**：いい点／悪い点／試すドリル等の見出しラベル。
- **Event card**：キーフレーム＋コメント＋指標表。赤は判定対象のみ。
- **Skeleton player**：inverse-surface（暗い面）のカードに置く。

## Do's and Don'ts

- Do：タップ領域は最低 48px。フォーカスリングは 3px の primary で明示する。
- Do：状態変化（進捗・完了・エラー）は `aria-live` で読み上げ可能にする。
- Do：本文コントラストは 4.5:1 以上を数値で確認してから色を変える。
- Don't：青をデータ表示に使わない。赤は目安外の判定だけに使う。
- Don't：外部フォント・外部画像を読み込まない（オフライン動作を守る）。
- Don't：装飾だけのチップ・バッジ・番号付け見出しを足さない。
