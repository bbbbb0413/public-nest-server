import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Logger,
  NotFoundException,
  Param,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { Session } from '@libs/shared-kernel';
import { GatewayAuthGuard } from '../../auth/gateway-auth.guard';
import { JobStoreService } from '../job/job-store.service';
import { RedisStreamsRelayService } from './redis-streams-relay.service';

interface AuthenticatedRequest extends Request {
  session: Session;
}

const TERMINAL_EVENT_TYPES = new Set(['done', 'error']);

export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
export const STREAM_IDLE_TIMEOUT_ERROR =
  '작업 응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.';
export const STREAM_JOB_EXPIRED_ERROR =
  '작업이 만료되었거나 찾을 수 없습니다.';
export const STREAM_INTERNAL_ERROR = '스트림 연결 중 오류가 발생했습니다.';

export function resolveIdleTimeoutMs(
  raw: string | undefined = process.env.SSE_IDLE_TIMEOUT_MS,
): number {
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return parsed;
}

@ApiTags('ai')
@ApiBearerAuth('jwt')
@UseGuards(GatewayAuthGuard)
@Controller('ai/jobs')
export class JobStreamController {
  private readonly logger = new Logger(JobStreamController.name);

  constructor(
    private readonly jobStore: JobStoreService,
    private readonly relay: RedisStreamsRelayService,
  ) {}

  @Get(':jobId/stream')
  @ApiOperation({
    summary: '잡 결과 SSE 구독 (Redis Streams 릴레이, Last-Event-ID 재생 지원)',
  })
  async stream(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @Param('jobId') jobId: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Promise<void> {
    const job = await this.jobStore.getJob(jobId);
    if (!job) {
      throw new NotFoundException('존재하지 않거나 만료된 잡입니다.');
    }
    if (job.userId !== req.session.uuid) {
      throw new ForbiddenException('본인이 발행한 잡만 구독할 수 있습니다.');
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const idleTimeoutMs = resolveIdleTimeoutMs();
    const reader = this.relay.createReader();

    let stopped = false;
    const onClose = (): void => {
      stopped = true;
      reader.close();
    };
    req.on('close', onClose);

    let lastId = lastEventId ?? '0';
    let lastActivityAt = Date.now();

    try {
      while (!stopped) {
        const events = await reader.readNext(jobId, lastId);

        if (events.length === 0) {
          if (stopped) {
            break;
          }

          const latestJob = await this.jobStore.getJob(jobId);
          if (stopped) {
            break;
          }

          if (!latestJob) {
            res.write(
              `data: ${JSON.stringify({ type: 'error', data: STREAM_JOB_EXPIRED_ERROR })}\n\n`,
            );
            stopped = true;
            break;
          }

          if (latestJob.status === 'cancelled') {
            res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
            stopped = true;
            break;
          }

          if (Date.now() - lastActivityAt >= idleTimeoutMs) {
            res.write(
              `data: ${JSON.stringify({ type: 'error', data: STREAM_IDLE_TIMEOUT_ERROR })}\n\n`,
            );
            stopped = true;
            break;
          }

          res.write(': keep-alive\n\n');
          continue;
        }

        lastActivityAt = Date.now();

        for (const event of events) {
          if (stopped) {
            break;
          }
          lastId = event.id;
          res.write(
            `id: ${event.id}\ndata: ${JSON.stringify({ type: event.type, data: event.data })}\n\n`,
          );

          if (TERMINAL_EVENT_TYPES.has(event.type)) {
            stopped = true;
            break;
          }
        }
      }
    } catch (err) {
      if (!stopped) {
        this.logger.error(
          `SSE 스트림 릴레이 중 오류 발생 (jobId=${jobId})`,
          err instanceof Error ? err.stack : String(err),
        );
        if (!res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({ type: 'error', data: STREAM_INTERNAL_ERROR })}\n\n`,
          );
        }
      }
    } finally {
      req.off('close', onClose);
      reader.close();
      if (!res.writableEnded) {
        res.end();
      }
    }
  }
}
