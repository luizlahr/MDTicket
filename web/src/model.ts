import type { BoardDto as ServerBoardDto, JobDto as ServerJobDto, TicketDto as ServerTicketDto } from "../../src/server/dto.ts";
import type { TicketId } from "../../src/core/types.ts";

export type {
  ApiErrorBody,
  ApiErrorCode,
  CreateTicketRequest,
  CreatedTicketDto,
  ReviewRoundDto,
  TicketContentDto,
  TicketPatch,
  UpdateTicketRequest,
} from "../../src/server/dto.ts";
export type {
  InvalidTicket,
  JobEvent,
  PhaseName,
  ReviewStatus,
  RunStatus,
  TicketId,
  TicketKind,
  TicketMode,
} from "../../src/core/types.ts";

export type RiskLevel = "low" | "medium" | "high" | "extreme";

export interface RiskDto {
  readonly level: RiskLevel;
  readonly note?: string;
}

export interface PrDto {
  readonly url: string;
  readonly number: number;
  readonly merged: boolean;
}

export type JobDto = Omit<ServerJobDto, "risk" | "pr"> & {
  readonly risk?: RiskDto;
  readonly pr?: PrDto;
};

export type TicketDto = Omit<ServerTicketDto, "job"> & { readonly job: JobDto };

export type BoardDto = Omit<ServerBoardDto, "tickets" | "queue"> & {
  readonly tickets: readonly TicketDto[];
  readonly queue?: readonly TicketId[];
};
