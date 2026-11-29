// JARVIS Investment Lab: 共通エラー型。
// すべての検証失敗は code 付きで投げる。呼び出し側は code で分岐し、メッセージ文字列に依存しない。

export class InvestmentLabError extends Error {
  /**
   * @param {string} code 機械判定用コード（例: CONFIG_MISSING）
   * @param {string} message 人が読む説明
   * @param {unknown} [details] 追加情報（JSON化可能なもの）
   */
  constructor(code, message, details = undefined) {
    super(`${code}: ${message}`);
    this.name = 'InvestmentLabError';
    this.code = code;
    this.details = details;
  }
}
