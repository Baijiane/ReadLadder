/** Shared, minimal types for the v0.6 UI (four views: library / reader / learn / settings). */
import type { AnchorV1 } from "../anchor";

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
  folderId?: string | null;
  titleSource?: string | null;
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

export type ViewName = "library" | "reader" | "learn" | "settings";
export type SettingsTab = "ai" | "reading" | "data" | "about";

export type FlashNotice = {
  kind: "success" | "error" | "info";
  text: string;
};

export type FolderRecord = {
  id: string;
  name: string;
  createdAt?: string;
  documentCount?: number;
};

/** Filter used by the shared sidebar folder list: all / unfiled / a folder id. */
export type FolderFilter = "all" | "unfiled" | string;

/** v0.6 annotation record (extends the v0.5 anchor record). */
export type AnchorRecord = {
  id: string;
  documentId: string;
  quote: string;
  quoteHash?: string;
  anchorJson: AnchorV1;
  kind: string;
  annotationStyle?: string | null;
  note?: string | null;
  guessText?: string | null;
  isFavorite?: boolean;
  isIntensive?: boolean;
  createdAt?: string;
};

export type AnnotationStyle = "highlight" | "underline" | "note";

export type WordBookEntry = {
  id: string;
  term: string;
  meaning: string;
  exampleText?: string | null;
  documentId?: string | null;
  sourceTitle?: string | null;
  pageIndex?: number | null;
  createdAt?: string;
  updatedAt?: string | null;
};

export type SentenceBookEntry = {
  id: string;
  entryType?: string | null;
  originalText?: string | null;
  partLabel?: string | null;
  note?: string | null;
  meaning?: string | null;
  sentenceText?: string | null;
  writingLabel?: string | null;
  tags?: string[] | null;
  documentId?: string | null;
  sourceTitle?: string | null;
  pageIndex?: number | null;
  createdAt?: string;
};

export type TranslationMark = {
  id: string;
  documentId: string;
  blockId: string;
  pageIndex: number;
  quote?: string | null;
  startOffset?: number | null;
  endOffset?: number | null;
  kind: string;
  note?: string | null;
  createdAt?: string;
};

/* v0.8 (task-20): in-app update check + one-click upgrade ------------------ */

export const UPDATE_FEED_STORAGE_KEY = "rl.update.feedUrl";
export const DEFAULT_UPDATE_FEED_URL = "https://api.github.com/repos/Baijiane/ReadLadder/releases/latest";

export type UpdateAsset = {
  name: string;
  url: string;
  size?: number | null;
  sha256?: string | null;
};

export type UpdateCheckResult = {
  status: "update_available" | "up_to_date" | "error";
  currentVersion?: string;
  latestVersion?: string;
  releaseUrl?: string;
  notes?: string;
  asset?: UpdateAsset | null;
  message?: string | null;
};

export type UpdateInstallResult = {
  status: "downloaded" | "launched" | "error";
  path?: string | null;
  message?: string | null;
  launched?: boolean;
};

export type UpdatePhase = "available" | "downloading" | "launching" | "error";

export type UpdateInfo = {
  phase: UpdatePhase;
  version: string;
  title: string;
  asset: UpdateAsset;
};

export function isValidUpdateFeedUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** The update feed saved in the previous session; empty/invalid values fall back to the default. */
export function readUpdateFeedUrl(): string {
  try {
    const saved = localStorage.getItem(UPDATE_FEED_STORAGE_KEY)?.trim();
    return saved && isValidUpdateFeedUrl(saved) ? saved : DEFAULT_UPDATE_FEED_URL;
  } catch {
    return DEFAULT_UPDATE_FEED_URL;
  }
}
