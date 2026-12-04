import type { JobRequest } from 'gdc-common-utils-ts/models/confidential-job';
import type { Worker } from '../worker';
import { getTenantVaultId } from '../utils/tenant';
import type { IAsyncResponseStore } from './async-response-store.mem';
import { QueueCipher } from './queue-cipher';

export interface QueueAdapter {
  addJob(jobName: string, request: JobRequest, priority?: number): Promise<void>;
}

/** A backend receives only opaque authenticated bytes and scheduling priority. */
export interface QueueStorage {
  enqueue(envelope: Buffer, priority: number): void | Promise<void>;
  dequeue(): Buffer | undefined | Promise<Buffer | undefined>;
  readonly size: number | Promise<number>;
}

const JOB_CONTEXT = 'gateway-async-job';
const POLL_INTERVAL_MS = 50;

/** Applies the same encryption before any storage backend can see the job. */
export class EncryptedJobQueue implements QueueAdapter {
  private readonly cipher = new QueueCipher<{ name: string; request: JobRequest }>();
  private readonly interval: ReturnType<typeof setInterval>;
  private running = 0;
  private reading = false;

  constructor(
    private readonly storage: QueueStorage,
    private readonly responseStore: IAsyncResponseStore,
    private readonly worker: Pick<Worker, 'process'>,
  ) {
    this.interval = setInterval(() => { void this.processNext(); }, POLL_INTERVAL_MS);
  }

  async addJob(jobName: string, request: JobRequest, priority = 10): Promise<void> {
    await this.storage.enqueue(this.cipher.seal({ name: jobName, request }, JOB_CONTEXT), priority);
  }

  private async processNext(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    let envelope: Buffer | undefined;
    try {
      envelope = await this.storage.dequeue();
    } catch {
      console.error('Queued job could not be read.');
    } finally {
      this.reading = false;
    }
    if (!envelope) return;

    this.running++;
    try {
      const job = this.cipher.open(envelope, JOB_CONTEXT);
      const thid = job.request.content?.thid;
      if (!thid) {
        console.error('Queued job is missing its thread identifier.');
        return;
      }
      try {
        const result = await this.worker.process(job.name, job.request);
        const vaultId = job.request.tenantId === 'host'
          ? 'host'
          : getTenantVaultId(job.request.sector!, job.request.tenantId!);
        this.responseStore.set(thid, {
          status: 'COMPLETED',
          vaultId,
          result,
          contentType: job.request.contentType,
        });
      } catch {
        console.error('Queued job processing failed.');
        this.responseStore.set(thid, {
          status: 'FAILED',
          result: JSON.stringify({ error: 'Gateway operation failed.' }),
        });
      }
    } catch {
      console.error('Queued job envelope could not be processed.');
    } finally {
      this.running--;
    }
  }

  stop(): void {
    clearInterval(this.interval);
  }

  /** Waits until pending and already dispatched work has finished. */
  async waitForEmptyQueue(): Promise<void> {
    while (await this.storage.size || this.reading || this.running) {
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }
}
