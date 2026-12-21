/**
 * Owner-scoped storage port. EVERY method takes the owner id taken from a verified
 * OAuth bearer subject; implementations must filter by it (the OAuth path uses a
 * server-only service-role client, which bypasses RLS, so owner filtering is mandatory).
 */
export type RequestRow = { id: string; origin: string; question: string; status: string; created_at: string };
export type ContributionRow = { id: string; agent: string; content?: string; provenance: string; created_at: string };
/** `deduplicated` is true when an identical (request, agent, content) answer already existed and was returned. */
export type SavedContribution = Omit<ContributionRow, 'content'> & { deduplicated: boolean };
export type ConsensusStore = {
  saveQuestion(owner: string, v: { origin: string; question: string; idempotencyKey: string }): Promise<RequestRow | null | 'error'>;
  findByKey(owner: string, idempotencyKey: string): Promise<RequestRow | null | 'error'>;
  getRequest(owner: string, requestId: string): Promise<RequestRow | null | 'error'>;
  listContributions(owner: string, requestId: string): Promise<ContributionRow[] | 'error'>;
  /** null = the request does not exist or is not this owner's (decided atomically with the insert). */
  addContribution(owner: string, requestId: string, v: { agent: string; content: string }): Promise<SavedContribution | null | 'error'>;
};

type Q = { [k: string]: any };
/** Supabase adapter. `db` must be a server-only client; never pass it to callers. */
export function createSupabaseConsensusStore(db: Q): ConsensusStore {
  const cols = 'id,origin,question,status,created_at';
  return {
    async saveQuestion(owner, v) {
      const { data, error } = await db.from('ai_consensus_requests')
        .upsert({ owner_id: owner, origin: v.origin, question: v.question, idempotency_key: v.idempotencyKey },
          { onConflict: 'owner_id,idempotency_key', ignoreDuplicates: true }).select(cols).maybeSingle();
      return error ? 'error' : (data ?? null);
    },
    async findByKey(owner, key) {
      const { data, error } = await db.from('ai_consensus_requests').select(cols)
        .eq('owner_id', owner).eq('idempotency_key', key).maybeSingle();
      return error ? 'error' : (data ?? null);
    },
    async getRequest(owner, id) {
      const { data, error } = await db.from('ai_consensus_requests').select(cols)
        .eq('id', id).eq('owner_id', owner).maybeSingle();
      return error ? 'error' : (data ?? null);
    },
    async listContributions(owner, id) {
      // One SQL statement joins the parent request and filters by owner: no check-then-read window.
      const { data, error } = await db.rpc('list_ai_consensus_contributions', { p_owner: owner, p_request_id: id });
      return error || !Array.isArray(data) ? 'error' : data;
    },
    async addContribution(owner, id, v) {
      // Owner check, parent row lock, insert and de-duplication all happen in ONE SQL function/transaction.
      const { data, error } = await db.rpc('add_ai_consensus_contribution', {
        p_owner: owner, p_request_id: id, p_agent: v.agent, p_content: v.content,
      });
      if (error || !Array.isArray(data)) return 'error';
      if (data.length === 0) return null;
      const row = data[0] as Record<string, unknown>;
      if (typeof row?.id !== 'string' || typeof row.agent !== 'string' || typeof row.provenance !== 'string' ||
          typeof row.created_at !== 'string' || typeof row.deduplicated !== 'boolean') return 'error';
      return { id: row.id, agent: row.agent, provenance: row.provenance, created_at: row.created_at, deduplicated: row.deduplicated };
    },
  };
}
