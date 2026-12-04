import type { Worker } from '../worker';
import type { IAsyncResponseStore } from './async-response-store.mem';
import { EncryptedJobQueue, type QueueStorage } from './queue';

class QueueStorageMem implements QueueStorage {
  private readonly pending: { envelope: Buffer; priority: number }[] = [];

  get size(): number {
    return this.pending.length;
  }

  enqueue(envelope: Buffer, priority: number): void {
    this.pending.push({ envelope, priority });
    this.pending.sort((a, b) => a.priority - b.priority);
  }

  dequeue(): Buffer | undefined {
    return this.pending.shift()?.envelope;
  }
}

export class QueueAdapterMem extends EncryptedJobQueue {
  constructor(responseStore: IAsyncResponseStore, worker: Pick<Worker, 'process'>) {
    super(new QueueStorageMem(), responseStore, worker);
  }
}
