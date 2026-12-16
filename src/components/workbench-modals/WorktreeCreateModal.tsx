import { createT, type Locale } from "@/i18n";
import { GlassModal } from "@/components/GlassModal";
import type { GitWorktreeCreateMode } from "@/lib/api";

export function WorktreeCreateModal(props: {
  locale: Locale;
  open: boolean;
  busy: boolean;
  name: string;
  startRef: string;
  /** Host-resolved placement; the user does not choose a location. */
  mode: GitWorktreeCreateMode | null;
  previewPath: string | null;
  error: string | null;
  onClose: () => void;
  onSubmit: () => void;
  onNameChange: (value: string) => void;
  onRefChange: (value: string) => void;
}) {
  const tr = createT(props.locale);
  const submit = () => {
    if (props.busy) return;
    props.onSubmit();
  };
  // Location follows `session_data_mode`; the hint says where the worktree
  // goes without offering a choice.
  const modeHint =
    props.mode?.layout === "cli"
      ? tr("composer.worktreeModeShared")
      : props.mode?.layout === "sibling"
        ? tr("composer.worktreeModeIndependent")
        : null;
  return (
    <GlassModal
      open={props.open}
      onClose={() => {
        if (props.busy) return;
        props.onClose();
      }}
      title={tr("composer.worktreeNewTitle")}
      size="sm"
      closeLabel={tr("common.close")}
      closeOnOverlay={!props.busy}
      showClose={!props.busy}
      wrapBody
      footer={
        <>
          <button
            type="button"
            className="btn btn--ghost"
            disabled={props.busy}
            onClick={props.onClose}
          >
            {tr("common.cancel")}
          </button>
          <button
            type="button"
            className="btn btn--solid"
            disabled={props.busy || !props.name.trim()}
            onClick={submit}
          >
            {props.busy
              ? tr("composer.worktreeCreating")
              : tr("composer.worktreeCreate")}
          </button>
        </>
      }
    >
      <form
        className="wt-create"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <p className="wt-create__hint">{tr("composer.worktreeNewHint")}</p>
        <label className="wt-create__field">
          <span className="wt-create__label">{tr("composer.worktreeName")}</span>
          <input
            className="settings-input"
            value={props.name}
            onChange={(e) => props.onNameChange(e.target.value)}
            placeholder={tr("composer.worktreeNamePlaceholder")}
            autoComplete="off"
            autoFocus
            disabled={props.busy}
            spellCheck={false}
          />
        </label>
        <label className="wt-create__field">
          <span className="wt-create__label">{tr("composer.worktreeRef")}</span>
          <input
            className="settings-input"
            value={props.startRef}
            onChange={(e) => props.onRefChange(e.target.value)}
            placeholder={tr("composer.worktreeRefPlaceholder")}
            autoComplete="off"
            disabled={props.busy}
            spellCheck={false}
          />
        </label>
        {modeHint ? <p className="wt-create__preview">{modeHint}</p> : null}
        {props.previewPath ? (
          <p className="wt-create__preview">
            {tr("composer.worktreePathPreview", { path: props.previewPath })}
          </p>
        ) : null}
        {props.error ? (
          <p className="wt-create__error" role="alert">
            {props.error}
          </p>
        ) : null}
      </form>
    </GlassModal>
  );
}
