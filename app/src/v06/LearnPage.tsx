import { useCallback, useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import Icon from "../ui/Icon";
import type { FlashNotice, SentenceBookEntry, WordBookEntry } from "./types";

type LearnTab = "words" | "sentences";

function errText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function entryTypeLabel(value: string | null | undefined): string {
  return value === "expression" ? "写作表达" : "句式结构";
}

function pageText(value: number | null | undefined): string {
  return typeof value === "number" && value > 0 ? `第 ${value} 页` : "";
}

async function copyPlain(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function wordCopyText(entry: WordBookEntry): string {
  const lines = [`${entry.term}：${entry.meaning}`];
  if (entry.exampleText) lines.push(`例句：${entry.exampleText}`);
  return lines.join("\n");
}

function sentenceCopyText(entry: SentenceBookEntry): string {
  const lines: string[] = [];
  if (entry.entryType === "expression") {
    if (entry.writingLabel) lines.push(entry.writingLabel);
    if (entry.originalText || entry.sentenceText) lines.push(entry.originalText || entry.sentenceText || "");
    if (entry.meaning) lines.push(entry.meaning);
  } else {
    if (entry.partLabel || entry.originalText) lines.push(`${entry.partLabel ?? "句式"}：${entry.originalText ?? ""}`);
    if (entry.note || entry.meaning) lines.push(entry.note || entry.meaning || "");
  }
  if (entry.tags && entry.tags.length > 0) lines.push(`标签：${entry.tags.join("、")}`);
  return lines.filter(Boolean).join("\n");
}

export default function LearnPage() {
  const [tab, setTab] = useState<LearnTab>("words");
  const [words, setWords] = useState<WordBookEntry[]>([]);
  const [sentences, setSentences] = useState<SentenceBookEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wordQuery, setWordQuery] = useState("");
  const [sentenceQuery, setSentenceQuery] = useState("");
  const [tagFilter, setTagFilter] = useState("all");
  const [notice, setNotice] = useState<FlashNotice | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ kind: "word" | "sentence"; id: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wordList, sentenceList] = await Promise.all([
        invoke<WordBookEntry[]>("list_word_book_cmd"),
        invoke<SentenceBookEntry[]>("list_sentence_book_cmd"),
      ]);
      setWords(Array.isArray(wordList) ? wordList : []);
      setSentences(Array.isArray(sentenceList) ? sentenceList : []);
    } catch (reason) {
      setError(errText(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const tags = useMemo(() => {
    const seen = new Set<string>();
    for (const entry of sentences) {
      for (const tag of entry.tags ?? []) {
        const value = String(tag ?? "").trim();
        if (value) seen.add(value);
      }
    }
    return Array.from(seen);
  }, [sentences]);

  useEffect(() => {
    if (tagFilter !== "all" && !tags.includes(tagFilter)) setTagFilter("all");
  }, [tagFilter, tags]);

  const filteredWords = useMemo(() => {
    const needle = wordQuery.trim().toLowerCase();
    if (!needle) return words;
    return words.filter((entry) =>
      `${entry.term ?? ""} ${entry.meaning ?? ""} ${entry.exampleText ?? ""}`.toLowerCase().includes(needle),
    );
  }, [words, wordQuery]);

  const filteredSentences = useMemo(() => {
    const needle = sentenceQuery.trim().toLowerCase();
    return sentences.filter((entry) => {
      if (tagFilter !== "all" && !(entry.tags ?? []).includes(tagFilter)) return false;
      if (!needle) return true;
      return `${entry.originalText ?? ""} ${entry.sentenceText ?? ""} ${entry.meaning ?? ""} ${entry.note ?? ""} ${entry.writingLabel ?? ""} ${(entry.tags ?? []).join(" ")}`
        .toLowerCase()
        .includes(needle);
    });
  }, [sentences, sentenceQuery, tagFilter]);

  const groupedSentences = useMemo(() => {
    const structure = filteredSentences.filter((entry) => entry.entryType !== "expression");
    const expression = filteredSentences.filter((entry) => entry.entryType === "expression");
    return { structure, expression };
  }, [filteredSentences]);

  async function handleCopy(text: string, message: string) {
    const ok = await copyPlain(text);
    setNotice(ok ? { kind: "success", text: message } : { kind: "error", text: "复制失败，请手动选择文字复制。" });
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setBusyId(target.id);
    try {
      if (target.kind === "word") {
        const entry = words.find((item) => item.id === target.id);
        await invoke("delete_word_cmd", { id: target.id });
        setWords((prev) => prev.filter((item) => item.id !== target.id));
        setNotice({ kind: "success", text: `已删除词汇「${entry?.term ?? ""}」。` });
      } else {
        const entry = sentences.find((item) => item.id === target.id);
        await invoke("delete_sentence_cmd", { id: target.id });
        setSentences((prev) => prev.filter((item) => item.id !== target.id));
        setNotice({ kind: "success", text: `已删除句式「${entry?.partLabel || entry?.writingLabel || "收藏"}」。` });
      }
      setPendingDelete(null);
    } catch (reason) {
      setNotice({ kind: "error", text: `删除失败：${errText(reason)}` });
    } finally {
      setBusyId(null);
    }
  }

  function switchTab(next: LearnTab) {
    setTab(next);
    setPendingDelete(null);
  }

  function handleTabKey(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const next: LearnTab = tab === "words" ? "sentences" : "words";
      switchTab(next);
      const id = next === "words" ? "learn-tab-words" : "learn-tab-sentences";
      window.setTimeout(() => document.getElementById(id)?.focus(), 0);
    }
  }

  const deleteLabel = pendingDelete
    ? pendingDelete.kind === "word"
      ? words.find((item) => item.id === pendingDelete.id)?.term ?? ""
      : sentences.find((item) => item.id === pendingDelete.id)?.partLabel ||
        sentences.find((item) => item.id === pendingDelete.id)?.writingLabel ||
        ""
    : "";

  return (
    <div className="v5-root v6-learn-root" data-view="learn">
      <main className="v6-learn-main">
        <header className="v6-learn-head">
          <h1 id="learn-heading">积累</h1>
          <p className="v6-learn-sub">把划词时收藏的词汇和句式留在这里，随时回看。</p>
        </header>

        <div className="v6-learn-tabs" role="tablist" aria-label="积累分类">
          <button
            id="learn-tab-words"
            type="button"
            role="tab"
            className={`v6-learn-tab${tab === "words" ? " is-active" : ""}`}
            data-learn-tab="words"
            aria-selected={tab === "words"}
            aria-controls="learn-panel-words"
            tabIndex={tab === "words" ? 0 : -1}
            onClick={() => switchTab("words")}
            onKeyDown={handleTabKey}
          >
            词汇本
            <span className="v6-learn-tab-count">{words.length}</span>
          </button>
          <button
            id="learn-tab-sentences"
            type="button"
            role="tab"
            className={`v6-learn-tab${tab === "sentences" ? " is-active" : ""}`}
            data-learn-tab="sentences"
            aria-selected={tab === "sentences"}
            aria-controls="learn-panel-sentences"
            tabIndex={tab === "sentences" ? 0 : -1}
            onClick={() => switchTab("sentences")}
            onKeyDown={handleTabKey}
          >
            句式本
            <span className="v6-learn-tab-count">{sentences.length}</span>
          </button>
        </div>

        {notice ? (
          <div
            id="learn-notice"
            className={`v5-notice v5-notice-${notice.kind}`}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            <Icon name={notice.kind === "error" ? "alert" : "check"} size={15} />
            <span>{notice.text}</span>
            <button
              type="button"
              className="v5-icon-button v5-notice-close"
              aria-label="关闭提示"
              title="关闭"
              onClick={() => setNotice(null)}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        ) : null}

        {loading ? (
          <p className="v5-library-loading" role="status">
            <span className="v5-spinner" aria-hidden="true" />
            正在读取积累…
          </p>
        ) : error ? (
          <div id="learn-error" className="v5-notice v5-notice-error" role="alert">
            <Icon name="alert" size={15} />
            <span>读取失败：{error}</span>
            <button type="button" className="v5-ghost-button v5-small-button" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : tab === "words" ? (
          <section
            id="learn-panel-words"
            className="v6-learn-panel"
            role="tabpanel"
            aria-labelledby="learn-tab-words"
          >
            {words.length === 0 ? (
              <div className="v6-book-empty">
                <div className="v6-book-empty-art" aria-hidden="true">
                  <Icon name="star" size={24} />
                </div>
                <p>还没有收藏的词汇。划词后点词条旁的 ☆ 收藏。</p>
              </div>
            ) : (
              <>
                <div className="v6-learn-tools">
                  <label className="v5-search v6-learn-search">
                    <Icon name="search" size={16} />
                    <span className="visually-hidden">搜索词汇</span>
                    <input
                      id="learn-word-search"
                      type="search"
                      placeholder="搜索词汇或释义"
                      aria-label="搜索词汇"
                      value={wordQuery}
                      onChange={(event) => setWordQuery(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <span id="learn-word-count" className="v6-learn-count">
                    共 {filteredWords.length} 条
                  </span>
                </div>
                {filteredWords.length === 0 ? (
                  <div className="v6-book-empty v6-book-empty-inline" role="status">
                    <p>没有找到匹配「{wordQuery.trim()}」的词汇。</p>
                    <button type="button" className="v5-link-button" onClick={() => setWordQuery("")}>
                      清除搜索
                    </button>
                  </div>
                ) : (
                  <ul className="v6-book-list" id="word-book-list" aria-label="词汇列表">
                    {filteredWords.map((entry) => (
                      <li key={entry.id} className="v6-word-card" data-word-id={entry.id}>
                        <div className="v6-word-card-head">
                          <h2 className="v6-word-term">{entry.term}</h2>
                          <div className="v6-card-actions">
                            <button
                              type="button"
                              className="v6-card-action"
                              data-word-copy={entry.id}
                              aria-label={`复制词汇 ${entry.term}`}
                              title="复制"
                              onClick={() => void handleCopy(wordCopyText(entry), `已复制词汇「${entry.term}」。`)}
                            >
                              <Icon name="copy" size={14} />
                              <span>复制</span>
                            </button>
                            <button
                              type="button"
                              className="v6-card-action is-danger"
                              data-word-delete={entry.id}
                              aria-label={`删除词汇 ${entry.term}`}
                              title="删除"
                              onClick={() => setPendingDelete({ kind: "word", id: entry.id })}
                            >
                              <Icon name="trash" size={14} />
                              <span>删除</span>
                            </button>
                          </div>
                        </div>
                        <p className="v6-word-meaning">{entry.meaning}</p>
                        {entry.exampleText ? (
                          <blockquote className="v6-word-example" lang="en">
                            {entry.exampleText}
                          </blockquote>
                        ) : null}
                        <p className="v6-book-meta">
                          {entry.sourceTitle ? <span>《{entry.sourceTitle}》</span> : null}
                          {pageText(entry.pageIndex) ? <span>{pageText(entry.pageIndex)}</span> : null}
                          {formatDate(entry.createdAt) ? <span>{formatDate(entry.createdAt)}</span> : null}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </section>
        ) : (
          <section
            id="learn-panel-sentences"
            className="v6-learn-panel"
            role="tabpanel"
            aria-labelledby="learn-tab-sentences"
          >
            {sentences.length === 0 ? (
              <div className="v6-book-empty">
                <div className="v6-book-empty-art" aria-hidden="true">
                  <Icon name="quote" size={24} />
                </div>
                <p>还没有收藏的句式。划词后打开整句解析，点句式旁的 ☆ 收藏。</p>
              </div>
            ) : (
              <>
                <div className="v6-learn-tools">
                  <label className="v5-search v6-learn-search">
                    <Icon name="search" size={16} />
                    <span className="visually-hidden">搜索句式</span>
                    <input
                      id="learn-sentence-search"
                      type="search"
                      placeholder="搜索句式、释义或标签"
                      aria-label="搜索句式"
                      value={sentenceQuery}
                      onChange={(event) => setSentenceQuery(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <span id="learn-sentence-count" className="v6-learn-count">
                    共 {filteredSentences.length} 条
                  </span>
                </div>
                <div className="v6-tag-filter" role="group" aria-label="按标签筛选">
                  <button
                    type="button"
                    className={`v6-filter-chip${tagFilter === "all" ? " is-active" : ""}`}
                    data-tag-filter="all"
                    aria-pressed={tagFilter === "all"}
                    onClick={() => setTagFilter("all")}
                  >
                    全部
                  </button>
                  {tags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={`v6-filter-chip${tagFilter === tag ? " is-active" : ""}`}
                      data-tag-filter={tag}
                      aria-pressed={tagFilter === tag}
                      onClick={() => setTagFilter(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
                {filteredSentences.length === 0 ? (
                  <div className="v6-book-empty v6-book-empty-inline" role="status">
                    <p>没有找到符合条件的句式。</p>
                    <button
                      type="button"
                      className="v5-link-button"
                      onClick={() => {
                        setSentenceQuery("");
                        setTagFilter("all");
                      }}
                    >
                      清除筛选
                    </button>
                  </div>
                ) : (
                  <div className="v6-sentence-groups">
                    {groupedSentences.structure.length > 0 ? (
                      <section className="v6-sentence-group" aria-label="句式结构">
                        <h2 className="v6-book-group-title">
                          句式结构 <span>{groupedSentences.structure.length}</span>
                        </h2>
                        <ul className="v6-book-list" aria-label="句式结构列表">
                          {groupedSentences.structure.map((entry) => (
                            <li key={entry.id} className="v6-sentence-card" data-sentence-id={entry.id}>
                              <div className="v6-sentence-card-head">
                                <span className="v6-chip">{entryTypeLabel(entry.entryType)}</span>
                                {entry.partLabel ? <span className="v6-part-label">{entry.partLabel}</span> : null}
                                <div className="v6-card-actions">
                                  <button
                                    type="button"
                                    className="v6-card-action"
                                    data-sentence-copy={entry.id}
                                    aria-label="复制句式"
                                    title="复制"
                                    onClick={() =>
                                      void handleCopy(sentenceCopyText(entry), "已复制句式。")
                                    }
                                  >
                                    <Icon name="copy" size={14} />
                                    <span>复制</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="v6-card-action is-danger"
                                    data-sentence-delete={entry.id}
                                    aria-label="删除句式"
                                    title="删除"
                                    onClick={() => setPendingDelete({ kind: "sentence", id: entry.id })}
                                  >
                                    <Icon name="trash" size={14} />
                                    <span>删除</span>
                                  </button>
                                </div>
                              </div>
                              {entry.originalText ? (
                                <p className="v6-sentence-original" lang="en">
                                  {entry.originalText}
                                </p>
                              ) : null}
                              {entry.note || entry.meaning ? (
                                <p className="v6-sentence-note">{entry.note || entry.meaning}</p>
                              ) : null}
                              {entry.sentenceText && entry.sentenceText !== entry.originalText ? (
                                <p className="v6-sentence-context" lang="en">
                                  {entry.sentenceText}
                                </p>
                              ) : null}
                              <BookMeta entry={entry} />
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}
                    {groupedSentences.expression.length > 0 ? (
                      <section className="v6-sentence-group" aria-label="写作表达">
                        <h2 className="v6-book-group-title">
                          写作表达 <span>{groupedSentences.expression.length}</span>
                        </h2>
                        <ul className="v6-book-list" aria-label="写作表达列表">
                          {groupedSentences.expression.map((entry) => (
                            <li key={entry.id} className="v6-sentence-card" data-sentence-id={entry.id}>
                              <div className="v6-sentence-card-head">
                                <span className="v6-chip is-soft">{entryTypeLabel(entry.entryType)}</span>
                                {entry.writingLabel ? (
                                  <span className="v6-writing-label">{entry.writingLabel}</span>
                                ) : null}
                                <div className="v6-card-actions">
                                  <button
                                    type="button"
                                    className="v6-card-action"
                                    data-sentence-copy={entry.id}
                                    aria-label="复制表达"
                                    title="复制"
                                    onClick={() =>
                                      void handleCopy(sentenceCopyText(entry), "已复制表达。")
                                    }
                                  >
                                    <Icon name="copy" size={14} />
                                    <span>复制</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="v6-card-action is-danger"
                                    data-sentence-delete={entry.id}
                                    aria-label="删除表达"
                                    title="删除"
                                    onClick={() => setPendingDelete({ kind: "sentence", id: entry.id })}
                                  >
                                    <Icon name="trash" size={14} />
                                    <span>删除</span>
                                  </button>
                                </div>
                              </div>
                              {entry.originalText || entry.sentenceText ? (
                                <p className="v6-sentence-original" lang="en">
                                  {entry.originalText || entry.sentenceText}
                                </p>
                              ) : null}
                              {entry.meaning ? <p className="v6-sentence-note">{entry.meaning}</p> : null}
                              {(entry.tags ?? []).length > 0 ? (
                                <div className="v6-tag-row" aria-label="标签">
                                  {(entry.tags ?? []).map((tag) => (
                                    <span key={tag} className="v6-tag">
                                      {tag}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                              <BookMeta entry={entry} />
                            </li>
                          ))}
                        </ul>
                      </section>
                    ) : null}
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </main>

      {pendingDelete ? (
        <div className="v6-modal-backdrop" onMouseDown={() => (busyId ? undefined : setPendingDelete(null))}>
          <div
            className="v6-modal v6-delete-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="learn-delete-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header className="v6-modal-head">
              <h2 id="learn-delete-title">删除这条收藏？</h2>
              <button
                type="button"
                className="v5-icon-button"
                aria-label="关闭对话框"
                title="关闭"
                onClick={() => setPendingDelete(null)}
                disabled={busyId !== null}
              >
                <Icon name="x" size={16} />
              </button>
            </header>
            <div className="v6-modal-body">
              <p>
                {pendingDelete.kind === "word" ? "词汇" : "句式"}「{deleteLabel}」将从积累中移除，此操作不可恢复。
              </p>
              <div className="v6-modal-actions">
                <button
                  type="button"
                  className="v5-ghost-button"
                  onClick={() => setPendingDelete(null)}
                  disabled={busyId !== null}
                >
                  取消
                </button>
                <button
                  id="learn-delete-confirm"
                  type="button"
                  className="v5-danger-button"
                  onClick={() => void confirmDelete()}
                  disabled={busyId !== null}
                >
                  {busyId !== null ? "正在删除…" : "删除"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function BookMeta({ entry }: { entry: SentenceBookEntry }) {
  const parts: string[] = [];
  if (entry.sourceTitle) parts.push(`《${entry.sourceTitle}》`);
  const page = pageText(entry.pageIndex);
  if (page) parts.push(page);
  const date = formatDate(entry.createdAt);
  if (date) parts.push(date);
  if (parts.length === 0) return null;
  return (
    <p className="v6-book-meta">
      {parts.map((part, index) => (
        <span key={index}>{part}</span>
      ))}
    </p>
  );
}
