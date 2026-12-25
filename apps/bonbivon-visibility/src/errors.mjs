// ボンビボン集客基盤: 共通エラー型。呼び出し側は code で分岐し、メッセージ文字列に依存しない。
export class BonbivonError extends Error {
  /**
   * @param {string} code 機械判定用コード（例: PUBLISH_FORBIDDEN）
   * @param {string} message 人が読む説明
   * @param {unknown} [details] JSON化可能な追加情報
   */
  constructor(code, message, details = undefined) {
    super(`${code}: ${message}`);
    this.name = 'BonbivonError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details) {
  throw new BonbivonError(code, message, details);
}
