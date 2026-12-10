// src/managers/OpenIdAuthManager.ts
// Copyright 2025 Antifraud Services Inc. under the Apache License, Version 2.0.
import { ResourceTypesFhirR4 } from 'gdc-common-utils-ts/constants/fhir-resource-types';

import { IJobProcessor } from './registry';
import { JobRequest } from 'gdc-common-utils-ts/models/confidential-job';
import { IDecodedDidcommPayload } from 'gdc-common-utils-ts/models/confidential-message';
import { IKmsService } from '../gdc-backend-utils-node/models/IKmsService';
import type { ITenantsManager } from './ITenantsManager';
import { ManagerError } from 'gdc-common-utils-ts/utils/manager-error';
import { IssueType } from 'gdc-common-utils-ts/models/issue';
import { Content } from 'gdc-common-utils-ts/utils/content';
import { getTenantVaultIdFromIss, getTenantVaultId } from '../utils/tenant';
import { IVaultRepository } from '../database/repositories/vault/vault.repository';
import { getClaimValue } from '../utils/claims';
import { parseActorFromSub } from 'gdc-common-utils-ts/utils/actor';
import { getIndividualSectionId } from '../utils/individual-sections';
import type { ClearingHouseVerificationRequest } from '../services/ClearingHouseService';
import { verifyPinnedJwt, type IClearingHouseService } from '../services/ClearingHouseService';
import type { ICryptography } from 'gdc-common-utils-ts/interfaces/ICryptography';
import { ReplayProtectionStoreMem, type IReplayProtectionStore } from '../adapters/replay-protection-store';
import { tryGetJwkThumbprint } from '../utils/ledger-organization-registration-helpers';
import { normalizeCodeSystemAndValue } from '../utils/normalize-codeAndSystem';
import { expandConsentActorRoles, normalizeConsentActorRole } from '../utils/consent';
import { getMatchingInterTenantAccessContractFromVpToken } from 'gdc-common-utils-ts/utils/inter-tenant-access-contract';
import { getMatchingSubjectIdentityBindingFromVpToken } from 'gdc-common-utils-ts/utils/subject-identity-binding';
import { calculateJwkThumbprint, compactVerify, decodeProtectedHeader, importJWK, type JWK } from 'jose';
import { getEnvSectionId } from '../utils/section-env';
import { ServiceCapability } from 'gdc-common-utils-ts/constants/service-capabilities';
import { HealthcareActorRoles, HealthcareConsentPurposes } from 'gdc-common-utils-ts/constants/healthcare';
import { deriveGrantedSmartScopes } from 'gdc-common-utils-ts/utils/smart-scope';
import { ClaimConsent, ConsentStatuses, type ConsentRule } from 'gdc-common-utils-ts/models/consent-rule';
import { getMatchingIndividualMemberCredentialFromVpToken } from 'gdc-common-utils-ts/utils/individual-smart';
import type { DeviceLicense } from 'gdc-common-utils-ts/models/device-license';
import { openDeviceLicenseDocument } from '../utils/device-license-storage';
import { LICENSE_USER_CLASS_INDIVIDUAL } from '../constants/domain';
import type { VerifiedPresentationIdentity } from '../services/LedgerPresentationVerifier';
import { loadRegisteredIndividualMemberAuthority } from '../services/registered-individual-member-authority';
import { getOrCreateDigitalTwinSubjectId } from '../utils/digital-twin-research-projection';
import { getMatchingProfessionalCredentialFromVpToken } from 'gdc-common-utils-ts/utils/professional-smart';
import { getOrganizationDidFromIndividualDid } from 'gdc-common-utils-ts/utils/did-resolution';
import { buildStableActorIdentifier, StableActorContactKinds } from 'gdc-common-utils-ts/utils/actor-identifier';
import { ClaimsPersonSchemaorg } from 'gdc-common-utils-ts/constants/schemaorg';
import { normalizeIndexedEmail } from '../utils/indexed-contact';
import { getPersonOccupationClaim } from '../utils/occupation';
import { parseTenantUrn } from '../utils/urn';
import { parseProfessionalDidIdentity } from '../utils/professional-did-identity';
import { createHash, randomUUID } from 'node:crypto';
import { isLocalDemoSecurityMode } from '../security/runtime-security-policy';
import { ActorKinds } from 'gdc-common-utils-ts/constants/actor-session';
import { DeviceBindingStatuses } from 'gdc-common-utils-ts/constants/device';
import { SmartClientAssertionTypes } from 'gdc-common-utils-ts/constants/identity-auth';
import type {
  BreakGlassAuthorization,
  BreakGlassAuthorizer,
  BreakGlassRequest,
} from '../security/break-glass';

type TokenRequestBody = {
  client_id?: string;
  client_assertion?: string;
  client_assertion_type?: string;
  scope?: string;
  sub?: string;
  expires_in?: number;
  token_type?: string;
  purpose?: string;
  vp_token?: string;
  presentation_submission?: any;
  acr_values?: string | string[];
  break_glass?: BreakGlassRequest;
};

type AccessProofResult = {
  mode: 'vp_token' | 'external_research_bearer' | 'registered_individual_controller';
  acr: string;
  amr: string[];
  vpHash?: string;
  ledgerVerified: boolean;
};

type ParsedPermission = {
  raw: string;
  capability: string;
  resourceType: string;
  filters: Record<string, string[]>;
};

export class OpenIdAuthManager implements IJobProcessor {
  private readonly assertionReplay: IReplayProtectionStore;
  constructor(
    private readonly kmsService: IKmsService,
    private readonly tenantsCacheManager: ITenantsManager,
    private readonly vaultRepository: IVaultRepository,
    private readonly clearingHouseService: IClearingHouseService,
    private readonly breakGlassAuthorizer?: BreakGlassAuthorizer,
    private readonly securityOptions: { cryptography?: ICryptography; replayProtectionStore?: IReplayProtectionStore; apiBaseUrl?: string; resolveClientRegistrationVault?: (actorDid: string, requestedVaultId: string) => Promise<string> } = {},
  ) { this.assertionReplay = securityOptions.replayProtectionStore || new ReplayProtectionStoreMem(); }

  public async process(job: JobRequest): Promise<IDecodedDidcommPayload> {
    const thid = job.content?.thid;
    if (!thid) {
      throw new ManagerError('Missing thid in token request.', IssueType.Required);
    }
    if (!job.tenantId || !job.sector) {
      throw new ManagerError('Missing tenantId or sector in token request.', IssueType.Required);
    }
    if (!job.jurisdiction) {
      throw new ManagerError('Missing jurisdiction in token request.', IssueType.Required);
    }

    const body = (job.content?.body || {}) as TokenRequestBody;
    const clientId = body.client_id?.trim();
    const scope = body.scope?.trim();
    if (!scope) {
      throw new ManagerError("Missing 'scope' in token request body.", IssueType.Required);
    }

    const sub = body.sub?.trim();
    if (!sub) {
      throw new ManagerError("Missing 'sub' in token request body.", IssueType.Required);
    }

    const acrValues = this.normalizeAcrValues(body.acr_values);
    if (acrValues.length === 0) {
      throw new ManagerError("Missing 'acr_values' in token request body.", IssueType.Required);
    }

    // --- Gateway SMART Scope Extension: Context Pinning ---
    // Require a root scope item of the form:
    //   organization/Composition.<cruds>?subject=<did:web:...:individual:<id>>[&section=*|<code>[,<code>...]]
    // An omitted section means the backend's default permitted set for that subject.
    const requestedPermissions = this.parseRequestedScopePermissions(scope);
    const { subject } = this.extractPinnedSubjectAndSections(scope);
    const tenantVaultId = getTenantVaultId(job.sector, job.tenantId);
    const tenantExists = await this.tenantsCacheManager.tenantExists(tenantVaultId);
    if (!tenantExists) throw new ManagerError(`Tenant vault not found: ${tenantVaultId}`, IssueType.NotFound);
    const issuerDidDoc = await this.tenantsCacheManager.getDidDocument(tenantVaultId);
    const issuerDid = issuerDidDoc?.id || job.content?.aud;
    if (!issuerDid) {
      throw new ManagerError('Could not resolve token issuer DID.', IssueType.Exception);
    }

    const registeredDeviceProfile = await this.validateClientAssertion({
      body,
      clientId,
      issuerDid,
      tenantVaultId,
      requestUrl: this.securityOptions.apiBaseUrl ? new URL(`/${job.tenantId}/cds-${job.jurisdiction}/v1/${job.sector}/identity/openid/smart/token`, this.securityOptions.apiBaseUrl).href : undefined,
    });

    // --- Consent Rule Check (MVP) ---
    // This is a minimal permission gate to support unit/integration tests.
    // A stricter implementation should:
    // - verify the request signature and bind `sub` to a registered employee/practitioner identity,
    // - parse all scope items and map to rule semantics (resource-level + section-level),
    // - apply deny-overrides and purpose logic.
    const parsedActor = parseActorFromSub(sub);
    const actorOrganizationDid = getOrganizationDidFromIndividualDid(parsedActor.sub);
    const actor = {
      ...parsedActor,
      organization: actorOrganizationDid,
    };
    const professionalDidIdentity = parseProfessionalDidIdentity(actor.sub);
    const tenantIdentifierUrn = await this.tenantsCacheManager.getTenantIdentifierUrn?.(tenantVaultId);
    const routeTenantIdentifiers = new Set([
      job.tenantId,
      parseTenantUrn(String(tenantIdentifierUrn || ''))?.idValue,
    ].map((value) => String(value || '').trim().toUpperCase()).filter(Boolean));
    const isSameTenantProfessional = actor.memberKind !== 'individual'
      && Boolean(professionalDidIdentity)
      && routeTenantIdentifiers.has(String(professionalDidIdentity?.organizationIdentifier || '').toUpperCase());
    const purpose = body.purpose?.trim();
    const requestedCapabilities = this.extractRequestedCapabilities(scope);
    const isInterTenantResearchAccess = requestedCapabilities.some((capability) =>
      capability === ServiceCapability.DigitalTwinReader
      || capability === ServiceCapability.DigitalTwinProvider
    );
    const vpToken = body.vp_token?.trim();
    const accessProof = await this.resolveAccessProof({
      acrValues,
      tenantVaultId,
      actorOrganizationDid: actor.organization,
      issuerDid,
      purpose,
      requestedCapabilities,
      vpToken,
      presentationSubmission: body.presentation_submission,
      bearerPayload: (job.content as any)?.meta?.bearer?.jwt?.payload,
      registeredDeviceProfile,
      actorDid: actor.sub,
      subjectDid: subject,
    });

    // Inter-tenant research contract gate:
    // - issuerDid = tenant that is about to issue the SMART token
    // - professional DID parsing yields the VAT/tax tenant identifier; the
    //   hostname and whole organization DID are not membership authority
    // - only DigitalTwin/ResearchSubject capabilities represent the research
    //   contract boundary; individual Composition self-read remains governed
    //   by its subject-scoped consent rules
    // - when the extracted tenant differs, the VP must carry one contract
    //   VC proving:
    //   1. provider organization = issuer tenant (`acme`)
    //   2. consumer organization = foreign requester tenant (`lab`)
    //   3. capability allows the requested scope
    //      example: `organization/ResearchSubject.rs`
    //   4. purpose allows the requested business reason
    //      example: `HRESCH` (HL7 v3 ActReason)
    if (isInterTenantResearchAccess && actor.organization && !isSameTenantProfessional) {
      if (accessProof.mode === 'vp_token') {
        const matchingContract = getMatchingInterTenantAccessContractFromVpToken(vpToken!, {
          providerOrganizationDid: issuerDid,
          consumerOrganizationDid: actor.organization,
          requiredCapabilities: requestedCapabilities,
          purpose,
        });
        if (!matchingContract) {
          throw new ManagerError(
            `No active inter-tenant access contract found for consumer '${actor.organization}'.`,
            IssueType.Forbidden,
          );
        }
      }
    }
    const actorSubjectAliases = new Set<string>([actor.sub]);
    let memberCredential: ReturnType<typeof getMatchingIndividualMemberCredentialFromVpToken>;
    let memberLicense: DeviceLicense | undefined;
    const isIndividualAccessProof = String(accessProof.acr || '').toLowerCase().includes('individual');
    if (!isInterTenantResearchAccess && isIndividualAccessProof && actor.sub !== subject) {
      const trustedIssuerDids = this.readTrustedSubjectIdentityBindingIssuers();
      memberCredential = accessProof.mode === 'vp_token'
        ? getMatchingIndividualMemberCredentialFromVpToken(vpToken!, {
            actorDid: actor.sub,
            subjectDid: subject,
            relationship: actor.role,
          })
        : undefined;
      const binding = accessProof.mode === 'vp_token'
        ? getMatchingSubjectIdentityBindingFromVpToken(vpToken!, {
            trustedIssuerDids,
            requiredSubjectDids: [actor.sub, subject],
            sector: job.sector,
          })
        : undefined;
      if (!binding && !memberCredential && accessProof.mode !== 'registered_individual_controller') {
        throw new ManagerError(
          `No trusted subject identity binding found between actor '${actor.sub}' and subject '${subject}'.`,
          IssueType.Forbidden,
        );
      }
      if (memberCredential) {
        // The canonical member DID serializes its role value, not the whole
        // coded role or private user identifier. Use the verified presentation
        // and authenticated DCR registration to recover that context.
        actor.role = actor.role || memberCredential.relationship;
        actor.identifier = actor.identifier || String(registeredDeviceProfile?.authenticatedSubject || '').trim() || undefined;
        actor.memberKind = 'individual';
        memberLicense = await this.getActiveMemberLicense({
          tenantVaultId,
          subject,
          actorIdentifier: actor.identifier,
          actorDid: actor.sub,
          actorRole: actor.role,
          licenseId: registeredDeviceProfile?.licenseId,
          deviceClientId: registeredDeviceProfile?.clientId,
        });
        if (!memberLicense) {
          throw new ManagerError('No active individual-member license binds this actor to the requested subject.', IssueType.Forbidden);
        }
      }
      if (binding) {
        actorSubjectAliases.add(binding.subjectDid);
        binding.aliasDids.forEach((did) => actorSubjectAliases.add(did));
      }
      memberCredential?.sameAs.forEach((alias) => actorSubjectAliases.add(alias));
    }
    const rules = await this.vaultRepository.getContainersInSection<any>(tenantVaultId, getIndividualSectionId(subject, 'rules'));
    const professionalCredential = accessProof.mode === 'vp_token' && vpToken && actor.role
      ? getMatchingProfessionalCredentialFromVpToken(vpToken, {
          actorDid: actor.sub,
          role: actor.role,
        })
      : undefined;
    const sameTenantEmployeeResearchAccess = isInterTenantResearchAccess
      && isSameTenantProfessional
      && Boolean(professionalCredential)
      && Boolean(professionalCredential?.sameAs.includes(professionalDidIdentity!.stableActorIdentifier))
      && await this.hasActiveEmployeeIdentity({
        tenantVaultId,
        identity: professionalDidIdentity!,
      });
    if (memberCredential || professionalCredential) {
      this.addPortableMemberRuleAliases(rules, actor, actorSubjectAliases);
    }
    const activeRules = (rules || []).filter((rule) => this.isRuleTimeActive(rule));
    let grantedScope = scope;
    const requestedScopeTokens = scope.split(/\s+/).map((value) => value.trim()).filter(Boolean);
    const compositionReadOnlyRequest = requestedScopeTokens.length > 0
      && requestedScopeTokens.every((value) =>
        /^organization\/Composition\.(?:r|rs)\?/i.test(value));
    // gdc-common-utils-ts <=2.9.23 parses canonical ISO URNs but retains the
    // URN as the comparison value. Project only the evaluator input to the
    // same country/subdivision token used by the trusted runtime jurisdiction.
    const sharedEvaluatorRules = activeRules.map((rule) => {
      const actorIdentifiers = String(getClaimValue<string>(rule, ClaimConsent.actorIdentifier) || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      const normalizedActors = actorIdentifiers.map((value) => this.normalizeJurisdictionRuleActor(value) || value);
      return normalizedActors.some((value, index) => value !== actorIdentifiers[index])
        ? { ...rule, [ClaimConsent.actorIdentifier]: normalizedActors.join(',') }
        : rule;
    });
    const hasVerifiedIndividualControllerAuthority = accessProof.mode === 'registered_individual_controller'
      || Boolean(registeredDeviceProfile && registeredDeviceProfile.licenseId && memberLicense
        && registeredDeviceProfile.licenseId === memberLicense.id
        && registeredDeviceProfile.actorDid === actor.sub && registeredDeviceProfile.authorizedSubjectDid === subject
        && normalizeConsentActorRole(String(memberLicense.issuedToRole || ''), 'family') === normalizeConsentActorRole(HealthcareActorRoles.Controller, 'family'));
    const sharedProjection = compositionReadOnlyRequest && !hasVerifiedIndividualControllerAuthority
      ? deriveGrantedSmartScopes(sharedEvaluatorRules as ConsentRule[], {
          requestedScopes: requestedScopeTokens,
          actor: {
            actorKind: actor.memberKind === 'individual' ? 'related-person' : 'professional',
            did: actor.sub,
            aliases: Array.from(actorSubjectAliases),
            email: memberLicense?.issuedToEmail
              || (actor.identifier?.includes('@') ? actor.identifier : undefined),
            phone: memberLicense?.issuedToPhone,
            organizationDid: actor.organization,
            jurisdiction: job.jurisdiction,
          },
          actorRole: actor.role,
          purpose,
        })
      : undefined;
    const sharedApplicableRules = sharedProjection
      ? sharedProjection.evaluations.flatMap((consentEvaluation) => consentEvaluation.allowed
          ? consentEvaluation.winningRules
            .filter((match) => match.decision === 'permit')
            .map((match) => match.rule)
          : [])
      : [];
    const evaluation = sameTenantEmployeeResearchAccess || hasVerifiedIndividualControllerAuthority
      ? {
          allowed: true,
          missingSections: [] as string[],
          missingResourceTypes: [] as string[],
          applicableRules: [] as ConsentRule[],
        }
      : sharedProjection
      ? {
          allowed: sharedProjection.grantedScopes.length > 0,
          missingSections: sharedProjection.deniedSections,
          missingResourceTypes: [] as string[],
          applicableRules: sharedApplicableRules,
        }
      : this.evaluateRequestedConsent({
          rules: activeRules,
          subject,
          actor,
          purpose,
          requestedPermissions,
          jurisdiction: job.jurisdiction,
          actorSubjectAliases,
        });

    let breakGlassAuthorization: BreakGlassAuthorization | undefined;
    if (body.break_glass) {
      if (!this.breakGlassAuthorizer) {
        throw new ManagerError('Break-glass is not enabled.', IssueType.Forbidden);
      }
      if (accessProof.mode !== 'vp_token' || !professionalCredential || !actor.role) {
        throw new ManagerError('A verified professional credential is required for break-glass.', IssueType.Forbidden);
      }
      try {
        breakGlassAuthorization = await this.breakGlassAuthorizer.authorize({
          tenantId: job.tenantId,
          jurisdiction: job.jurisdiction,
          routeSector: job.sector,
          actorDid: actor.sub,
          actorOrganizationDid: actor.organization || '',
          requestingClientId: clientId || String(job.content?.iss || ''),
          tokenAudience: issuerDid,
          professionalRole: actor.role,
          subjectDid: subject,
          requestedScope: scope,
          request: body.break_glass,
          professionalCredentialVerified: true,
          ledgerVerified: accessProof.ledgerVerified,
          requestedLifetimeSeconds: Math.max(1, Math.min(900, body.expires_in || 300)),
        });
      } catch (error) {
        throw new ManagerError(
          `Break-glass authorization denied: ${error instanceof Error ? error.message : 'unknown_error'}`,
          IssueType.Forbidden,
        );
      }
    }

    if (!evaluation.allowed && !breakGlassAuthorization) {
      const missingSections = evaluation.missingSections.map((value) => normalizeCodeSystemAndValue(value)).filter(Boolean);
      const detail = [
        missingSections.length ? `missing sections=${missingSections.join(',')}` : '',
        evaluation.missingResourceTypes.length ? `missing resourceTypes=${evaluation.missingResourceTypes.join(',')}` : '',
      ].filter(Boolean).join('; ');
      throw new ManagerError(
        detail
          ? `No matching consent rule found for requested scope. ${detail}`
          : 'No matching consent rule found for requested scope.',
        IssueType.Forbidden,
      );
    }
    if (sharedProjection && !breakGlassAuthorization) {
      grantedScope = sharedProjection.grantedScopes.join(' ');
    }
    let accessSubject = subject;
    if (isInterTenantResearchAccess && subject.includes(':individual:')) {
      accessSubject = await getOrCreateDigitalTwinSubjectId({
        vaultRepository: this.vaultRepository,
        tenantVaultId,
        sourceSubject: subject,
      });
      grantedScope = grantedScope.split(/\s+/).map((scopeToken) => {
        const [head, query = ''] = scopeToken.split('?');
        const params = new URLSearchParams(query);
        if (params.get('subject') === subject) params.set('subject', accessSubject);
        return params.size > 0 ? `${head}?${params.toString()}` : head;
      }).join(' ');
    }

    const requestedLifetimeSeconds = breakGlassAuthorization?.lifetimeSeconds
      ?? Math.max(1, Math.min(3600, body.expires_in || 300));
    const tokenType = body.token_type || 'Bearer';

    const issuerVaultId = job.tenantId === 'host' ? 'host' : getTenantVaultId(job.sector, job.tenantId);

    const legacyEnabled = process.env.SMART_TOKEN_LEGACY !== 'false';
    const legacyAlgCandidate = (process.env.LEGACY_SIGN_ALG === 'ES256' || process.env.LEGACY_SIGN_ALG === 'ES384')
      ? process.env.LEGACY_SIGN_ALG
      : 'ES384';
    let signingKey = await this.kmsService.getPublicVerificationKey(issuerVaultId, undefined, 'comm_sig');
    if (legacyEnabled) {
      const legacyKey = await this.kmsService.getPublicVerificationKey(issuerVaultId, legacyAlgCandidate, 'comm_sig');
      if (legacyKey?.kid) {
        signingKey = legacyKey;
      }
    }
    if (!signingKey?.kid) {
      throw new ManagerError('Could not resolve issuer signing key.', IssueType.Exception);
    }

    const now = Math.floor(Date.now() / 1000);
    const consentPeriodEnd = this.resolveEarliestPeriodEnd(evaluation.applicableRules);
    const ordinaryTokenExpiration = consentPeriodEnd === undefined
      ? now + requestedLifetimeSeconds
      : Math.min(now + requestedLifetimeSeconds, Math.floor(consentPeriodEnd / 1000));
    const tokenExpiration = breakGlassAuthorization
      ? Math.min(ordinaryTokenExpiration, Math.floor(Date.parse(breakGlassAuthorization.expiresAt) / 1000))
      : ordinaryTokenExpiration;
    if (tokenExpiration <= now) {
      throw new ManagerError('The matching consent rule expired before the access token could be issued.', IssueType.Forbidden);
    }
    const lifetimeSeconds = tokenExpiration - now;
    const jwtPayload = {
      iss: issuerDid,
      sub,
      aud: issuerDid,
      scope: grantedScope,
      iat: now,
      nbf: now,
      exp: tokenExpiration,
      acr: accessProof.acr,
      amr: accessProof.amr,
      vp_hash: accessProof.vpHash,
      vp_token: vpToken,
      client_id: registeredDeviceProfile?.clientId,
      jti: randomUUID(),
      consent_ids: Array.from(new Set(evaluation.applicableRules.map(rule => String(getClaimValue(rule, ClaimConsent.identifier) || '')).filter(Boolean))),
      ledger_verified: accessProof.ledgerVerified,
      emergency: breakGlassAuthorization ? true : undefined,
      emergency_consent_id: breakGlassAuthorization?.emergencyConsentId,
      emergency_consent_expires_at: breakGlassAuthorization?.consentExpiresAt,
      break_glass_authorization_id: breakGlassAuthorization?.authorizationId,
      break_glass_incident_id: breakGlassAuthorization ? body.break_glass?.incidentId : undefined,
    };

    // Sign the exact compact-JWS header and claims exposed to the caller. A
    // signature copied from an internal byte wrapper cannot verify against the
    // visible JWT signing input.
    const accessToken = await this.kmsService.createCompactJws(
      jwtPayload,
      signingKey.kid,
      issuerVaultId,
      'comm_sig',
      { typ: 'JWT' },
    );

    return {
      jti: job.content?.jti || thid,
      thid,
      iss: issuerDid,
      aud: job.content?.iss as string,
      exp: tokenExpiration,
      type: 'application/json',
      body: {
        access_token: accessToken,
        token_type: tokenType,
        expires_in: lifetimeSeconds,
        scope: grantedScope,
        subject: accessSubject,
        ledger_verified: accessProof.ledgerVerified,
        emergency: breakGlassAuthorization ? true : undefined,
        emergency_consent_id: breakGlassAuthorization?.emergencyConsentId,
        emergency_consent_expires_at: breakGlassAuthorization?.consentExpiresAt,
        break_glass_authorization_id: breakGlassAuthorization?.authorizationId,
      },
    };
  }

  /** Re-evaluates current local consent; a previously issued token is never the current decision. */
  public async verifyCurrentConsentContext(request: ClearingHouseVerificationRequest, identity?: VerifiedPresentationIdentity): Promise<void> {
    if (!request.tokenIssuer || !request.tokenSubject || !request.tokenScope) {
      throw new ManagerError('Current authorization requires issuer, professional, scope and consent identifiers.', IssueType.Required);
    }
    const vaultId = await this.tenantsCacheManager.findTenantVaultIdByDid?.(request.tokenIssuer) || getTenantVaultIdFromIss(request.tokenIssuer);
    if (!await this.tenantsCacheManager.tenantExists(vaultId) || !await this.tenantsCacheManager.isTenantOperational(vaultId)) throw new ManagerError('Authoritative consent tenant is unavailable.', IssueType.Forbidden);
    const did = await this.tenantsCacheManager.getDidDocument(vaultId);
    if (did?.id !== request.tokenIssuer) throw new ManagerError('Consent issuer mismatch.', IssueType.Forbidden);
    const { subject } = this.extractPinnedSubjectAndSections(request.tokenScope);
    if (identity && identity.actorDid !== request.tokenSubject) throw new ManagerError('Verified actor does not match the requested authorization subject.', IssueType.Forbidden);
    if (identity?.acr === 'urn:antifraud:acr:openid4vp:individual') {
      if (identity.subjectDid !== subject) throw new ManagerError('Verified personal authority targets another individual.', IssueType.Forbidden);
      if (normalizeConsentActorRole(String(identity.role || ''), 'family') === normalizeConsentActorRole(HealthcareActorRoles.Controller, 'family')) return;
    }
    if (!request.consentIdentifiers?.length) throw new ManagerError('Current authorization requires consent identifiers.', IssueType.Required);
    const actor = parseActorFromSub(request.tokenSubject);
    const rules = await this.vaultRepository.getContainersInSection<any>(vaultId, getIndividualSectionId(subject, 'rules'));
    const activeRules = rules.filter(rule => getClaimValue(rule, ClaimConsent.status) === ConsentStatuses.Active && this.isRuleTimeActive(rule));
    if (identity) {
      const projection = deriveGrantedSmartScopes(activeRules as ConsentRule[], { requestedScopes: request.tokenScope,
        actor: { actorKind: identity.acr === 'urn:antifraud:acr:openid4vp:individual' ? 'related-person' : 'professional',
          did: identity.actorDid, aliases: Array.from(identity.sameAs || []), email: identity.email, phone: identity.phone,
          organizationDid: getOrganizationDidFromIndividualDid(identity.actorDid),
          jurisdiction: request.tokenIssuer.split(':').find(value => value.startsWith('cds-'))?.slice(4) || '' },
        actorRole: identity.role || actor.role, purpose: request.tokenPurpose });
      const ids = new Set(projection.evaluations.flatMap(evaluation => evaluation.winningRules
        .filter(match => match.decision === 'permit').map(match => String(getClaimValue(match.rule, ClaimConsent.identifier) || ''))).filter(Boolean));
      if (projection.decision !== 'granted' || !request.consentIdentifiers.every(id => ids.has(id))) throw new ManagerError('Current consent does not authorize the complete token scope.', IssueType.Forbidden);
      return;
    }
    const evaluation = this.evaluateRequestedConsent({ rules: activeRules, subject, actor: { ...actor, organization: getOrganizationDidFromIndividualDid(actor.sub) },
      purpose: request.tokenPurpose, requestedPermissions: this.parseRequestedScopePermissions(request.tokenScope),
      jurisdiction: request.tokenIssuer.split(':').find(value => value.startsWith('cds-'))?.slice(4) || '', actorSubjectAliases: new Set([actor.sub]) });
    const ids = new Set(evaluation.applicableRules.map(rule => String(getClaimValue(rule, ClaimConsent.identifier) || '')).filter(Boolean));
    if (!evaluation.allowed || !request.consentIdentifiers.every(id => ids.has(id))) throw new ManagerError('Current consent does not authorize this request.', IssueType.Forbidden);
  }

  private async resolveAccessProof(params: {
    acrValues: string[];
    tenantVaultId?: string;
    actorOrganizationDid?: string;
    issuerDid: string;
    purpose?: string;
    requestedCapabilities: string[];
    vpToken?: string;
    presentationSubmission?: any;
    bearerPayload?: Record<string, any>;
    registeredDeviceProfile?: Record<string, any>;
    actorDid: string;
    subjectDid: string;
  }): Promise<AccessProofResult> {
    if (params.vpToken) {
      const clearingResult = await this.clearingHouseService.verifyVpToken({
        tenantDid: params.issuerDid,
        tenantVaultId: params.tenantVaultId,
        tokenSubject: params.actorDid,
        authenticatedClientId: params.registeredDeviceProfile?.clientId,
        holderVaultId: params.registeredDeviceProfile?.registeredAtVaultId,
        vpToken: params.vpToken,
        presentationSubmission: params.presentationSubmission,
        acrValues: params.acrValues,
      });

      if (clearingResult.ledgerVerified !== true || clearingResult.vpHash !== createHash('sha256').update(params.vpToken).digest('hex') || !params.acrValues.includes(clearingResult.acr)) {
        throw new ManagerError('Clearing House returned an unexpected acr value.', IssueType.Forbidden);
      }

      return {
        mode: 'vp_token',
        acr: clearingResult.acr,
        amr: Array.isArray(clearingResult.amr) ? clearingResult.amr : [],
        vpHash: clearingResult.vpHash,
        ledgerVerified: clearingResult.ledgerVerified,
      };
    }

    const individualAcr = params.acrValues.find((value) => value.toLowerCase().includes('individual'));
    const profile = params.registeredDeviceProfile;
    if (individualAcr && profile
      && String(profile.status || DeviceBindingStatuses.Active) === DeviceBindingStatuses.Active
      && String(profile.actorDid || '') === params.actorDid
      && String(profile.profileDid || '') === params.actorDid
      && String(profile.authorizedSubjectDid || '') === params.subjectDid
      && String(profile.authenticatedSubject || '')
      && String(profile.licenseId || '')) {
      const memberVault = profile.registeredAtVaultId || params.tenantVaultId;
      if (!params.tenantVaultId || !memberVault || !await this.tenantsCacheManager.isTenantOperational(params.tenantVaultId)
        || !await this.tenantsCacheManager.isTenantOperational(memberVault)) throw new ManagerError('Individual authority tenant is inactive.', IssueType.Forbidden);
      const authority = await loadRegisteredIndividualMemberAuthority({ holder: profile.clientId, vaultId: memberVault,
        kmsService: this.kmsService, vaultRepository: this.vaultRepository });
      if (authority.profile.actorDid !== params.actorDid || authority.profile.authorizedSubjectDid !== params.subjectDid
        || authority.role !== normalizeConsentActorRole(HealthcareActorRoles.Controller, 'family')) throw new ManagerError('An individual controller authority is required without vp_token.', IssueType.Forbidden);
      return {
        mode: 'registered_individual_controller',
        acr: individualAcr,
        amr: ['dcr', SmartClientAssertionTypes.PrivateKeyJwt, ActorKinds.IndividualController],
        ledgerVerified: false,
      };
    }

    return this.resolveExternalResearchBearerProof(params);
  }

  /**
   * Resolves the accepted member license that binds the authenticated Firebase
   * actor, subject and relationship. Its verified email/telephone may then be
   * used for Consent matching; the privacy-preserving VP aliases stay hashed.
   */
  private async getActiveMemberLicense(input: {
    tenantVaultId: string;
    subject: string;
    actorIdentifier?: string;
    actorDid?: string;
    actorRole?: string;
    licenseId?: string;
    deviceClientId?: string;
  }): Promise<DeviceLicense | undefined> {
    if (input.licenseId && input.deviceClientId) {
      const authority = await loadRegisteredIndividualMemberAuthority({
        holder: input.deviceClientId,
        vaultId: input.tenantVaultId,
        kmsService: this.kmsService,
        vaultRepository: this.vaultRepository,
      });
      if (authority.licence.id === input.licenseId && authority.profile.authorizedSubjectDid === input.subject
        && authority.profile.actorDid === input.actorDid
        && authority.role === normalizeConsentActorRole(input.actorRole || '', 'family')) {
        return authority.licence;
      }
      return undefined;
    }
    const actorIdentifier = String(input.actorIdentifier || '').trim();
    const actorRole = String(input.actorRole || '').trim().toLowerCase();
    if (!actorIdentifier || !actorRole) return undefined;
    const documents = await this.vaultRepository.getContainersInSection<any>(
      input.tenantVaultId,
      getEnvSectionId('device-licenses'),
    );
    for (const document of documents || []) {
      if (input.licenseId && document.id !== input.licenseId) continue;
      let license: DeviceLicense;
      try { ({ license } = await openDeviceLicenseDocument(document, input.tenantVaultId, this.kmsService)); }
      catch { continue; }
      const currentAuthority = isLocalDemoSecurityMode() || (license.userClass === LICENSE_USER_CLASS_INDIVIDUAL
        && Number.isFinite(license.exp) && license.exp > Date.now() / 1000 && document.status === 'active');
      const deviceActive = !input.deviceClientId || (Array.isArray(license.deviceBindings)
        ? license.deviceBindings.some(binding => binding.clientId === input.deviceClientId && binding.status === DeviceBindingStatuses.Active)
        : license.deviceId === input.deviceClientId);
      if (currentAuthority && deviceActive && license?.status === 'active'
        && String(license.subjectId || '').replace(/^firebase:/, '') === actorIdentifier.replace(/^firebase:/, '')
        && String(license.authorizedSubjectDid || '').trim() === input.subject
        && String(license.issuedToRole || '').trim().toLowerCase() === actorRole) return license;
    }
    return undefined;
  }

  /**
   * Resolves employment from tenant-owned data rather than DID hostname or
   * alias equality. The professional DID contributes only the extracted VAT,
   * one-way email identifier and role; GW recomputes the same identifier from
   * each active encrypted employee record in that tenant's physical vault.
   */
  private async hasActiveEmployeeIdentity(input: {
    tenantVaultId: string;
    identity: Readonly<{ stableActorIdentifier: string; role: string }>;
  }): Promise<boolean> {
    const employeeCollectionName = await this.tenantsCacheManager.getCollectionName?.(input.tenantVaultId)
      || input.tenantVaultId;
    const documents = await this.vaultRepository.getContainersInSection<any>(
      employeeCollectionName,
      getEnvSectionId('employees'),
    );
    for (const document of documents || []) {
      try {
        const employee = await this.kmsService.unprotectConfidentialData<any>(document, input.tenantVaultId);
        if (String(employee?.status || '').trim().toLowerCase() !== 'active') continue;
        const email = normalizeIndexedEmail(employee?.claims?.[ClaimsPersonSchemaorg.email]);
        const role = getPersonOccupationClaim(employee?.claims || {});
        if (!email || !role || role.toLowerCase() !== input.identity.role.toLowerCase()) continue;
        const stableIdentifier = buildStableActorIdentifier({
          contactKind: StableActorContactKinds.Email,
          contact: email,
        });
        if (stableIdentifier === input.identity.stableActorIdentifier) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private async validateClientAssertion(params: {
    body: TokenRequestBody;
    clientId?: string;
    issuerDid: string;
    tenantVaultId: string;
    requestUrl?: string;
  }): Promise<Record<string, any> | undefined> {
    const clientAssertion = params.body.client_assertion?.trim();
    const clientAssertionType = params.body.client_assertion_type?.trim();
    if (!clientAssertion && !clientAssertionType) {
      return undefined;
    }

    if (!clientAssertion) {
      throw new ManagerError("Missing 'client_assertion' in token request body.", IssueType.Required);
    }
    if (!clientAssertionType) {
      throw new ManagerError("Missing 'client_assertion_type' in token request body.", IssueType.Required);
    }
    if (!this.isSupportedClientAssertionType(clientAssertionType)) {
      throw new ManagerError(`Unsupported client_assertion_type '${clientAssertionType}'.`, IssueType.NotSupported);
    }

    if (!isLocalDemoSecurityMode()) return this.validateRegisteredClientAssertion({ ...params, actorDid: params.body.sub }, clientAssertion);
    if (!params.clientId && !isLocalDemoSecurityMode()) throw new ManagerError('client_assertion requires a registered client_id.', IssueType.Required);
    const payload = await this.verifyClientAssertionSignature(clientAssertion, params.clientId, params.tenantVaultId);
    const assertionClientId = String(payload?.iss || '').trim();
    if (!assertionClientId) {
      throw new ManagerError('client_assertion must include iss.', IssueType.Required);
    }
    if (params.clientId && assertionClientId !== params.clientId) {
      throw new ManagerError('client_assertion iss must match body.client_id.', IssueType.Forbidden);
    }

    const assertionSub = String(payload?.sub || '').trim();
    if (assertionSub && assertionSub !== assertionClientId) {
      throw new ManagerError('client_assertion sub must match client identity.', IssueType.Forbidden);
    }

    const audience = this.readAudienceString(payload?.aud);
    if (!audience) {
      throw new ManagerError('client_assertion must include aud.', IssueType.Required);
    }
    if (audience !== params.issuerDid && !audience.includes('/identity/openid/smart/token')) {
      throw new ManagerError('client_assertion aud does not target this SMART token endpoint.', IssueType.Forbidden);
    }
    if (!params.clientId) return undefined;
    const deviceProfileDoc = await this.vaultRepository.get<any>(
      params.tenantVaultId,
      params.clientId,
      getEnvSectionId('device-profiles'),
    );
    if (!deviceProfileDoc || deviceProfileDoc.status !== DeviceBindingStatuses.Active) {
      if (isLocalDemoSecurityMode()) return undefined;
      throw new ManagerError('SMART client registration is missing or inactive.', IssueType.Forbidden);
    }
    const profile = this.kmsService.unprotectConfidentialData
      ? await this.kmsService.unprotectConfidentialData<any>(deviceProfileDoc, params.tenantVaultId).catch(() => undefined)
      : deviceProfileDoc?.content;
    if (!profile || typeof profile !== 'object' || (!isLocalDemoSecurityMode() && profile.clientId !== params.clientId)) throw new ManagerError('SMART client registration does not match its assertion.', IssueType.Forbidden);
    await this.assertClientAssertionUsesRegisteredKey(clientAssertion, profile);
    return profile;
  }

  private async validateRegisteredClientAssertion(params: { clientId?: string; issuerDid: string; tenantVaultId: string; requestUrl?: string; actorDid?: string }, compact: string): Promise<Record<string, any>> {
    const clientId = params.clientId;
    if (!clientId) throw new ManagerError('client_assertion requires a registered client_id.', IssueType.Required);
    let registrationVaultId = params.tenantVaultId;
    let document = await this.vaultRepository.get<any>(registrationVaultId, clientId, getEnvSectionId('device-profiles'));
    if (!document && params.actorDid && this.securityOptions.resolveClientRegistrationVault) {
      registrationVaultId = await this.securityOptions.resolveClientRegistrationVault(params.actorDid, params.tenantVaultId);
      document = await this.vaultRepository.get<any>(registrationVaultId, clientId, getEnvSectionId('device-profiles'));
    }
    if (document?.status !== DeviceBindingStatuses.Active) throw new ManagerError('SMART client registration is missing or inactive.', IssueType.Forbidden);
    const profile = await this.kmsService.unprotectConfidentialData<any>(document, registrationVaultId);
    if (profile?.clientId !== clientId || !Array.isArray(profile.jwks?.keys)) throw new ManagerError('SMART client registration does not match its assertion.', IssueType.Forbidden);
    const header = decodeProtectedHeader(compact);
    const candidates = profile.jwks.keys.filter((key: JWK) => !header.kid || key.kid === header.kid);
    const now = Math.floor(Date.now() / 1000);
    let payload: Record<string, any> | undefined;
    for (const key of candidates) {
      if (header.jwk && tryGetJwkThumbprint(header.jwk as any) !== tryGetJwkThumbprint(key)) continue;
      try {
        payload = await verifyPinnedJwt(compact, { keys: [key] }, clientId, now, { cryptography: this.securityOptions.cryptography, allowMissingKid: true });
        break;
      } catch { /* Only the currently registered keys can authenticate this client. */ }
    }
    if (!payload || payload.sub !== clientId || (payload.aud !== params.issuerDid && (!params.requestUrl || payload.aud !== params.requestUrl))
      || payload.exp <= payload.iat || payload.exp - payload.iat > 300) throw new ManagerError('SMART client assertion signature, validity or target is invalid.', IssueType.Security);
    if (!await this.assertionReplay.reserveIfNotExists(`${registrationVaultId}:smart-client:${clientId}:${payload.jti}`, payload.exp - now)) throw new ManagerError('SMART client assertion replay detected.', IssueType.Conflict);
    return { ...profile, registeredAtVaultId: registrationVaultId };
  }

  private async assertClientAssertionUsesRegisteredKey(
    compact: string,
    profile: Record<string, any>,
  ): Promise<void> {
    const header = decodeProtectedHeader(compact);
    const alg = String(header.alg || '').trim();
    const keys = Array.isArray(profile?.jwks?.keys) ? profile.jwks.keys as JWK[] : [];
    const kid = String(header.kid || '').trim();
    let candidates = kid
      ? keys.filter((key) => String(key.kid || '').trim() === kid)
      : keys;
    if (header.jwk && typeof header.jwk === 'object') {
      const embeddedThumbprint = await calculateJwkThumbprint(header.jwk as JWK);
      const matches: JWK[] = [];
      for (const key of candidates) {
        if (await calculateJwkThumbprint(key) === embeddedThumbprint) matches.push(key);
      }
      candidates = matches;
    }
    for (const key of candidates) {
      try {
        await compactVerify(compact, await importJWK(key, alg));
        return;
      } catch {
        // Try the next registered public key.
      }
    }
    throw new ManagerError(
      'client_assertion is not signed by the registered DCR device key.',
      IssueType.Security,
    );
  }

  private isSupportedClientAssertionType(value: string): boolean {
    const normalized = value.trim().toLowerCase();
    return normalized === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
      || normalized === 'private_key_jwt'
      || normalized === 'client_assertion';
  }

  private async verifyClientAssertionSignature(
    compact: string,
    clientId: string | undefined,
    tenantVaultId: string,
  ): Promise<Record<string, any>> {
    const header = decodeProtectedHeader(compact);
    const alg = String(header.alg || '').trim();
    if (!alg || alg.toLowerCase() === 'none') {
      throw new ManagerError('client_assertion must be signed with a supported algorithm.', IssueType.Security);
    }

    const jwks = await this.resolveClientAssertionJwks(compact, header, clientId, tenantVaultId, alg);
    let lastError = '';
    for (const jwk of jwks) {
      try {
        const keyLike = await importJWK(jwk as JWK, alg);
        const { payload } = await compactVerify(compact, keyLike);
        return JSON.parse(Content.bytesToStringUTF8(payload));
      } catch (error: any) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    throw new ManagerError(
      `Invalid client_assertion signature${lastError ? `: ${lastError}` : ''}`,
      IssueType.Security,
    );
  }

  private async resolveClientAssertionJwks(
    compact: string,
    header: Record<string, any>,
    clientId: string | undefined,
    tenantVaultId: string,
    alg: string,
  ): Promise<Record<string, any>[]> {
    const resolved: Record<string, any>[] = [];
    const embedded = header.jwk;
    if (embedded && typeof embedded === 'object') {
      resolved.push(embedded as Record<string, any>);
    }

    if (clientId) {
      const deviceProfileDoc = await this.vaultRepository.get<any>(
        tenantVaultId,
        clientId,
        getEnvSectionId('device-profiles'),
      );
      if (deviceProfileDoc) {
        const profile = this.kmsService.unprotectConfidentialData
          ? await this.kmsService.unprotectConfidentialData<any>(deviceProfileDoc, tenantVaultId).catch(() => undefined)
          : deviceProfileDoc?.content;
        const keys = Array.isArray(profile?.jwks?.keys) ? profile.jwks.keys : [];
        const kid = String(header.kid || '').trim();
        for (const key of keys) {
          if (!key || typeof key !== 'object') continue;
          if (kid && String((key as any).kid || '').trim() && String((key as any).kid).trim() !== kid) continue;
          if (String((key as any).alg || '').trim() && String((key as any).alg).trim() !== alg) continue;
          resolved.push(key as Record<string, any>);
        }
      }
    }

    if (resolved.length === 0) {
      throw new ManagerError(
        `Could not resolve verification key material for client_assertion${clientId ? ` client_id='${clientId}'` : ''}.`,
        IssueType.NotFound,
      );
    }
    return resolved;
  }

  private resolveExternalResearchBearerProof(params: {
    acrValues: string[];
    tenantVaultId?: string;
    actorOrganizationDid?: string;
    issuerDid: string;
    purpose?: string;
    requestedCapabilities: string[];
    bearerPayload?: Record<string, any>;
  }): AccessProofResult {
    const purpose = String(params.purpose || '').trim().toUpperCase();
    if (purpose !== HealthcareConsentPurposes.Research) {
      throw new ManagerError("Missing 'vp_token' in token request body.", IssueType.Required);
    }

    if (!params.actorOrganizationDid || params.actorOrganizationDid === params.issuerDid) {
      throw new ManagerError("Missing 'vp_token' in token request body.", IssueType.Required);
    }

    const payload = params.bearerPayload;
    if (!payload || typeof payload !== 'object') {
      throw new ManagerError(
        'Missing validated external research Bearer token metadata for SMART token request.',
        IssueType.Required,
      );
    }

    const trustedIssuers = this.readTrustedExternalResearchIssuers();
    const externalIssuer = this.readFirstString(payload, ['iss', 'issuer']);
    if (!externalIssuer || !trustedIssuers.has(externalIssuer)) {
      throw new ManagerError('External research Bearer token issuer is not trusted.', IssueType.Forbidden);
    }

    const consumerOrganizationDid = this.readFirstString(payload, [
      'consumer_organization',
      'consumerOrganizationDid',
      'organization',
      'organizationDid',
      'org',
    ]);
    if (!consumerOrganizationDid || consumerOrganizationDid !== params.actorOrganizationDid) {
      throw new ManagerError('External research Bearer token consumer organization does not match requester.', IssueType.Forbidden);
    }

    const providerOrganizationDid = this.readFirstString(payload, [
      'provider_organization',
      'providerOrganizationDid',
    ]) || this.readAudienceString(payload.aud);
    if (!providerOrganizationDid || providerOrganizationDid !== params.issuerDid) {
      throw new ManagerError('External research Bearer token provider does not match issuer tenant.', IssueType.Forbidden);
    }

    const purposes = this.readStringValues(payload, ['purpose', 'purposes']);
    if (!purposes.some((value) => value.toUpperCase() === purpose)) {
      throw new ManagerError('External research Bearer token purpose does not match request.', IssueType.Forbidden);
    }

    const grantedCapabilities = this.readGrantedCapabilities(payload);
    if (!params.requestedCapabilities.every((capability) => grantedCapabilities.includes(capability))) {
      throw new ManagerError('External research Bearer token capabilities do not cover requested scope.', IssueType.Forbidden);
    }

    const externalAcr = this.readFirstString(payload, ['acr']);
    const acr = externalAcr && params.acrValues.includes(externalAcr)
      ? externalAcr
      : params.acrValues[0];

    return {
      mode: 'external_research_bearer',
      acr,
      amr: this.readStringValues(payload, ['amr']).length
        ? this.readStringValues(payload, ['amr'])
        : ['external_bearer', 'data_access_token'],
      ledgerVerified: payload.ledger_verified === true,
    };
  }

  private readTrustedExternalResearchIssuers(): Set<string> {
    const configured = String(process.env.EXTERNAL_RESEARCH_TOKEN_TRUSTED_ISSUERS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    return new Set(configured);
  }

  /**
   * Reads the fail-closed allowlist of authorities that may bind two public
   * DIDs belonging to the same individual.
   *
   * This is an issuer policy after VP/VC proof verification. It never turns a
   * DID Document `alsoKnownAs` value or a physical support DID into an
   * authorization identity.
   */
  private readTrustedSubjectIdentityBindingIssuers(): string[] {
    return Array.from(new Set(
      String(process.env.SUBJECT_IDENTITY_BINDING_TRUSTED_ISSUERS || '')
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.startsWith('did:web:')),
    ));
  }

  private readFirstString(source: Record<string, any>, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
  }

  private readAudienceString(value: unknown): string | undefined {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const first = value.find((item) => typeof item === 'string' && item.trim());
      if (typeof first === 'string') return first.trim();
    }
    return undefined;
  }

  private readStringValues(source: Record<string, any>, keys: string[]): string[] {
    const values: string[] = [];
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string') {
        values.push(
          ...value.split(/\s+/).map((entry) => entry.trim()).filter(Boolean),
        );
        continue;
      }
      if (Array.isArray(value)) {
        values.push(
          ...value
            .filter((entry) => typeof entry === 'string')
            .map((entry) => String(entry).trim())
            .filter(Boolean),
        );
      }
    }
    return Array.from(new Set(values));
  }

  private readGrantedCapabilities(source: Record<string, any>): string[] {
    const rawValues = this.readStringValues(source, ['scope', 'scopes', 'capability', 'capabilities']);
    const expanded = new Set<string>();
    for (const value of rawValues) {
      expanded.add(value);
      const queryIndex = value.indexOf('?');
      if (queryIndex > 0) {
        expanded.add(value.slice(0, queryIndex));
      }
    }
    return Array.from(expanded);
  }

  private extractPinnedSubjectAndSections(scope: string): { subject: string; sections: string[] } {
    const scopes = scope.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    const forbiddenPatientScopes = scopes.filter((s) => {
      const normalized = s.toLowerCase();
      return normalized.startsWith('patient/composition.')
        || normalized.startsWith('patient/researchsubject.');
    });
    if (forbiddenPatientScopes.length > 0) {
      throw new ManagerError(
        'SMART token requests must use organization-scoped root capabilities. patient/* scopes are not accepted.',
        IssueType.NotSupported,
      );
    }

    const rootScopes = scopes.filter((s) => {
      const normalized = s.toLowerCase();
      return normalized.startsWith('organization/composition.')
        || normalized.startsWith('organization/researchsubject.');
    });
    if (rootScopes.length === 0) {
      throw new ManagerError('Missing required root scope: organization/Composition.<cruds>?subject=... or organization/ResearchSubject.<cruds>?subject=...', IssueType.Required);
    }

    const parsed = rootScopes.map((root) => {
      const [head, queryString] = root.split('?', 2);
      if (!queryString) {
        throw new ManagerError(`Invalid root scope (missing query): ${head}`, IssueType.Value);
      }
      const params = new URLSearchParams(queryString);
      const subject = params.get('subject')?.trim();
      if (!subject) {
        throw new ManagerError(`Invalid root scope (missing subject): ${head}`, IssueType.Required);
      }
      const sectionParam = params.get('section')?.trim() || '';
      const sections = sectionParam.includes('*')
        ? []
        : sectionParam
            .split(',')
            .map((s) => normalizeCodeSystemAndValue(s.trim()))
            .filter(Boolean);
      return { subject, sections };
    });

    const subject = parsed[0].subject;
    if (!parsed.every((p) => p.subject === subject)) {
      throw new ManagerError('Token request must be single-subject: all root scopes must have the same subject.', IssueType.Forbidden);
    }

    const mergedSections = Array.from(new Set(parsed.flatMap((p) => p.sections)));
    return { subject, sections: mergedSections };
  }

  private parseRequestedScopePermissions(scope: string): ParsedPermission[] {
    const requested: ParsedPermission[] = [];
    for (const token of scope.split(/\s+/).map((value) => value.trim()).filter(Boolean)) {
      if (!token.toLowerCase().startsWith('organization/') && !token.toLowerCase().startsWith('patient/')) continue;
      const parsed = this.parsePermissionExpression(token, { allowLegacySectionList: false });
      const subject = parsed.filters.subject;
      if (subject) delete parsed.filters.subject;
      requested.push(parsed);
    }
    return requested;
  }

  private normalizeAcrValues(acrValues?: string | string[]): string[] {
    if (!acrValues) return [];
    if (Array.isArray(acrValues)) {
      return acrValues.map((value) => value.trim()).filter(Boolean);
    }
    return acrValues
      .split(/\s+/)
      .map((value) => value.trim())
      .filter(Boolean);
  }

  private extractRequestedResourceTypes(scope: string): string[] {
    const resourceTypes = new Set<string>();
    for (const token of scope.split(/\s+/).map((value) => value.trim()).filter(Boolean)) {
      const [head] = token.split('?', 1);
      const target = head.split('/')[1] || '';
      const resourceType = target.split('.')[0]?.trim();
      if (resourceType) resourceTypes.add(resourceType);
    }
    return Array.from(resourceTypes);
  }

  private extractRequestedCapabilities(scope: string): string[] {
    return Array.from(new Set(
      scope
        .split(/\s+/)
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => value.split('?', 1)[0]?.trim())
        .filter((value): value is string => Boolean(value))
        .filter((value) => value.toLowerCase().startsWith('organization/')),
    ));
  }

  private evaluateRequestedConsent(input: {
    rules: any[];
    subject: string;
    actor: ReturnType<typeof parseActorFromSub>;
    purpose?: string;
    requestedPermissions: ParsedPermission[];
    jurisdiction: string;
    actorSubjectAliases?: ReadonlySet<string>;
  }): {
    allowed: boolean;
    missingSections: string[];
    missingResourceTypes: string[];
    applicableRules: any[];
  } {
    const missingSections: string[] = [];
    const missingResourceTypes: string[] = [];
    const applicableRules: any[] = [];
    const normalizedActorRole = input.actor.role?.trim()
      ? normalizeConsentActorRole(input.actor.role.trim(), input.actor.memberKind === 'individual' ? 'family' : 'professional')
      : undefined;
    const normalizedJurisdiction = String(input.jurisdiction || '').trim().toUpperCase();
    const actorEmail = input.actor.identifier && input.actor.identifier.includes('@')
      ? input.actor.identifier.toLowerCase()
      : undefined;

    const requestedPermissions = input.requestedPermissions.length > 0
      ? input.requestedPermissions
      : [this.parsePermissionExpression('organization/Composition.rs?section=*', { allowLegacySectionList: false })];

    for (const requestedPermission of requestedPermissions) {
      const candidates = (input.rules || [])
        .filter((rule) => String(getClaimValue<string>(rule, 'Consent.subject') || '').trim() === input.subject)
        .filter((rule) => this.isRuleTimeActive(rule))
        .filter((rule) => this.matchesRulePurpose(rule, input.purpose))
        .filter((rule) => this.matchesRuleRole(rule, normalizedActorRole, actorEmail))
        .filter((rule) => this.matchesRulePermission(rule, requestedPermission))
        .map((rule) => {
          const match = this.resolveRuleMatchKind(
            rule,
            input.actor,
            actorEmail,
            normalizedJurisdiction,
            input.actorSubjectAliases,
          );
          if (!match) return undefined;
          return {
            rule,
            precedence: this.resolvePrecedence(rule, match),
          };
        })
        .filter((value): value is { rule: any; precedence: number } => Boolean(value))
        .sort((a, b) => a.precedence - b.precedence);

      const winner = candidates[0];
      if (!winner || String(getClaimValue<string>(winner.rule, 'Consent.decision') || '').trim() !== 'permit') {
        const requestedSections = requestedPermission.filters.section || [];
        if (requestedPermission.resourceType === 'Composition' && requestedSections.length > 0 && !requestedSections.includes('*')) {
          missingSections.push(...requestedSections);
        } else {
          missingResourceTypes.push(requestedPermission.resourceType);
        }
      } else {
        applicableRules.push(winner.rule);
      }
    }

    return {
      allowed: missingSections.length === 0 && missingResourceTypes.length === 0,
      missingSections: Array.from(new Set(missingSections)),
      missingResourceTypes: Array.from(new Set(missingResourceTypes)),
      applicableRules,
    };
  }

  private resolveEarliestPeriodEnd(rules: any[]): number | undefined {
    const periodEnds = rules
      .map((rule) => String(getClaimValue<string>(rule, 'Consent.period-end') || '').trim())
      .filter(Boolean)
      .map((value) => Date.parse(value))
      .filter((value) => !Number.isNaN(value));
    return periodEnds.length > 0 ? Math.min(...periodEnds) : undefined;
  }

  private isRuleTimeActive(rule: any): boolean {
    const now = Date.now();
    const start = String(getClaimValue<string>(rule, 'Consent.period-start') || '').trim();
    const end = String(getClaimValue<string>(rule, 'Consent.period-end') || '').trim();
    if (start && (Number.isNaN(Date.parse(start)) || Date.parse(start) > now)) return false;
    if (end && (Number.isNaN(Date.parse(end)) || Date.parse(end) <= now)) return false;
    return true;
  }

  private matchesRulePurpose(rule: any, purpose?: string): boolean {
    const rulePurpose = String(getClaimValue<string>(rule, 'Consent.purpose') || '').trim();
    if (!purpose || !rulePurpose) return true;
    return rulePurpose === purpose;
  }

  private matchesRuleRole(rule: any, normalizedActorRole?: string, actorEmail?: string): boolean {
    const ruleRole = String(getClaimValue<string>(rule, 'Consent.actor-role') || '').trim();
    if (!ruleRole) return !normalizedActorRole || !!actorEmail;
    const normalizedRuleRoles = expandConsentActorRoles(ruleRole, normalizedActorRole?.startsWith('v3-rolecode|') ? 'family' : 'professional');
    if (normalizedRuleRoles.includes('*')) return !!actorEmail;
    if (!normalizedActorRole) return false;
    return normalizedRuleRoles.includes(normalizedActorRole);
  }

  private matchesRulePermission(rule: any, requestedPermission: ParsedPermission): boolean {
    const rawAction = String(getClaimValue<string>(rule, 'Consent.action') || '').trim();
    const parsedRulePermissions = this.parseStoredRulePermissions(rawAction);
    if (parsedRulePermissions.length === 0) {
      return requestedPermission.resourceType === 'Composition'
        && (!requestedPermission.filters.section || requestedPermission.filters.section.includes('*'));
    }

    return parsedRulePermissions.some((rulePermission) => this.rulePermissionCoversRequest(rulePermission, requestedPermission));
  }

  private parseStoredRulePermissions(rawAction: string): ParsedPermission[] {
    const value = rawAction.trim();
    if (!value) return [];

    const tokens = this.isCanonicalPermissionExpression(value)
      ? value.split(/\s+/).map((part) => part.trim()).filter(Boolean)
      : [value];

    return tokens.map((token) => this.parsePermissionExpression(token, { allowLegacySectionList: true }));
  }

  private isCanonicalPermissionExpression(value: string): boolean {
    return /^(?:organization\/|patient\/)?[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z]+)(?:\?|$)/.test(value);
  }

  private parsePermissionExpression(
    value: string,
    options: Readonly<{ allowLegacySectionList: boolean }>,
  ): ParsedPermission {
    const raw = String(value || '').trim();
    if (!raw) {
      return {
        raw,
        capability: 'Composition.rs',
        resourceType: ResourceTypesFhirR4.Composition,
        filters: {},
      };
    }

    if (options.allowLegacySectionList && !this.isCanonicalPermissionExpression(raw)) {
      const sections = raw
        .split(',')
        .map((item) => normalizeCodeSystemAndValue(item.trim()))
        .filter(Boolean);
      return {
        raw,
        capability: 'Composition.rs',
        resourceType: ResourceTypesFhirR4.Composition,
        filters: sections.length > 0 ? { section: sections } : {},
      };
    }

    const withoutPrefix = raw.replace(/^(organization|patient)\//i, '');
    const [head, queryString = ''] = withoutPrefix.split('?', 2);
    const capability = head.trim();
    const resourceType = capability.split('.', 1)[0]?.trim() || capability;
    const params = new URLSearchParams(queryString);
    const filters: Record<string, string[]> = {};
    for (const [key, rawValue] of params.entries()) {
      const values = String(rawValue || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => key === 'section' ? normalizeCodeSystemAndValue(item) : item);
      if (values.length > 0) filters[key] = values;
    }

    return {
      raw,
      capability,
      resourceType,
      filters,
    };
  }

  private rulePermissionCoversRequest(rulePermission: ParsedPermission, requestedPermission: ParsedPermission): boolean {
    if (rulePermission.resourceType !== requestedPermission.resourceType) return false;

    const requestedFilterKeys = Object.keys(requestedPermission.filters);
    for (const key of requestedFilterKeys) {
      const requestedValues = requestedPermission.filters[key] || [];
      if (requestedValues.length === 0) continue;
      if (requestedValues.includes('*')) continue;

      const normalizedRequestedValues = requestedValues.map((value) => key === 'section' ? normalizeCodeSystemAndValue(value) : value);
      const ruleValues = (rulePermission.filters[key] || []).map((value) => key === 'section' ? normalizeCodeSystemAndValue(value) : value);
      if (ruleValues.length === 0) return false;
      if (ruleValues.includes('*')) continue;
      if (!normalizedRequestedValues.every((value) => ruleValues.includes(value))) return false;
    }

    return true;
  }

  private resolveRuleMatchKind(
    rule: any,
    actor: ReturnType<typeof parseActorFromSub>,
    actorEmail: string | undefined,
    jurisdiction: string,
    actorSubjectAliases?: ReadonlySet<string>,
  ): 'direct' | 'organization' | 'jurisdiction' | undefined {
    const ruleActor = String(getClaimValue<string>(rule, 'Consent.actor-identifier') || '').trim();
    if (!ruleActor) return undefined;

    if (actorEmail && ruleActor.toLowerCase() === actorEmail) return 'direct';
    if (ruleActor === actor.sub) return 'direct';
    if (actorSubjectAliases?.has(ruleActor)) return 'direct';

    if (ruleActor.startsWith('did:web:')) {
      if (actor.organization && (ruleActor === actor.organization || ruleActor.startsWith(`${actor.organization}:`))) {
        return ruleActor === actor.sub ? 'direct' : 'organization';
      }
      if (ruleActor === actor.sub) return 'direct';
    }

    const normalizedRuleJurisdiction = this.normalizeJurisdictionRuleActor(ruleActor);
    if (normalizedRuleJurisdiction && normalizedRuleJurisdiction === jurisdiction) return 'jurisdiction';

    return undefined;
  }

  /**
   * Adds hosted/external DID aliases only after a verified VP credential binds
   * the exact requesting actor. Provider path vocabulary and DID host may vary;
   * the portable member identity is the terminal identifier plus coded role.
   */
  private addPortableMemberRuleAliases(
    rules: any[],
    actor: ReturnType<typeof parseActorFromSub>,
    aliases: Set<string>,
  ): void {
    if (!actor.identifier || !actor.role) return;
    const normalizedRole = normalizeConsentActorRole(
      actor.role,
      actor.memberKind === 'individual' ? 'family' : 'professional',
    );
    for (const rule of rules || []) {
      const ruleActors = String(getClaimValue<string>(rule, 'Consent.actor-identifier') || '')
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.startsWith('did:web:'));
      for (const ruleActor of ruleActors) {
        const parsedRuleActor = parseActorFromSub(ruleActor);
        if (!parsedRuleActor.identifier || !parsedRuleActor.role) continue;
        const normalizedRuleRole = normalizeConsentActorRole(
          parsedRuleActor.role,
          parsedRuleActor.memberKind === 'individual' ? 'family' : 'professional',
        );
        if (parsedRuleActor.identifier === actor.identifier && normalizedRuleRole === normalizedRole) {
          aliases.add(ruleActor);
        }
      }
    }
  }

  private normalizeJurisdictionRuleActor(ruleActor: string): string | undefined {
    const direct = String(ruleActor || '').trim().toUpperCase();
    if (/^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/.test(direct)) return direct;
    const isoStd = direct.match(/^URN:ISO:STD:ISO:3166\|([A-Z]{2})$/);
    if (isoStd) return isoStd[1];
    const subdivision = direct.match(/^URN:ISO:3166-2:([A-Z]{2}-[A-Z0-9]{1,3})$/);
    if (subdivision) return subdivision[1];
    const iso = direct.match(/^URN:ISO:3166:([A-Z]{2})$/);
    if (iso) return iso[1];
    return undefined;
  }

  private resolvePrecedence(rule: any, matchKind: 'direct' | 'organization' | 'jurisdiction'): number {
    const decision = String(getClaimValue<string>(rule, 'Consent.decision') || '').trim();
    if (matchKind === 'direct') return decision === 'deny' ? 10 : 11;
    if (matchKind === 'organization') return decision === 'deny' ? 20 : 21;
    return decision === 'deny' ? 30 : 31;
  }
}
