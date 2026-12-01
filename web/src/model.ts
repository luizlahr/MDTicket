import type { BoardDto as ServerBoardDto } from "../../src/server/dto.ts";
import type { TicketId } from "../../src/core/types.ts";

export type {
  ApiErrorBody,
  ApiErrorCode,
  CreateTicketRequest,
  CreatedTicketDto,
  JobDto,
  ReviewRoundDto,
  TicketContentDto,
  TicketDto,
  TicketPatch,
  UpdateTicketRequest,
} from "../../src/server/dto.ts";
export type {
  InvalidTicket,
  JobEvent,
  PhaseName,
  PullRequest,
  Risk,
  RiskLevel,
  ReviewStatus,
  RunStatus,
  TicketId,
  TicketKind,
  TicketMode,
} from "../../src/core/types.ts";

export type BoardDto = Omit<ServerBoardDto, "queue"> & { readonly queue?: readonly TicketId[] };
