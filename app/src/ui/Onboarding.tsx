import Icon from "./Icon";

/**
 * First-run welcome strip (v0.4). One heading line + three icon action tiles.
 * Inline (never a modal): the rest of 文献库 is usable while it is shown.
 * "跳过" remembers the choice in localStorage; it can be reopened from 设置 → 阅读与欢迎.
 */
export const ONBOARDING_STORAGE_KEY = "rr.v03.onboarding.done";

export default function Onboarding({
  onImport,
  onOpenKnowledge,
  onOpenProvider,
  onDismiss,
  onDismissSession,
}: {
  onImport: () => void;
  onOpenKnowledge: () => void;
  onOpenProvider: () => void;
  /** "跳过": hide now and remember (localStorage rr.v03.onboarding.done). */
  onDismiss: () => void;
  /** "先收起来": hide only for this visit; it shows again next launch. */
  onDismissSession: () => void;
}) {
  return (
    <section className="v4-onboarding onboarding-card" data-onboarding="true" aria-labelledby="onboarding-heading">
      <div className="v4-onboarding-bar">
        <div className="v4-onboarding-greet">
          <span className="v4-onboarding-spark" aria-hidden="true">
            <Icon name="sparkles" size={16} />
          </span>
          <h2 id="onboarding-heading">欢迎使用 ReadLadder</h2>
          <span className="v4-onboarding-keys">
            <Icon name="shield" size={12} />
            无需先配置 API Key
          </span>
        </div>

        <div className="v4-onboarding-tiles" role="group" aria-label="开始使用">
          <button
            type="button"
            className="v4-onboarding-tile is-primary"
            onClick={onImport}
            title="导入或打开一篇 PDF，开始阅读"
          >
            <span className="v4-onboarding-tile-icon" aria-hidden="true">
              <Icon name="upload" size={17} />
            </span>
            <span className="v4-onboarding-tile-copy">
              <strong>导入 PDF</strong>
              <small>开始阅读</small>
            </span>
          </button>
          <button
            type="button"
            className="v4-onboarding-tile"
            onClick={onOpenKnowledge}
            title="先逛内置开放许可知识库"
          >
            <span className="v4-onboarding-tile-icon" aria-hidden="true">
              <Icon name="book-marked" size={17} />
            </span>
            <span className="v4-onboarding-tile-copy">
              <strong>逛知识库</strong>
              <small>先看开放摘录</small>
            </span>
          </button>
          <button
            type="button"
            className="v4-onboarding-tile"
            onClick={onOpenProvider}
            title="配置 AI Provider（可选；不配置也能阅读与使用知识库）"
          >
            <span className="v4-onboarding-tile-icon" aria-hidden="true">
              <Icon name="sparkles" size={17} />
            </span>
            <span className="v4-onboarding-tile-copy">
              <strong>配置模型</strong>
              <small>可选 · 不配也能读</small>
            </span>
          </button>
        </div>

        <div className="v4-onboarding-quiet">
          <button
            type="button"
            className="v4-icon-button"
            onClick={onDismissSession}
            aria-label="先收起来，下次启动再提示"
            title="先收起来"
          >
            <Icon name="x" size={16} />
          </button>
          <button type="button" className="v4-link-button" onClick={onDismiss} title="跳过引导并不再显示">
            跳过
          </button>
        </div>
      </div>
      <p className="v4-onboarding-hint">导入 PDF 后，在阅读器里拖选文字即可保存高亮并收藏好句；模型随时可配。</p>
    </section>
  );
}
