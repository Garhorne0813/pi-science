import { z } from "zod";

export const sourceSchema = z
  .object({
    kind: z.enum(["message", "session", "run", "artifact", "file", "citation", "memory"]),
    locator: z.string().min(1).max(500),
    projectId: z.string().max(200).optional(),
    digest: z.string().max(128).optional(),
    version: z.string().max(100).optional(),
  })
  .strict();
export type SourceReference = z.infer<typeof sourceSchema>;
