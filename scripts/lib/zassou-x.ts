/**
 * 雑草おじさん専用 X API クライアント（OAuth 1.0a ユーザーコンテキスト）
 *
 * 雑草おじさん専用アカウントの鍵（ZASSOU_X_*）だけを読む。
 * 他事業と共用の X_API_KEY 等は誤投稿防止のため絶対に読まない。
 * 投稿はテキストのみ。DMMの画像・動画をダウンロードして再アップロードする処理は持たない。
 */

import crypto from 'crypto';

export interface XCredentials {
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessSecret: string;
}

export function readZassouXCredentials(): XCredentials | null {
  const apiKey = process.env.ZASSOU_X_API_KEY;
  const apiSecret = process.env.ZASSOU_X_API_SECRET;
  const accessToken = process.env.ZASSOU_X_ACCESS_TOKEN;
  const accessSecret = process.env.ZASSOU_X_ACCESS_TOKEN_SECRET;
  if (!apiKey || !apiSecret || !accessToken || !accessSecret) return null;
  return { apiKey, apiSecret, accessToken, accessSecret };
}

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function oauthHeader(method: string, url: string, cred: XCredentials): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: cred.apiKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: cred.accessToken,
    oauth_version: '1.0',
  };
  // JSONボディは署名対象外。URLのクエリも本クライアントでは使わない
  const paramString = Object.keys(oauth).sort().map(k => `${enc(k)}=${enc(oauth[k])}`).join('&');
  const base = [method.toUpperCase(), enc(url), enc(paramString)].join('&');
  const key = `${enc(cred.apiSecret)}&${enc(cred.accessSecret)}`;
  oauth.oauth_signature = crypto.createHmac('sha1', key).update(base).digest('base64');
  return 'OAuth ' + Object.keys(oauth).sort().map(k => `${enc(k)}="${enc(oauth[k])}"`).join(', ');
}

export async function postTweet(cred: XCredentials, text: string, replyToId?: string): Promise<string> {
  const url = 'https://api.x.com/2/tweets';
  const body: Record<string, unknown> = { text };
  if (replyToId) body.reply = { in_reply_to_tweet_id: replyToId };
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: oauthHeader('POST', url, cred), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { data?: { id?: string } };
  if (!res.ok || !json.data?.id) {
    throw new Error(`X投稿失敗: HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  }
  return json.data.id;
}

/** 削除成功または既に存在しない場合 true */
export async function deleteTweet(cred: XCredentials, id: string): Promise<boolean> {
  const url = `https://api.x.com/2/tweets/${id}`;
  const res = await fetch(url, { method: 'DELETE', headers: { Authorization: oauthHeader('DELETE', url, cred) } });
  if (res.status === 404) return true;
  const json = (await res.json().catch(() => ({}))) as { data?: { deleted?: boolean } };
  return res.ok && json.data?.deleted === true;
}
