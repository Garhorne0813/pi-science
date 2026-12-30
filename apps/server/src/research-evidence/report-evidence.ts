import {
  citationVerifyService,
  extractCitations,
} from "../runtime/citations/citation-verify-service.js";
import type { ExecutionRepository } from "../runtime/executions/execution-repository.js";

/** Review consumes cached verification facts and execution records as distinct evidence. */
export async function readReportEvidence(
  cwd: string,
  {
    sessionId,
    text,
    operationId,
    reportTimestamp,
  }: { sessionId: string; text: string; operationId?: string; reportTimestamp?: string | null },
  executions: Pick<ExecutionRepository, "list">,
) {
  const citations = extractCitations(text).length
    ? await citationVerifyService.lookupText(cwd, { text })
    : undefined;
  return {
    citations,
    executions:
      reportTimestamp === null ||
      (reportTimestamp !== undefined && !Number.isFinite(Date.parse(reportTimestamp)))
        ? []
        : await executions.list(cwd, {
            session_id: sessionId,
            ...(operationId ? { operation_id: operationId } : {}),
            ...(reportTimestamp ? { ended_before: new Date(reportTimestamp).toISOString() } : {}),
            limit: 20,
          }),
  };
}
