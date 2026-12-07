import { EventEmitter } from 'events';
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { RedisFactory } from '@libs/common/databases/redis/redis.factory';
import { Session } from '@libs/shared-kernel';
import { AiJobMeta, JobStoreService } from '../job/job-store.service';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  JobStreamController,
  resolveIdleTimeoutMs,
  STREAM_IDLE_TIMEOUT_ERROR,
  STREAM_INTERNAL_ERROR,
  STREAM_JOB_EXPIRED_ERROR,
} from './job-stream.controller';
import {
  RedisStreamsRelayService,
  StreamReader,
} from './redis-streams-relay.service';

interface MockRequest extends EventEmitter {
  session: Session;
}

interface MockResponse {
  headers: Record<string, string>;
  chunks: string[];
  writableEnded: boolean;
  setHeader: jest.Mock;
  flushHeaders: jest.Mock;
  write: jest.Mock;
  end: jest.Mock;
}

function createMockSession(uuid = 'user-uuid-123'): Session {
  return Session.create({
    id: 'session-123',
    uuid,
    nickName: 'Tester',
    gameDbId: 1,
    database: 'game_db',
  });
}

function createMockRequest(uuid = 'user-uuid-123'): MockRequest {
  const emitter = new EventEmitter() as MockRequest;
  emitter.session = createMockSession(uuid);
  return emitter;
}

function createMockResponse(): MockResponse {
  const res: MockResponse = {
    headers: {},
    chunks: [],
    writableEnded: false,
    setHeader: jest.fn((key: string, value: string) => {
      res.headers[key] = value;
    }),
    flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => {
      res.chunks.push(chunk);
      return true;
    }),
    end: jest.fn(() => {
      res.writableEnded = true;
    }),
  };
  return res;
}

function createJobMeta(overrides: Partial<AiJobMeta> = {}): AiJobMeta {
  return {
    jobId: 'job-123',
    userId: 'user-uuid-123',
    type: 'rag.ask',
    status: 'processing',
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

describe('JobStreamController', () => {
  let controller: JobStreamController;
  let mockJobStore: { getJob: jest.Mock };
  let mockRelay: { createReader: jest.Mock };
  let mockReader: { readNext: jest.Mock; close: jest.Mock };
  let originalIdleTimeoutEnv: string | undefined;

  beforeEach(() => {
    originalIdleTimeoutEnv = process.env.SSE_IDLE_TIMEOUT_MS;
    delete process.env.SSE_IDLE_TIMEOUT_MS;

    mockReader = {
      readNext: jest.fn(),
      close: jest.fn(),
    };
    mockJobStore = {
      getJob: jest.fn(),
    };
    mockRelay = {
      createReader: jest.fn().mockReturnValue(mockReader as StreamReader),
    };

    controller = new JobStreamController(
      mockJobStore as unknown as JobStoreService,
      mockRelay as unknown as RedisStreamsRelayService,
    );
  });

  afterEach(() => {
    if (originalIdleTimeoutEnv === undefined) {
      delete process.env.SSE_IDLE_TIMEOUT_MS;
    } else {
      process.env.SSE_IDLE_TIMEOUT_MS = originalIdleTimeoutEnv;
    }
    jest.restoreAllMocks();
  });

  describe('접근 제어', () => {
    it('존재하지 않거나 만료된 잡이면 NotFoundException(404)을 던진다', async () => {
      mockJobStore.getJob.mockResolvedValueOnce(null);
      const req = createMockRequest();
      const res = createMockResponse();

      await expect(
        controller.stream(
          req as unknown as Request & { session: Session },
          res as unknown as Response,
          'job-missing',
        ),
      ).rejects.toThrow(NotFoundException);

      expect(mockRelay.createReader).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
    });

    it('타인의 잡을 구독하려 하면 ForbiddenException(403)을 던진다', async () => {
      mockJobStore.getJob.mockResolvedValueOnce(
        createJobMeta({ userId: 'other-user' }),
      );
      const req = createMockRequest('user-uuid-123');
      const res = createMockResponse();

      await expect(
        controller.stream(
          req as unknown as Request & { session: Session },
          res as unknown as Response,
          'job-123',
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(mockRelay.createReader).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
    });
  });

  describe('정상 스트림 수신 및 종료', () => {
    it('session -> token -> done 이벤트를 SSE로 기록하고 Last-Event-ID 전달 후 리소스를 정리한다', async () => {
      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());
      mockReader.readNext
        .mockResolvedValueOnce([
          { id: '100-0', type: 'session', data: { sessionId: 'sess-1' } },
          { id: '100-1', type: 'token', data: '안녕' },
        ])
        .mockResolvedValueOnce([{ id: '100-2', type: 'done', data: undefined }]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
        '99-0',
      );

      expect(res.headers).toEqual({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      expect(res.flushHeaders).toHaveBeenCalledTimes(1);
      expect(mockRelay.createReader).toHaveBeenCalledTimes(1);
      expect(mockReader.readNext).toHaveBeenNthCalledWith(1, 'job-123', '99-0');
      expect(mockReader.readNext).toHaveBeenNthCalledWith(2, 'job-123', '100-1');
      expect(res.chunks).toEqual([
        'id: 100-0\ndata: {"type":"session","data":{"sessionId":"sess-1"}}\n\n',
        'id: 100-1\ndata: {"type":"token","data":"안녕"}\n\n',
        'id: 100-2\ndata: {"type":"done"}\n\n',
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(req.listenerCount('close')).toBe(0);
    });

    it('Last-Event-ID 헤더가 없으면 초기 afterId로 "0"을 전달한다', async () => {
      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());
      mockReader.readNext.mockResolvedValueOnce([
        { id: '1-0', type: 'done', data: undefined },
      ]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(mockReader.readNext).toHaveBeenCalledWith('job-123', '0');
      expect(res.chunks).toEqual(['id: 1-0\ndata: {"type":"done"}\n\n']);
    });

    it('스트림에서 error 터미널 이벤트를 수신하면 해당 이벤트까지만 기록하고 즉시 스트림을 종료한다', async () => {
      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());
      mockReader.readNext.mockResolvedValueOnce([
        { id: '1-0', type: 'token', data: '부분 응답' },
        { id: '1-1', type: 'error', data: '워커 내부 오류' },
        { id: '1-2', type: 'token', data: '무시되어야 하는 이벤트' },
      ]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        'id: 1-0\ndata: {"type":"token","data":"부분 응답"}\n\n',
        'id: 1-1\ndata: {"type":"error","data":"워커 내부 오류"}\n\n',
      ]);
      expect(mockReader.readNext).toHaveBeenCalledTimes(1);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('두 개 이상의 동시 SSE 요청이 각각 독립된 StreamReader를 할당받아 상호 블로킹 없이 완료된다', async () => {
      const reader1: { readNext: jest.Mock; close: jest.Mock } = {
        readNext: jest.fn(),
        close: jest.fn(),
      };
      const reader2: { readNext: jest.Mock; close: jest.Mock } = {
        readNext: jest.fn(),
        close: jest.fn(),
      };
      mockRelay.createReader
        .mockReturnValueOnce(reader1)
        .mockReturnValueOnce(reader2);

      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ jobId: 'job-1' }))
        .mockResolvedValueOnce(createJobMeta({ jobId: 'job-2' }));

      let releaseJob1:
        | ((events: { id: string; type: string; data: unknown }[]) => void)
        | undefined;
      reader1.readNext.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseJob1 = resolve;
          }),
      );
      reader2.readNext.mockResolvedValueOnce([
        { id: '2-0', type: 'done', data: undefined },
      ]);

      const req1 = createMockRequest();
      const res1 = createMockResponse();
      const req2 = createMockRequest();
      const res2 = createMockResponse();

      const stream1 = controller.stream(
        req1 as unknown as Request & { session: Session },
        res1 as unknown as Response,
        'job-1',
      );
      const stream2 = controller.stream(
        req2 as unknown as Request & { session: Session },
        res2 as unknown as Response,
        'job-2',
      );

      // job-1이 블로킹 대기 중인 상태에서도 job-2가 독립적으로 완료되어야 한다.
      await stream2;
      expect(res2.chunks).toEqual(['id: 2-0\ndata: {"type":"done"}\n\n']);
      expect(reader2.close).toHaveBeenCalledTimes(1);
      expect(reader1.close).not.toHaveBeenCalled();

      releaseJob1?.([{ id: '1-0', type: 'done', data: undefined }]);
      await stream1;
      expect(res1.chunks).toEqual(['id: 1-0\ndata: {"type":"done"}\n\n']);
      expect(reader1.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('하트비트 및 유휴 타임아웃', () => {
    it('빈 읽기 시 잡이 활성 상태이고 유휴 타임아웃 이내면 keep-alive 주석 하트비트를 전송한다', async () => {
      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }));
      mockReader.readNext
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: '1-0', type: 'done', data: undefined }]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        ': keep-alive\n\n',
        'id: 1-0\ndata: {"type":"done"}\n\n',
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('빈 읽기 시 잡이 queued 상태이고 유휴 타임아웃 이내면 keep-alive 주석 하트비트를 전송하고 폴링을 계속한다', async () => {
      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'queued' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'queued' }));
      mockReader.readNext
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: '1-0', type: 'done', data: undefined }]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        ': keep-alive\n\n',
        'id: 1-0\ndata: {"type":"done"}\n\n',
      ]);
      expect(mockReader.readNext).toHaveBeenCalledTimes(2);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('마지막 활동 시각으로부터 유휴 타임아웃 이상 경과하면 error 이벤트를 전송하고 종료한다', async () => {
      process.env.SSE_IDLE_TIMEOUT_MS = '30000';
      let now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);

      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }));
      mockReader.readNext.mockImplementationOnce(() => {
        now += 30_000;
        return Promise.resolve([]);
      });

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        `data: ${JSON.stringify({ type: 'error', data: STREAM_IDLE_TIMEOUT_ERROR })}\n\n`,
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('전체 경과 시간이 유휴 타임아웃을 넘겨도 중간 이벤트 수신으로 활동 시각이 갱신되면 정상 완료된다', async () => {
      process.env.SSE_IDLE_TIMEOUT_MS = '30000';
      let now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);

      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }));

      mockReader.readNext
        // t = +20s: 빈 읽기 -> 타임아웃(30s) 미만이므로 keep-alive
        .mockImplementationOnce(() => {
          now += 20_000;
          return Promise.resolve([]);
        })
        // t = +25s: 토큰 수신 -> lastActivityAt이 t=+25s로 리셋됨
        .mockImplementationOnce(() => {
          now += 5_000;
          return Promise.resolve([
            { id: '1-0', type: 'token', data: 'chunk-1' },
          ]);
        })
        // t = +45s (총 45s > 30s, 하지만 마지막 이벤트로부터 20s < 30s): 빈 읽기 -> keep-alive
        .mockImplementationOnce(() => {
          now += 20_000;
          return Promise.resolve([]);
        })
        // t = +50s: done 이벤트 수신
        .mockImplementationOnce(() => {
          now += 5_000;
          return Promise.resolve([
            { id: '1-1', type: 'done', data: undefined },
          ]);
        });

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        ': keep-alive\n\n',
        'id: 1-0\ndata: {"type":"token","data":"chunk-1"}\n\n',
        ': keep-alive\n\n',
        'id: 1-1\ndata: {"type":"done"}\n\n',
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('progress 이벤트가 유휴 타임아웃 이내 간격으로 지속 수신되면 전체 경과 시간이 타임아웃을 넘겨도 정상 완료된다', async () => {
      process.env.SSE_IDLE_TIMEOUT_MS = '30000';
      let now = 2_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);

      mockJobStore.getJob
        .mockResolvedValueOnce(
          createJobMeta({ type: 'knowledge.ingest', status: 'processing' }),
        )
        .mockResolvedValueOnce(
          createJobMeta({ type: 'knowledge.ingest', status: 'processing' }),
        );

      mockReader.readNext
        // t = +20s: progress 이벤트 수신 -> 활동 시각 리셋
        .mockImplementationOnce(() => {
          now += 20_000;
          return Promise.resolve([
            {
              id: '1-0',
              type: 'progress',
              data: { step: 'embed', progress: 60 },
            },
          ]);
        })
        // t = +45s (총 45s > 30s, 직전 progress로부터 25s < 30s): 빈 읽기 -> keep-alive
        .mockImplementationOnce(() => {
          now += 25_000;
          return Promise.resolve([]);
        })
        // t = +48s: done 이벤트 수신
        .mockImplementationOnce(() => {
          now += 3_000;
          return Promise.resolve([
            { id: '1-1', type: 'done', data: undefined },
          ]);
        });

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        'id: 1-0\ndata: {"type":"progress","data":{"step":"embed","progress":60}}\n\n',
        ': keep-alive\n\n',
        'id: 1-1\ndata: {"type":"done"}\n\n',
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });
  });

  describe('잡 취소 및 만료 감지', () => {
    it('빈 읽기 시 잡 상태가 cancelled이면 done 이벤트를 전송하고 스트림을 종료한다', async () => {
      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'cancelled' }));
      mockReader.readNext.mockResolvedValueOnce([]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual(['data: {"type":"done"}\n\n']);
      expect(mockReader.readNext).toHaveBeenCalledTimes(1);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('빈 읽기 시 잡 메타가 만료되어 null이 반환되면 error 이벤트를 전송하고 스트림을 종료한다', async () => {
      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(null);
      mockReader.readNext.mockResolvedValueOnce([]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        `data: ${JSON.stringify({ type: 'error', data: STREAM_JOB_EXPIRED_ERROR })}\n\n`,
      ]);
      expect(mockReader.readNext).toHaveBeenCalledTimes(1);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });
  });

  describe('클라이언트 연결 종료 및 장애 처리', () => {
    it('클라이언트 연결 종료 시 즉시 reader.close()를 호출하고 readNext reject를 에러 이벤트 없이 조용히 정리한다', async () => {
      const loggerSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());

      let rejectRead: ((err: Error) => void) | undefined;
      mockReader.readNext.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject;
          }),
      );
      mockReader.close.mockImplementation(() => {
        if (rejectRead) {
          const trigger = rejectRead;
          rejectRead = undefined;
          trigger(new Error('Connection is closed.'));
        }
      });

      const req = createMockRequest();
      const res = createMockResponse();

      const streamPromise = controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      // readNext가 블로킹 대기 중인 시점에 클라이언트 연결 종료 이벤트 발생
      await Promise.resolve();
      req.emit('close');

      await streamPromise;

      expect(mockReader.close).toHaveBeenCalled();
      expect(res.chunks).toEqual([]);
      expect(loggerSpy).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(req.listenerCount('close')).toBe(0);
    });

    it('스트림 진행 중 예기치 못한 Redis 오류가 발생하면 로깅 후 error 이벤트를 전송하고 안전하게 종료한다', async () => {
      const loggerSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());
      mockReader.readNext.mockRejectedValueOnce(new Error('ECONNRESET'));

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(loggerSpy).toHaveBeenCalledTimes(1);
      expect(res.chunks).toEqual([
        `data: ${JSON.stringify({ type: 'error', data: STREAM_INTERNAL_ERROR })}\n\n`,
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(req.listenerCount('close')).toBe(0);
    });

    it('이미 응답이 종료된(writableEnded=true) 상태에서 오류가 발생하면 추가 쓰기 및 res.end()를 호출하지 않는다', async () => {
      const loggerSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());
      const req = createMockRequest();
      const res = createMockResponse();
      mockReader.readNext.mockImplementationOnce(() => {
        res.writableEnded = true;
        return Promise.reject(new Error('ECONNRESET'));
      });

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(loggerSpy).toHaveBeenCalledTimes(1);
      expect(res.write).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
      expect(mockReader.close).toHaveBeenCalledTimes(1);
    });

    it('빈 읽기 후 jobStore.getJob 조회 도중 클라이언트가 연결을 종료하면 추가 쓰기 없이 조용히 정리한다', async () => {
      const loggerSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      let resolveLatestJob: ((job: AiJobMeta | null) => void) | undefined;
      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLatestJob = resolve;
            }),
        );
      mockReader.readNext.mockResolvedValueOnce([]);

      const req = createMockRequest();
      const res = createMockResponse();

      const streamPromise = controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      // getJob 조회 대기 시점에 클라이언트 종료 이벤트 발생
      await Promise.resolve();
      await Promise.resolve();
      req.emit('close');
      resolveLatestJob?.(createJobMeta({ status: 'processing' }));

      await streamPromise;

      expect(res.chunks).toEqual([]);
      expect(loggerSpy).not.toHaveBeenCalled();
      expect(mockReader.close).toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(req.listenerCount('close')).toBe(0);
    });

    it('빈 읽기 후 jobStore.getJob 조회 중 오류가 발생하면 로깅 후 error 이벤트를 전송하고 안전하게 종료한다', async () => {
      const loggerSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockRejectedValueOnce(new Error('Redis store unavailable'));
      mockReader.readNext.mockResolvedValueOnce([]);

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(loggerSpy).toHaveBeenCalledTimes(1);
      expect(res.chunks).toEqual([
        `data: ${JSON.stringify({ type: 'error', data: STREAM_INTERNAL_ERROR })}\n\n`,
      ]);
      expect(mockReader.close).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(req.listenerCount('close')).toBe(0);
    });
  });

  describe('resolveIdleTimeoutMs 환경변수 파싱', () => {
    it.each([
      undefined,
      '',
      '   ',
      '0',
      '-10',
      '-5',
      'abc',
      'invalid',
      '12.5',
      'Infinity',
      'NaN',
    ])(
      '비유효 값(%s)일 때 기본값 120_000ms로 폴백한다',
      (rawValue) => {
        expect(resolveIdleTimeoutMs(rawValue)).toBe(DEFAULT_IDLE_TIMEOUT_MS);
        expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(120_000);
      },
    );

    it('양의 정수 문자열이면 해당 밀리초 값을 반환한다', () => {
      expect(resolveIdleTimeoutMs('45000')).toBe(45_000);
      expect(resolveIdleTimeoutMs(' 60000 ')).toBe(60_000);
    });

    it('SSE_IDLE_TIMEOUT_MS가 비유효 값이면 스트림 유휴 타임아웃에 기본값 120_000ms가 적용된다', async () => {
      process.env.SSE_IDLE_TIMEOUT_MS = 'invalid';
      let now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);

      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }))
        .mockResolvedValueOnce(createJobMeta({ status: 'processing' }));

      mockReader.readNext
        // 119_999ms 경과 -> 아직 타임아웃 아님 (keep-alive)
        .mockImplementationOnce(() => {
          now += 119_999;
          return Promise.resolve([]);
        })
        // 1ms 추가 경과(총 120_000ms) -> 타임아웃 에러
        .mockImplementationOnce(() => {
          now += 1;
          return Promise.resolve([]);
        });

      const req = createMockRequest();
      const res = createMockResponse();

      await controller.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      expect(res.chunks).toEqual([
        ': keep-alive\n\n',
        `data: ${JSON.stringify({ type: 'error', data: STREAM_IDLE_TIMEOUT_ERROR })}\n\n`,
      ]);
    });
  });

  describe('RedisStreamsRelayService 연동 격리 및 멱등 종료', () => {
    it('두 개 이상의 동시 SSE 요청이 각각 redis.duplicate() 복제 연결에서 독립적으로 xread를 실행해 상호 블로킹되지 않는다', async () => {
      const baseRedis = {
        xread: jest.fn(),
        disconnect: jest.fn(),
        duplicate: jest.fn(),
      };
      const dup1 = {
        xread: jest.fn(),
        disconnect: jest.fn(),
      };
      const dup2 = {
        xread: jest.fn(),
        disconnect: jest.fn(),
      };
      baseRedis.duplicate
        .mockReturnValueOnce(dup1 as unknown as Redis)
        .mockReturnValueOnce(dup2 as unknown as Redis);

      jest
        .spyOn(RedisFactory, 'createRedisClient')
        .mockReturnValue(baseRedis as unknown as Redis);

      const realRelay = new RedisStreamsRelayService();
      const integratedController = new JobStreamController(
        mockJobStore as unknown as JobStoreService,
        realRelay,
      );

      mockJobStore.getJob
        .mockResolvedValueOnce(createJobMeta({ jobId: 'job-a' }))
        .mockResolvedValueOnce(createJobMeta({ jobId: 'job-b' }));

      let releaseDup1:
        | ((
            value: [string, [string, string[]][]][],
          ) => void)
        | undefined;
      dup1.xread.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseDup1 = resolve;
          }),
      );
      dup2.xread.mockResolvedValueOnce([
        ['ai:job:job-b:events', [['2-0', ['type', 'done']]]],
      ]);

      const req1 = createMockRequest();
      const res1 = createMockResponse();
      const req2 = createMockRequest();
      const res2 = createMockResponse();

      const stream1 = integratedController.stream(
        req1 as unknown as Request & { session: Session },
        res1 as unknown as Response,
        'job-a',
      );
      const stream2 = integratedController.stream(
        req2 as unknown as Request & { session: Session },
        res2 as unknown as Response,
        'job-b',
      );

      // dup1이 BLOCK 대기 중인 상태에서도 dup2는 독립 연결로 먼저 완료된다.
      await stream2;

      expect(baseRedis.duplicate).toHaveBeenCalledTimes(2);
      expect(baseRedis.xread).not.toHaveBeenCalled();
      expect(dup2.xread).toHaveBeenCalledWith(
        'BLOCK',
        10_000,
        'STREAMS',
        'ai:job:job-b:events',
        '0',
      );
      expect(res2.chunks).toEqual(['id: 2-0\ndata: {"type":"done"}\n\n']);
      expect(dup2.disconnect).toHaveBeenCalledTimes(1);
      expect(dup1.disconnect).not.toHaveBeenCalled();

      releaseDup1?.([['ai:job:job-a:events', [['1-0', ['type', 'done']]]]]);
      await stream1;

      expect(dup1.xread).toHaveBeenCalledWith(
        'BLOCK',
        10_000,
        'STREAMS',
        'ai:job:job-a:events',
        '0',
      );
      expect(res1.chunks).toEqual(['id: 1-0\ndata: {"type":"done"}\n\n']);
      expect(dup1.disconnect).toHaveBeenCalledTimes(1);
    });

    it('클라이언트 종료 시 onClose와 finally에서 reader.close()가 중복 호출되어도 복제 연결의 disconnect()는 1회만 호출되고 에러 이벤트 없이 종료된다', async () => {
      const loggerSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      let rejectXread: ((err: Error) => void) | undefined;
      const dup = {
        xread: jest.fn(
          () =>
            new Promise((_resolve, reject) => {
              rejectXread = reject;
            }),
        ),
        disconnect: jest.fn(() => {
          if (rejectXread) {
            const trigger = rejectXread;
            rejectXread = undefined;
            trigger(new Error('Connection is closed.'));
          }
        }),
      };
      const baseRedis = {
        xread: jest.fn(),
        disconnect: jest.fn(),
        duplicate: jest.fn().mockReturnValue(dup as unknown as Redis),
      };

      jest
        .spyOn(RedisFactory, 'createRedisClient')
        .mockReturnValue(baseRedis as unknown as Redis);

      const realRelay = new RedisStreamsRelayService();
      const integratedController = new JobStreamController(
        mockJobStore as unknown as JobStoreService,
        realRelay,
      );

      mockJobStore.getJob.mockResolvedValueOnce(createJobMeta());

      const req = createMockRequest();
      const res = createMockResponse();

      const streamPromise = integratedController.stream(
        req as unknown as Request & { session: Session },
        res as unknown as Response,
        'job-123',
      );

      await Promise.resolve();
      req.emit('close');

      await streamPromise;

      expect(dup.disconnect).toHaveBeenCalledTimes(1);
      expect(res.chunks).toEqual([]);
      expect(loggerSpy).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(req.listenerCount('close')).toBe(0);

      // 이미 종료된 리더는 onModuleDestroy 시 중복 disconnect되지 않아야 한다.
      realRelay.onModuleDestroy();
      expect(dup.disconnect).toHaveBeenCalledTimes(1);
      expect(baseRedis.disconnect).toHaveBeenCalledTimes(1);
    });
  });
});
