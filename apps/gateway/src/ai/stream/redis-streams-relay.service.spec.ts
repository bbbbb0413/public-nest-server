import { Redis } from 'ioredis';
import { RedisFactory } from '@libs/common/databases/redis/redis.factory';
import {
  RedisStreamsRelayService,
  StreamReader,
} from './redis-streams-relay.service';

interface MockRedisClient {
  xread: jest.Mock;
  disconnect: jest.Mock;
  duplicate: jest.Mock;
}

function createMockRedisClient(): MockRedisClient {
  return {
    xread: jest.fn(),
    disconnect: jest.fn(),
    duplicate: jest.fn(),
  };
}

describe('RedisStreamsRelayService', () => {
  let service: RedisStreamsRelayService;
  let baseRedis: MockRedisClient;

  beforeEach(() => {
    baseRedis = createMockRedisClient();
    jest
      .spyOn(RedisFactory, 'createRedisClient')
      .mockReturnValue(baseRedis as unknown as Redis);
    service = new RedisStreamsRelayService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('createReader', () => {
    it('호출마다 redis.duplicate()로 독립된 복제 연결을 생성해 각각 xread를 수행한다', async () => {
      const dup1 = createMockRedisClient();
      const dup2 = createMockRedisClient();
      baseRedis.duplicate
        .mockReturnValueOnce(dup1 as unknown as Redis)
        .mockReturnValueOnce(dup2 as unknown as Redis);

      dup1.xread.mockResolvedValueOnce([
        ['ai:job:job-1:events', [['1-0', ['type', 'token', 'data', '"hello"']]]],
      ]);
      dup2.xread.mockResolvedValueOnce([
        ['ai:job:job-2:events', [['2-0', ['type', 'progress', 'data', '{"pct":50}']]]],
      ]);

      const reader1: StreamReader = service.createReader();
      const reader2: StreamReader = service.createReader();

      const [events1, events2] = await Promise.all([
        reader1.readNext('job-1', '0'),
        reader2.readNext('job-2', '0'),
      ]);

      expect(baseRedis.duplicate).toHaveBeenCalledTimes(2);
      expect(baseRedis.xread).not.toHaveBeenCalled();
      expect(dup1.xread).toHaveBeenCalledWith(
        'BLOCK',
        10_000,
        'STREAMS',
        'ai:job:job-1:events',
        '0',
      );
      expect(dup2.xread).toHaveBeenCalledWith(
        'BLOCK',
        10_000,
        'STREAMS',
        'ai:job:job-2:events',
        '0',
      );
      expect(events1).toEqual([{ id: '1-0', type: 'token', data: 'hello' }]);
      expect(events2).toEqual([{ id: '2-0', type: 'progress', data: { pct: 50 } }]);
    });

    it('close()는 멱등하게 동작해 중복 호출 시 disconnect()를 1회만 호출한다', () => {
      const dup = createMockRedisClient();
      baseRedis.duplicate.mockReturnValueOnce(dup as unknown as Redis);

      const reader = service.createReader();
      reader.close();
      reader.close();

      expect(dup.disconnect).toHaveBeenCalledTimes(1);
    });

    it('이미 닫힌 리더에서 readNext()를 호출하면 Redis를 호출하지 않고 빈 배열을 반환한다', async () => {
      const dup = createMockRedisClient();
      baseRedis.duplicate.mockReturnValueOnce(dup as unknown as Redis);

      const reader = service.createReader();
      reader.close();

      const events = await reader.readNext('job-1', '0');

      expect(events).toEqual([]);
      expect(dup.xread).not.toHaveBeenCalled();
    });
  });

  describe('onModuleDestroy', () => {
    it('아직 닫히지 않은 활성 리더 연결들과 기본 Redis 연결을 모두 disconnect()한다', () => {
      const dup1 = createMockRedisClient();
      const dup2 = createMockRedisClient();
      const dup3 = createMockRedisClient();
      baseRedis.duplicate
        .mockReturnValueOnce(dup1 as unknown as Redis)
        .mockReturnValueOnce(dup2 as unknown as Redis)
        .mockReturnValueOnce(dup3 as unknown as Redis);

      const reader1 = service.createReader();
      service.createReader();
      service.createReader();

      // reader1은 이미 닫혀 있으므로 onModuleDestroy에서 중복 disconnect되지 않아야 한다.
      reader1.close();
      expect(dup1.disconnect).toHaveBeenCalledTimes(1);

      service.onModuleDestroy();

      expect(dup1.disconnect).toHaveBeenCalledTimes(1);
      expect(dup2.disconnect).toHaveBeenCalledTimes(1);
      expect(dup3.disconnect).toHaveBeenCalledTimes(1);
      expect(baseRedis.disconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe('엔트리 파싱 및 하위 호환 readNext', () => {
    it('JSON 파싱 성공, 일반 문자열 폴백, type 누락 시 기본값 token, data 누락 시 undefined를 처리한다', async () => {
      const dup = createMockRedisClient();
      baseRedis.duplicate.mockReturnValueOnce(dup as unknown as Redis);
      dup.xread.mockResolvedValueOnce([
        [
          'ai:job:job-1:events',
          [
            ['1-0', ['type', 'session', 'data', '{"sessionId":"s1"}']],
            ['1-1', ['type', 'token', 'data', 'plain text']],
            ['1-2', ['data', '"no-type"']],
            ['1-3', ['type', 'done']],
          ],
        ],
      ]);

      const reader = service.createReader();
      const events = await reader.readNext('job-1', '0');

      expect(events).toEqual([
        { id: '1-0', type: 'session', data: { sessionId: 's1' } },
        { id: '1-1', type: 'token', data: 'plain text' },
        { id: '1-2', type: 'token', data: 'no-type' },
        { id: '1-3', type: 'done', data: undefined },
      ]);
    });

    it('xread가 null을 반환하면 빈 배열을 반환한다', async () => {
      const dup = createMockRedisClient();
      baseRedis.duplicate.mockReturnValueOnce(dup as unknown as Redis);
      dup.xread.mockResolvedValueOnce(null);

      const reader = service.createReader();
      const events = await reader.readNext('job-1', '0');

      expect(events).toEqual([]);
    });

    it('기존 readNext()는 기본 Redis 연결로 xread를 위임해 하위 호환성을 유지한다', async () => {
      baseRedis.xread.mockResolvedValueOnce([
        ['ai:job:job-legacy:events', [['10-0', ['type', 'token', 'data', '"hi"']]]],
      ]);

      const events = await service.readNext('job-legacy', '0');

      expect(baseRedis.xread).toHaveBeenCalledWith(
        'BLOCK',
        10_000,
        'STREAMS',
        'ai:job:job-legacy:events',
        '0',
      );
      expect(events).toEqual([{ id: '10-0', type: 'token', data: 'hi' }]);
    });
  });
});
