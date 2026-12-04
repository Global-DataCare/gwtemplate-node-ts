// src/adapters/async-response-store.mem.ts
// Copyright 2025 Antifraud Services Inc. under the Apache License, Version 2.0.

import { QueueCipher } from './queue-cipher';

/**
 * Represents the structure of a stored job result.
 */
export interface StoredJob {
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  vaultId?: string; // The vaultId of the tenant who owns the job
  result?: any; // The encrypted JWE or an error object
  contentType?: string; // The content type of the original request
}

/**
 * Defines the contract for a temporary key-value store used to hold
 * the results of asynchronous operations.
 */
export interface IAsyncResponseStore {
  /**
   * Retrieves a job's status and result by its thread ID.
   * @param thid The unique thread identifier.
   * @returns The stored job object, or undefined if not found.
   */
  get(thid: string): StoredJob | undefined;

  /**
   * Stores a job's status and result.
   * @param thid The unique thread identifier.
   * @param value The job object to store.
   */
  set(thid: string, value: StoredJob): void;

  /**
   * Deletes a job from the store.
   * @param thid The unique thread identifier.
   */
  delete(thid: string): void;
}

/** Low-level response storage can only receive an authenticated envelope. */
type AsyncResponseStorage = Pick<Map<string, Buffer>, 'get' | 'set' | 'delete' | 'clear'>;

export class EncryptedAsyncResponseStore implements IAsyncResponseStore {
  private readonly cipher = new QueueCipher<StoredJob>();

  constructor(private readonly store: AsyncResponseStorage) {}

  public get(thid: string): StoredJob | undefined {
    const envelope = this.store.get(thid);
    if (!envelope) return undefined;
    try {
      return this.cipher.open(envelope, thid);
    } catch {
      console.error('Stored async response envelope could not be authenticated.');
      return undefined;
    }
  }

  public set(thid: string, value: StoredJob): void {
    this.store.set(thid, this.cipher.seal(value, thid));
  }

  public delete(thid: string): void {
    this.store.delete(thid);
  }

  /**
   * Clears the entire store. Used for test teardown.
   */
  public clear(): void {
    this.store.clear();
  }
}

export class AsyncResponseStoreMem extends EncryptedAsyncResponseStore {
  constructor() {
    super(new Map());
  }
}
