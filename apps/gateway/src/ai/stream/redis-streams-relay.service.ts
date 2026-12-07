import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { RedisFactory } from '@libs/common/databases/redis/redis.factory';

export interface StreamEvent {
  id: string;
  type: string;
  data: unknown;
}

export interface StreamReader {
  readNext(jobId: string, afterId: string): Promise<StreamEvent[]>;
  close(): void;
}

const BLOCK_MS = 10_000;

@Injectable()
export class RedisStreamsRelayService implements OnModuleDestroy {
  private readonly redis: Redis = RedisFactory.createRedisClient();
  private readonly activeReaders = new Set<Redis>();

  onModuleDestroy(): void {
    for (const readerClient of this.activeReaders) {
      readerClient.disconnect();
    }
    this.activeReaders.clear();
    this.redis.disconnect();
  }

  streamKey(jobId: string): string {
    return `ai:job:${jobId}:events`;
  }

  createReader(): StreamReader {
    const client = this.redis.duplicate();
    this.activeReaders.add(client);
    let closed = false;

    return {
      readNext: (jobId: string, afterId: string): Promise<StreamEvent[]> => {
        if (closed) {
          return Promise.resolve([]);
        }
        return this.readWithClient(client, jobId, afterId);
      },
      close: (): void => {
        if (closed) {
          return;
        }
        closed = true;
        this.activeReaders.delete(client);
        client.disconnect();
      },
    };
  }

  readNext(jobId: string, afterId: string): Promise<StreamEvent[]> {
    return this.readWithClient(this.redis, jobId, afterId);
  }

  private async readWithClient(
    client: Redis,
    jobId: string,
    afterId: string,
  ): Promise<StreamEvent[]> {
    const result = await client.xread(
      'BLOCK',
      BLOCK_MS,
      'STREAMS',
      this.streamKey(jobId),
      afterId,
    );

    if (!result) {
      return [];
    }

    const [, entries] = result[0];
    return entries.map(([id, fields]) => {
      const record = this.fieldsToRecord(fields);
      return {
        id,
        type: record.type ?? 'token',
        data:
          record.data === undefined
            ? undefined
            : this.tryParseJson(record.data),
      };
    });
  }

  private fieldsToRecord(fields: string[]): Record<string, string> {
    const record: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) {
      record[fields[i]] = fields[i + 1];
    }
    return record;
  }

  private tryParseJson(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
}
