import { z } from "zod";

/** Shared bounds for scientific-data search text fields. */
export const searchText = z.string().trim().min(1).max(1_000);

/** Shared page size for paginated tools whose provider caps a page at 100 records. */
export const pageSize = z.number().int().min(1).max(100).default(20);

/** Zero-based page/offset used by several provider APIs. */
export const zeroBasedPage = z.number().int().min(0).max(10_000).default(0);

/** One-based page used by several provider APIs. */
export const oneBasedPage = z.number().int().min(1).max(10_000).default(1);
