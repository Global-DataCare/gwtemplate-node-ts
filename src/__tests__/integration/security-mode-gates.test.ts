// Flow contract: reuse shared test fixtures and canonical types; do not introduce duplicated literals.
import { ResourceTypesFhirR4 } from 'gdc-common-utils-ts/constants/fhir-resource-types';
import {
  HttpAuthorizationSchemes,
  HttpHeaderNames,
  HttpMediaTypes,
  HttpStatusCodes,
} from 'gdc-common-utils-ts/constants/http';
import { GatewayRouteFormats, GatewayRouteSections } from 'gdc-common-utils-ts/constants/gateway-response';
import { IdentityAuthActions, IdentityAuthRequestFields } from 'gdc-common-utils-ts/constants/identity-auth';
import { Format, JobAction, Resource } from 'gdc-common-utils-ts/constants/Schemas';
import { BundleTypes } from 'gdc-common-utils-ts/models/bundle-editor-types';
import express from 'express';
import request from 'supertest';
import { importJWK, SignJWT } from 'jose';
import { computeRfc7638JwkThumbprint, toJwkThumbprintSha256Urn } from 'gdc-common-utils-ts/utils/jwk-thumbprint';
import { createApiRouter } from '../../routes/api';
import { AppAuthorizationManager } from '../../managers/AppAuthorizationManager';
import {
  buildDeterministicIdTokenFixture,
  buildDeterministicVpTokenFixture,
  DeterministicJwtTokenVerifier,
} from '../utils/deterministic-jwt-fixtures';
import {
  EXAMPLE_ACCOUNT_OWNER_ID,
  EXAMPLE_DEMO_PORTAL_ID_TOKEN,
  EXAMPLE_EMAIL_CONTROLLER_ORG,
  EXAMPLE_EMPLOYEE_ACTIVATION_CODE,
  EXAMPLE_EMPLOYEE_DEVICE_INSTANCE_ID_PRIMARY,
  EXAMPLE_PROFILE_PROVIDER_DID,
  EXAMPLE_ROUTE_VERSION,
  EXAMPLE_SECTOR,
  EXAMPLE_TENANT_IDENTIFIER,
  EXAMPLE_TENANT_ROUTE_CONTEXT,
  EXAMPLE_COMMUNICATION_THREAD_ID,
  EXAMPLE_CONTROLLER_DID,
  EXAMPLE_CONTROLLER_SIGN_KEY,
} from 'gdc-common-utils-ts/examples/shared';
import { ClaimsOfferSchemaorg, ClaimsOrderSchemaorg } from 'gdc-common-utils-ts/constants/schemaorg';
import { buildUnsignedJwt } from 'gdc-common-utils-ts/utils/jwt';
import { getTenantVaultId } from '../../utils/tenant';
import { AuthRejection } from '../../utils/auth-rejection';
import { exampleExternalDataset, exampleExternalDataService } from '../data/public-offering.data';

/**
 * Transport security contract: encrypted post-DCR traffic resolves keys by
 * issuer and kid, while only compat-mode plaintext may project a public JWK.
 */

function buildTestApp(options?: { appAuthManager?: any; tenantsCacheManager?: any; kmsService?: any }) {
  const app = express();
  app.use(express.json({ type: ['application/json', 'application/didcomm-plain+json', 'application/fhir+json'] }));
  app.use(express.urlencoded({ extended: true }));

  const queueAdapter = {
    addJob: jest.fn(),
  } as any;

  const tenantsCacheManager = options?.tenantsCacheManager || {
    getDidServiceConfig: jest.fn(),
    getTenant: jest.fn(),
    getCollectionName: jest.fn(),
  };

  const kmsService = options?.kmsService || {
    decodeRequest: jest.fn(),
    getHmacBase64Url: jest.fn(),
    unprotectConfidentialData: jest.fn(),
    getPublicVerificationKey: jest.fn(),
    createDetachedJws: jest.fn(),
  };

  const asyncResponseStore = {
    get: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
  } as any;

  const vaultRepository = {
    query: jest.fn(),
    getContainersInSection: jest.fn(),
  } as any;

  const cryptographyService = {
    verifyDetachedJws: jest.fn(),
  } as any;

  app.use(
    createApiRouter(
      queueAdapter,
      tenantsCacheManager,
      kmsService,
      asyncResponseStore,
      vaultRepository,
      cryptographyService,
      'http://localhost:3000',
      options?.appAuthManager,
    ),
  );
  return { app, queueAdapter, tenantsCacheManager, kmsService, vaultRepository, cryptographyService };
}

describe('SECURITY_MODE content-type gates', () => {
  const targetPath = '/host/cds-es/v1/health-care/ping/org.schema/Organization/_batch';
  const credentialPath = '/host/cds-es/v1/health-care/identity/oidc/credential';
  const previousEnv = process.env;

  afterEach(() => {
    process.env = previousEnv;
  });

  it('rejects application/json in strict mode', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const { app } = buildTestApp();
    const response = await request(app)
      .post(targetPath)
      .set('Content-Type', 'application/json')
      .send({ thid: 'thid-1' });

    expect(response.status).toBe(415);
  });

  it('accepts application/json in compat mode when JSON_LEGACY=true', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const { app } = buildTestApp();
    const response = await request(app)
      .post(targetPath)
      .set('Content-Type', 'application/json')
      .send({});

    expect(response.status).toBe(400);
  });

  it('rejects application/fhir+json in compat mode when FHIR_LEGACY=false', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const { app } = buildTestApp();
    const response = await request(app)
      .post(targetPath)
      .set('Content-Type', 'application/fhir+json')
      .send({});

    expect(response.status).toBe(415);
  });

  it('accepts didcomm-plaintext in demo mode', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'demo',
      DEMO_ALLOW_INSECURE_BEARER: 'true',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const { app } = buildTestApp();
    const response = await request(app)
      .post(targetPath)
      .set('Content-Type', 'application/didcomm-plain+json')
      .send({});

    expect(response.status).toBe(400);
  });

  /**
   * Journey:
   * 1. A local FHIR client sends one Communication Bundle with an unsigned demo bearer.
   * 2. GW accepts that bearer only because the explicit demo switch is enabled.
   * 3. The queued job preserves `sub` so managers can enforce clinical author ownership.
   * Authorization invariant: this decoding path is unavailable outside demo mode.
   * Persistence invariant: the bearer stays in job security metadata, never in the FHIR resource.
   */
  it('preserves an insecure demo bearer subject for a FHIR transport job', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'demo',
      DEMO_ALLOW_INSECURE_BEARER: 'true',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'false',
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#individual:org.hl7.fhir.r4',
        selector: { sector: EXAMPLE_SECTOR, section: 'individual', format: 'org.hl7.fhir.r4' },
        serviceEndpoint: 'Communication',
        actions: ['_batch'],
      }]),
      getTenant: jest.fn(async () => ({})),
      getCollectionName: jest.fn(),
    };
    const harness = buildTestApp({ tenantsCacheManager });
    const bearer = buildUnsignedJwt({ sub: EXAMPLE_PROFILE_PROVIDER_DID });

    const response = await request(harness.app)
      .post(`/${EXAMPLE_TENANT_IDENTIFIER}/cds-ES/v1/${EXAMPLE_SECTOR}/individual/org.hl7.fhir.r4/Communication/_batch`)
      .set('Content-Type', 'application/fhir+json')
      .set('Authorization', `Bearer ${bearer}`)
      .send({
        resourceType: ResourceTypesFhirR4.Bundle,
        type: 'batch',
        id: 'demo-fhir-communication',
        thid: 'demo-fhir-communication',
        entry: [],
      });

    expect(response.status).toBe(202);
    expect(harness.queueAdapter.addJob).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        content: expect.objectContaining({
          meta: expect.objectContaining({
            bearer: expect.objectContaining({
              jwt: expect.objectContaining({
                payload: expect.objectContaining({ sub: EXAMPLE_PROFILE_PROVIDER_DID }),
              }),
            }),
          }),
        }),
      }),
    );
  });

  /**
   * Firebase ID tokens do not need product-specific tenant claims. The
   * canonical identity route is validated first and its tenant is preserved in
   * the queued exchange job consumed by IdentityTokenManager.
   */
  it('queues Token/_exchange with the validated route tenant when Firebase has no tenant_id', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'true',
    };
    const vaultId = `${EXAMPLE_SECTOR}_${EXAMPLE_TENANT_IDENTIFIER}`;
    const tenantsCacheManager = {
      tenantExists: jest.fn(async (candidate: string) => candidate === vaultId),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => 'tenant-collection'),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#identity:openid',
        selector: { sector: EXAMPLE_SECTOR, section: 'identity', format: 'openid' },
        serviceEndpoint: 'Token',
        actions: ['_exchange'],
      }]),
      getTenant: jest.fn(async () => ({})),
    };
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({ payload: {
        sub: EXAMPLE_ACCOUNT_OWNER_ID,
        email: EXAMPLE_EMAIL_CONTROLLER_ORG,
        email_verified: true,
      } })),
    };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager });

    const response = await request(harness.app)
      .post(`/host/cds-ES/v1/${EXAMPLE_SECTOR}/${EXAMPLE_TENANT_IDENTIFIER}/identity/auth/_exchange`)
      .set('Content-Type', 'application/didcomm-plain+json')
      .set('Authorization', `Bearer ${EXAMPLE_DEMO_PORTAL_ID_TOKEN}`)
      .send({
        thid: 'exchange-route-tenant',
        subject_token: EXAMPLE_EMPLOYEE_ACTIVATION_CODE,
        client_instance_id: EXAMPLE_EMPLOYEE_DEVICE_INSTANCE_ID_PRIMARY,
      });

    expect(response.status).toBe(202);
    expect(harness.queueAdapter.addJob).toHaveBeenCalledWith(
      expect.stringContaining(`${vaultId}:Token:_exchange`),
      expect.objectContaining({
        tenantId: EXAMPLE_TENANT_IDENTIFIER,
        sector: EXAMPLE_SECTOR,
        content: expect.objectContaining({
          meta: expect.objectContaining({
            bearer: expect.objectContaining({
              jwt: expect.objectContaining({
                payload: expect.not.objectContaining({ tenant_id: expect.anything() }),
              }),
            }),
          }),
        }),
      }),
    );
  });

  it('queues OTP wallet recovery for the exact routed tenant and installation', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'true',
    };
    const vaultId = `${EXAMPLE_SECTOR}_${EXAMPLE_TENANT_IDENTIFIER}`;
    const tenantsCacheManager = {
      tenantExists: jest.fn(async (candidate: string) => candidate === vaultId),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => 'tenant-collection'),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#identity:openid',
        selector: { sector: EXAMPLE_SECTOR, section: 'identity', format: 'openid' },
        serviceEndpoint: 'Token',
        actions: ['_exchange', '_recover'],
      }]),
      getTenant: jest.fn(async () => ({})),
    };
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({ payload: {
        sub: EXAMPLE_ACCOUNT_OWNER_ID,
        email: EXAMPLE_EMAIL_CONTROLLER_ORG,
        email_verified: true,
        professional_auth_method: 'email_otp',
      } })),
    };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager });

    const response = await request(harness.app)
      .post(`/host/cds-ES/v1/${EXAMPLE_SECTOR}/${EXAMPLE_TENANT_IDENTIFIER}/identity/auth/_recover`)
      .set('Content-Type', 'application/didcomm-plain+json')
      .set('Authorization', `Bearer ${EXAMPLE_DEMO_PORTAL_ID_TOKEN}`)
      .send({
        thid: 'recover-routed-installation',
        client_instance_id: EXAMPLE_EMPLOYEE_DEVICE_INSTANCE_ID_PRIMARY,
      });

    expect(response.status).toBe(202);
    expect(harness.queueAdapter.addJob).toHaveBeenCalledWith(
      expect.stringContaining(`${vaultId}:Token:_recover`),
      expect.objectContaining({
        action: '_recover',
        tenantId: EXAMPLE_TENANT_IDENTIFIER,
        sector: EXAMPLE_SECTOR,
        content: expect.objectContaining({
          body: expect.objectContaining({
            client_instance_id: EXAMPLE_EMPLOYEE_DEVICE_INSTANCE_ID_PRIMARY,
          }),
        }),
      }),
    );
  });

  /**
   * A professional-seat Offer belongs to the tenant, but its commercial Order
   * is submitted through the host registry. The host path must keep routing the
   * Order to the host while resolving post-DCR sender keys from the issuer
   * tenant. The restricted catalog reproduces the historical staging state.
   */
  it('resolves encrypted host Order sender keys despite a historical host catalog', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const tenantId = 'example-tenant';
    const tenantVaultId = `onehealth-research_${tenantId}`;
    const tenantCollection = 'tenant-physical-collection';
    const issuerDid = `did:web:gateway.example:${tenantId}:cds-es:v1:onehealth-research:employee:controller`;
    const signingKid = 'registered-signing-kid';
    const encryptionKid = 'registered-encryption-kid';
    const tenantsCacheManager = {
      tenantExists: jest.fn(async (vaultId: string) => vaultId === tenantVaultId),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async (vaultId: string) => vaultId === tenantVaultId ? tenantCollection : 'host'),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#registry:org.schema',
        selector: { section: 'registry', format: 'org.schema' },
        serviceEndpoint: 'Organization',
        actions: ['_batch', '_activate'],
      }]),
      getTenant: jest.fn(),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'professional-order-thid',
          iss: issuerDid,
          jti: 'professional-order-jti',
          meta: {
            jws: { protected: { alg: 'ES384', kid: signingKid }, signature: 'signature' },
            jwe: { header: { skid: encryptionKid } },
          },
          body: { data: [] },
        },
      })),
      getHmacBase64Url: jest.fn(async (value: string, vaultId: string) => `${vaultId}:${value}`),
      unprotectConfidentialData: jest.fn(async () => ({
        didDocument: {
          verificationMethod: [
            { id: `${issuerDid}#${signingKid}`, publicKeyJwk: { kty: 'EC', crv: 'P-384', x: 'x', y: 'y' } },
            { id: `${issuerDid}#${encryptionKid}`, publicKeyJwk: { kty: 'OKP', crv: 'ML-KEM-768', x: 'enc' } },
          ],
        },
      })),
    };
    const appAuthManager = { verifyBearerToken: jest.fn(async () => ({ sub: 'portal-session' })) };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    harness.vaultRepository.query.mockImplementation(async (vaultId: string) =>
      vaultId === tenantCollection ? [{ protected: 'employee-document' }] : []);
    harness.cryptographyService.verifyDetachedJws.mockResolvedValue(true);

    const response = await request(harness.app)
      .post('/host/cds-es/v1/test/registry/org.schema/Order/_batch')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('Authorization', 'Bearer portal-token')
      .send({ request: 'compact-jwe' });

    expect(response.status).toBe(202);
    expect(harness.vaultRepository.query).toHaveBeenCalledWith(
      tenantCollection,
      expect.objectContaining({ sectionId: expect.any(String) }),
    );
    expect(harness.queueAdapter.addJob).toHaveBeenCalledWith(
      expect.stringContaining('host:Order:_batch'),
      expect.any(Object),
    );
  });

  it('authorizes a pre-DCR Order only with the controller keys protected in its pending Offer', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const offerId = 'urn:uuid:pending-reviewed-offer';
    const senderDid = 'did:web:controller.example';
    const signerJwk = {
      kid: 'reviewed-signing-key', kty: 'AKP', alg: 'ML-DSA-44', pub: 'reviewed-signing-public', use: 'sig',
    };
    const encrypterJwk = {
      kid: 'reviewed-encryption-key', kty: 'OKP', crv: 'ML-KEM-768', x: 'reviewed-encryption-public', use: 'enc',
    };
    const unreviewedEnvelopeJwk = {
      kid: signerJwk.kid, kty: 'AKP', alg: 'ML-DSA-44', pub: 'unreviewed-signing-public', use: 'sig',
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => false),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => 'host-physical-collection'),
      getDidServiceConfig: jest.fn(async () => []),
      getTenant: jest.fn(),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'pending-order-thread',
          iss: senderDid,
          meta: {
            jws: { protected: { kid: signerJwk.kid, jwk: unreviewedEnvelopeJwk }, signature: 'signature' },
            jwe: { header: { skid: encrypterJwk.kid } },
          },
          body: {
            data: [{ resource: { meta: { claims: { [ClaimsOrderSchemaorg.acceptedOfferIdentifier]: offerId } } } }],
          },
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(async () => ({
        claims: { [ClaimsOfferSchemaorg.identifier]: offerId },
        registrationControllerDid: senderDid,
        registrationKeys: { signerJwk, encrypterJwk },
      })),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const appAuthManager = { verifyBearerToken: jest.fn(async () => ({ sub: 'portal-session' })) };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    harness.vaultRepository.query.mockResolvedValue([{ protected: 'pending-offer' }]);
    harness.cryptographyService.verifyDetachedJws.mockResolvedValue(true);

    const response = await request(harness.app)
      .post('/host/cds-001/v1/test/registry/org.schema/Order/_batch')
      .set('Authorization', 'Bearer portal-token')
      .type('form')
      .send({ request: 'compact-jwe' });

    expect(response.status).toBe(202);
    expect(kmsService.unprotectConfidentialData).toHaveBeenCalledWith({ protected: 'pending-offer' }, 'host');
    expect(harness.cryptographyService.verifyDetachedJws).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.any(String),
      signerJwk,
    );
    expect(harness.cryptographyService.verifyDetachedJws).not.toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.any(String),
      unreviewedEnvelopeJwk,
    );
  });

  it('authorizes an organization transaction only with its explicit reviewed controller binding', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const senderDid = 'did:web:controller.example';
    const signerJwk = {
      kid: 'declared-signing-key', kty: 'AKP', alg: 'ML-DSA-44', pub: 'declared-signing-public', use: 'sig',
    };
    const encrypterJwk = {
      kid: 'declared-encryption-key', kty: 'OKP', crv: 'ML-KEM-768', x: 'declared-encryption-public', use: 'enc',
    };
    const unreviewedEnvelopeJwk = { ...signerJwk, pub: 'unreviewed-signing-public' };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => false),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => 'host-physical-collection'),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#registry:org.schema',
        selector: { section: 'registry', format: 'org.schema' },
        serviceEndpoint: 'Organization',
        actions: ['_transaction'],
      }]),
      getTenant: jest.fn(),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'organization-transaction-thread',
          iss: senderDid,
          meta: {
            jws: { protected: { kid: signerJwk.kid, jwk: unreviewedEnvelopeJwk }, signature: 'signature' },
            jwe: { header: { skid: encrypterJwk.kid } },
          },
          body: {
            data: [{ resource: { controller: { did: senderDid, jwks: { keys: [signerJwk, encrypterJwk] } } } }],
          },
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const appAuthManager = { verifyBearerToken: jest.fn(async () => ({ sub: 'verified-account-subject' })) };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    harness.cryptographyService.verifyDetachedJws.mockResolvedValue(true);

    const response = await request(harness.app)
      .post('/host/cds-001/v1/test/registry/org.schema/Organization/_transaction')
      .set('Authorization', 'Bearer signed-account-token')
      .type('form')
      .send({ request: 'compact-jwe' });

    expect(response.status).toBe(202);
    expect(harness.cryptographyService.verifyDetachedJws).toHaveBeenCalledWith(
      expect.any(Uint8Array), expect.any(String), signerJwk,
    );
    expect(harness.cryptographyService.verifyDetachedJws).not.toHaveBeenCalledWith(
      expect.any(Uint8Array), expect.any(String), unreviewedEnvelopeJwk,
    );
  });

  it('normalizes an encrypted SDK token exchange payload into the manager body contract', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };

    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({
        valid: true,
        payload: { sub: 'verified-account-subject' },
      })),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'profile-activation-exchange',
          iss: 'did:web:controller.example',
          subject_token: 'single-use-activation-code',
          client_instance_id: 'browser-installation',
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => 'tenant-physical-collection'),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#identity:openid',
        selector: { section: 'identity', format: 'openid' },
        serviceEndpoint: 'Token',
        actions: ['_exchange'],
      }]),
      getTenant: jest.fn(async () => ({ authorizationStatus: 'active' })),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, kmsService, tenantsCacheManager });

    const response = await request(app)
      .post('/example-tenant/cds-ca-bc/v1/health-care/identity/openid/Token/_exchange')
      .set('Authorization', 'Bearer signed-account-token')
      .type('form')
      .send({ request: 'opaque-jwe' });

    expect(response.status).toBe(202);
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
    expect(queueAdapter.addJob.mock.calls[0][1].content.body).toMatchObject({
      subject_token: 'single-use-activation-code',
      client_instance_id: 'browser-installation',
    });
  });

  it('verifies the embedded wallet key during encrypted pre-DCR token exchange', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };
    const embeddedJwk = EXAMPLE_CONTROLLER_SIGN_KEY;
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({
        valid: true,
        payload: { sub: EXAMPLE_ACCOUNT_OWNER_ID },
      })),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: EXAMPLE_COMMUNICATION_THREAD_ID,
          iss: EXAMPLE_CONTROLLER_DID,
          meta: {
            jws: {
              protected: { alg: embeddedJwk.alg, kid: embeddedJwk.kid, jwk: embeddedJwk },
              signature: 'wallet-signature',
            },
            jwe: { header: { skid: 'new-wallet-encryption-key' } },
          },
          body: {
            [IdentityAuthRequestFields.SubjectToken]: EXAMPLE_EMPLOYEE_ACTIVATION_CODE,
            [IdentityAuthRequestFields.ClientInstanceId]: EXAMPLE_EMPLOYEE_DEVICE_INSTANCE_ID_PRIMARY,
          },
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => 'tenant-physical-collection'),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#identity:openid',
        selector: { section: GatewayRouteSections.Identity, format: GatewayRouteFormats.OpenId },
        serviceEndpoint: 'Token',
        actions: [IdentityAuthActions.Exchange],
      }]),
      getTenant: jest.fn(async () => ({ authorizationStatus: 'active' })),
    };
    const harness = buildTestApp({ appAuthManager, kmsService, tenantsCacheManager });
    harness.cryptographyService.verifyDetachedJws.mockResolvedValue(true);

    const response = await request(harness.app)
      .post(`/${EXAMPLE_TENANT_IDENTIFIER}/cds-${EXAMPLE_TENANT_ROUTE_CONTEXT.jurisdiction}/${EXAMPLE_ROUTE_VERSION}/${EXAMPLE_SECTOR}/${GatewayRouteSections.Identity}/${GatewayRouteFormats.OpenId}/Token/${IdentityAuthActions.Exchange}`)
      .set(HttpHeaderNames.Authorization, `${HttpAuthorizationSchemes.Bearer} ${EXAMPLE_DEMO_PORTAL_ID_TOKEN}`)
      .type('form')
      .send({ request: 'opaque-jwe' });

    expect(response.status).toBe(HttpStatusCodes.Accepted);
    expect(harness.cryptographyService.verifyDetachedJws).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      embeddedJwk,
    );
    expect(harness.vaultRepository.query).not.toHaveBeenCalled();
    expect(harness.queueAdapter.addJob).toHaveBeenCalledTimes(1);
  });

  /**
   * Historical DCR updated the encrypted controller DID keys but left the
   * bootstrap kid blind indexes in place. An indexed miss may scan only the
   * resolved tenant scopes and must still match issuer plus both channel keys.
   */
  it.each([
    { route: 'entity/org.schema/Employee/_search', serviceSection: 'entity', serviceResource: 'employee',
      action: '_search', data: [] },
    { route: 'organization/org.w3.dcat/Catalog/_upsert', serviceSection: 'organization', serviceResource: 'Catalog',
      action: '_upsert', data: [exampleExternalDataset, exampleExternalDataService] },
  ])('resolves encrypted tenant traffic for $route with historical stale DCR kid indexes', async scenario => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'false',
    };
    const tenantId = 'historical-tenant';
    const tenantVaultId = `onehealth-research_${tenantId}`;
    const tenantCollection = 'tenant-physical-collection';
    const issuerDid = `did:web:gateway.example:${tenantId}:cds-us:v1:onehealth-research:employee:controller`;
    const signingKid = 'current-dcr-signing-kid';
    const encryptionKid = 'current-dcr-encryption-kid';
    const employeeDocument = { id: 'controller-employee', jwe: { ciphertext: 'protected' } };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async (vaultId: string) => vaultId === tenantVaultId),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getCollectionName: jest.fn(async () => tenantCollection),
      getDidServiceConfig: jest.fn(async () => [{
        id: `#${scenario.serviceSection}:org.schema:${scenario.serviceResource}:${scenario.action}`,
        selector: { section: scenario.serviceSection, format: 'org.schema' },
        serviceEndpoint: scenario.serviceResource,
        actions: [scenario.action],
      }]),
      getTenant: jest.fn(async () => ({ status: 'active' })),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({ content: {
        thid: 'inventory-thid', iss: issuerDid, jti: 'inventory-jti',
        meta: {
          jws: { protected: { alg: 'ML-DSA-44', kid: signingKid }, signature: 'signature' },
          jwe: { header: { skid: encryptionKid } },
        },
        body: { data: scenario.data },
      } })),
      getHmacBase64Url: jest.fn(async (value: string, vaultId: string) => `${vaultId}:${value}`),
      unprotectConfidentialData: jest.fn(async () => ({ didDocument: {
        id: issuerDid,
        verificationMethod: [
          { id: `${issuerDid}#${signingKid}`, publicKeyJwk: { kid: signingKid, kty: 'AKP', alg: 'ML-DSA-44' } },
          { id: `${issuerDid}#${encryptionKid}`, publicKeyJwk: { kid: encryptionKid, kty: 'OKP', crv: 'ML-KEM-768' } },
        ],
      } })),
    };
    const appAuthManager = { verifyBearerToken: jest.fn(async () => ({ sub: 'portal-session' })) };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    harness.vaultRepository.query.mockResolvedValue([]);
    harness.vaultRepository.getContainersInSection.mockImplementation(async (scope: string) => (
      scope === tenantCollection ? [employeeDocument] : []
    ));
    harness.cryptographyService.verifyDetachedJws.mockResolvedValue(true);

    const response = await request(harness.app)
      .post(`/${tenantId}/cds-us/v1/onehealth-research/${scenario.route}`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('Authorization', 'Bearer portal-token')
      .send({ request: 'compact-jwe' });

    expect(response.status).toBe(202);
    expect(harness.vaultRepository.getContainersInSection).toHaveBeenCalledWith(
      tenantCollection,
      expect.any(String),
    );
    expect(harness.cryptographyService.verifyDetachedJws).toHaveBeenCalled();
    expect(harness.queueAdapter.addJob).toHaveBeenCalledTimes(1);
  });

  it('allows host organization _activate without bearer in demo mode', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'demo',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'false',
      DIDCOMM_PLAIN: 'true',
    };

    const { app } = buildTestApp();
    const response = await request(app)
      .post('/host/cds-es/v1/test/registry/org.schema/Organization/_activate')
      .set('Content-Type', 'application/json')
      .send({});

    // If bearer were still mandatory here, we'd get 401.
    expect(response.status).toBe(400);
  });

  it('requires bearer in strict mode when insecure bearer is disabled', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'true',
    };

    const { app } = buildTestApp();
    const response = await request(app)
      .post(credentialPath)
      .set('Content-Type', 'application/json')
      .send({});

    expect(response.status).toBe(401);
    expect(response.text || '').toContain('Missing or invalid Bearer token');
  });

  it('rejects invalid bearer in strict mode when validation is enforced', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'true',
    };

    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => {
        throw new Error('bad token');
      }),
    };
    const { app } = buildTestApp({ appAuthManager });
    const response = await request(app)
      .post(credentialPath)
      .set('Content-Type', 'application/json')
      .set('Authorization', 'Bearer invalid-token')
      .send({});

    expect(appAuthManager.verifyBearerToken).toHaveBeenCalledWith('invalid-token');
    expect(response.status).toBe(401);
    expect(response.text || '').toContain('Invalid Bearer token');
  });

  it('calls verifyIdToken for valid bearer in strict mode and continues request flow', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'true',
    };

    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({ sub: 'test-client' })),
    };
    const { app } = buildTestApp({ appAuthManager });
    const response = await request(app)
      .post(credentialPath)
      .set('Content-Type', 'application/json')
      .set('Authorization', 'Bearer valid-token')
      .send({});

    expect(appAuthManager.verifyBearerToken).toHaveBeenCalledWith('valid-token');
    // Should fail later due to tenant setup in this test harness, not due to bearer auth.
    expect(response.status).toBe(404);
  });

  it('propagates verified bearer payload into Organization/_issue jobs in strict mode', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'true',
    };

    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({
        valid: true,
        payload: { email: 'controller@example.org', sub: 'controller-sub-001' },
      })),
    };
    const tenantsCacheManager = {
      getDidServiceConfig: jest.fn(async () => [{
        id: '#registry:org.schema',
        selector: { section: 'registry', format: 'org.schema' },
        serviceEndpoint: 'organization',
        actions: ['_issue'],
      }]),
      getTenant: jest.fn(),
      getCollectionName: jest.fn(),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'issue-thid-001',
          iss: 'did:web:portal.example.org',
          meta: {
            jwe: { header: { jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } },
          },
          body: {
            data: [{
              meta: {
                claims: {
                  'org.schema.Organization.alternateName': 'acme-health',
                  'org.schema.Service.category': 'health-care',
                },
              },
            }],
          },
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    const response = await request(app)
      .post('/host/cds-es/v1/health-care/registry/org.schema/Organization/_issue')
      .set('Authorization', 'Bearer valid-token')
      .type('form')
      .send({ request: 'opaque-jwe' });

    expect(response.status).toBe(202);
    expect(appAuthManager.verifyBearerToken).toHaveBeenCalledWith('valid-token', undefined, undefined);
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
    const queuedJob = queueAdapter.addJob.mock.calls[0][1];
    expect(queuedJob.content.meta.bearer.jwt.payload).toEqual({
      email: 'controller@example.org',
      sub: 'controller-sub-001',
    });
  });

  it('accepts a deterministically signed id_token from one virtual BFF issuer in strict mode', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'true',
    };

    const fixture = await buildDeterministicIdTokenFixture({
      seed: 'gw-security-mode-seed-001',
      issuer: 'did:web:bff.demo.example',
      audience: 'gw-demo-audience',
      subject: 'controller-sub-001',
      email: 'controller@example.org',
      extraClaims: {
        tenant_id: 'acme-id',
      },
    });
    const tokenVerifier = new DeterministicJwtTokenVerifier({
      issuer: 'did:web:bff.demo.example',
      audience: 'gw-demo-audience',
      publicJwk: fixture.publicJwk,
    });
    const appAuthManager = new AppAuthorizationManager(
      {
        get: jest.fn(),
        put: jest.fn(),
        createNewVault: jest.fn(),
        vaultExists: jest.fn(),
        getVaultConfig: jest.fn(),
        createNewSection: jest.fn(),
        updateSection: jest.fn(),
        getAllSections: jest.fn(),
        sectionExists: jest.fn(),
        getContainersListInSection: jest.fn(),
        getContainersInSection: jest.fn(),
        getHistory: jest.fn(),
        query: jest.fn(),
        delete: jest.fn(),
        purge: jest.fn(),
      } as any,
      tokenVerifier,
      {
        getPublicVerificationKey: jest.fn(),
        init: jest.fn(),
        provisionKeys: jest.fn(),
        getPublicJwks: jest.fn(),
        getPublicEncryptionKey: jest.fn(),
        getHostPublicJwkSet: jest.fn(),
        decodeRequest: jest.fn(),
        signWithManagedKey: jest.fn(),
        signWithReconstructedKey: jest.fn(),
        encodeResponse: jest.fn(),
        createDetachedJws: jest.fn(),
        createCompactJws: jest.fn(),
        protectConfidentialData: jest.fn(),
        unprotectConfidentialData: jest.fn(),
        getHmacBase64Url: jest.fn(),
        protectAttributesNameAndValue: jest.fn(),
      } as any,
      {
        verifyJws: jest.fn(),
      } as any,
    );
    const tenantsCacheManager = {
      getDidServiceConfig: jest.fn(async () => [{
        id: '#registry:org.schema',
        selector: { section: 'registry', format: 'org.schema' },
        serviceEndpoint: 'organization',
        actions: ['_issue'],
      }]),
      getTenant: jest.fn(),
      getCollectionName: jest.fn(),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'issue-thid-oidc-001',
          iss: 'did:web:portal.example.org',
          meta: {
            jwe: { header: { jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } },
          },
          body: {
            data: [{
              meta: {
                claims: {
                  'org.schema.Organization.alternateName': 'acme-health',
                  'org.schema.Service.category': 'health-care',
                },
              },
            }],
          },
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    const response = await request(app)
      .post('/host/cds-es/v1/health-care/registry/org.schema/Organization/_issue')
      .set('Authorization', `Bearer ${fixture.compactToken}`)
      .type('form')
      .send({ request: 'opaque-jwe' });

    expect(response.status).toBe(202);
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
    const queuedJob = queueAdapter.addJob.mock.calls[0][1];
    expect(queuedJob.content.meta.bearer.jwt.payload).toMatchObject({
      email: 'controller@example.org',
      tenant_id: 'acme-id',
      sub: 'controller-sub-001',
    });
  });

  it('accepts one deterministically signed controller proof bearer on host lifecycle routes in strict mode', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'strict',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'true',
    };

    const fixture = await buildDeterministicVpTokenFixture({
      seed: 'gw-security-mode-vp-seed-001',
      issuerDid: 'did:web:controller.demo.example',
      audience: 'did:web:gw.demo.example#tenant_lifecycle',
      credentials: [
        {
          credential: {
            '@context': ['https://www.w3.org/2018/credentials/v1'],
            type: ['VerifiableCredential', 'LegalRepresentativeCredential'],
            issuer: 'did:web:ica.demo.example',
            issuanceDate: '2040-01-01T00:00:00.000Z',
            credentialSubject: {
              id: 'did:web:controller.demo.example',
              memberOf: { taxID: 'B12345678' },
              hasOccupation: { identifier: { value: 'RESPRSN' } },
            },
          },
        },
      ],
    });

    const appAuthManager = new AppAuthorizationManager(
      {
        get: jest.fn(),
        put: jest.fn(),
        createNewVault: jest.fn(),
        vaultExists: jest.fn(),
        getVaultConfig: jest.fn(),
        createNewSection: jest.fn(),
        updateSection: jest.fn(),
        getAllSections: jest.fn(),
        sectionExists: jest.fn(),
        getContainersListInSection: jest.fn(),
        getContainersInSection: jest.fn(),
        getHistory: jest.fn(),
        query: jest.fn(),
        delete: jest.fn(),
        purge: jest.fn(),
      } as any,
      {
        verify: jest.fn(async () => ({ valid: false, error: 'not an id token' })),
      } as any,
      {
        getPublicVerificationKey: jest.fn(),
        init: jest.fn(),
        provisionKeys: jest.fn(),
        getPublicJwks: jest.fn(),
        getPublicEncryptionKey: jest.fn(),
        getHostPublicJwkSet: jest.fn(),
        decodeRequest: jest.fn(),
        signWithManagedKey: jest.fn(),
        signWithReconstructedKey: jest.fn(),
        encodeResponse: jest.fn(),
        createDetachedJws: jest.fn(),
        createCompactJws: jest.fn(),
        protectConfidentialData: jest.fn(),
        unprotectConfidentialData: jest.fn(),
        getHmacBase64Url: jest.fn(),
        protectAttributesNameAndValue: jest.fn(),
      } as any,
      {
        verifyJws: jest.fn(),
      } as any,
    );
    const tenantsCacheManager = {
      getDidServiceConfig: jest.fn(async () => [{
        id: '#registry:org.schema',
        selector: { section: 'registry', format: 'org.schema' },
        serviceEndpoint: 'organization',
        actions: ['_disable'],
      }]),
      getTenant: jest.fn(),
      getCollectionName: jest.fn(),
    };
    const kmsService = {
      decodeRequest: jest.fn(async () => ({
        content: {
          thid: 'disable-thid-001',
          iss: 'did:web:portal.example.org',
          meta: {
            jwe: { header: { jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } },
          },
          body: {
            data: [{
              meta: {
                claims: {
                  'org.schema.Organization.identifier.value': 'B12345678',
                },
              },
            }],
          },
        },
      })),
      getHmacBase64Url: jest.fn(),
      unprotectConfidentialData: jest.fn(),
      getPublicVerificationKey: jest.fn(),
      createDetachedJws: jest.fn(),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager, kmsService });
    const response = await request(app)
      .post('/host/cds-es/v1/test/registry/org.schema/Organization/_disable')
      .set('Authorization', `Bearer ${fixture.compactToken}`)
      .type('form')
      .send({ request: 'opaque-jwe' });

    expect(response.status).toBe(202);
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
    const queuedJob = queueAdapter.addJob.mock.calls[0][1];
    expect(queuedJob.content.meta.bearer.jwt.payload.iss).toBe('did:web:controller.demo.example');
    expect(queuedJob.content.meta.bearer.jwt.payload.vp).toBeDefined();
  });

  it('correlates a rejected Employee search with its controller rejection in the log', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
    };
    const diagnostics = 'Controller proof bearer kid is not registered for this tenant.';
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => {
        throw new AuthRejection(diagnostics, 'controller_key_not_registered');
      }),
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getTenant: jest.fn(async () => ({ status: 'active' })),
      getCollectionName: jest.fn(async () => EXAMPLE_TENANT_IDENTIFIER),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager });
    const path = `/${EXAMPLE_TENANT_IDENTIFIER}/cds-${EXAMPLE_TENANT_ROUTE_CONTEXT.jurisdiction}/${EXAMPLE_ROUTE_VERSION}/${EXAMPLE_SECTOR}/${GatewayRouteSections.Entity}/${Format.SCHEMA}/${Resource.EMPLOYEE}/${JobAction.SEARCH}`;
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await request(app)
        .post(path)
        .set(HttpHeaderNames.Authorization, `${HttpAuthorizationSchemes.Bearer} ${EXAMPLE_DEMO_PORTAL_ID_TOKEN}`)
        .send({});
      expect(response.status).toBe(401);
      expect(response.body.body.issues.issue[0].diagnostics).toContain(diagnostics);
      expect(response.headers['x-request-id']).toEqual(expect.any(String));
      const serialized = log.mock.calls.map(([entry]) => String(entry)).find((entry) => entry.includes('http_auth_rejected'));
      expect(JSON.parse(serialized ?? '{}')).toMatchObject({
        requestId: response.headers['x-request-id'],
        reason: 'controller_key_not_registered',
        status: 401,
      });
      expect(serialized).not.toContain(diagnostics);
      expect(serialized).not.toContain(EXAMPLE_DEMO_PORTAL_ID_TOKEN);
      expect(queueAdapter.addJob).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('queues Employee search signed with the short thumbprint of the registered key', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'true',
    };
    const issuer = EXAMPLE_CONTROLLER_DID;
    const fixture = await buildDeterministicVpTokenFixture({
      seed: 'registered-employee-search-controller',
      issuerDid: issuer,
      alg: 'ES256K',
      credentials: [],
      extraPayload: { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 },
    });
    const { kty, crv, x, y } = fixture.publicJwk;
    if (kty !== 'EC' || crv !== 'secp256k1' || !x || !y) throw new Error('Expected the ES256K fixture public key');
    const publicJwk = { kty, crv, x, y } as const;
    const kid = computeRfc7638JwkThumbprint(publicJwk);
    const registeredKid = toJwkThumbprintSha256Urn(publicJwk);
    const token = await new SignJWT(fixture.payload).setProtectedHeader({ alg: 'ES256K', kid })
      .sign(await importJWK(fixture.privateJwk, 'ES256K'));
    const collectionName = 'employee-search-test-collection';
    const appAuthManager = new AppAuthorizationManager({
      query: jest.fn(async (scope: string, query: { where: Array<{ value: string }> }) =>
        scope === collectionName && query.where.some(({value}) => value === registeredKid) ? [{}] : []),
      getContainersInSection: jest.fn(async () => []),
    } as any, {
      verify: jest.fn(async () => ({ valid: false, error: 'not an id token' })),
    } as any, {
      getHmacBase64Url: jest.fn(async (value: string) => value),
      unprotectConfidentialData: jest.fn(async () => ({
        didDocument: {
          id: issuer,
          verificationMethod: [{
            id: `${issuer}#${registeredKid}`,
            publicKeyJwk: { ...fixture.publicJwk, kid: registeredKid },
          }],
        },
      })),
    } as any, {} as any);
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getTenant: jest.fn(async () => ({ status: 'active' })),
      getCollectionName: jest.fn(async () => collectionName),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#entity:org.schema:employee:_search',
        selector: { section: 'entity', format: 'org.schema' },
        serviceEndpoint: 'employee',
        actions: ['_search'],
      }]),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager });
    const response = await request(app).post(`/${EXAMPLE_TENANT_IDENTIFIER}/cds-${EXAMPLE_TENANT_ROUTE_CONTEXT.jurisdiction}/${EXAMPLE_ROUTE_VERSION}/${EXAMPLE_SECTOR}/${GatewayRouteSections.Entity}/${Format.SCHEMA}/${Resource.EMPLOYEE}/${JobAction.SEARCH}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ thid: 'registered-employee-search', data: [] });

    expect(response.status).toBe(202);
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
  });

  it('passes the plain-DIDComm meta JWK into controller bearer verification', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      DIDCOMM_PLAIN: 'true',
    };
    const publicJwk = { kty: 'EC', crv: 'P-384', kid: 'controller-key', x: 'x', y: 'y' };
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({ valid: true, payload: { iss: 'did:web:controller.example' } })),
    };
    const tenantsCacheManager = {
      getDidServiceConfig: jest.fn(async () => [{
        id: '#registry:org.schema',
        selector: { section: 'registry', format: 'org.schema' },
        serviceEndpoint: 'organization',
        actions: ['_batch'],
      }]),
      getTenant: jest.fn(),
      getCollectionName: jest.fn(),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager });

    const response = await request(app)
      .post('/host/cds-es/v1/test-network/registry/org.schema/Organization/_batch')
      .set('Authorization', 'Bearer controller.proof.jwt')
      .set('Content-Type', 'application/didcomm-plain+json')
      .send({ thid: 'plain-controller-submit', meta: { jws: { protected: { jwk: publicJwk } } } });

    expect(response.status).toBe(202);
    expect(appAuthManager.verifyBearerToken).toHaveBeenCalledWith('controller.proof.jwt', publicJwk, undefined);
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
  });

  it('binds tenant plain-DIDComm verification to the post-DCR storage scope', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      DIDCOMM_PLAIN: 'true',
    };
    const publicJwk = { kty: 'EC', crv: 'P-384', kid: 'controller-key', x: 'x', y: 'y' };
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({ valid: true, payload: { iss: 'did:web:controller.example' } })),
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getDidServiceConfig: jest.fn(async () => [{
        id: '#entity:org.schema:employee:_batch',
        selector: { section: 'entity', format: 'org.schema' },
        serviceEndpoint: 'employee',
        actions: ['_batch'],
      }]),
      getTenant: jest.fn(async () => ({ status: 'active' })),
      getCollectionName: jest.fn(async () => 'tenant-physical-collection'),
    };
    const { app, queueAdapter } = buildTestApp({ appAuthManager, tenantsCacheManager });

    const response = await request(app)
      .post('/VATES-B42215152/cds-eu/v1/onehealth-research/entity/org.schema/Employee/_batch')
      .set('Authorization', 'Bearer controller.proof.jwt')
      .set('Content-Type', 'application/didcomm-plain+json')
      .send({ thid: 'plain-employee-submit', meta: { jws: { protected: { jwk: publicJwk } } } });

    expect(response.status).toBe(202);
    expect(appAuthManager.verifyBearerToken).toHaveBeenCalledWith(
      'controller.proof.jwt',
      publicJwk,
      {
        vaultId: 'onehealth-research_VATES-B42215152',
        collectionName: 'tenant-physical-collection',
      },
    );
    expect(queueAdapter.addJob).toHaveBeenCalledTimes(1);
  });

  /** SMART bearer acceptance is deliberately limited to tenant FHIR data routes. */
  it('opts an individual FHIR data route into tenant-signed SMART bearer verification', async () => {
    process.env = {
      ...previousEnv,
      SECURITY_MODE: 'compat',
      DEMO_ALLOW_INSECURE_BEARER: 'false',
      JSON_LEGACY: 'false',
      FHIR_LEGACY: 'true',
      DIDCOMM_PLAIN: 'false',
    };
    const appAuthManager = {
      verifyBearerToken: jest.fn(async () => ({
        valid: true,
        payload: { sub: EXAMPLE_PROFILE_PROVIDER_DID },
      })),
    };
    const tenantsCacheManager = {
      tenantExists: jest.fn(async () => true),
      findTenantVaultIdByIdentifierValue: jest.fn(),
      getDidServiceConfig: jest.fn(async () => [{
        id: EXAMPLE_COMMUNICATION_THREAD_ID,
        selector: { section: GatewayRouteSections.Individual, format: Format.FHIR_R4 },
        serviceEndpoint: ResourceTypesFhirR4.Communication,
        actions: [JobAction.BATCH],
      }]),
      getTenant: jest.fn(async () => ({})),
      getCollectionName: jest.fn(async () => EXAMPLE_TENANT_IDENTIFIER),
    };
    const harness = buildTestApp({ appAuthManager, tenantsCacheManager });
    const path = `/${EXAMPLE_TENANT_IDENTIFIER}/cds-${EXAMPLE_TENANT_ROUTE_CONTEXT.jurisdiction}/${EXAMPLE_ROUTE_VERSION}/${EXAMPLE_SECTOR}/${GatewayRouteSections.Individual}/${Format.FHIR_R4}/${ResourceTypesFhirR4.Communication}/${JobAction.BATCH}`;

    const response = await request(harness.app)
      .post(path)
      .set(HttpHeaderNames.ContentType, HttpMediaTypes.FhirJson)
      .set(
        HttpHeaderNames.Authorization,
        `${HttpAuthorizationSchemes.Bearer} ${EXAMPLE_DEMO_PORTAL_ID_TOKEN}`,
      )
      .send({
        resourceType: ResourceTypesFhirR4.Bundle,
        type: BundleTypes.batch,
        id: EXAMPLE_COMMUNICATION_THREAD_ID,
        thid: EXAMPLE_COMMUNICATION_THREAD_ID,
        entry: [],
      });

    expect(response.status).toBe(HttpStatusCodes.Accepted);
    expect(appAuthManager.verifyBearerToken).toHaveBeenCalledWith(
      EXAMPLE_DEMO_PORTAL_ID_TOKEN,
      undefined,
      {
        vaultId: getTenantVaultId(EXAMPLE_SECTOR, EXAMPLE_TENANT_IDENTIFIER),
        collectionName: EXAMPLE_TENANT_IDENTIFIER,
      },
      { acceptSmartAccessToken: true },
    );
  });
});
