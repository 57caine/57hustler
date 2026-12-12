// 熟ドロ: 作品データ（FANZA APIの取得結果）の保管
//
// 2026-12-12: DMM正式回答（2026-12-08）を受け、作品データを公開リポジトリに平文で置かない方針に変更。
//   - リポジトリに置くのは暗号化した dist/data/fanza.json.enc だけ（AES-256-GCM、gzip圧縮後に暗号化）
//   - 鍵は既存のGitHub Secret「DMM_API_ID」からHKDFで導出する（新しい鍵の登録は不要）
//     ※ DMM_API_ID を変更するときは、変更前に一度復号して新しい値で暗号化し直すこと（しないと読めなくなる）
//   - 平文の dist/data/fanza.json は手元・Actions内の作業用（.gitignore済み）。あれば優先して読む
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/data');
export const PLAIN_PATH = resolve(DIR, 'fanza.json');
export const ENC_PATH = resolve(DIR, 'fanza.json.enc');

function key() {
  const secret = process.env.DMM_API_ID;
  if (!secret) throw new Error('DMM_API_ID が未設定のため作品データを復号・暗号化できません');
  return Buffer.from(hkdfSync('sha256', secret, 'jukudoro', 'fanza-data-v1', 32));
}

export function encrypt(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(gzipSync(JSON.stringify(obj))), c.final()]);
  return JSON.stringify({ v: 1, alg: 'aes-256-gcm+gzip', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }) + '\n';
}

export function decrypt(text) {
  const box = JSON.parse(text);
  if (box.v !== 1) throw new Error('作品データの暗号化形式が不明です');
  const d = createDecipheriv('aes-256-gcm', key(), Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(gunzipSync(Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()])).toString('utf8'));
}

export async function readData() {
  if (existsSync(PLAIN_PATH)) return JSON.parse(await readFile(PLAIN_PATH, 'utf8'));
  if (existsSync(ENC_PATH)) return decrypt(await readFile(ENC_PATH, 'utf8'));
  return null;
}

/** 暗号化版を保存。plain=true のときだけ作業用の平文も書く（コミットしない） */
export async function writeData(obj, { plain = false } = {}) {
  await mkdir(DIR, { recursive: true });
  await writeFile(ENC_PATH, encrypt(obj));
  if (plain) await writeFile(PLAIN_PATH, JSON.stringify(obj) + '\n');
}
