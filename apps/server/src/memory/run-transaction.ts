import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { scienceReviewKey } from "../modules/memory/commands.js";
import {
  MemoryError,
  memoryHash as hash,
  type MemoryContext,
  type MemoryRecord,
} from "./schema.js";

// Legacy installations store run details in JSON alongside indexed columns.
export type RunRow = Record<string, any>;

export const BACKGROUND_MAX_TOKENS = 6000;

/** Runs, leases and metering share the caller's SQLite transaction. */
export class MemoryRunTransaction {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ctx: MemoryContext,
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
    switch (action) {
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
        const r = this.get(i.id),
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
        const r = this.get(i.id);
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
        const r = this.get(i.id);
        if (r.status === "cancelled") return r;
        if (!["queued", "running"].includes(r.status))
          throw new MemoryError("conflict", "Only queued or running runs can be cancelled");
        r.status = "cancelled";
        r.endedAt = Date.now();
        this.updateRun(r);
        return this.get(r.id);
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
        return this.withUsage(this.get(i.id));
      case "run.retry": {
        this.user();
        const r = this.get(i.id);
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
        const r = this.get(i.id),
          now = Date.now();
        if (r.status !== "running" || r.leaseToken !== i.leaseToken || r.deadline <= now)
          throw new MemoryError("conflict", "Run cancelled");
        r.leaseUntil = Math.min(r.deadline, Date.now() + 120000);
        this.updateRun(r);
        return { ok: true };
      }
      case "run.fail": {
        const r = this.get(i.id);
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
      default:
        throw new MemoryError("invalid_input", "Unknown memory command");
    }
  }

  eraseRecord(recordId: string) {
    for (const row of this.all<{ data: string }>(
      "SELECT data FROM memory_background_runs WHERE owner_id=?",
      this.ctx.ownerId,
    )) {
      const run = JSON.parse(row.data);
      if (JSON.stringify(run).includes(recordId)) {
        run.records = (run.records ?? []).filter((item: MemoryRecord) => item.id !== recordId);
        run.recordIds = (run.recordIds ?? []).filter((id: string) => id !== recordId);
        run.results = (run.results ?? []).filter(
          (item: { record?: MemoryRecord; proposal?: { recordId: string } }) =>
            item.record?.id !== recordId && item.proposal?.recordId !== recordId,
        );
        if (["queued", "running"].includes(run.status)) run.status = "cancelled";
        this.updateRun(run);
      }
    }
  }

  get(id: unknown): RunRow {
    const row = this.one<{ data: string }>(
      "SELECT data FROM memory_background_runs WHERE id=? AND owner_id=? AND project_id=?",
      String(id),
      this.ctx.ownerId,
      this.ctx.projectId,
    );
    if (!row) throw new MemoryError("not_found", "Run not found");
    return JSON.parse(row.data);
  }
  private updateRun(r: RunRow) {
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
    const r = this.get(i.id),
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
  private canRetry(run: RunRow) {
    if (run.status !== "failed" || (run.attempts ?? 1) >= 3) return false;
    return run.kind === "dream"
      ? Array.isArray(run.records) && run.records.length > 0
      : Array.isArray(run.messages) && run.messages.length > 0 && typeof run.evidence === "string";
  }

  private withUsage(r: RunRow) {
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
  private settleUsage(r: RunRow) {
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
  finish(
    i: Record<string, unknown>,
    persistOutputs: (row: RunRow, outputs: unknown[]) => unknown[],
  ) {
    const r = this.get(i.id),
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
    const results = persistOutputs(r, outputs);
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
