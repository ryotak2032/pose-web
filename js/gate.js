/* =====================================================================
 * gate.js — パスワードゲート（公開初期の簡易保護）
 *
 * SHA-256(passwordSalt + パスワード) を計算して config.js のハッシュと
 * 比べる。平文パスワードはどこにも置かない。
 * クライアント側の判定なので、強い保護ではない（README参照）。
 * ===================================================================== */

/* ハッシュが設定済みか（未設定・プレースホルダは閉じたままにする） */
export function gateConfigured(hash) {
  return typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
}

/* 計算したハッシュ（16進数）と期待値が一致するか */
export function hashMatches(computedHex, expectedHex) {
  if (!gateConfigured(expectedHex)) return false;
  if (typeof computedHex !== 'string' || computedHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < computedHex.length; i++) {
    diff |= computedHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

/* SHA-256(salt + password) の16進数文字列 */
export async function computeHashHex(salt, password) {
  const data = new TextEncoder().encode(salt + password);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
