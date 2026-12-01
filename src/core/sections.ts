import { MdtError } from "./parse.ts";

export interface Section {
  readonly title: string;
  readonly headingLine: string;
  readonly lead: string;
  readonly text: string;
  readonly trail: string;
}

export interface SplitBody {
  readonly preamble: Omit<Section, "title" | "headingLine">;
  readonly sections: readonly Section[];
}

const HEADING = /^## +(.*?)\s*#*\s*$/;
const FENCE = /^ {0,3}(```|~~~)/;

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function framed(content: string): Omit<Section, "title" | "headingLine"> {
  const lead = /^(?:[ \t]*\r?\n)*/.exec(content)?.[0] ?? "";
  const rest = content.slice(lead.length);
  const trail = /\s*$/.exec(rest)?.[0] ?? "";
  return { lead, text: rest.slice(0, rest.length - trail.length), trail };
}

export function splitSections(body: string): SplitBody {
  const chunks: { headingLine: string; title: string; content: string }[] = [];
  let preamble = "";
  let fence: string | undefined;
  for (const line of lines(body)) {
    const bare = line.replace(/\r?\n$/, "");
    const marker = FENCE.exec(bare)?.[1];
    if (marker !== undefined) fence = fence === undefined ? marker : fence === marker ? undefined : fence;
    const heading = fence === undefined && marker === undefined ? HEADING.exec(bare) : null;
    if (heading !== null) {
      chunks.push({ headingLine: line, title: heading[1] ?? "", content: "" });
      continue;
    }
    const last = chunks.at(-1);
    if (last === undefined) preamble += line;
    else last.content += line;
  }
  return {
    preamble: framed(preamble),
    sections: chunks.map(({ headingLine, title, content }) => ({ title, headingLine, ...framed(content) })),
  };
}

export function joinSections(split: SplitBody): string {
  const { preamble, sections } = split;
  return (
    preamble.lead +
    preamble.text +
    preamble.trail +
    sections.map((s) => s.headingLine + s.lead + s.text + s.trail).join("")
  );
}

export function withTexts(split: SplitBody, preamble: string, texts: readonly string[]): SplitBody {
  const hasSections = split.sections.length > 0;
  const preambleTrail =
    preamble !== "" && hasSections && !split.preamble.trail.includes("\n") ? "\n\n" : split.preamble.trail;
  return {
    preamble: { ...split.preamble, text: preamble, trail: preambleTrail },
    sections: split.sections.map((s, i) => {
      const text = texts[i] ?? s.text;
      if (text === s.text) return s;
      const followed = i < split.sections.length - 1;
      const trail = text !== "" && followed && !s.trail.includes("\n") ? "\n\n" : s.trail;
      const lead = text !== "" && s.lead === "" ? "\n" : s.lead;
      return { ...s, lead, text, trail };
    }),
  };
}

function sameTitle(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function replaceSections(body: string, texts: Readonly<Record<string, string>>): string {
  const split = splitSections(body);
  const next = split.sections.map((s) => s.text);
  for (const [title, text] of Object.entries(texts)) {
    const index = split.sections.findIndex((s) => sameTitle(s.title, title));
    if (index === -1) {
      const titles = split.sections.map((s) => s.title).join(", ") || "none";
      throw new MdtError("invalid_argument", `no section "${title}" (sections: ${titles})`);
    }
    next[index] = text.replace(/^(?:[ \t]*\r?\n)*/, "").trimEnd();
  }
  return joinSections(withTexts(split, split.preamble.text, next));
}
