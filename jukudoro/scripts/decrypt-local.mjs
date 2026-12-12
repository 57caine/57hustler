// 熟ドロ: 手元で画面を確認するときだけ、暗号化版から平文の dist/data/fanza.json を作る（.gitignore済み・コミットしない）
// 実行: DMM_API_ID=... node jukudoro/scripts/decrypt-local.mjs
import { readData, writeData } from './data-store.mjs';
const data = await readData();
if (!data) throw new Error('作品データがありません');
await writeData(data, { plain: true });
console.log(`平文を作成しました（${data.works.length}件）。確認後は削除してください`);
