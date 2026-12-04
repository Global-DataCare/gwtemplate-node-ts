import { IssueType } from 'gdc-common-utils-ts/models/issue';
import { ManagerError } from 'gdc-common-utils-ts/utils/manager-error';

export type AuthRejectionReason =
  | 'authentication_rejected'
  | 'authorization_denied'
  | 'bearer_required'
  | 'controller_key_not_registered'
  | 'controller_proof_expired'
  | 'controller_signature_invalid'
  | 'controller_algorithm_unsupported';

/** Preserves the client diagnostic and carries only a fixed reason into logs. */
export class AuthRejection extends ManagerError {
  constructor(message: string, readonly reason: AuthRejectionReason) {
    super(message, IssueType.Security);
  }
}

export function authRejectionReason(error: unknown): AuthRejectionReason {
  return error instanceof AuthRejection ? error.reason : 'authentication_rejected';
}
