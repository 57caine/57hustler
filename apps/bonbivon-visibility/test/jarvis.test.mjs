import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTask, transition } from '../../../scripts/ceo-agent/graph.mjs';
import { buildImplementEvent, buildJarvisTaskSpec, buildVerifyEvent, freePermissionChecklist } from '../src/integrations.mjs';

test('JARVIS接続: implement/verify イベントが既存 graph.mjs の契約を満たし、AI単独では承認に進めない', () => {
  const spec = buildJarvisTaskSpec({ checkedAt: '2026-11-29T00:00:00Z' });
  const sha = 'a'.repeat(40);
  const url = 'https://github.com/57caine/57hustler/pull/259';
  const t = '2026-11-29T01:00:00Z';
  assert.throws(() => buildImplementEvent({ revision: 0, commitSha: 'abc', checkedAt: t, url }));
  let state = transition(createTask(spec), buildImplementEvent({ revision: 0, commitSha: sha, checkedAt: t, url }));
  const none = transition(state, buildVerifyEvent({ spec, revision: state.revision, commitSha: sha, results: {}, checkedAt: t, url }));
  assert.notEqual(none.status, 'awaiting_approval'); // 結果未提出の条件は not_run。合格を推測しない
  const results = Object.fromEntries(spec.acceptance.map((n) => [n, { result: 'pass', detail: 'node --test 合格' }]));
  state = transition(state, buildVerifyEvent({ spec, revision: state.revision, commitSha: sha, results, checkedAt: t, url }));
  assert.equal(state.status, 'awaiting_approval');
  assert.throws(() => transition(state, { type: 'approve', actor: 'Claude', revision: state.revision }));
});

test('無料権限の確認項目は未確認(unknown)のまま出し、推測で埋めない', () => {
  assert.ok(freePermissionChecklist().every((x) => x.status === 'unknown'));
});
