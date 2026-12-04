// Flow contract: reuse shared test fixtures and canonical types; do not introduce duplicated literals.
import { jest } from '@jest/globals';
import { testCreateCustomerJobRequestProfessionalOnboarding } from '../../data/customer-onboarding.data';
import { AsyncResponseStoreMem, EncryptedAsyncResponseStore } from '../../../adapters/async-response-store.mem';
import { EncryptedJobQueue, type QueueStorage } from '../../../adapters/queue';
import { QueueAdapterMem } from '../../../adapters/queue-mem';
import type { Worker } from '../../../worker';

describe('async job confidentiality in memory', () => {
  const request = testCreateCustomerJobRequestProfessionalOnboarding;
  const thid = request.content!.thid!;
  const jobName = 'queue-confidentiality-test';

  it('stores an authenticated ciphertext and delivers the original job only to the worker', async () => {
    jest.useFakeTimers();
    const worker = { process: jest.fn<Worker['process']>().mockResolvedValue('response') };
    const responses = new AsyncResponseStoreMem();
    const queue = new QueueAdapterMem(responses, worker as unknown as Worker);
    try {
      await queue.addJob(jobName, request);
      // Read the backing state to distinguish encryption from transport-only encryption.
      const pending = JSON.stringify(queue);
      expect(pending).not.toContain(jobName);
      expect(pending).not.toContain(thid);
      await jest.advanceTimersByTimeAsync(50);
      expect(worker.process).toHaveBeenCalledWith(jobName, request);
      expect(responses.get(thid)?.result).toBe('response');
    } finally {
      queue.stop();
      jest.useRealTimers();
    }
  });

  it('sends only ciphertext to a different adapter and rejects modified messages before processing', async () => {
    jest.useFakeTimers();
    const worker = { process: jest.fn<Worker['process']>().mockResolvedValue('response') };
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const frames: Buffer[] = [];
    const storage: QueueStorage = {
      get size() { return frames.length; },
      enqueue: async envelope => { frames.push(envelope); },
      dequeue: async () => frames.shift(),
    };
    const responses = new AsyncResponseStoreMem();
    const queue = new EncryptedJobQueue(storage, responses, worker);
    try {
      await queue.addJob(jobName, request);
      await queue.addJob(jobName, request);
      expect(frames[0]).not.toEqual(frames[1]);
      for (const frame of frames) {
        expect(frame.includes(jobName)).toBe(false);
        expect(frame.includes(thid)).toBe(false);
      }
      frames[0][frames[0].length - 1] ^= 1;
      await jest.advanceTimersByTimeAsync(50);
      expect(worker.process).not.toHaveBeenCalled();
      expect(responses.get(thid)).toBeUndefined();
      await jest.advanceTimersByTimeAsync(50);
      expect(worker.process).toHaveBeenCalledWith(jobName, request);
      expect(responses.get(thid)?.result).toBe('response');
    } finally {
      queue.stop();
      errors.mockRestore();
      jest.useRealTimers();
    }
  });

  it('keeps legacy JSON results and authorization metadata encrypted between polls', () => {
    const responses = new AsyncResponseStoreMem();
    const result = { status: 'COMPLETED', vaultId: 'test-vault', result: '{"error":"private-details"}' } as const;
    responses.set(thid, result);
    const backing = (responses as unknown as { store: Map<string, unknown> }).store;
    expect(JSON.stringify([...backing.values()])).not.toContain('private-details');
    expect(JSON.stringify([...backing.values()])).not.toContain('test-vault');
    expect(responses.get(thid)).toEqual(result);
  });
  it('rejects a stored response copied to a different polling thread', () => {
    const backing = new Map<string, Buffer>();
    const responses = new EncryptedAsyncResponseStore(backing);
    const otherThread = request.id;
    responses.set(thid, { status: 'COMPLETED', result: 'response' });
    backing.set(otherThread, backing.get(thid)!);
    expect(responses.get(otherThread)).toBeUndefined();
    expect(responses.get(thid)?.result).toBe('response');
  });

});
