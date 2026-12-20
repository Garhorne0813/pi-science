// Runs only inside the existing SQLite worker. No asynchronous work may enter this transaction.
import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  contentSchema,
  settingsSchema,
  memoryBrowseQuerySchema,
  MemoryError,
  scientific,
  tokens,
  type MemoryContent,
  type MemoryContext,
  type MemoryRecord,
  type MemorySettings,
} from "./schema.js";
export type { MemoryCommand } from "../modules/memory/commands.js";
import {
  MEMORY_APPEND_CANDIDATE_LIMIT,
  parseMemoryCommand,
  scienceReviewKey,
  type MemoryAppendConflict,
  type MemoryCandidateVersion,
  type MemoryCommand,
  type MemoryInput,
} from "../modules/memory/commands.js";
const guardedKinds = new Set<MemoryContent["kind"]>([
  "preference",
  "decision",
  "environment",
  "workflow",
]);
type Proposal = {
  id: string;
  recordId: string;
  expectedRevision: number;
  expectedHash: string;
  contentHash: string;
  candidate: MemoryRecord;
  status: string;
  reason: string;
  runId?: string;
};
export const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export function executeMemory(db: DatabaseSync, command: MemoryCommand): unknown {
  command = parseMemoryCommand(command);
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = new Transaction(db, command.context).execute(command.action, command.input);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export const BACKGROUND_MAX_TOKENS = 6000;

class Transaction {
  constructor(
    private db: DatabaseSync,
    private ctx: MemoryContext,
  ) {}
  private run(sql: string, ...params: (string | number | null)[]) {
    return this.db.prepare(sql).run(...params);
  }
  private all<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  private one<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  private user() {
    if (this.ctx.actor !== "user") throw new MemoryError("forbidden", "Human operation required");
  }
  private settings(): MemorySettings {
    const row = this.one<{ data: string; revision: number }>(
      "SELECT data,revision FROM memory_settings WHERE owner_id=?",
      this.ctx.ownerId,
    );
    const { reauthorizationRequired, ...settings } = row ? JSON.parse(row.data) : {};
    return {
      ...settingsSchema.parse(settings),
      revision: row?.revision ?? 0,
      ...(reauthorizationRequired === true ? { reauthorizationRequired: true } : {}),
    };
  }
  private visible(r: MemoryRecord): boolean {
    return (
      r.ownerId === this.ctx.ownerId &&
      (r.scope === "profile" || r.projectId === this.ctx.projectId) &&
      (!r.agentKey || r.agentKey === this.ctx.agentKey)
    );
  }
  private read(id: unknown): MemoryRecord {
    const row = this.one<{ data: string }>(
      "SELECT data FROM memory_records WHERE id=?",
      String(id),
    );
    const r: MemoryRecord | undefined = row ? JSON.parse(row.data) : undefined;
    if (!r || !this.visible(r)) throw new MemoryError("not_found", "Memory not found");
    return this.reconcileReview(r);
  }
  private reconcileReview(r: MemoryRecord): MemoryRecord {
    if (
      r.status === "active" &&
      scientific(r) &&
      !(r.reviewStatus === "approved" && r.approvedContentHash === r.contentHash)
    ) {
      r = {
        ...r,
        status: "needs_review",
        reviewRequired: true,
        reviewStatus: "stale",
        updatedAt: Date.now(),
      };
      this.save(r, false);
    }
    return r;
  }
  private rows(): MemoryRecord[] {
    return this.all<{ data: string }>(
      "SELECT data FROM memory_records WHERE owner_id=? AND (scope='profile' OR project_id=?)",
      this.ctx.ownerId,
      this.ctx.projectId,
    )
      .map((r) => JSON.parse(r.data) as MemoryRecord)
      .filter((r) => this.visible(r))
      .map((r) => this.reconcileReview(r));
  }
  private cas(r: MemoryRecord, i: Record<string, unknown>) {
    if (r.revision !== i.expectedRevision || r.contentHash !== i.contentHash)
      throw new MemoryError("conflict", "Memory revision or content hash changed");
  }
  private assertMemorySources(
    c: MemoryContent,
    chain = new Set<string>(),
    remaining = { value: 64 },
  ) {
    for (const source of c.sources.filter((s) => s.kind === "memory")) {
      const context = this.ctx;
      let r: MemoryRecord;
      try {
        this.ctx = {
          ...context,
          projectId: source.projectId ?? context.projectId,
        };
        r = this.read(source.locator);
      } finally {
        this.ctx = context;
      }
      if (
        r.status !== "active" ||
        (r.reviewRequired &&
          (r.reviewStatus !== "approved" || r.approvedContentHash !== r.contentHash)) ||
        source.version !== String(r.revision) ||
        source.digest !== r.contentHash
      )
        throw new MemoryError("conflict", "Memory evidence is stale or not accepted");
      if (chain.has(r.id) || chain.size >= 8 || --remaining.value < 0)
        throw new MemoryError("invalid_input", "Cyclic or excessive memory evidence chain");
      const next = new Set(chain);
      next.add(r.id);
      this.assertMemorySources(r, next, remaining);
    }
  }
  private invalidateDependents(id: string) {
    const queue = [id];
    const seen = new Set<string>();
    while (queue.length) {
      const current = queue.shift()!;
      if (seen.has(current)) continue;
      seen.add(current);
      const rows = this.all<{ data: string }>(
        "SELECT DISTINCT r.data FROM memory_records r JOIN memory_sources s ON s.record_id=r.id AND s.revision=r.revision WHERE r.owner_id=? AND r.status='active' AND json_extract(s.data,'$.kind')='memory' AND json_extract(s.data,'$.locator')=?",
        this.ctx.ownerId,
        current,
      );
      for (const row of rows) {
        const r = JSON.parse(row.data) as MemoryRecord;
        r.status = "needs_review";
        r.reviewStatus = "stale";
        r.reviewRequired = true;
        r.updatedAt = Date.now();
        this.run(
          "UPDATE memory_records SET status=?,data=? WHERE id=?",
          r.status,
          JSON.stringify(r),
          r.id,
        );
        this.run("DELETE FROM memory_fts WHERE record_id=?", r.id);
        queue.push(r.id);
      }
    }
  }
  private save(r: MemoryRecord, snapshot = true) {
    const previous = this.one<{ content_hash: string }>(
      "SELECT content_hash FROM memory_records WHERE id=?",
      r.id,
    );
    this.run(
      "INSERT INTO memory_records(id,owner_id,project_id,scope,agent_key,status,revision,content_hash,data) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,project_id=excluded.project_id,status=excluded.status,revision=excluded.revision,content_hash=excluded.content_hash,data=excluded.data",
      r.id,
      r.ownerId,
      r.projectId ?? null,
      r.scope,
      r.agentKey ?? null,
      r.status,
      r.revision,
      r.contentHash,
      JSON.stringify(r),
    );
    if (snapshot)
      this.run(
        "INSERT INTO memory_revisions VALUES(?,?,?,?)",
        r.id,
        r.revision,
        r.contentHash,
        JSON.stringify(r),
      );
    if (snapshot)
      for (const source of r.sources)
        this.run(
          "INSERT INTO memory_sources VALUES(?,?,?)",
          r.id,
          r.revision,
          JSON.stringify(source),
        );
    this.run(
      "UPDATE memory_change_proposals SET status='stale_proposal',data=json_set(data,'$.status','stale_proposal') WHERE record_id=? AND status='pending' AND expected_revision<?",
      r.id,
      r.revision,
    );
    this.run("DELETE FROM memory_fts WHERE record_id=?", r.id);
    if (r.status === "active")
      this.run(
        "INSERT INTO memory_fts(record_id,terms) VALUES(?,?)",
        r.id,
        tokens(r.title + " " + r.body).join(" "),
      );
    if (previous && (previous.content_hash !== r.contentHash || r.status !== "active"))
      this.invalidateDependents(r.id);
  }
  private audit(r: MemoryRecord, action: string) {
    this.run(
      "INSERT INTO memory_review_events VALUES(?,?,?,?,?,?,?)",
      randomUUID(),
      r.id,
      r.revision,
      r.contentHash,
      this.ctx.ownerId,
      action,
      Date.now(),
    );
  }
  private write(i: Record<string, unknown>): unknown {
    if (this.ctx.actor === "agent" && !this.settings().enabled)
      throw new MemoryError("conflict", "Memory is disabled");
    const op = String(i.operation ?? "append");
    const key = typeof i.operationKey === "string" ? i.operationKey : undefined;
    const fingerprint = hash({
      actor: this.ctx.actor,
      project: this.ctx.projectId,
      session: this.ctx.sessionId,
      input: i,
    });
    if (key) {
      const prior = this.one<{ request_hash: string; result: string }>(
        "SELECT request_hash,result FROM memory_operations WHERE owner_id=? AND operation_key=?",
        this.ctx.ownerId,
        key,
      );
      if (prior) {
        if (prior.request_hash !== fingerprint)
          throw new MemoryError("conflict", "Operation key reused for different content");
        return JSON.parse(prior.result);
      }
    }
    const finish = (result: unknown) => {
      if (key)
        this.run(
          "INSERT INTO memory_operations VALUES(?,?,?,?)",
          this.ctx.ownerId,
          key,
          fingerprint,
          JSON.stringify(result),
        );
      return result;
    };
    const old = op === "append" ? undefined : this.read(i.id);
    if (old) this.cas(old, i);
    const c = contentSchema.parse(op === "archive" ? pickContent(old!) : i.content);
    if (old && op === "replace" && (i.content as MemoryContent | undefined)?.pinned === undefined)
      c.pinned = old.pinned;
    if (old && old.scope !== c.scope && this.ctx.actor !== "user")
      throw new MemoryError("forbidden", "Only users may move a memory between scopes");
    if (c.scope === "project" && !this.ctx.projectId)
      throw new MemoryError("invalid_input", "Project scope requires a project");
    if (op !== "archive") assertStorable(c);
    if (op === "append") {
      const subjectRecords = this.rows().filter(
        (record) => record.scope === c.scope && record.agentKey === this.ctx.agentKey,
      );
      const duplicate = subjectRecords.find(
        (record) =>
          !["archived", "rejected", "superseded"].includes(record.status) &&
          equivalentText(record.title) === equivalentText(c.title) &&
          equivalentText(record.body) === equivalentText(c.body),
      );
      if (duplicate) return finish({ record: duplicate });
      if (this.ctx.actor === "agent" && guardedKinds.has(c.kind) && !scientific(c)) {
        const conflict = this.appendConflict(
          c,
          subjectRecords,
          (i.acknowledgedCandidates as MemoryCandidateVersion[] | undefined) ?? [],
        );
        if (conflict) return conflict;
      }
    }
    if (op !== "archive") this.assertMemorySources(c, new Set(old ? [old.id] : []));
    const science = scientific(c) || Boolean(old && scientific(old));
    const needsReview =
      science ||
      this.ctx.actor === "dream" ||
      (this.ctx.actor === "agent" &&
        (!c.sources.length || (op === "archive" && old?.origin === "user_manual")));
    if (this.ctx.actor === "agent" && op !== "archive" && scientific(c) && !hasResearchEvidence(c))
      throw new MemoryError(
        "invalid_input",
        "Scientific memories require an existing run, file or artifact source",
      );
    const nextHash = op === "archive" && old ? old.contentHash : contentHash(c);
    if (
      op === "replace" &&
      (this.ctx.actor === "agent" || this.ctx.actor === "user") &&
      old?.status === "active" &&
      old.pinned === c.pinned
    ) {
      const previous = contentSchema.safeParse(pickContent(old));
      if (previous.success && nextHash === contentHash(previous.data))
        return finish({ record: old });
    }
    if (
      op === "archive" &&
      old &&
      (this.ctx.actor === "user" ||
        (this.ctx.actor === "agent" && (!needsReview || old.status !== "active")))
    ) {
      return finish({ record: this.archive(old) });
    }
    const now = Date.now();
    const r: MemoryRecord = {
      ...c,
      id: old?.id ?? randomUUID(),
      ownerId: this.ctx.ownerId,
      ...(c.scope !== "profile" ? { projectId: this.ctx.projectId } : {}),
      ...(this.ctx.agentKey ? { agentKey: this.ctx.agentKey } : {}),
      origin:
        old?.origin ??
        (
          {
            user: "user_manual",
            agent: "agent_tool",
            science_review: "science_review",
            dream: "dream",
          } as const
        )[this.ctx.actor],
      status: op === "archive" ? "archived" : needsReview ? "pending_review" : "active",
      revision: (old?.revision ?? 0) + 1,
      contentHash: nextHash,
      reviewRequired: needsReview,
      reviewStatus: needsReview ? "pending" : "not_required",
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
    };
    let result: unknown;
    if (old && needsReview && old.status === "active") {
      const p: Proposal = {
        id: randomUUID(),
        recordId: old.id,
        expectedRevision: old.revision,
        expectedHash: old.contentHash,
        contentHash: r.contentHash,
        candidate: { ...r, pinned: old.pinned },
        status: "pending",
        reason: String(i.reason ?? op).slice(0, 2000),
      };
      this.run(
        "INSERT INTO memory_change_proposals VALUES(?,?,?,?,?,?,?,?,?)",
        p.id,
        old.id,
        this.ctx.ownerId,
        old.projectId ?? null,
        old.revision,
        old.contentHash,
        p.contentHash,
        p.status,
        JSON.stringify(p),
      );
      result = { proposal: p, record: old };
    } else {
      this.save(r);
      result = { record: r };
    }
    return finish(result);
  }
  private review(i: Record<string, unknown>, approve: boolean): unknown {
    this.user();
    if (i.proposalId) {
      const row = this.one<{ data: string }>(
        "SELECT data FROM memory_change_proposals WHERE id=? AND owner_id=?",
        String(i.proposalId),
        this.ctx.ownerId,
      );
      if (!row) throw new MemoryError("not_found", "Proposal not found");
      const p = JSON.parse(row.data) as Proposal;
      const old = this.read(p.recordId);
      if (p.candidate.scope === "project" && p.candidate.projectId !== this.ctx.projectId)
        throw new MemoryError("not_found", "Proposal not found");
      if (
        !["pending", "stale_proposal"].includes(p.status) ||
        i.expectedRevision !== p.expectedRevision ||
        i.contentHash !== p.contentHash ||
        (approve &&
          (old.revision !== p.expectedRevision ||
            old.contentHash !== p.expectedHash ||
            old.status !== "active" ||
            p.status === "stale_proposal"))
      )
        throw new MemoryError("conflict", "Stale proposal; re-evaluation required");
      if (approve) {
        const r = {
          ...p.candidate,
          pinned: old.pinned,
          status: p.candidate.status === "archived" ? "archived" : "active",
          reviewStatus: "approved",
          approvedContentHash: p.contentHash,
          updatedAt: Date.now(),
        } as MemoryRecord;
        if (r.status === "archived") {
          this.archive(old);
        } else {
          if (r.scope === "project" && r.projectId !== this.ctx.projectId)
            throw new MemoryError("forbidden", "Open the target project to adopt this change");
          this.requireEvidence(r);
          this.assertMemorySources(r, new Set([r.id]));
          this.save(r);
        }
        this.audit(r, "approve_proposal:" + p.id);
      } else this.audit(p.candidate, "reject_proposal:" + p.id);
      p.status = approve ? "approved" : "rejected";
      this.run(
        "UPDATE memory_change_proposals SET status=?,data=? WHERE id=?",
        p.status,
        JSON.stringify(p),
        p.id,
      );
      return { proposal: p };
    }
    const r = this.read(i.id);
    this.cas(r, i);
    if (r.status !== "pending_review" && r.status !== "needs_review")
      throw new MemoryError("conflict", "Record is not pending review");
    if (approve) {
      this.requireEvidence(r);
      this.assertMemorySources(r, new Set([r.id]));
    }
    const next = {
      ...r,
      status: approve ? "active" : "rejected",
      reviewStatus: approve ? "approved" : "rejected",
      ...(approve ? { approvedContentHash: r.contentHash } : {}),
      revision: r.revision,
      updatedAt: Date.now(),
    } as MemoryRecord;
    this.save(next, false);
    this.audit(next, approve ? "approve" : "reject");
    return { record: next };
  }
  private requireEvidence(r: MemoryRecord) {
    if (scientific(r) && r.origin !== "science_review" && !hasResearchEvidence(r))
      throw new MemoryError(
        "invalid_input",
        "Scientific claims require traceable sources before approval",
      );
  }
  private archive(record: MemoryRecord): MemoryRecord {
    if (record.status === "archived") return record;
    const archived = {
      ...record,
      status: "archived" as const,
      revision: record.revision + 1,
      updatedAt: Date.now(),
    };
    this.audit(archived, "archive:" + record.status);
    this.run(
      "UPDATE memory_change_proposals SET status='stale_proposal',data=json_set(data,'$.status','stale_proposal') WHERE record_id=? AND status='pending'",
      record.id,
    );
    this.save(archived);
    return archived;
  }
  private appendConflict(
    content: MemoryContent,
    subjectRecords: MemoryRecord[],
    acknowledged: MemoryCandidateVersion[],
  ): MemoryAppendConflict | undefined {
    const eligible = subjectRecords.filter(
      (record) => this.recallable(record) && guardedKinds.has(record.kind) && !scientific(record),
    );
    const title = equivalentText(content.title);
    const titleMatches = eligible
      .filter((record) => record.kind === content.kind && equivalentText(record.title) === title)
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, MEMORY_APPEND_CANDIDATE_LIMIT);
    const query = tokens(content.title + " " + content.body).slice(0, 64);
    const related =
      query.length >= 2 && titleMatches.length < MEMORY_APPEND_CANDIDATE_LIMIT
        ? this.rank(eligible, query, { minimumOverlap: 2, minimumSimilarity: 0.2 })
        : [];
    const matchedIds = new Set(titleMatches.map((record) => record.id));
    const candidates = [...titleMatches, ...related.filter((record) => !matchedIds.has(record.id))]
      .slice(0, MEMORY_APPEND_CANDIDATE_LIMIT)
      .map(({ id, title, body, revision, contentHash, kind }) => ({
        id,
        title,
        kind,
        preview: body.slice(0, 240),
        revision,
        contentHash,
      }));
    if (!candidates.length) return;
    const matches =
      candidates.length === acknowledged.length &&
      candidates.every((candidate) =>
        acknowledged.some(
          (entry) =>
            entry.id === candidate.id &&
            entry.revision === candidate.revision &&
            entry.contentHash === candidate.contentHash,
        ),
      );
    if (!matches) return { outcome: "possible_conflict", candidates };
  }
  private search(i: Record<string, unknown>, automatic = false, unbounded = false): MemoryRecord[] {
    const rows = this.rows().filter(
      (r) =>
        (!i.scope || r.scope === i.scope) &&
        (!i.kind || r.kind === i.kind) &&
        (!i.pending || ["pending_review", "needs_review"].includes(r.status)) &&
        (!i.status ||
          (i.status === "approved"
            ? r.status === "active" && r.reviewStatus === "approved"
            : i.status === "archived"
              ? ["archived", "rejected", "superseded"].includes(r.status)
              : r.status === i.status)) &&
        (!automatic || (!r.pinned && this.recallable(r))),
    );
    const rawQuery = String(i.q ?? "")
      .trim()
      .toLowerCase();
    const query = tokens(rawQuery).slice(0, 64);
    if (!query.length) {
      if (automatic) return [];
      return rows
        .filter((r) => !rawQuery || (r.title + " " + r.body).toLowerCase().includes(rawQuery))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, unbounded ? undefined : 200);
    }
    const minimumOverlap = automatic
      ? Math.max(query.length >= 3 ? 2 : 1, Math.ceil(query.length * 0.25))
      : 0;
    return this.rank(rows, query, { minimumOverlap }).slice(0, unbounded ? undefined : 100);
  }
  private rank(
    rows: MemoryRecord[],
    query: string[],
    {
      minimumOverlap,
      minimumSimilarity = 0,
    }: { minimumOverlap: number; minimumSimilarity?: number },
  ): MemoryRecord[] {
    if (!rows.length) return [];
    // Restrict BM25's candidate set by ACL BEFORE ranking. Hidden documents cannot consume top-k slots.
    const allowed = new Set(rows.map((r) => r.id));
    const fts = this.all<{ record_id: string; score: number }>(
      "SELECT record_id,bm25(memory_fts) score FROM memory_fts WHERE memory_fts MATCH ? ORDER BY score",
      query.map((t) => '"' + t.replaceAll('"', '""') + '"').join(" OR "),
    ).filter((r) => allowed.has(r.record_id));
    const jac = rows
      .map((r) => {
        const set = new Set(tokens(r.title + " " + r.body));
        const shared = query.filter((t) => set.has(t)).length;
        return { r, shared, score: shared / (set.size + query.length - shared) };
      })
      .filter((r) => r.shared >= Math.max(1, minimumOverlap) && r.score >= minimumSimilarity)
      .sort((a, b) => b.score - a.score);
    const relevant = new Set(jac.map(({ r }) => r.id));
    const score = new Map<string, number>();
    fts
      .filter((r) => !minimumOverlap || relevant.has(r.record_id))
      .forEach((r, n) => score.set(r.record_id, 1 / (60 + n + 1)));
    jac.forEach((r, n) => score.set(r.r.id, (score.get(r.r.id) ?? 0) + 1 / (60 + n + 1)));
    return rows
      .filter((r) => score.has(r.id))
      .sort((a, b) => (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0) || a.id.localeCompare(b.id));
  }
  private recallable(record: MemoryRecord) {
    return (
      record.status === "active" &&
      (!record.reviewRequired ||
        (record.reviewStatus === "approved" && record.approvedContentHash === record.contentHash))
    );
  }
  execute(action: string, i: Record<string, unknown>): unknown {
    if (["run.reconcile", "run.claim", "run.pending", "runs", "run.get"].includes(action)) {
      const now = Date.now();
      this.run(
        "UPDATE memory_background_runs SET status='interrupted',data=json_set(data,'$.status','interrupted','$.endedAt',?) WHERE owner_id=? AND status IN ('queued','running') AND json_extract(data,'$.deadline')<=?",
        now,
        this.ctx.ownerId,
        now,
      );
      this.reconcileUsage();
    }
    if (
      this.ctx.actor === "agent" &&
      action !== "settings" &&
      action !== "recall" &&
      !this.settings().enabled
    )
      throw new MemoryError(
        "conflict",
        "Memory is disabled. Enable Settings → Memory before using memory tools.",
      );
    switch (action) {
      case "settings":
        return this.settings();
      case "settings.update": {
        this.user();
        const prev = this.settings();
        if (i.expectedRevision !== prev.revision)
          throw new MemoryError("conflict", "Settings revision changed");
        const parsed = settingsSchema.parse(i.settings);
        const data =
          !parsed.enabled && prev.reauthorizationRequired
            ? { ...parsed, reauthorizationRequired: true as const }
            : parsed;
        const next = { ...data, revision: prev.revision + 1 };
        this.run(
          "INSERT INTO memory_settings VALUES(?,?,?) ON CONFLICT(owner_id) DO UPDATE SET revision=excluded.revision,data=excluded.data",
          this.ctx.ownerId,
          next.revision,
          JSON.stringify(data),
        );
        return next;
      }
      case "agent.search": {
        const rows = this.search(i);
        const records = [];
        let remaining = 6000;
        for (const r of rows.slice(0, 20)) {
          const { body, sources, ...metadata } = r;
          const summary = {
            ...metadata,
            preview: body.slice(0, 240),
            sourceCount: sources.length,
          };
          const size = JSON.stringify(summary).length;
          if (size > remaining) continue;
          remaining -= size;
          records.push(summary);
        }
        return { records, truncated: records.length < rows.length };
      }
      case "browse": {
        this.user();
        const query = memoryBrowseQuerySchema.parse(i);
        const sort = query.sort ?? (query.q.trim() ? "relevance" : "updated_desc");
        const rows = this.search(query, false, true).filter(
          (record) =>
            query.status || !["archived", "rejected", "superseded"].includes(record.status),
        );
        {
          const field = sort === "created_desc" ? "createdAt" : "updatedAt";
          const priority = (record: MemoryRecord) =>
            ["pending_review", "needs_review"].includes(record.status) ? 2 : Number(record.pinned);
          rows.sort(
            (a, b) =>
              priority(b) - priority(a) ||
              (sort === "relevance" ? 0 : b[field] - a[field] || a.id.localeCompare(b.id)),
          );
        }
        const total = rows.length;
        const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
        const page = Math.min(query.page, totalPages);
        return {
          records: rows.slice((page - 1) * query.pageSize, page * query.pageSize),
          total,
          page,
          pageSize: query.pageSize,
          totalPages,
          sort,
        };
      }
      case "list":
        return { records: this.search(i) };
      case "mark.stale": {
        const r = this.read(i.id);
        this.cas(r, i);
        if (r.status === "active")
          this.save(
            {
              ...r,
              status: "needs_review",
              reviewRequired: true,
              reviewStatus: "stale",
              updatedAt: Date.now(),
            },
            false,
          );
        return { ok: true };
      }
      case "read": {
        const record = this.read(i.id);
        if (this.ctx.actor === "agent")
          return {
            record: {
              ...record,
              sources: record.sources.filter(
                (source) => !source.projectId || source.projectId === this.ctx.projectId,
              ),
            },
          };
        return { record };
      }
      case "write":
        return this.write(i);
      case "proposal.update": {
        this.user();
        const row = this.one<{ data: string }>(
          "SELECT data FROM memory_change_proposals WHERE id=? AND owner_id=? AND status='pending'",
          String(i.proposalId),
          this.ctx.ownerId,
        );
        if (!row) throw new MemoryError("not_found", "Proposal not found");
        const proposal = JSON.parse(row.data) as Proposal;
        if (
          proposal.candidate.scope === "project" &&
          proposal.candidate.projectId !== this.ctx.projectId
        )
          throw new MemoryError("not_found", "Proposal not found");
        const current = this.read(proposal.recordId);
        this.cas(current, {
          expectedRevision: proposal.expectedRevision,
          contentHash: proposal.expectedHash,
        });
        if (
          proposal.expectedRevision !== i.expectedRevision ||
          proposal.contentHash !== i.contentHash
        )
          throw new MemoryError("conflict", "Proposal changed");
        const content = contentSchema.parse(i.content);
        assertStorable(content);
        this.assertMemorySources(content, new Set([current.id]));
        const projectId = content.scope === "project" ? this.ctx.projectId : undefined;
        proposal.contentHash = contentHash(content);
        proposal.candidate = {
          ...proposal.candidate,
          ...content,
          pinned: current.pinned,
          projectId,
          contentHash: proposal.contentHash,
          updatedAt: Date.now(),
        };
        this.run(
          "UPDATE memory_change_proposals SET candidate_hash=?,data=? WHERE id=?",
          proposal.contentHash,
          JSON.stringify(proposal),
          proposal.id,
        );
        return { proposal };
      }
      case "approve":
        return this.review(i, true);
      case "reject":
        return this.review(i, false);
      case "reviews":
        return {
          records: this.rows().filter(
            (r) => r.status === "pending_review" || r.status === "needs_review",
          ),
          proposals: this.all<{ data: string }>(
            "SELECT data FROM memory_change_proposals WHERE owner_id=? AND status IN ('pending','stale_proposal')",
            this.ctx.ownerId,
          )
            .map((r) => JSON.parse(r.data) as Proposal)
            .flatMap((p) => {
              try {
                if (p.candidate.scope === "project" && p.candidate.projectId !== this.ctx.projectId)
                  return [];
                return [{ ...p, current: this.read(p.recordId) }];
              } catch {
                return [];
              }
            }),
        };
      case "history": {
        const r = this.read(i.id);
        return {
          revisions: this.all<{ data: string }>(
            "SELECT data FROM memory_revisions WHERE record_id=? ORDER BY revision DESC",
            r.id,
          ).map((r) => JSON.parse(r.data)),
          reviews: this.all("SELECT * FROM memory_review_events WHERE record_id=?", r.id),
        };
      }
      case "delete": {
        this.user();
        const r = this.read(i.id);
        this.cas(r, i);
        this.erase(r);
        return { ok: true };
      }
      case "restore": {
        this.user();
        const record = this.read(i.id);
        this.cas(record, i);
        if (record.status !== "archived")
          throw new MemoryError("conflict", "Memory is not archived");
        const last = this.one<{ action: string }>(
          "SELECT action FROM memory_review_events WHERE record_id=? AND action LIKE 'archive:%' ORDER BY rowid DESC LIMIT 1",
          record.id,
        );
        const previous = last
          ? undefined
          : this.one<{ status: MemoryRecord["status"] }>(
              "SELECT json_extract(data,'$.status') AS status FROM memory_revisions WHERE record_id=? AND revision<? ORDER BY revision DESC LIMIT 1",
              record.id,
              record.revision,
            );
        const prior =
          (last?.action.slice("archive:".length) as MemoryRecord["status"] | undefined) ??
          (previous?.status === "archived" ? undefined : previous?.status);
        const restored = {
          ...record,
          status: prior ?? "needs_review",
          revision: record.revision + 1,
          updatedAt: Date.now(),
        };
        this.save(restored);
        this.audit(restored, "restore");
        return { record: restored };
      }
      case "archive.batch": {
        this.user();
        const records = (i.records as Array<Record<string, unknown>>).map((entry) => {
          const record = this.read(entry.id);
          this.cas(record, entry);
          return this.archive(record);
        });
        return { records };
      }
      case "pin": {
        this.user();
        const record = this.read(i.id);
        this.cas(record, i);
        const pinned = { ...record, pinned: Boolean(i.pinned), updatedAt: Date.now() };
        this.run("UPDATE memory_records SET data=? WHERE id=?", JSON.stringify(pinned), record.id);
        return { record: pinned };
      }
      case "recall": {
        if (!this.settings().enabled) return { records: [] };
        const core = this.rows()
          .filter((r) => r.pinned && (!i.scope || r.scope === i.scope) && this.recallable(r))
          .sort(
            (a, b) =>
              Number(b.kind === "preference" || b.kind === "environment") -
                Number(a.kind === "preference" || a.kind === "environment") ||
              b.updatedAt - a.updatedAt,
          );
        return { records: [...core, ...this.search(i, true)] };
      }
      case "run.skip": {
        const now = Date.now();
        const id =
          "skip:" +
          hash({
            owner: this.ctx.ownerId,
            project: this.ctx.projectId,
            kind: i.kind,
            reason: i.reason,
            minute: Math.floor(now / 60000),
          });
        const result = {
          id,
          kind: i.kind,
          status: "skipped",
          reason: i.reason,
          createdAt: now,
        };
        this.run(
          "INSERT OR IGNORE INTO memory_background_events VALUES(?,?,?,?,?)",
          id,
          this.ctx.ownerId,
          this.ctx.projectId,
          now,
          JSON.stringify(result),
        );
        this.run(
          "DELETE FROM memory_background_events WHERE owner_id=? AND id NOT IN (SELECT id FROM memory_background_events WHERE owner_id=? ORDER BY created_at DESC LIMIT 100)",
          this.ctx.ownerId,
          this.ctx.ownerId,
        );
        return result;
      }
      case "run.pending":
        return {
          runs: this.all(
            "SELECT id,project_id AS projectId,json_extract(data,'$.cwd') AS cwd FROM memory_background_runs WHERE owner_id=? AND (status='queued' OR (status='running' AND lease_until<?)) ORDER BY rowid",
            this.ctx.ownerId,
            Date.now(),
          ),
        };
      case "runs":
        return {
          runs: [
            ...this.all<{ data: string }>(
              "SELECT data FROM memory_background_runs WHERE owner_id=? AND project_id=? ORDER BY rowid DESC LIMIT 100",
              this.ctx.ownerId,
              this.ctx.projectId,
            ),
            ...this.all<{ data: string }>(
              "SELECT data FROM memory_background_events WHERE owner_id=? AND project_id=? ORDER BY created_at DESC LIMIT 100",
              this.ctx.ownerId,
              this.ctx.projectId,
            ),
          ]
            .map((r) => this.withUsage(JSON.parse(r.data)))
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, 100),
        };
      case "run.reconcile":
        return { ok: true };
      case "run.dispatch": {
        const r = this.runRecord(i.id),
          now = Date.now();
        if (
          r.status !== "running" ||
          r.leaseToken !== i.leaseToken ||
          r.leaseUntil <= now ||
          r.deadline <= now
        )
          throw new MemoryError("conflict", "Run cannot dispatch");
        const result = this.run(
          "UPDATE memory_run_usage SET state='dispatched',dispatched_at=? WHERE run_id=? AND lease_token=? AND state='reserved'",
          now,
          r.id,
          r.leaseToken,
        );
        if (!result.changes)
          throw new MemoryError("conflict", "Lease was already dispatched or released");
        return { ok: true };
      }
      case "run.usage": {
        const r = this.runRecord(i.id);
        const usage = this.one<{
          state: string;
          tokens: number;
          cost_usd: number;
        }>(
          "SELECT state,tokens,cost_usd FROM memory_run_usage WHERE run_id=? AND lease_token=?",
          r.id,
          String(i.leaseToken),
        );
        if (
          !usage ||
          !["dispatched", "estimated", "settled"].includes(usage.state) ||
          !this.validUsage(i)
        )
          throw new MemoryError("conflict", "Invalid lease usage");
        if (
          usage.state === "settled" &&
          (usage.tokens !== i.tokens || usage.cost_usd !== i.costUsd)
        )
          throw new MemoryError("conflict", "Usage already settled");
        this.settleUsage({ ...i, id: r.id });
        if (r.leaseToken === i.leaseToken && !["queued", "running"].includes(r.status)) {
          r.tokens = i.tokens;
          r.costUsd = i.costUsd;
          r.actualModel = i.model;
          r.reservedTokens = 0;
          r.reservedCostUsd = 0;
          this.updateRun(r);
        }
        return { ok: true };
      }
      case "run.enqueue":
        return this.enqueue(i);
      case "run.claim":
        return this.claim(i);
      case "run.cancel": {
        this.user();
        const r = this.runRecord(i.id);
        if (r.status === "cancelled") return r;
        if (!["queued", "running"].includes(r.status))
          throw new MemoryError("conflict", "Only queued or running runs can be cancelled");
        r.status = "cancelled";
        r.endedAt = Date.now();
        this.updateRun(r);
        return this.runRecord(r.id);
      }
      case "run.scienceReview": {
        if (!this.ctx.sessionId) return null;
        const row = this.one<{ data: string }>(
          "SELECT data FROM memory_background_runs WHERE owner_id=? AND project_id=? AND kind='science_review' AND logical_key=?",
          this.ctx.ownerId,
          this.ctx.projectId,
          scienceReviewKey(this.ctx.projectId, this.ctx.sessionId, String(i.messageId)),
        );
        return row ? JSON.parse(row.data) : null;
      }
      case "run.get":
        return this.withUsage(this.runRecord(i.id));
      case "run.retry": {
        this.user();
        const r = this.runRecord(i.id);
        if (!this.canRetry(r)) throw new MemoryError("conflict", "Run cannot be retried");
        r.attempts = (r.attempts ?? 1) + 1;
        r.tokens = 0;
        r.costUsd = 0;
        r.reservedTokens = 0;
        r.reservedCostUsd = 0;
        r.status = "queued";
        r.deadline = Number(i.deadline);
        r.error = undefined;
        this.updateRun(r);
        return r;
      }

      case "run.heartbeat": {
        const r = this.runRecord(i.id),
          now = Date.now();
        if (r.status !== "running" || r.leaseToken !== i.leaseToken || r.deadline <= now)
          throw new MemoryError("conflict", "Run cancelled");
        r.leaseUntil = Math.min(r.deadline, Date.now() + 120000);
        this.updateRun(r);
        return { ok: true };
      }
      case "run.apply": {
        this.user();
        const run = this.runRecord(i.id);
        if (run.kind !== "dream" || run.status !== "completed")
          throw new MemoryError("conflict", "Only completed organization runs can be applied");
        const proposals = (run.results ?? []).flatMap((result: { proposal?: Proposal }) =>
          result.proposal ? [result.proposal] : [],
        ) as Proposal[];
        const verified = new Map(
          (i.verifiedProposals as MemoryInput<"run.apply">["verifiedProposals"]).map((version) => [
            version.id,
            version,
          ]),
        );
        let applied = 0;
        for (const proposal of proposals) {
          const version = verified.get(proposal.id);
          if (
            version?.contentHash !== proposal.contentHash ||
            version.expectedRevision !== proposal.expectedRevision
          )
            continue;
          const row = this.one<{ data: string }>(
            "SELECT data FROM memory_change_proposals WHERE id=? AND owner_id=? AND status='pending'",
            proposal.id,
            this.ctx.ownerId,
          );
          if (!row) continue;
          const latest = JSON.parse(row.data) as Proposal;
          if (
            latest.contentHash !== version.contentHash ||
            latest.expectedRevision !== version.expectedRevision ||
            latest.recordId !== proposal.recordId ||
            latest.expectedHash !== proposal.expectedHash
          )
            continue;
          const old = this.read(proposal.recordId);
          if (
            old.status !== "active" ||
            old.revision !== latest.expectedRevision ||
            old.contentHash !== latest.expectedHash
          )
            continue;
          if (
            scientific(old) ||
            old.reviewRequired ||
            scientific(proposal.candidate) ||
            proposal.candidate.scope !== old.scope
          )
            continue;
          if (
            proposal.candidate.status === "archived" &&
            (old.pinned ||
              !this.rows().some(
                (record) =>
                  record.id !== old.id &&
                  record.scope === old.scope &&
                  record.status === "active" &&
                  equivalentText(record.title) === equivalentText(old.title) &&
                  equivalentText(record.body) === equivalentText(old.body),
              ))
          )
            continue;
          if (
            proposal.candidate.status !== "archived" &&
            (equivalentText(proposal.candidate.title) !== equivalentText(old.title) ||
              equivalentText(proposal.candidate.body) !== equivalentText(old.body) ||
              proposal.candidate.kind !== old.kind ||
              proposal.candidate.pinned !== old.pinned ||
              proposal.candidate.evidenceLevel !== old.evidenceLevel ||
              hash(proposal.candidate.sources) !== hash(old.sources))
          )
            continue;
          this.review(
            {
              proposalId: proposal.id,
              expectedRevision: proposal.expectedRevision,
              contentHash: proposal.contentHash,
            },
            true,
          );
          applied++;
        }
        return { applied };
      }
      case "run.finish":
        return this.finish(i);
      case "run.fail": {
        const r = this.runRecord(i.id);
        if (r.leaseToken !== i.leaseToken || r.status !== "running")
          throw new MemoryError("conflict", "Run lease changed");
        r.status = "failed";
        r.error = String(i.error).slice(0, 2000);
        if (this.validUsage(i)) {
          r.tokens = i.tokens;
          r.costUsd = i.costUsd;
          r.actualModel = i.model;
          r.reservedTokens = 0;
          r.reservedCostUsd = 0;
          this.settleUsage(r);
        }
        r.endedAt = Date.now();
        this.updateRun(r);
        return r;
      }
      case "export":
        this.user();
        return {
          version: 1,
          records: this.rows(),
          history: this.rows().map((r) => this.execute("history", { id: r.id })),
        };
      default:
        throw new MemoryError("invalid_input", "Unknown memory command");
    }
  }
  private erase(r: MemoryRecord) {
    this.invalidateDependents(r.id);
    this.run("DELETE FROM memory_fts WHERE record_id=?", r.id);
    this.run("DELETE FROM memory_records WHERE id=?", r.id);
    this.run(
      `UPDATE memory_operations SET result='{"deleted":true}' WHERE owner_id=? AND (json_extract(result,'$.record.id')=? OR json_extract(result,'$.proposal.recordId')=?)`,
      this.ctx.ownerId,
      r.id,
      r.id,
    );
    for (const row of this.all<{ data: string }>(
      "SELECT data FROM memory_background_runs WHERE owner_id=?",
      this.ctx.ownerId,
    )) {
      const run = JSON.parse(row.data);
      if (JSON.stringify(run).includes(r.id)) {
        run.records = (run.records ?? []).filter((item: MemoryRecord) => item.id !== r.id);
        run.recordIds = (run.recordIds ?? []).filter((id: string) => id !== r.id);
        run.results = (run.results ?? []).filter(
          (item: { record?: MemoryRecord; proposal?: Proposal }) =>
            item.record?.id !== r.id && item.proposal?.recordId !== r.id,
        );
        if (["queued", "running"].includes(run.status)) run.status = "cancelled";
        this.updateRun(run);
      }
    }
  }
  private runRecord(id: unknown): Record<string, any> {
    const row = this.one<{ data: string }>(
      "SELECT data FROM memory_background_runs WHERE id=? AND owner_id=? AND project_id=?",
      String(id),
      this.ctx.ownerId,
      this.ctx.projectId,
    );
    if (!row) throw new MemoryError("not_found", "Run not found");
    return JSON.parse(row.data);
  }
  private updateRun(r: Record<string, any>) {
    this.run(
      "UPDATE memory_background_runs SET status=?,lease_until=?,data=? WHERE id=?",
      r.status,
      r.leaseUntil ?? 0,
      JSON.stringify(r),
      r.id,
    );
    if (!["queued", "running"].includes(r.status)) this.reconcileUsage();
  }
  private enqueue(i: Record<string, unknown>): unknown {
    const kind = String(i.kind);
    const key = String(i.logicalKey);
    const prior = this.one<{ data: string }>(
      "SELECT data FROM memory_background_runs WHERE owner_id=? AND logical_key=?",
      this.ctx.ownerId,
      key,
    );
    if (prior) return JSON.parse(prior.data);
    const r = {
      ...i,
      id: randomUUID(),
      kind,
      ownerId: this.ctx.ownerId,
      projectId: this.ctx.projectId,
      logicalKey: key,
      status: "queued",
      createdAt: Date.now(),
    };
    this.run(
      "INSERT INTO memory_background_runs VALUES(?,?,?,?,?,?,?,?)",
      r.id,
      r.ownerId,
      r.projectId,
      kind,
      key,
      "queued",
      0,
      JSON.stringify(r),
    );
    return r;
  }
  private claim(i: Record<string, unknown>): unknown {
    const r = this.runRecord(i.id),
      now = Date.now();
    if (r.deadline <= now) {
      if (r.status === "queued" || r.status === "running") {
        r.status = "interrupted";
        r.endedAt = now;
        this.updateRun(r);
      }
      return null;
    }
    if (r.status === "running" && r.leaseUntil > now) return null;
    if (!["queued", "running"].includes(r.status)) return null;
    if (
      this.one(
        "SELECT id FROM memory_background_runs WHERE owner_id=? AND id!=? AND status='running' AND lease_until>?",
        this.ctx.ownerId,
        r.id,
        now,
      )
    )
      return null;
    const today = now - (now % 86400000);
    r.status = "running";
    r.startedAt ??= now;
    r.lastStartedAt = now;
    r.leaseUntil = Math.min(r.deadline, now + 120000);
    r.leaseToken = randomUUID();
    r.reservedTokens = BACKGROUND_MAX_TOKENS;
    r.reservedCostUsd = r.maxCostUsd ?? 0;
    this.run(
      "INSERT INTO memory_run_usage(lease_token,owner_id,run_id,day,reserved_tokens,reserved_cost_usd) VALUES(?,?,?,?,?,?)",
      r.leaseToken,
      this.ctx.ownerId,
      r.id,
      today,
      r.reservedTokens,
      r.reservedCostUsd,
    );
    this.updateRun(r);
    return r;
  }
  private validUsage(i: Record<string, any>) {
    return (
      typeof i.tokens === "number" &&
      Number.isFinite(i.tokens) &&
      i.tokens >= 0 &&
      typeof i.costUsd === "number" &&
      Number.isFinite(i.costUsd) &&
      i.costUsd >= 0
    );
  }
  private canRetry(run: Record<string, any>) {
    if (run.status !== "failed" || (run.attempts ?? 1) >= 3) return false;
    return run.kind === "dream"
      ? Array.isArray(run.records) && run.records.length > 0
      : Array.isArray(run.messages) && run.messages.length > 0 && typeof run.evidence === "string";
  }

  private withUsage(r: Record<string, any>) {
    if (r.status === "skipped") return r;
    const usage = this.one(
      "SELECT COALESCE(SUM(CASE WHEN state='settled' THEN tokens ELSE 0 END),0) measuredTokens,COALESCE(SUM(CASE WHEN state='estimated' THEN tokens ELSE 0 END),0) estimatedTokens,COALESCE(SUM(reserved_tokens),0) reservedTokens,COALESCE(SUM(CASE WHEN state='settled' THEN cost_usd ELSE 0 END),0) measuredCostUsd,COALESCE(SUM(CASE WHEN state='estimated' THEN cost_usd ELSE 0 END),0) estimatedCostUsd,COALESCE(SUM(reserved_cost_usd),0) reservedCostUsd FROM memory_run_usage WHERE run_id=?",
      r.id,
    );
    return { ...r, retryable: this.canRetry(r), usage };
  }
  private reconcileUsage() {
    const now = Date.now();
    const stale = this.all<{
      lease_token: string;
      run_id: string;
      state: string;
      run_status: string;
      lease_until: number;
    }>(
      "SELECT u.lease_token,u.run_id,u.state,r.status run_status,r.lease_until FROM memory_run_usage u JOIN memory_background_runs r ON r.id=u.run_id WHERE u.owner_id=? AND u.state IN ('reserved','dispatched') AND (r.status!='running' OR r.lease_until<=? OR json_extract(r.data,'$.deadline')<=? OR json_extract(r.data,'$.leaseToken') IS NOT u.lease_token)",
      this.ctx.ownerId,
      now,
      now,
    );
    for (const u of stale) {
      const estimated = u.state === "dispatched";
      this.run(
        "UPDATE memory_run_usage SET tokens=CASE WHEN ? THEN MAX(tokens,reserved_tokens) ELSE tokens END,cost_usd=CASE WHEN ? THEN MAX(cost_usd,reserved_cost_usd) ELSE cost_usd END,reserved_tokens=0,reserved_cost_usd=0,state=?,finalized_at=?,reason=? WHERE lease_token=?",
        Number(estimated),
        Number(estimated),
        estimated ? "estimated" : "released",
        now,
        u.run_status === "running" ? "lease_expired_or_superseded" : u.run_status,
        u.lease_token,
      );
      this.run(
        "UPDATE memory_background_runs SET data=json_set(data,'$.reservedTokens',0,'$.reservedCostUsd',0) WHERE id=? AND json_extract(data,'$.leaseToken')=?",
        u.run_id,
        u.lease_token,
      );
    }
  }
  private settleUsage(r: Record<string, any>) {
    const prior = this.one<{ state: string; tokens: number; cost_usd: number }>(
      "SELECT state,tokens,cost_usd FROM memory_run_usage WHERE run_id=? AND lease_token=?",
      r.id,
      r.leaseToken,
    );
    if (prior?.state === "settled") {
      if (prior.tokens !== r.tokens || prior.cost_usd !== r.costUsd)
        throw new MemoryError("conflict", "Usage already settled");
      return;
    }
    this.run(
      "UPDATE memory_run_usage SET tokens=?,cost_usd=?,reserved_tokens=0,reserved_cost_usd=0,state='settled',finalized_at=?,reason='measured_usage' WHERE run_id=? AND lease_token=?",
      r.tokens ?? 0,
      r.costUsd ?? 0,
      Date.now(),
      r.id,
      r.leaseToken,
    );
  }
  private finish(i: Record<string, unknown>): unknown {
    const r = this.runRecord(i.id),
      now = Date.now();
    if (
      r.status !== "running" ||
      r.leaseToken !== i.leaseToken ||
      r.leaseUntil < now ||
      r.deadline <= now
    )
      throw new MemoryError("conflict", "Cancelled, expired or disabled background run");
    if (!this.validUsage(i))
      throw new MemoryError("conflict", "Invalid usage or token budget exceeded");
    const outputs = Array.isArray(i.outputs) ? i.outputs.slice(0, 5) : [];
    const results: unknown[] = [];
    const ctx = this.ctx;
    this.ctx = {
      ...ctx,
      actor: r.kind === "dream" ? "dream" : "science_review",
      sessionId: r.sessionId,
    };
    try {
      for (const raw of outputs) {
        const output = raw as Record<string, unknown>;
        const c = contentSchema.parse(output.content);
        if (
          r.kind === "science_review" &&
          (c.scope !== "project" ||
            c.kind !== "finding" ||
            c.evidenceLevel !== "inferred" ||
            c.sources.length === 0 ||
            (output.operation && output.operation !== "append") ||
            output.id)
        )
          throw new MemoryError(
            "invalid_input",
            "Science review must create sourced findings for human review",
          );
        if (
          r.kind === "science_review" &&
          c.sources.some(
            (source) =>
              source.kind !== "message" ||
              !(r.messageIds as string[]).includes(
                source.locator.startsWith(r.sessionId + "@")
                  ? source.locator.slice(r.sessionId.length + 1)
                  : source.locator,
              ),
          )
        )
          throw new MemoryError("invalid_input", "Science reviewer fabricated a source");
        if (r.kind === "dream") {
          if (!output.id || !["replace", "archive"].includes(String(output.operation))) continue;
          const old = this.read(output.id);
          if (old.status !== "active") continue;
          const collectedSources = ((r.records ?? []) as MemoryRecord[]).flatMap(
            (record) => record.sources,
          );
          if (
            c.sources.some((source) =>
              source.kind === "memory"
                ? !(r.recordIds as string[]).includes(source.locator)
                : !collectedSources.some(
                    (existing) =>
                      existing.kind === source.kind &&
                      existing.locator === source.locator &&
                      existing.projectId === source.projectId &&
                      existing.version === source.version &&
                      existing.digest === source.digest,
                  ),
            )
          )
            throw new MemoryError("forbidden", "Dream evidence outside collected range");
          if (!Array.isArray(r.recordIds) || !r.recordIds.includes(old.id))
            throw new MemoryError("forbidden", "Dream source outside collected range");
          if (old.revision !== output.expectedRevision || old.contentHash !== output.contentHash)
            throw new MemoryError("conflict", "stale_proposal");
          const result = this.write({
            ...output,
            content: c,
            operation: output.operation === "archive" ? "archive" : "replace",
          }) as { proposal?: Proposal };
          if (result.proposal) {
            result.proposal.runId = r.id;
            this.run(
              "UPDATE memory_change_proposals SET data=? WHERE id=?",
              JSON.stringify(result.proposal),
              result.proposal.id,
            );
          }
          results.push(result);
        } else
          results.push(
            this.write({
              ...output,
              content: c,
              operation: output.operation ?? "append",
            }),
          );
      }
    } finally {
      this.ctx = ctx;
    }
    r.actualModel = i.model;
    r.status = "completed";
    r.endedAt = now;
    r.tokens = i.tokens;
    r.costUsd = i.costUsd;
    r.reservedTokens = 0;
    r.reservedCostUsd = 0;
    r.results = results;
    this.settleUsage(r);
    this.updateRun(r);
    return r;
  }
}
// Pinning is metadata. It leaves accepted evidence and version hashes intact.
function contentHash(content: MemoryContent) {
  const { pinned: _pinned, ...versioned } = content;
  return hash(versioned);
}

function assertStorable(content: MemoryContent) {
  if (
    /(?:sk-[A-Za-z0-9_-]{16,}|-----BEGIN .*PRIVATE KEY|(?:api[_ -]?key|password|密码|密钥)\s*[:=]\s*\S+)/i.test(
      content.title + "\n" + content.body,
    )
  )
    throw new MemoryError("invalid_input", "Sensitive credentials cannot be stored in memory");
}

function hasResearchEvidence(content: MemoryContent) {
  return content.sources.some((source) => ["run", "file", "artifact"].includes(source.kind));
}

function equivalentText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

export function pickContent(r: MemoryRecord): MemoryContent {
  return {
    scope: r.scope,
    kind: r.kind,
    title: r.title,
    body: r.body,
    pinned: r.pinned,
    evidenceLevel: r.evidenceLevel,
    sources: r.sources,
  };
}
