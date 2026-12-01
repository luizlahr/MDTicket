import type {
  ApiErrorBody,
  ApiErrorCode,
  CreateTicketRequest,
  CreatedTicketDto,
  PhaseName,
  TicketContentDto,
  TicketId,
  UpdateTicketRequest,
} from "./model.ts";

export class ApiError extends Error {
  readonly code: ApiErrorCode;

  constructor({ code, message }: ApiErrorBody) {
    super(message);
    this.code = code;
  }
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  return typeof value === "object" && value !== null && "code" in value && "message" in value;
}

async function send(method: string, path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("The board server is not reachable.");
  }
  const text = await response.text();
  const json: unknown = text === "" ? undefined : JSON.parse(text);
  if (!response.ok) {
    throw new ApiError(isErrorBody(json) ? json : { code: "internal", message: `The server answered ${response.status}.` });
  }
  return json;
}

export const api = {
  create: async (input: CreateTicketRequest) => (await send("POST", "/api/tickets", input)) as CreatedTicketDto,
  update: async (id: TicketId, input: UpdateTicketRequest) =>
    (await send("PATCH", `/api/tickets/${id}`, input)) as TicketContentDto,
  move: async (id: TicketId, phase: PhaseName) => {
    await send("POST", `/api/tickets/${id}/move`, { phase });
  },
  unflag: async (id: TicketId) => {
    await send("POST", `/api/tickets/${id}/unflag`, {});
  },
  stop: async (id: TicketId) => {
    await send("POST", `/api/tickets/${id}/stop`, {});
  },
};

export function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.charAt(0).toUpperCase() + message.slice(1);
}
