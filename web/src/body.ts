const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)*/;

export interface EditableBody {
  readonly lead: string;
  readonly text: string;
}

export function splitBody(body: string): EditableBody {
  const lead = LEADING_BLANK_LINES.exec(body)?.[0] ?? "";
  return { lead, text: body.slice(lead.length) };
}

export function joinBody({ lead }: EditableBody, text: string): string {
  return `${lead}${text}`;
}
