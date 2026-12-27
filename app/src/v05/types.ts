/** Shared, minimal types for the v0.5 UI (three views only). */

export type DocumentSummary = {
  id: string;
  title: string;
  authorsJson?: string | null;
  year?: number | null;
  venue?: string | null;
  doi?: string | null;
  sourceFilename: string;
  storedPath?: string;
  sha256: string;
  pageCount: number;
  textLayerStatus?: "ok" | "partial" | "none";
  metadataOrigin?: string;
  createdAt?: string;
  lastOpenedAt?: string | null;
};

export type ImportOutcome = {
  status: "imported" | "duplicate";
  document: DocumentSummary;
  pages?: unknown[];
};

export type BlockWriteOutcome = {
  documentId: string;
  extractorVersion?: string;
  inputBlockCount?: number;
  storedBlockCount?: number;
  splitBlockCount?: number;
  pages?: unknown[];
};

export type AppStatus = {
  app_version?: string;
  schema_version?: number;
  data_dir?: string;
  db_file?: string;
  applied_migrations?: string[];
};

export type ViewName = "library" | "reader" | "settings";
export type SettingsTab = "ai" | "data" | "about";

export type FlashNotice = {
  kind: "success" | "error" | "info";
  text: string;
};
