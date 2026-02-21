/**
 * verificationStateStore.ts — Persistence for verification state per agent.
 * Thin wrapper around the verificationStore core module for the persistence layer.
 */

import {
  saveVerificationRecord,
  loadVerificationRecord,
  loadAllVerificationRecords,
  clearVerificationRecords,
} from '../core/verificationStore';
import { VerificationRecord } from '../skills/skillTypes';

export class VerificationStateStore {
  private agentId: string;

  constructor(agentId: string) {
    this.agentId = agentId;
  }

  save(record: VerificationRecord): void {
    saveVerificationRecord(this.agentId, record);
  }

  load(skillName: string): VerificationRecord | null {
    return loadVerificationRecord(this.agentId, skillName);
  }

  loadAll(): Map<string, VerificationRecord> {
    return loadAllVerificationRecords(this.agentId);
  }

  clear(): void {
    clearVerificationRecords(this.agentId);
  }

  /** Get record or create a default 'unverified' one. */
  getOrCreate(skillName: string): VerificationRecord {
    const existing = this.load(skillName);
    if (existing) return existing;

    const record: VerificationRecord = {
      skillName,
      localHash: '',
      remoteHash: null,
      status: 'unverified',
      lastChecked: new Date().toISOString(),
    };
    this.save(record);
    return record;
  }
}
