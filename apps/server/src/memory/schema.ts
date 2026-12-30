import { createHash } from "node:crypto";
import { ApplicationError, type ApplicationErrorKind } from "../modules/application-error.js";
import type { MemoryContent } from "@pi-science/contracts";
export {
  sourceSchema,
  contentSchema,
  settingsSchema,
  memoryBrowseQuerySchema,
  memoryReference,
} from "@pi-science/contracts";
export type {
  MemoryContent,
  MemoryContext,
  MemoryRecord,
  MemorySettings,
} from "@pi-science/contracts";
export class MemoryError extends ApplicationError {
  constructor(kind: ApplicationErrorKind, message: string, options?: ErrorOptions) {
    super(kind, `memory_${kind}`, message, undefined, options);
  }
}
export const memoryHash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const stopWords = new Set(
  "a an and are as at be by can do for from had has have how i in is it me of on or please so that the their them then there these this to up use was we were what when where which who will with work would you your continue previous same next task thanks hello okay ok".split(
    " ",
  ),
);
const hanStop =
  /(?:请问|帮我|请你|我们|你们|他们|继续|之前|工作|这个|那个|这些|那些|一下|可以|怎么|如何|什么|一个|以及|已经|然后|谢谢|你好|好的|任务|是否|的|了|呢|吗)/gu;

export function tokens(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const terms: string[] = words.filter((word) => !stopWords.has(word) && word.length > 1);
  for (const [han] of text.replace(hanStop, " ").matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...han];
    for (let i = 0; i + 1 < chars.length; i++) terms.push(chars[i]! + chars[i + 1]!);
  }
  return [...new Set(terms)];
}

// Wording and provenance matter in addition to the label. Decisions about what
// to do are distinct from claims about what was found or what the data prove.
export function scientific(c: MemoryContent): boolean {
  if (c.kind === "finding" || c.kind === "observation" || c.evidenceLevel === "inferred")
    return true;
  const text = c.title + "\n" + c.body;
  const findings =
    /\b(?:hypothes\w*|statistically|significantly|correlat\w*|outperform\w*|proves?|demonstrates?|findings?|results? (?:show|suggest|confirm)|evidence (?:shows?|suggests?))\b|假设|推断|显著|相关性|因果|(?:实验|结果)(?:表明|显示|发现|证实)|证明|证实|优于/iu;
  const measurements =
    /\d\s*°\s*[CF]\b|\b(?:p[ -]?value|binds? (?:to )?(?:(?:the )?(?:receptor|protein|ligand)|DNA|RNA)|inhibit\w*|cures?|gene expression|expression levels|efficac\w*|(?:increas|reduc|decreas)\w* (?:by|the risk|expression))\b|细胞培养|抑制|结合受体|疗效|(?:提高|降低|增加|减少)[^。\n]{0,20}[%％]/iu;
  return findings.test(text) || measurements.test(text);
}
