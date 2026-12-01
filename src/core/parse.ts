export type ErrorCode =
  | "root_not_found"
  | "invalid_config"
  | "invalid_ticket"
  | "invalid_event"
  | "invalid_argument"
  | "ticket_not_found"
  | "template_missing"
  | "unknown_phase"
  | "ticket_working"
  | "stale_write";

export class MdtError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "MdtError";
    this.code = code;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

export function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

export function oneOf<const T extends string>(values: readonly T[]): (value: unknown) => value is T {
  return (value: unknown): value is T => values.some((v) => v === value);
}

export function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export interface Fields {
  required<T>(key: string, check: (value: unknown) => value is T, expected: string): T | undefined;
  optional<T>(key: string, check: (value: unknown) => value is T, expected: string): T | undefined;
}

export function fields(input: Record<string, unknown>, problems: string[], where = ""): Fields {
  const read = <T>(key: string, check: (value: unknown) => value is T, expected: string, required: boolean) => {
    const value = input[key];
    if (value === undefined || value === null) {
      if (required) problems.push(`${where}${key} is required (${expected})`);
      return undefined;
    }
    if (check(value)) return value;
    problems.push(`${where}${key} must be ${expected}, got ${JSON.stringify(value)}`);
    return undefined;
  };
  return {
    required: (key, check, expected) => read(key, check, expected, true),
    optional: (key, check, expected) => read(key, check, expected, false),
  };
}
