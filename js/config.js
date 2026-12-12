/* =====================================================================
 * config.js — 改善の中心ファイル
 *
 * 指標の目安レンジ・イベント検出パラメータ・コメント文言・合図は
 * すべてここに集約しています。数値や文言を変えたいときは、
 * 原則このファイルだけを編集してください（ロジックは analysis.js）。
 *
 * 種目の追加方法（将来 trap / cod を足すとき）:
 *   1. 下の MODES に新しい種目の定義を追加する
 *   2. analysis.js に対応する analyze 関数を追加する
 *   3. app.js の種目ボタンに足す
 *
 * 目安レンジの出典:
 *   - スプリント: 文献値 + トップ選手（桐生祥秀・伊東純也ら）の実測
 *     （pose-tool/docs/基準値.md）。流し（中速）基準。
 *   - シュート: 暫定値。専門家のレビュー後に差し替える前提。
 * ===================================================================== */

export const APP = {
  version: '0.1.4',
  // 動画のサンプリング間隔（秒）。1/30 = 30fps相当でフレームを取り込む
  sampleStepSec: 1 / 30,
  // 判定の許容誤差（°）。目安からこの範囲内なら「目安内」として扱う
  judgeToleranceDeg: 5,
  // 動作区間（分析範囲）の判定。立っている部分・減速・歩き戻しを除き、
  // 動いている部分だけを分析する。速度は脚長/秒に正規化した腰の移動速度。
  motion: {
    hiRatio: 0.5,        // 開始しきい値 = max(hiAbs, 速度95パーセンタイル×hiRatio)
    hiAbsLegPerSec: 0.5, // 開始しきい値の下限（脚長/秒）。これ未満は「動いていない」
    loRatio: 0.5,        // 終了しきい値 = 開始しきい値×loRatio（ヒステリシス）
    confirmFrames: 3,    // しきい値を超えた/下回った状態が続くフレーム数で確定
    mergeGapSec: 0.3,    // この秒数未満の途切れは同じ区間として繋ぐ
    minSegSec: 0.5,      // これより短い区間は捨てる
    keepRatio: 0.7,      // 最速区間の中央値速度×keepRatio 未満の区間（歩き戻し等）は分析しない
    padSec: 0.2,         // 区間の前後に足す余白（秒）
  },
  // 動画ダウンロード（等速動画・イベント動画）の生成設定。
  // 生成はブラウザ内で実時間再生しながら録画する（動画は端末外に出ない）。
  videoExport: {
    width: 1280,         // 出力サイズ（16:9）
    height: 720,
    fps: 30,             // 録画フレームレート
    freezeSec: 2.0,      // イベント動画で場面ごとに止める秒数
    panelW: 540,         // イベント動画の右パネル幅（残りが人物クロップ）
    personFrac: 0.32,    // クロップ内で人物が占める高さの割合の目安
    bitrate: 6000000,    // 録画ビットレート（bps）
  },
};

/* 骨格の描画色（既存ツールと統一） */
export const COLORS = {
  torso: '#1F2A44', // 紺
  left: '#2E9E57',  // 左: 緑
  right: '#E67E22', // 右: オレンジ
  joint: '#D93A2B', // 関節: 赤
  outline: '#191919',
  highlight: '#F5C400',
  ground: '#C9CED6',
  bg: '#FCFCFA',
};

/* ---------------------------------------------------------------------
 * スプリント
 * ------------------------------------------------------------------- */
export const SPRINT = {
  id: 'sprint',
  label: 'スプリント',
  // 立ち合図（結果画面に表示）
  cue: '脛を立てて、反対の腕を前へ',
  // 集計表の目安レンジ [下限, 上限]
  ranges: {
    thigh: [55, 65],      // 腿上げピーク（流し基準）
    shin: [-10, 10],      // 脛（0=垂直、負=後ろに寝ている）
    kneeContact: [150, 170], // 接地時膝
    contactPos: [-0.15, 0.15], // 接地位置（股関節比、0=真下）
    elbow: [90, 120],     // 肘
    trunk: [3, 10],       // 体幹前傾
    cadence: [180, 200],  // ピッチ（歩/分）
    lrRatio: [0.95, 1.05], // 接地間隔の左右比
    syncLag: [-50, 50],   // 連動のずれ（ms、暫定。腕ピーク−腿上げピーク、正=腕が遅い）
  },
  // 腕と脚の連動（反対腕の振り出しピークと腿上げピークの時間差）。
  // 目安の根拠はまだ薄いため暫定として扱い、表示にも明記する。
  sync: {
    guideMs: 50,          // |ずれ| がこれ以内なら「ほぼ同時」（暫定目安）
    issueMs: 80,          // 中央値の |ずれ| がこれを超えたら課題として提示
    minPairs: 3,          // ペアがこれ未満の側は判定保留
    fallbackWindowMs: 250, // サイクルが推定できないときのペアリング許容幅（±ms）
    provisional: true,    // 目安が暫定であることを画面に明示する
  },
  // イベント検出パラメータ
  detect: {
    winFactor: 0.18,     // ピーク判定ウィンドウ（秒×fps）
    // 接地/離地は元動画座標の足首y（*_ankle_full_y）で判定する。
    // クロップ追従で平坦化するクロップ内座標は使わない。
    anklePromFullRatio: 0.04,  // 接地: 足首yピークの最小突出量（脚長比）
    anklePct: 78,        // 接地: 足首yの下限パーセンタイル
    toeOffDropFullRatio: 0.05, // 離地: 接地後の足首y最大から下がる量（脚長比）
    toeOffWindowSec: 0.5,
    thighProm: 6.0,      // 腿上げピークの最小突出量（°）
    thighPct: 65,        // 腿上げピークの下限パーセンタイル
    thighFloor: 40,      // 腿上げピークの絶対下限（°）
    wristProm: 0.03,     // 腕振り出しの最小突出量（脚長比）
    wristPct: 70,        // 腕振り出しの下限パーセンタイル
    dedupeFrames: 3,     // 近接イベントの重複排除フレーム数
  },
  // 集計用接地（ピッチ・左右比・接地時膝の計算）のパラメータ
  metricContacts: {
    minGapSec: 0.20,     // 同側接地の最小間隔（秒）
    minGapFrames: 8,
    mergeGapSec: 0.12,   // 左右接地を統合するときの最小間隔（秒）
    mergeGapFrames: 6,
  },
  // イベントコメントの判定しきい値（文言は analysis.js 側、しきい値はここ）
  comment: {
    shinBack: -15,       // これ未満で「脛が寝ている」
    shinForward: 15,     // これ超で「脛が前に倒れすぎ」
    kneeAtThighLow: 73,  // 腿上げピーク時の膝: 畳みすぎ
    kneeAtThighHigh: 97, // 腿上げピーク時の膝: 伸びすぎ
    kneeContactLow: 145, // 接地時膝: 曲がりすぎ
    kneeContactHigh: 175, // 接地時膝: 伸びすぎ
    ankleLow: 122,       // 接地時足首: つま先が下がりすぎ
    ankleHigh: 138,      // 接地時足首: つま先が上がりすぎ
    hipToeOffLow: 145,   // 離地時股関節: 伸展不足
    hipToeOffHigh: 180,  // 離地時股関節: 反りすぎ
    kneeToeOffLow: 130,  // 離地時膝: 曲がりすぎ
    elbowHigh: 125,      // 肘: 伸びている
    elbowLow: 85,        // 肘: 曲がりすぎ
    trunkLow: -2,        // 体幹: 立ちすぎ
    trunkHigh: 15,       // 体幹: 前傾が強い
  },
  // 結果画面の「いい点/悪い点」生成しきい値
  notes: {
    thighDiffGood: 5,    // 腿上げ左右差がこれ以下なら「小さい」
    shinBad: -15,
    elbowBad: 125,
    thighBad: 50,
  },
  notesText: {
    improve: '脛を立てて真下に置く。肘を90°前後に保ち、反対の腕を前へ',
  },
  // 課題ごとの3層提示（おすすめドリル / 意識ポイント / 動きの目安）と
  // 次回チェックする数値。id と checkMetric は安定キー
  // （v0.2 の履歴比較・介入ログでそのまま使う）。
  // 出典: 課題ドリル合図対応表_20261211.md
  issues: [
    {
      id: 'sprint_shin_back', label: '脛が寝る',
      drill: 'Aマーチ/Aスキップ（脛を立てて真下に置く）',
      point: '膝の下に足を落とす',
      guide: '脛を立てて、反対の腕を前へ',
      checkMetric: 'shin', checkCriterion: '脛角度が10°以上改善',
      checkText: '脛角度（腿上げピーク時）が10°以上改善しているか',
    },
    {
      id: 'sprint_thigh_low', label: '腿上げ不足',
      drill: 'Aスキップ＋流し接続（上げた形を速さに繋ぐ）',
      point: '膝でボールを蹴り上げる',
      guide: '膝を前へ引き上げる',
      checkMetric: 'thigh', checkCriterion: '腿上げ60°以上',
      checkText: '腿上げピーク中央値が60°以上か',
    },
    {
      id: 'sprint_elbow_straight', label: '肘が伸びる',
      drill: '腕振りドリル（肘90°固定で前後）',
      point: '太鼓を叩く',
      guide: '肘を90°に保つ',
      checkMetric: 'elbow', checkCriterion: '肘中央値120°以下',
      checkText: '肘角度中央値が120°以下か',
    },
    {
      id: 'sprint_lr_asymmetry', label: '接地の左右差',
      drill: '左右対称の流し（リズムを揃える）',
      point: '左右同じリズムで刻む',
      guide: '左右のリズムを揃える',
      checkMetric: 'lrRatio', checkCriterion: '左右比0.95–1.05',
      checkText: '接地間隔の左右比が0.95–1.05に入っているか',
    },
    {
      // 優先度は脛・肘の課題より下（analysis.js 側で prio を付けて並べる）
      id: 'sprint_arm_leg_sync', label: '腕と脚の連動がずれている',
      drill: '腕振りドリル＋Aスキップ接続',
      point: '腕と反対の脚を一緒に前へ',
      guide: '反対の腕を腿上げと同時に前へ振る',
      checkMetric: 'syncLag', checkCriterion: '連動のずれ50ms以内（暫定）',
      checkText: '連動のずれ（腕と反対脚のピーク差）が50ms以内か（暫定目安）',
    },
    {
      id: 'sprint_knee_stiff', label: '接地で膝が硬い',
      drill: '流しで真下接地の反復',
      point: '地面を引っかく',
      guide: '膝を軽く曲げて、真下に置く',
      checkMetric: 'kneeContact', checkCriterion: '接地時膝150–170°',
      checkText: '接地時膝角度が150–170°に入っているか',
    },
  ],
  // 課題が見つからないときの維持提示
  maintain: {
    id: 'sprint_maintain', label: '大きな逸脱なし',
    drill: '今の流しを継続',
    point: '今の形を速さでも再現する',
    guide: '脛を立てて、反対の腕を前へ',
    checkMetric: 'shin', checkCriterion: '目安内を維持',
    checkText: '主要な数値が目安内を維持できているか',
  },
};

/* ---------------------------------------------------------------------
 * シュート（目安はすべて暫定。専門家レビュー後に差し替える）
 * ------------------------------------------------------------------- */
export const SHOOT = {
  id: 'shoot',
  label: 'シュート',
  cue: '軸足をボールの横に、振り抜く',
  provisional: true, // 目安が暫定であることを画面に明示する
  deferred: true,    // v0.1.1では準備中表示。解析コードと課題定義は後日の実装用に残す
  ranges: {
    supportKneeContact: [130, 160], // 軸足膝（接地時）
    supportSink: [0, 15],           // 軸足の沈み込み量（°）
    backswingHip: [140, 175],       // バックスイング股関節（小さいほど引きが大きい）
    backswingKneeMin: [60, 110],    // バックスイング膝の畳み（最小膝角度）
    impactKnee: [150, 175],         // インパクト時膝
    impactAnkle: [110, 150],        // インパクト時足首
    trunk: [0, 15],                 // 体幹前傾
    followThigh: [40, 90],          // フォロースルー腿上げ
  },
  detect: {
    footSpeedProm: 0.8,    // 足部速度ピークの最小突出量（脚長/秒）
    footSpeedMin: 2.0,     // 足部速度ピークの下限（脚長/秒）
    winFactor: 0.12,       // ピーク判定ウィンドウ（秒×fps）
    impactMergeSec: 1.2,   // この間隔以内の候補は速い方だけ残す
    backswingWindowSec: 0.7, // インパクト前、バックスイング最大を探す範囲
    backswingEndSec: 0.03,
    followWindowSec: 0.7,  // インパクト後、フォロースルーを探す範囲
    supportWindowSec: 1.0, // 軸足接地を探す範囲（バックスイング前）
    groundBand: 0.012,     // 軸足接地: 地面レベル近傍の許容幅
    groundBand2: 0.02,
    groundRatio: 0.8,      // プラトー判定: 近傍が続く割合
    kneeBackWindowSec: 0.1, // バックスイング膝の畳みを探す範囲
    maxTrialsShown: 4,     // イベント表示する試行数の上限
  },
  notesText: {
    improve: '軸足をボールの横に置き、膝の伸展をインパクトに合わせる（暫定）',
  },
  // シュートの課題3層提示（すべて暫定。専門家レビュー後に差し替える）
  issues: [
    {
      id: 'shoot_support_position', label: '軸足がボールから離れる',
      drill: '軸足位置にマーカーを置く反復',
      point: 'ボールの横に杭を打つ',
      guide: '軸足をボールの横に置く',
      checkMetric: 'supportKneeContact', checkCriterion: '軸足膝130–160°（暫定）',
      checkText: '軸足膝（接地時）が130–160°に入っているか（暫定）',
    },
    {
      id: 'shoot_backswing_small', label: 'バックスイングが小さい',
      drill: '振り幅を段階的に広げる素振り',
      point: '弓を引く',
      guide: '股関節を開いて引く',
      checkMetric: 'backswingHip', checkCriterion: 'バックスイング股関節140–175°（暫定）',
      checkText: 'バックスイング股関節が140–175°に入っているか（暫定）',
    },
    {
      id: 'shoot_impact_knee_bent', label: 'インパクトで膝が曲がる',
      drill: '壁当てで膝固定の反復',
      point: '足を棒にする',
      guide: '膝を伸ばして当てる',
      checkMetric: 'impactKnee', checkCriterion: 'インパクト時膝150–175°（暫定）',
      checkText: 'インパクト時膝角度が150–175°に入っているか（暫定）',
    },
  ],
  maintain: {
    id: 'shoot_maintain', label: '大きな逸脱なし',
    drill: '今の振りを継続',
    point: '今の形を再現する',
    guide: '軸足をボールの横に、振り抜く',
    checkMetric: 'impactKnee', checkCriterion: '目安内を維持（暫定）',
    checkText: '主要な数値が目安内を維持できているか（暫定）',
  },
};

/* 種目一覧（将来ここに trap / cod を追加する） */
export const MODES = [SPRINT, SHOOT];

/* 種目別リンクの解釈: ?mode=<種目id>。不正・未指定は先頭の種目（スプリント）。
 * 種目を追加すれば、そのまま ?mode=<新しいid> でリンクできる。 */
export function parseModeParam(search) {
  try {
    const m = new URLSearchParams(search || '').get('mode');
    return MODES.some((x) => x.id === m) ? m : MODES[0].id;
  } catch (e) {
    return MODES[0].id;
  }
}

/* 撮影fpsの選択肢（スローモーション補正用） */
export const CAPTURE_FPS_OPTIONS = [30, 60, 120, 240];
