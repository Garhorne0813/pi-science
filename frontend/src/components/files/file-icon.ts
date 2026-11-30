import { Atom, BookOpen, File, FileArchive, FileCode2, FileJson, FileSpreadsheet, FileText, Image, type LucideIcon } from "lucide-react";

/** Semantic icon + subtle tone vocabulary tailored to scientific research files. */
export function iconForFile(name: string): { icon: LucideIcon; tone: string } {
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  if (ext === ".ipynb") return { icon: BookOpen, tone: "text-accent" };
  if ([".pdb", ".cif", ".mmcif", ".sdf", ".mol", ".mol2", ".xyz", ".gro"].includes(ext)) return { icon: Atom, tone: "text-accent" };
  if ([".py", ".r", ".jl", ".sh", ".bash", ".zsh", ".ts", ".tsx", ".js", ".jsx", ".sql", ".c", ".cpp", ".h", ".rs", ".go"].includes(ext)) {
    return { icon: FileCode2, tone: "text-accent/85" };
  }
  if ([".csv", ".tsv", ".xlsx", ".xls", ".parquet", ".h5", ".hdf5", ".feather"].includes(ext)) {
    return { icon: FileSpreadsheet, tone: "text-ok-text" };
  }
  if ([".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml"].includes(ext)) {
    return { icon: FileJson, tone: "text-warn-text" };
  }
  if ([".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".tif", ".tiff"].includes(ext)) {
    return { icon: Image, tone: "text-warn-text" };
  }
  if (ext === ".pdf") return { icon: FileText, tone: "text-error-text/80" };
  if ([".md", ".txt", ".tex", ".bib", ".rst", ".log"].includes(ext)) return { icon: FileText, tone: "text-muted" };
  if ([".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z"].includes(ext)) return { icon: FileArchive, tone: "text-muted" };
  return { icon: File, tone: "text-muted" };
}
