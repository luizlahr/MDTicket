import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { ApiError, api, messageOf } from "./api.ts";
import { joinSections, splitSections, withTexts, type SplitBody } from "../../src/core/sections.ts";
import { CHECKS, StatusMark } from "./Card.tsx";
import { PrLink, RiskBadge } from "./chips.tsx";
import { ago, describeEvent, ordinal, spend, usd } from "./format.ts";
import { CloseIcon, RefreshIcon } from "./icons.tsx";
import { renderMarkdown } from "./markdown.ts";
import type {
  JobDto,
  ReviewRoundDto,
  TicketContentDto,
  TicketDto,
  TicketId,
  TicketKind,
  TicketMode,
  TicketPatch,
} from "./model.ts";
import { cardStatus, columnLabel, KINDS, KIND_LABEL, MODES, MODE_LABEL, REVIEW_STATUS, RUN_STATUS } from "./status.ts";

interface Draft {
  readonly title: string;
  readonly kind: TicketKind;
  readonly priority: string;
  readonly mode: TicketMode;
  readonly labels: readonly string[];
  readonly depends_on: readonly TicketId[];
  readonly preamble: string;
  readonly sections: readonly string[];
}

function toDraft({ meta, body }: TicketContentDto): Draft {
  return {
    title: meta.title,
    kind: meta.kind,
    priority: meta.priority ?? "",
    mode: meta.mode,
    labels: meta.labels,
    depends_on: meta.depends_on,
    ...texts(splitSections(body)),
  };
}

function texts(split: SplitBody): Pick<Draft, "preamble" | "sections"> {
  return { preamble: split.preamble.text, sections: split.sections.map((s) => s.text) };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function changes(base: Draft, draft: Draft, baseBody: SplitBody): { readonly meta: TicketPatch; readonly body?: string } {
  const priority = draft.priority.trim();
  const meta: TicketPatch = {
    ...(draft.title !== base.title && { title: draft.title.trim() }),
    ...(draft.kind !== base.kind && { kind: draft.kind }),
    ...(priority !== base.priority && { priority: priority === "" ? null : priority }),
    ...(draft.mode !== base.mode && { mode: draft.mode }),
    ...(!sameList(draft.labels, base.labels) && { labels: draft.labels }),
    ...(!sameList(draft.depends_on, base.depends_on) && { depends_on: draft.depends_on }),
  };
  const bodyChanged = draft.preamble !== base.preamble || !sameList(draft.sections, base.sections);
  return bodyChanged ? { meta, body: joinSections(withTexts(baseBody, draft.preamble, draft.sections)) } : { meta };
}

function SectionField({ title, text, preview, onChange }: {
  readonly title: string;
  readonly text: string;
  readonly preview: boolean;
  readonly onChange: (text: string) => void;
}) {
  return (
    <div className="field section-field">
      <span>{title}</span>
      {preview ? (
        text.trim() === "" ? (
          <p className="section-empty">Empty</p>
        ) : (
          <div className="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
        )
      ) : (
        <textarea
          aria-label={title}
          value={text}
          rows={Math.min(16, Math.max(3, text.split("\n").length + 1))}
          spellCheck
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </div>
  );
}

function ChipInput<T extends string>({ label, values, parse, placeholder, suggestions = [], onChange }: {
  readonly label: string;
  readonly values: readonly T[];
  readonly parse: (raw: string) => T | undefined;
  readonly placeholder: string;
  readonly suggestions?: readonly string[];
  readonly onChange: (values: readonly T[]) => void;
}) {
  const listId = useId();
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const commit = () => {
    const raw = text.trim();
    if (raw === "") return;
    const value = parse(raw);
    if (value === undefined) return setInvalid(true);
    if (!values.includes(value)) onChange([...values, value]);
    setText("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit();
    } else if (event.key === "Backspace" && text === "" && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };
  return (
    <div className="chips" data-invalid={invalid}>
      {values.map((value) => (
        <span key={value} className="chip">
          {value}
          <button type="button" aria-label={`Remove ${value}`} onClick={() => onChange(values.filter((v) => v !== value))}>
            <CloseIcon />
          </button>
        </span>
      ))}
      <input
        aria-label={label}
        aria-invalid={invalid}
        list={suggestions.length > 0 ? listId : undefined}
        value={text}
        placeholder={placeholder}
        onChange={(event) => {
          setText(event.target.value);
          setInvalid(false);
        }}
        onKeyDown={onKeyDown}
        onBlur={commit}
      />
      {suggestions.length > 0 ? (
        <datalist id={listId}>
          {suggestions.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>
      ) : null}
    </div>
  );
}

function Activity({ ticket, now }: { readonly ticket: TicketDto; readonly now: number }) {
  const { activity } = ticket.job;
  if (activity.length === 0) return <p className="muted">No agent activity yet.</p>;
  return (
    <ol className="activity">
      {activity.map((event, index) => (
        <li key={`${event.t}-${index}`} data-type={event.type}>
          <time dateTime={event.t} title={new Date(event.t).toLocaleString()}>
            {ago(event.t, now)}
          </time>
          <span>{describeEvent(event)}</span>
        </li>
      ))}
    </ol>
  );
}

const COST_CAVEAT = "Claude Code's estimate at API prices. On a subscription plan it is not what you are billed.";

function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const [shown, setShown] = useState("Copy");
  useEffect(() => {
    if (shown === "Copy") return;
    const timer = setTimeout(() => setShown("Copy"), 1_500);
    return () => clearTimeout(timer);
  }, [shown]);
  const copy = () =>
    void navigator.clipboard.writeText(text).then(
      () => setShown("Copied"),
      () => setShown("Copy failed"),
    );
  return (
    <button type="button" className="button small" aria-label={label} onClick={copy}>
      {shown}
    </button>
  );
}

function CostList({ rows }: { readonly rows: readonly (readonly [string, number])[] }) {
  return (
    <ul className="cost-list">
      {rows.map(([name, amount]) => (
        <li key={name}>
          <span>{name}</span>
          <span>{usd(amount)}</span>
        </li>
      ))}
    </ul>
  );
}

function RunSummary({ job }: { readonly job: JobDto }) {
  const { risk, pr } = job;
  const money = spend(job);
  if (risk === undefined && pr === undefined && money === undefined) return null;
  return (
    <div className="panel-summary">
      {risk === undefined ? null : <RiskBadge risk={risk} />}
      {money === undefined ? null : <span title={COST_CAVEAT}>{money}</span>}
      {pr === undefined ? null : <PrLink pr={pr} />}
      {risk?.note === undefined ? null : <p className="risk-note">{risk.note}</p>}
    </div>
  );
}

function Reviews({ rounds, current }: { readonly rounds: readonly ReviewRoundDto[]; readonly current: number }) {
  if (rounds.length === 0) return null;
  return (
    <section className="panel-reviews">
      <h3>Reviews</h3>
      {rounds.map(({ round, reviews, checks }) => (
        <div key={round} className="review-block" data-current={round === current}>
          <span className="review-round">R{round}</span>
          <ul className="review-list">
            {[...reviews, ...(checks === undefined ? [] : [{ name: CHECKS, ...checks }])].map((entry) => {
              const look = REVIEW_STATUS[entry.status];
              return (
                <li key={entry.name}>
                  <span className="badge" data-tone={look.tone}>
                    {entry.name}
                  </span>
                  <span className="review-state" data-tone={look.tone}>
                    {look.label}
                  </span>
                  {entry.note === undefined ? null : <span className="review-note">{entry.note}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}

function RunFacts({ job }: { readonly job: JobDto }) {
  const { session, model, risk, pr, cost } = job;
  if (session === undefined && cost.total === 0 && risk === undefined && pr === undefined) return null;
  return (
    <section className="panel-run">
      <h3>Run</h3>
      <dl className="facts">
        {session === undefined ? null : (
          <>
            <dt>Session</dt>
            <dd className="session">
              <code>{session}</code>
              <CopyButton text={session} label="Copy session id" />
            </dd>
          </>
        )}
        {model === undefined ? null : (
          <>
            <dt>Model</dt>
            <dd>{model}</dd>
          </>
        )}
        {risk === undefined ? null : (
          <>
            <dt>Risk</dt>
            <dd className="risk-fact">
              <RiskBadge risk={risk} />
              {risk.note === undefined ? null : <span>{risk.note}</span>}
            </dd>
          </>
        )}
        {pr === undefined ? null : (
          <>
            <dt>Pull request</dt>
            <dd>
              <PrLink pr={pr} />
            </dd>
          </>
        )}
        {cost.total === 0 ? null : (
          <>
            <dt>Cost</dt>
            <dd title={COST_CAVEAT}>{usd(cost.total)}</dd>
            <dt>By round</dt>
            <dd>
              <CostList rows={cost.byRound.map(({ round, cost_usd }) => [`Round ${round}`, cost_usd] as const)} />
            </dd>
            <dt>By model</dt>
            <dd>
              <CostList rows={cost.byModel.map(({ model: name, cost_usd }) => [name, cost_usd] as const)} />
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

interface PanelProps {
  readonly id: TicketId;
  readonly ticket: TicketDto | undefined;
  readonly ticketIds: readonly TicketId[];
  readonly now: number;
  readonly queued: number | undefined;
  readonly onClose: () => void;
  readonly onStop: (id: TicketId) => void;
}

export function TicketPanel({ id, ticket, ticketIds, now, queued, onClose, onStop }: PanelProps) {
  if (ticket === undefined) {
    return (
      <aside className="panel" aria-label={`Ticket ${id}`}>
        <div className="panel-head">
          <span className="panel-id">{id}</span>
          <span className="spacer" />
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <p className="panel-empty">{id} is not on the board.</p>
      </aside>
    );
  }
  return (
    <Editor key={ticket.meta.id} ticket={ticket} ticketIds={ticketIds} now={now} queued={queued} onClose={onClose} onStop={onStop} />
  );
}

function Editor({ ticket, ticketIds, now, queued, onClose, onStop }: Omit<PanelProps, "id" | "ticket"> & { readonly ticket: TicketDto }) {
  const [base, setBase] = useState<TicketContentDto>(ticket);
  const [draft, setDraft] = useState(() => toDraft(ticket));
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState(false);

  const baseDraft = useMemo(() => toDraft(base), [base]);
  const baseSplit = useMemo(() => splitSections(base.body), [base.body]);
  const pending = changes(baseDraft, draft, baseSplit);
  const dirty = Object.keys(pending.meta).length > 0 || pending.body !== undefined;
  const newerOnDisk = ticket.mtimeMs > base.mtimeMs;

  if (newerOnDisk && !dirty && !saving) {
    setBase(ticket);
    setDraft(toDraft(ticket));
    setRefused(false);
  }
  const conflict = !saving && (refused || (newerOnDisk && dirty));

  const edit = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const reload = () => {
    setBase(ticket);
    setDraft(toDraft(ticket));
    setRefused(false);
    setError(undefined);
  };
  const close = () => {
    if (!dirty || window.confirm(`Discard your unsaved changes to ${ticket.meta.id}?`)) onClose();
  };
  const canSave = dirty && !saving && draft.title.trim() !== "";
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(undefined);
    try {
      const saved = await api.update(ticket.meta.id, { ...pending, expectedMtimeMs: base.mtimeMs });
      setBase(saved);
      setDraft(toDraft(saved));
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "stale_write") setRefused(true);
      else setError(messageOf(failure));
    } finally {
      setSaving(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") close();
    if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void save();
    }
  };

  const { meta, job, blockedBy } = ticket;
  const card = cardStatus(job.status, queued);
  const look = RUN_STATUS[card.state];
  const dependable = ticketIds.filter((id) => id !== meta.id);
  return (
    <aside className="panel" aria-label={`Ticket ${meta.id}`} onKeyDown={onKeyDown}>
      <div className="panel-head">
        <StatusMark state={card.state} mode={meta.mode} />
        <span className="panel-id">{meta.id}</span>
        <span className="panel-meta" data-tone={look.tone}>
          {look.label}
        </span>
        {card.state === "queued" ? <span className="panel-meta">{ordinal(card.place)} in line</span> : null}
        <span className="panel-meta">in {columnLabel(meta.phase)}</span>
        {job.round > 0 ? <span className="panel-meta">round {job.round}</span> : null}
        <span className="spacer" />
        {job.status === "working" ? (
          <button type="button" className="button small" onClick={() => onStop(meta.id)}>
            Stop
          </button>
        ) : null}
        <button type="button" className="icon-button" aria-label="Close" onClick={close}>
          <CloseIcon />
        </button>
      </div>

      <RunSummary job={job} />

      {conflict ? (
        <div className="notice" role="alert">
          <span>This ticket changed on disk. Reload to see it; your unsaved edits will be discarded.</span>
          <button type="button" className="button small" onClick={reload}>
            <RefreshIcon />
            Reload
          </button>
        </div>
      ) : null}
      {job.status === "waiting" && job.statusNote !== undefined ? (
        <div className="notice flagged">
          <span>{job.statusNote}</span>
        </div>
      ) : null}
      {blockedBy.length > 0 ? <p className="panel-blocked">Blocked by {blockedBy.join(", ")}</p> : null}

      <form
        className="panel-body"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <input
          className="title-input"
          aria-label="Title"
          value={draft.title}
          onChange={(event) => edit({ title: event.target.value })}
        />

        <div className="field-row">
          <label className="field">
            <span>Kind</span>
            <select
              value={draft.kind}
              onChange={(event) => edit({ kind: KINDS.find((k) => k === event.target.value) ?? draft.kind })}
            >
              {KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_LABEL[kind]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Priority</span>
            <input value={draft.priority} placeholder="None" onChange={(event) => edit({ priority: event.target.value })} />
          </label>
          <div className="field">
            <span>Mode</span>
            <div className="segmented" role="group" aria-label="Mode">
              {MODES.map((mode) => (
                <button key={mode} type="button" aria-pressed={draft.mode === mode} onClick={() => edit({ mode })}>
                  {MODE_LABEL[mode]}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="field">
          <span>Labels</span>
          <ChipInput
            label="Add a label"
            values={draft.labels}
            placeholder="Add label"
            parse={(raw) => raw}
            onChange={(labels) => edit({ labels })}
          />
        </div>
        <div className="field">
          <span>Depends on</span>
          <ChipInput
            label="Add a ticket this one depends on"
            values={draft.depends_on}
            placeholder="Add ticket id"
            suggestions={dependable}
            parse={(raw) => dependable.find((id) => id.toLowerCase() === raw.toLowerCase())}
            onChange={(depends_on) => edit({ depends_on })}
          />
        </div>

        <div className="body-head">
          <span>Content</span>
          <div className="segmented" role="group" aria-label="Content view">
            <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>
              Write
            </button>
            <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>
              Preview
            </button>
          </div>
        </div>
        {baseSplit.sections.length === 0 || draft.preamble !== "" ? (
          <SectionField
            title={baseSplit.sections.length === 0 ? "Description" : "Summary"}
            text={draft.preamble}
            preview={preview}
            onChange={(preamble) => edit({ preamble })}
          />
        ) : null}
        {baseSplit.sections.map((section, i) => (
          <SectionField
            key={`${i}:${section.title}`}
            title={section.title}
            text={draft.sections[i] ?? ""}
            preview={preview}
            onChange={(text) => edit({ sections: draft.sections.map((t, j) => (j === i ? text : t)) })}
          />
        ))}

        <div className="save-bar">
          <button type="submit" className="button primary" disabled={!canSave}>
            {saving ? "Saving…" : "Save"}
          </button>
          <button type="button" className="button" disabled={!dirty || saving} onClick={reload}>
            Discard changes
          </button>
          {error === undefined ? null : <span className="save-error">{error}</span>}
        </div>
      </form>

      <Reviews rounds={job.reviews} current={job.round} />

      <RunFacts job={job} />

      <section className="panel-activity">
        <h3>Activity</h3>
        <Activity ticket={ticket} now={now} />
      </section>
    </aside>
  );
}
