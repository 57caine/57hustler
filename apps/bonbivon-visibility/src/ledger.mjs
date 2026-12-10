// 引渡し台帳。プロセスをまたいで二重引渡し・失敗状態を保持するための、キー単位の排他的な記録。
// - fileLedger: 1キー=1ファイル。claim は open(flag:'wx')（存在すれば失敗）なので、複数プロセスが同時に呼んでも成功するのは1つだけ。
//   更新は一時ファイル→rename（原子的）。監査ログ(audit.jsonl)は追記のみ。
// - newLedger: テスト・dry-run 用のメモリ実装（同じインターフェース）。
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './errors.mjs';

const KEY = /^[a-z0-9-]{1,64}$/;
const checkKey = (key) => {
  if (!KEY.test(key)) fail('INVALID_LEDGER_KEY', '台帳キーが不正（英小文字・数字・ハイフンのみ）', { key });
};

export function newLedger() {
  const map = new Map();
  const auditLog = [];
  return {
    kind: 'memory',
    async claim(key, value) {
      checkKey(key);
      if (map.has(key)) return false;
      map.set(key, structuredClone(value));
      return true;
    },
    async get(key) {
      checkKey(key);
      return map.has(key) ? structuredClone(map.get(key)) : null;
    },
    async set(key, value) {
      checkKey(key);
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      checkKey(key);
      map.delete(key);
    },
    async list(prefix = '') {
      return [...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) }));
    },
    async audit(record) {
      auditLog.push(structuredClone(record));
    },
    auditLog,
  };
}

export function fileLedger(dir) {
  const path = (key) => join(dir, `${key}.json`);
  return {
    kind: 'file',
    dir,
    async claim(key, value) {
      checkKey(key);
      await mkdir(dir, { recursive: true });
      try {
        await writeFile(path(key), `${JSON.stringify(value)}\n`, { flag: 'wx' });
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw error;
      }
    },
    async get(key) {
      checkKey(key);
      try {
        return JSON.parse(await readFile(path(key), 'utf8'));
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
    },
    async set(key, value) {
      checkKey(key);
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, `.${key}.${process.pid}.${Date.now()}.tmp`);
      await writeFile(tmp, `${JSON.stringify(value)}\n`, { flag: 'wx' });
      await rename(tmp, path(key));
    },
    async remove(key) {
      checkKey(key);
      try {
        await unlink(path(key));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    },
    async list(prefix = '') {
      let names;
      try {
        names = await readdir(dir);
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
      const out = [];
      for (const n of names.filter((x) => x.endsWith('.json') && !x.startsWith('.') && x.startsWith(prefix))) {
        out.push({ key: n.slice(0, -5), value: JSON.parse(await readFile(join(dir, n), 'utf8')) });
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },
    async audit(record) {
      await mkdir(dir, { recursive: true });
      await appendFile(join(dir, 'audit.jsonl'), `${JSON.stringify(record)}\n`);
    },
  };
}
