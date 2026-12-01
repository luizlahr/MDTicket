import type { KeyboardEvent } from "react";
import { prLabel } from "./format.ts";
import type { PullRequest, Risk } from "./model.ts";
import { RISK } from "./status.ts";

export function RiskBadge({ risk }: { readonly risk: Risk }) {
  const look = RISK[risk.level];
  return (
    <span className="risk" data-tone={look.tone} data-level={risk.level} title={`${look.label} · ${risk.note ?? look.meaning}`}>
      {look.label}
    </span>
  );
}

function stopDrag(event: KeyboardEvent<HTMLAnchorElement>) {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

export function PrLink({ pr }: { readonly pr: PullRequest }) {
  return (
    <a
      className="pr-link"
      data-merged={pr.merged}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={`Pull request ${prLabel(pr)}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={stopDrag}
    >
      {prLabel(pr)}
    </a>
  );
}
