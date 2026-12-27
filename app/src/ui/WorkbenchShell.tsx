import { useRef, type KeyboardEvent, type ReactNode } from "react";
import Icon, { type IconName } from "./Icon";

export type PrimaryView = "library" | "reader" | "knowledge" | "references" | "settings";
export type ReaderSection = "scaffold" | "postread" | "translation";
export type ReferenceSection = "library" | "curation";
export type SettingsSection = "provider" | "reading" | "knowledge" | "data" | "about";
export type AnySection = ReaderSection | ReferenceSection | SettingsSection;

export const READER_SECTIONS: { id: ReaderSection; label: string }[] = [
  { id: "scaffold", label: "精读" },
  { id: "postread", label: "复述" },
  { id: "translation", label: "翻译" },
];

export const REFERENCE_SECTIONS: { id: ReferenceSection; label: string }[] = [
  { id: "library", label: "参考库" },
  { id: "curation", label: "检索与策展" },
];

export const SETTINGS_SECTIONS: { id: SettingsSection; label: string; icon: IconName }[] = [
  { id: "provider", label: "模型与 API", icon: "key" },
  { id: "reading", label: "阅读与欢迎", icon: "book-open" },
  { id: "knowledge", label: "知识库管理", icon: "book-marked" },
  { id: "data", label: "数据与备份", icon: "hard-drive" },
  { id: "about", label: "关于", icon: "info" },
];

export function sectionLabel(view: PrimaryView, section: AnySection | undefined): string {
  if (view === "reader") return READER_SECTIONS.find((item) => item.id === section)?.label ?? "精读";
  if (view === "knowledge") return "知识库";
  if (view === "references") return REFERENCE_SECTIONS.find((item) => item.id === section)?.label ?? "参考库";
  if (view === "settings") return SETTINGS_SECTIONS.find((item) => item.id === section)?.label ?? "模型与 API";
  return "文献库";
}

const NAV: { view: PrimaryView; label: string; icon: IconName }[] = [
  { view: "library", label: "文献库", icon: "books" },
  { view: "reader", label: "阅读", icon: "book-open" },
  { view: "knowledge", label: "知识库", icon: "book-marked" },
  { view: "references", label: "参考与检索", icon: "search" },
  { view: "settings", label: "设置", icon: "settings" },
];

export type BreadcrumbItem = { label: string; onClick?: () => void };

type ShellProps = {
  view: PrimaryView;
  readerSection: ReaderSection;
  referenceSection: ReferenceSection;
  settingsSection: SettingsSection;
  onNavigate: (view: PrimaryView, section?: AnySection) => void;
  breadcrumb: BreadcrumbItem[];
  appError?: string | null;
  onRetryStatus?: () => void;
  children: ReactNode;
};

export function WorkbenchShell({
  view,
  onNavigate,
  breadcrumb,
  appError,
  onRetryStatus,
  children,
}: ShellProps) {
  return (
    <div className="v4-app app-frame">
      <a className="v4-skip-link skip-link" href="#main-content">跳到主要内容</a>
      <header className="v4-topbar">
        <button
          type="button"
          className="v4-brand"
          onClick={() => onNavigate("library")}
          aria-label="ReadLadder · 返回文献库"
          title="ReadLadder · 返回文献库"
        >
          <span className="v4-brand-mark" aria-hidden="true">
            <Icon name="book-open" size={18} />
          </span>
          <span className="v4-brand-text">
            <strong>ReadLadder</strong>
            <small>本地阅读工作台</small>
          </span>
        </button>

        {breadcrumb.length > 1 ? (
          <nav className="v4-crumbs" aria-label="当前位置">
            <ol>
              {breadcrumb.map((item, index) => {
                const last = index === breadcrumb.length - 1;
                return (
                  <li key={`${item.label}-${index}`}>
                    {index > 0 ? (
                      <span className="v4-crumb-sep" aria-hidden="true">
                        <Icon name="chevron-right" size={13} />
                      </span>
                    ) : null}
                    {item.onClick && !last ? (
                      <button type="button" className="v4-crumb-link" onClick={item.onClick}>
                        {item.label}
                      </button>
                    ) : (
                      <span className="v4-crumb-current" aria-current={last ? "page" : undefined} title={item.label}>
                        {item.label}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        ) : (
          <span className="v4-crumbs-spacer" aria-hidden="true" />
        )}

        <span className="v4-local-badge" title="数据保存在本机，默认不联网">
          <Icon name="shield" size={15} />
          <span>本地优先</span>
        </span>
      </header>

      {appError ? (
        <div className="v4-global-alert" role="alert">
          <Icon name="alert" size={16} />
          <span>应用状态读取失败：{appError}</span>
          {onRetryStatus ? (
            <button type="button" className="v4-text-button" onClick={onRetryStatus}>
              重试
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="v4-shell">
        <aside className="v4-rail">
          <nav aria-label="主导航" className="v4-rail-nav">
            <ul>
              {NAV.map((item) => {
                const active = view === item.view;
                return (
                  <li key={item.view}>
                    <button
                      type="button"
                      className={`v4-rail-item${active ? " active" : ""}`}
                      onClick={() => onNavigate(item.view)}
                      aria-current={active ? "page" : undefined}
                      aria-label={item.label}
                      title={item.label}
                      data-nav={item.view}
                    >
                      <Icon name={item.icon} size={21} />
                      <span className="v4-rail-label">{item.view === "references" ? "参考" : item.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
          <p className="v4-rail-foot" aria-hidden="true">
            <Icon name="lock" size={14} />
          </p>
        </aside>

        <main id="main-content" className="v4-main workbench-main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}

/** Kept for legacy panel compatibility; new views use their own compact headers. */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="v4-page-head page-header">
      <div className="v4-page-head-copy page-header-copy">
        {eyebrow ? <p className="v4-eyebrow eyebrow">{eyebrow}</p> : null}
        <h1>{title}</h1>
        {description ? <p className="page-description">{description}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="v4-empty ui-empty" aria-label={title}>
      <span className="v4-empty-mark ui-empty-mark" aria-hidden="true">
        <Icon name="file-text" size={26} />
      </span>
      <h2>{title}</h2>
      {description ? <p>{description}</p> : null}
      {action ? <div className="v4-empty-action ui-empty-action">{action}</div> : null}
    </section>
  );
}

export type TabItem = { id: string; label: string };

/**
 * Accessible tablist. Panels should use:
 *   id={`${idPrefix}-panel-${id}`} role="tabpanel"
 *   aria-labelledby={`${idPrefix}-tab-${id}`} tabIndex={0}
 */
export function Tabs({
  label,
  items,
  active,
  onChange,
  idPrefix,
}: {
  label: string;
  items: TabItem[];
  active: string;
  onChange: (id: string) => void;
  idPrefix: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [],
    );
    if (buttons.length === 0) return;
    event.preventDefault();
    const currentIndex = buttons.findIndex((button) => button.getAttribute("aria-selected") === "true");
    let nextIndex = currentIndex < 0 ? 0 : currentIndex;
    if (event.key === "ArrowLeft") nextIndex = (nextIndex - 1 + buttons.length) % buttons.length;
    if (event.key === "ArrowRight") nextIndex = (nextIndex + 1) % buttons.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = buttons.length - 1;
    const next = buttons[nextIndex];
    const id = next.dataset.tabId;
    if (id) onChange(id);
    requestAnimationFrame(() => next.focus());
  }

  return (
    <div className="v4-tabs ui-tabs" role="tablist" aria-label={label} ref={listRef} onKeyDown={handleKeyDown}>
      {items.map((item) => {
        const selected = item.id === active;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${item.id}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${item.id}`}
            tabIndex={selected ? 0 : -1}
            className={`v4-tab ui-tab${selected ? " active" : ""}`}
            data-tab-id={item.id}
            onClick={() => onChange(item.id)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
