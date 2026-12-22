"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  transmissionDraft,
  transmissionDraftChanged,
  transmissionFieldErrors,
  transmissionPatch,
  type TransmissionCheck,
  type TransmissionDraft,
  type TransmissionFieldErrors,
  type TransmissionPatch,
  type TransmissionSettingsInfo,
} from "../lib/transmission-settings.ts";
import { checkConnectionAction, runProbe } from "../lib/settings-service.ts";
import { api, ErrorPanel, Icon } from "./shared.tsx";
import {
  ConnectionState,
  SettingsCheckButton,
  SettingsConfirmationDialog,
  SettingsSaveFeedback,
  settingsFailureOf,
  SettingsServiceHeading,
  useEditorFocusReturn,
  useSettingsConfiguration,
  type ConnectionStateLabel,
  type SettingsOperations,
} from "./settings-service.tsx";

export function TransmissionSettings({
  saving,
  runOperation,
  onForbidden,
  primaryAction,
  onEditingChange,
}: SettingsOperations & {
  onForbidden: () => void;
  primaryAction: boolean;
  onEditingChange?: (editing: boolean) => void;
}) {
  const { info, loadError, load, save, unavailable } =
    useSettingsConfiguration<{ transmission: TransmissionSettingsInfo | null }>(
      {
        runOperation,
        onForbidden,
      },
    );
  const config = info?.transmission;
  const [manuallyEditing, setEditing] = useState(false);
  const [draft, setDraft] = useState<TransmissionDraft>(transmissionDraft());
  const [fieldErrors, setFieldErrors] = useState<TransmissionFieldErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [check, setCheck] = useState<TransmissionCheck>();
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [draftCheck, setDraftCheck] = useState<TransmissionCheck>();
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftChecking, setDraftChecking] = useState(false);
  const savedSequence = useRef(0);
  const draftSequence = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const removeRef = useRef<HTMLDialogElement>(null);
  const id = useId();
  const hasFieldErrors = Object.keys(fieldErrors).length > 0;
  // Without a stored connection the editor stays open, like every new card.
  const editing = manuallyEditing || config === null || hasFieldErrors;
  useEffect(() => {
    onEditingChange?.(editing);
  }, [editing, onEditingChange]);
  const { editRef, noticeRef } = useEditorFocusReturn(editing);
  const dirty = transmissionDraftChanged(draft, config);
  const busy =
    saving || pending || forbidden || unavailable || checking || draftChecking;

  const verify = useCallback(
    async (queued: boolean) => {
      const sequence = ++savedSequence.current;
      setChecking(true);
      setCheckError(null);
      try {
        const result = await (queued ? runOperation : runProbe)(() =>
          api<TransmissionCheck>("/api/admin/transmission"),
        );
        if (sequence === savedSequence.current) setCheck(result);
      } catch (error) {
        const failure = settingsFailureOf(error);
        if (failure.forbidden) {
          setForbidden(true);
          onForbidden();
        } else if (sequence === savedSequence.current)
          setCheckError(failure.message);
      } finally {
        if (sequence === savedSequence.current) setChecking(false);
      }
    },
    [runOperation, onForbidden],
  );
  useEffect(() => {
    void verify(false);
    return () => {
      savedSequence.current++;
      draftSequence.current++;
    };
  }, [verify]);
  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  function clearDraftVerdict() {
    draftSequence.current++;
    setDraftChecking(false);
    setDraftCheck(undefined);
    setDraftError(null);
    setNotice(null);
    setSaveError(null);
  }
  function patch(changes: Partial<TransmissionDraft>) {
    setDraft({ ...draft, ...changes });
    setFieldErrors({});
    clearDraftVerdict();
  }
  function begin() {
    clearDraftVerdict();
    setDraft(transmissionDraft(config));
    setFieldErrors({});
    setEditing(true);
  }
  function closeEditor() {
    clearDraftVerdict();
    setDraft(transmissionDraft(config));
    setFieldErrors({});
    setEditing(false);
  }
  function validate() {
    const errors = transmissionFieldErrors(draft);
    setFieldErrors(errors);
    if (Object.keys(errors).length) inputRef.current?.focus();
    return !Object.keys(errors).length;
  }
  async function testDraft() {
    if (busy || !validate()) return;
    const sequence = ++draftSequence.current;
    setDraftChecking(true);
    setDraftCheck(undefined);
    setDraftError(null);
    try {
      const saved = transmissionDraft(config);
      const url = draft.url.trim();
      const username = draft.username.trim();
      const downloadDir = draft.downloadDir.trim();
      // The url and download directory always ride: the server requires both
      // for a draft with a URL. The omitted username lets the server reuse
      // the stored one and, on the same origin, the stored password.
      const result = await runProbe(() =>
        api<TransmissionCheck>("/api/admin/transmission/test", {
          method: "POST",
          body: JSON.stringify({
            url,
            downloadDir,
            ...(username !== saved.username ? { username } : {}),
            ...(draft.password.trim()
              ? { password: draft.password.trim() }
              : {}),
          }),
        }),
      );
      if (sequence === draftSequence.current) setDraftCheck(result);
    } catch (error) {
      const failure = settingsFailureOf(error);
      if (failure.forbidden) {
        setForbidden(true);
        onForbidden();
      } else if (sequence === draftSequence.current)
        setDraftError(failure.message);
    } finally {
      if (sequence === draftSequence.current) setDraftChecking(false);
    }
  }
  async function apply(body: TransmissionPatch, message: string) {
    if (busy) return;
    setPending(true);
    clearDraftVerdict();
    savedSequence.current++;
    try {
      await save(body);
      closeEditor();
      setNotice(message);
      await verify(true);
    } catch (error) {
      const failure = settingsFailureOf(error);
      if (failure.forbidden) {
        setForbidden(true);
        onForbidden();
      } else setSaveError(failure.message);
    } finally {
      setPending(false);
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!validate() || !dirty) return;
    let body: TransmissionPatch;
    try {
      body = transmissionPatch(draft, config);
    } catch {
      // The patch builder validates the same draft; a throw is a field error.
      setFieldErrors(transmissionFieldErrors(draft));
      return;
    }
    void apply(body, "Transmission settings saved.");
  }

  const savedFailure = checkError ?? check?.error?.message;
  const draftFailure = draftError ?? draftCheck?.error?.message;
  const displayedCheck = editing && draftCheck ? draftCheck : check;
  let state: ConnectionStateLabel;
  if (unavailable)
    state = loadError ? "Configuration error" : "Loading configuration…";
  else if (checking || draftChecking) state = "Checking…";
  else if (editing && (draftFailure || draftCheck))
    state = draftFailure
      ? "Connection failed"
      : draftCheck?.configured
        ? "Connected"
        : "Not configured";
  else if (editing && dirty) state = "Unsaved changes";
  else if (savedFailure) state = "Connection failed";
  else if (displayedCheck)
    state = displayedCheck.configured ? "Connected" : "Not configured";
  else state = config ? "Not checked" : "Not configured";
  const checkAction = checkConnectionAction({
    editorOpen: editing,
    savedCheckFailed: Boolean(savedFailure),
  });
  const outcome = draftFailure
    ? "failed"
    : draftCheck?.configured
      ? "connected"
      : null;

  return (
    <section className="panel p-5" aria-labelledby="transmission-heading">
      <SettingsServiceHeading
        id="transmission-heading"
        title="Transmission"
        description="Direct release downloads into a download directory — releases skip Whisparr when it is configured."
        status={
          <>
            <ConnectionState state={state} />
            {!editing && !checking && !savedFailure && check?.configured && (
              <span className="text-muted">
                {check.appName ?? "Transmission"}
                {check.version ? " · " + check.version : ""}
              </span>
            )}
          </>
        }
        action={
          !editing && (
            <div className="settings-service-buttons">
              <button
                ref={editRef}
                type="button"
                className="btn"
                disabled={busy || !config}
                aria-expanded={false}
                aria-controls={`${id}-editor`}
                onClick={begin}
              >
                <Icon name="edit" />
                Edit
              </button>
              {checkAction === "retry" && (
                <SettingsCheckButton
                  checking={checking}
                  disabled={busy}
                  onCheck={() => void verify(false)}
                />
              )}
            </div>
          )
        }
      />
      {config?.url && (
        <p className="mt-3 break-all text-sm text-muted">{config.url}</p>
      )}
      {loadError && (
        <div className="mt-3">
          <ErrorPanel
            title="Transmission configuration read failed"
            message={loadError}
            onRetry={load}
          />
        </div>
      )}
      {editing && (
        <form
          id={`${id}-editor`}
          className="settings-service-editor"
          onSubmit={submit}
          noValidate
        >
          <fieldset disabled={busy} className="space-y-4">
            <div>
              <label className="label" htmlFor={`${id}-url`}>
                Server URL
              </label>
              <input
                ref={inputRef}
                id={`${id}-url`}
                className="input mt-2"
                type="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                value={draft.url}
                aria-invalid={fieldErrors.url ? true : undefined}
                aria-describedby={`${id}-url-help${fieldErrors.url ? ` ${id}-url-error` : ""}`}
                onChange={(event) => patch({ url: event.target.value })}
              />
              <p id={`${id}-url-help`} className="mt-2 text-sm text-muted">
                The address Velvarr reaches Transmission on, e.g.
                http://transmission:9091.
              </p>
              {fieldErrors.url && (
                <p
                  id={`${id}-url-error`}
                  role="alert"
                  className="mt-2 text-sm text-danger"
                >
                  {fieldErrors.url}
                </p>
              )}
            </div>
            <div>
              <label className="label" htmlFor={`${id}-username`}>
                Username (optional)
              </label>
              <input
                id={`${id}-username`}
                className="input mt-2"
                type="text"
                autoComplete="off"
                maxLength={128}
                value={draft.username}
                aria-invalid={fieldErrors.username ? true : undefined}
                aria-describedby={
                  fieldErrors.username ? `${id}-username-error` : undefined
                }
                onChange={(event) => patch({ username: event.target.value })}
              />
              {fieldErrors.username && (
                <p
                  id={`${id}-username-error`}
                  role="alert"
                  className="mt-2 text-sm text-danger"
                >
                  {fieldErrors.username}
                </p>
              )}
            </div>
            <div>
              <label className="label" htmlFor={`${id}-password`}>
                Password (optional)
              </label>
              <input
                id={`${id}-password`}
                className="input mt-2"
                type="password"
                autoComplete="new-password"
                maxLength={512}
                value={draft.password}
                aria-invalid={fieldErrors.password ? true : undefined}
                aria-describedby={`${id}-password-help${fieldErrors.password ? ` ${id}-password-error` : ""}`}
                onChange={(event) => patch({ password: event.target.value })}
              />
              <p id={`${id}-password-help`} className="mt-2 text-sm text-muted">
                {config?.passwordConfigured
                  ? "Leave blank to keep the stored password."
                  : "Needed only when the server asks for a username and password."}
              </p>
              {fieldErrors.password && (
                <p
                  id={`${id}-password-error`}
                  role="alert"
                  className="mt-2 text-sm text-danger"
                >
                  {fieldErrors.password}
                </p>
              )}
            </div>
            <div>
              <label className="label" htmlFor={`${id}-download-dir`}>
                Download directory
              </label>
              <input
                id={`${id}-download-dir`}
                className="input mt-2"
                type="text"
                autoComplete="off"
                spellCheck={false}
                maxLength={1024}
                value={draft.downloadDir}
                aria-invalid={fieldErrors.downloadDir ? true : undefined}
                aria-describedby={`${id}-download-dir-help${fieldErrors.downloadDir ? ` ${id}-download-dir-error` : ""}`}
                onChange={(event) => patch({ downloadDir: event.target.value })}
              />
              <p
                id={`${id}-download-dir-help`}
                className="mt-2 text-sm text-muted"
              >
                Where Transmission saves completed downloads — typically a
                Jellyfin library folder.
              </p>
              {fieldErrors.downloadDir && (
                <p
                  id={`${id}-download-dir-error`}
                  role="alert"
                  className="mt-2 text-sm text-danger"
                >
                  {fieldErrors.downloadDir}
                </p>
              )}
            </div>
          </fieldset>
          <div className="flex flex-wrap gap-2 settings-card-actions">
            <button
              type="submit"
              className={primaryAction && dirty ? "btn btn-accent" : "btn"}
              disabled={busy || !dirty}
              aria-busy={pending}
            >
              <Icon name="check" />
              {pending ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={saving || pending || forbidden}
              onClick={closeEditor}
            >
              <Icon name="close" />
              Cancel
            </button>
            <SettingsCheckButton
              checking={draftChecking}
              disabled={busy}
              helpId={`${id}-check-help`}
              outcome={outcome}
              onCheck={() => void testDraft()}
            />
          </div>
          <SettingsSaveFeedback
            notice={notice}
            noticeRef={noticeRef}
            error={saveError}
            errorTitle="Transmission settings save failed"
          />
          <p id={`${id}-check-help`} className="mt-2 text-sm text-muted">
            Check the typed URL or the saved connection without a save. The
            check only asks Transmission for its version.
          </p>
          {(draftCheck || draftFailure) && (
            <p className="mt-2 text-sm text-muted" role="status">
              {draftFailure
                ? "Draft connection check failed."
                : draftCheck?.configured
                  ? "Draft connection check passed. No settings were saved."
                  : "Draft connection check: no Transmission connection is configured."}
            </p>
          )}
          {draftFailure && (
            <div className="mt-3">
              <ErrorPanel
                title="Draft Transmission connection failed"
                message={draftFailure}
              />
            </div>
          )}
        </form>
      )}
      {!editing && (
        <SettingsSaveFeedback
          notice={notice}
          noticeRef={noticeRef}
          error={saveError}
          errorTitle="Transmission settings save failed"
        />
      )}
      {savedFailure && (
        <div className="mt-3">
          <ErrorPanel
            title="Saved Transmission connection failed"
            message={savedFailure}
          />
        </div>
      )}
      {config && (
        <div className="settings-destructive-row">
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => removeRef.current?.showModal()}
          >
            <Icon name="trash" />
            Remove connection
          </button>
        </div>
      )}
      <SettingsConfirmationDialog
        dialogRef={removeRef}
        title="Remove the Transmission connection?"
        cancelLabel="Keep connection"
        confirmLabel="Remove connection"
        disabled={busy}
        onConfirm={() =>
          void apply(
            { transmissionUrl: "" },
            "Transmission connection removed.",
          )
        }
      >
        This removes the saved URL, username, password, and download directory.
        Releases then grab through Whisparr again when it is configured.
      </SettingsConfirmationDialog>
    </section>
  );
}
