/**
 * 既定の Chrome 系ブラウザ UA。
 * 一部サイト（産経新聞、AbemaTV 等）はボット UA だとレスポンスが変化するため、
 * プラグイン側で `scpaping(url, { userAgent: BROWSER_UA, ... })` のように上書きする。
 *
 * バージョン番号はサイト側がより新しいバージョンを要求し始めたら更新する反応的方針。
 * 最終更新: 2026-05-03（Chrome 130 stable）
 */
export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

/**
 * Facebook のリンクプレビュー bot の UA。
 * SNS 共有用にこの UA を allowlist しているサイト (年齢ゲート / bot challenge / ID 解決が UA で分かれる等) で、
 * プラグイン側が `scpaping(url, { ...opts, pinnedUserAgent: FACEBOOK_BOT_UA })` のように固定する
 * (`docs/knowhow/age-gate-bypass-pattern.md` 対策 3)。
 */
export const FACEBOOK_BOT_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

/**
 * X (旧 Twitter) のリンクプレビュー bot の UA。
 * X 本体は `SummalyBot` UA には OGP を返さず、この UA には本文と画像入りの OGP を返す。
 * `twitter` プラグインが `pinnedUserAgent` に固定して使う (phase20.6)。
 */
export const TWITTER_BOT_UA = 'Twitterbot/1.0';
