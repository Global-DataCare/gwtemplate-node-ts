// Flow contract: reuse shared test fixtures and canonical types; do not introduce duplicated literals.
import { GatewayResponseEntryTypes } from 'gdc-common-utils-ts/constants/gateway-response';
import { GatewayRequestEntryTypes } from 'gdc-common-utils-ts/constants/gateway-response';
import { HttpRequestMethods } from 'gdc-common-utils-ts/constants/http';
process.env.DEV_SEED = 'true';
process.env.NODE_ENV = 'test';
process.env.SECURITY_MODE = 'compat';
process.env.NETWORK_MODE = 'local-network';
process.env.AUTH_TOKEN_VERIFIER = 'firebase';
process.env.JSON_LEGACY = 'true';
process.env.FHIR_LEGACY = 'true';
process.env.DIDCOMM_PLAIN = 'true';
process.env.DEMO_ALLOW_INSECURE_BEARER = 'false';
process.env.DB_PROVIDER = 'mem';
process.env.STORAGE_PROVIDER = 'mem';
process.env.QUEUE_PROVIDER = 'mem';
process.env.MAINSECTOR = 'health';
process.env.SUBSECTORSALLOWED = 'care';
process.env.HOST_EXTERNAL_DOMAIN = 'host.example.com';
process.env.HOST_LEGAL_NAME = 'Test Host';
process.env.HOST_JURISDICTION = 'ES';
process.env.HOST_ID_TYPE = 'TAX';
process.env.HOST_ID_VALUE = 'VATES-B00000000';
process.env.HOST_ADMIN_EMAIL = 'host-admin@example.com';
process.env.HOST_ADMIN_UID = 'host-admin';
process.env.HOST_ADMIN_ROLE = 'RESPRSN';
process.env.HOST_TERMS_URL = 'https://host.example.com/terms';
process.env.LEDGER_ENABLED = 'true';
process.env.LEDGER_MSP_ID = 'TestMSP';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import type * as express from 'express';
import type { Server } from 'http';
import type { QueueAdapterMem } from '../../adapters/queue-mem';
import { randomUUID } from 'node:crypto';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AppAuthorizationManager } from '../../managers/AppAuthorizationManager';
import { DefaultActivationTrustAdapter, assertActivationCredentialConsistency } from '../../adapters/activation-trust.adapter';
import { startServer, resetServerConfig } from '../../server';
import { invokeExpress } from './helpers/invokeExpress';
import {
  ClaimsOfferSchemaorg,
  ClaimsOrderSchemaorg,
  ClaimsOrganizationSchemaorg,
  ClaimsServiceSchemaorg,
} from 'gdc-common-utils-ts/constants/schemaorg';
import { testClaimsTenant1Registration } from '../data/end-to-end.data';
import { ORGANIZATION_ORDER_REQUEST } from '../data/example-payloads';
import { ManageAssetOrganization } from '../../blockchain/fabric/v3/manageAssetOrganization';
import { ManageAssetCryptographicKey } from '../../blockchain/fabric/v3/manageAssetCryptographicKey';
import { ManageAssetSubjectKeyBinding } from '../../blockchain/fabric/v3/manageAssetSubjectKeyBinding';
import { ManageAssetArtifact } from '../../blockchain/fabric/v3/manageAssetArtifact';

function buildActivationPayload(): Record<string, unknown> {
  const vpTokenCompact = [
    Buffer.from(JSON.stringify({ alg: 'ML-DSA-44', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({
      sub: 'did:web:controller.example.com',
      vp: {
        verifiableCredential: [
          {
            '@context': ['https://www.w3.org/2018/credentials/v1'],
            type: ['VerifiableCredential', 'OrganizationCredential'],
            credentialSubject: {
              id: 'did:web:api.acme.org',
              taxID: 'VATES-B00112233',
              category: testClaimsTenant1Registration[ClaimsServiceSchemaorg.category],
              serviceType: testClaimsTenant1Registration[ClaimsServiceSchemaorg.serviceType],
            },
          },
          {
            '@context': ['https://www.w3.org/2018/credentials/v1'],
            type: ['VerifiableCredential', 'LegalRepresentativeCredential'],
            credentialSubject: {
              id: 'urn:person:identifier:controller-001',
              memberOf: {
                taxID: 'VATES-B00112233',
              },
              hasOccupation: {
                identifier: {
                  value: 'RESPRSN',
                },
              },
              hasCredential: {
                material: 'controller-sig-kid',
              },
            },
          },
        ],
      },
    })).toString('base64url'),
    'mock-signature',
  ].join('.');

  return {
    thid: randomUUID(),
    jti: randomUUID(),
    iss: 'did:web:controller.example.com',
    aud: 'did:web:host.example.com',
    type: 'application/json',
    body: {
      vp_token: vpTokenCompact,
      organizationCredential: {
        '@context': ['https://www.w3.org/2018/credentials/v1'],
        type: ['VerifiableCredential'],
        credentialSubject: {
          id: 'did:web:api.acme.org',
          taxID: 'VATES-B00112233',
          category: testClaimsTenant1Registration[ClaimsServiceSchemaorg.category],
          serviceType: testClaimsTenant1Registration[ClaimsServiceSchemaorg.serviceType],
        },
      },
      representativeCredential: {
        '@context': ['https://www.w3.org/2018/credentials/v1'],
        type: ['VerifiableCredential'],
        credentialSubject: {
          id: 'urn:person:identifier:controller-001',
          memberOf: {
            taxID: 'VATES-B00112233',
          },
          hasOccupation: { identifier: { value: 'RESPRSN' } },
          hasCredential: { material: 'controller-sig-kid' },
        },
      },
      data: [
        {
          type: GatewayRequestEntryTypes.OrganizationActivation,
          meta: {},
          resource: {
            meta: {
              claims: { ...testClaimsTenant1Registration },
            },
          },
          request: { method: HttpRequestMethods.Post },
        },
      ],
    },
    meta: {
      jws: {
        protected: {
          alg: 'ML-DSA-44',
          kid: 'controller-sig-kid',
          jwk: { kty: 'AKP', alg: 'ML-DSA-44', pub: 'controller-sig-pub' },
        },
      },
      jwe: {
        header: {
          enc: 'A256GCM',
          skid: 'controller-enc-kid',
          jwk: { kty: 'OKP', crv: 'ML-KEM-768', x: 'controller-enc-x' },
        },
      },
    },
  };
}

describe('Host activation Offer/Order route story', () => {
  let app: express.Express;
  let server: Server | undefined;
  let queueAdapter: QueueAdapterMem;
  const originalFetch = global.fetch;
  let ensureKeySpy: ReturnType<typeof jest.spyOn>;
  let upsertArtifactSpy: ReturnType<typeof jest.spyOn>;

  beforeAll(async () => {
    resetServerConfig();
    // Isolate the ICA/ledger and host fixture authorization. Employee search
    // uses the real bearer verifier against the record created by activation.
    const verifyBearerToken = AppAuthorizationManager.prototype.verifyBearerToken;
    jest.spyOn(AppAuthorizationManager.prototype, 'verifyBearerToken').mockImplementation(function (this: AppAuthorizationManager, token, ...options) {
      return token === 'isolated-route-test'
        ? Promise.resolve({ valid: true, payload: { sub: 'did:web:controller.example.com' } })
        : verifyBearerToken.call(this, token, ...options);
    });
    jest.spyOn(DefaultActivationTrustAdapter.prototype, 'evaluate').mockImplementation(async input => ({
      ...assertActivationCredentialConsistency(input),
      clearingHouse: { acr: 'urn:antifraud:acr:openid4vp:employee', ledgerVerified: true },
      trustPolicy: { networkMode: input.networkMode, revocationChecked: true, issuerKeyStatusChecked: true, subjectKeyStatusChecked: true, onChainChecked: true },
    }));
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => name.toLowerCase() === 'content-type' ? 'application/json' : null,
      },
      json: async () => ({}),
      text: async () => '',
    })) as any;
    jest.spyOn(ManageAssetOrganization.prototype, 'ensureOrganization').mockResolvedValue({
      created: false,
      asset: {},
    } as any);
    ensureKeySpy = jest.spyOn(ManageAssetCryptographicKey.prototype, 'ensureKey').mockResolvedValue({
      created: false,
      asset: {},
    } as any);
    jest.spyOn(ManageAssetSubjectKeyBinding.prototype, 'upsertSubjectKeyBinding').mockResolvedValue({} as any);
    jest.spyOn(ManageAssetArtifact.prototype, 'read').mockRejectedValue(new Error('artifact not found'));
    upsertArtifactSpy = jest.spyOn(ManageAssetArtifact.prototype, 'upsertArtifact').mockResolvedValue({} as any);
    const serverInstance = await startServer({ listen: false });
    app = serverInstance.app;
    server = serverInstance.server;
    queueAdapter = serverInstance.queueAdapter as QueueAdapterMem;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    resetServerConfig();
    global.fetch = originalFetch;
    if (queueAdapter) {
      queueAdapter.stop();
    }
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err: any) => {
          if (err) return reject(err);
          resolve();
        });
      });
    }
  });

  /**
   * Contract guard for the legacy activation flow.
   *
   * This test must fail if `_activate-response` returns `201` but does not
   * include the canonical Offer identifier in
   * `meta.claims['org.schema.Offer.identifier']`.
   *
   * Reason:
   * - `Order/_batch` must reuse that exact Offer id in
   *   `Order.acceptedOffer.identifier`
   * - validating only the final Order success is not enough, because a BFF/SDK
   *   can only continue if activation exposes the claim explicitly
   */
  it('uses the controller key persisted by legacy activation for Employee search and carries the Offer into Order', async () => {
    const activationPayload = buildActivationPayload() as any;
    const activationUrl = '/host/cds-es/v1/local-network/registry/org.schema/Organization/_activate';
    const { publicKey, privateKey } = await generateKeyPair('ES256K');
    const publicJwk = { ...await exportJWK(publicKey), alg: 'ES256K', use: 'sig' };
    const shortKid = await calculateJwkThumbprint(publicJwk);
    const canonicalKid = `urn:ietf:params:oauth:jwk-thumbprint:sha-256:${shortKid}`;
    const meta = activationPayload.meta as { jws: { protected: unknown } };
    meta.jws.protected = { alg: 'ES256K', kid: shortKid, jwk: { ...publicJwk, kid: shortKid } };
    const keyCallOffset = ensureKeySpy.mock.calls.length;

    const activationSubmit = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: activationUrl,
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: activationPayload,
    });

    expect(activationSubmit.status).toBe(202);
    expect(activationSubmit.headers.location).toContain('/_activate-response');

    await queueAdapter.waitForEmptyQueue();

    const activationPollPath = new URL(activationSubmit.headers.location, 'http://localhost').pathname;
    const activationPoll = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: activationPollPath,
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: { thid: activationPayload.thid },
    });

    expect(activationPoll.status).toBe(200);

    const activationResult = JSON.parse(activationPoll.text) as { data: Array<Record<string, any>> };
    const activationEntry = activationResult.data[0];
    const canonicalOfferId = activationEntry.resource?.meta?.claims?.[ClaimsOfferSchemaorg.identifier];
    const offerId = String(canonicalOfferId || '');

    expect(activationEntry.response.status).toBe('201');
    expect(activationEntry.type).toBe(GatewayResponseEntryTypes.OrganizationActivation);
    expect(canonicalOfferId).toBeDefined();
    expect(typeof canonicalOfferId).toBe('string');
    expect(offerId).toContain(':Offer:');

    const activationKeyCalls = ensureKeySpy.mock.calls.slice(keyCallOffset);
    const activationKeyIds = activationKeyCalls.map((call: any[]) => call[1]);
    expect(activationKeyIds.length).toBeGreaterThan(0);
    expect(new Set(activationKeyIds).size).toBe(activationKeyIds.length);
    expect(upsertArtifactSpy).toHaveBeenCalledWith(
      'TestMSP',
      expect.any(String),
      expect.objectContaining({
        artifactType: 'organization-sector-hosting-binding',
        status: 'validated',
        meta: expect.objectContaining({
          attributes: expect.objectContaining({
            sector: testClaimsTenant1Registration[ClaimsServiceSchemaorg.category],
            tenantDid: expect.stringContaining('did:web:'),
          }),
        }),
      }),
    );

    const claims = testClaimsTenant1Registration;
    const tenantId = claims[ClaimsOrganizationSchemaorg.alternateName];
    const sector = claims[ClaimsServiceSchemaorg.category];
    const tenantBase = `/${tenantId}/cds-ES/v1/${sector}`;
    const readback = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `${tenantBase}/.well-known/tenant-status.json`,
    });
    expect(readback.status).toBe(200);
    const { controllers } = JSON.parse(readback.text);
    const controller = controllers.find((entry: { kids: { kid: string }[] }) =>
      entry.kids.some(key => key.kid === canonicalKid));
    expect(controller).toBeDefined();
    const searchToken = await new SignJWT({ vp: { verifiableCredential: [] } })
      .setIssuer(controller.did).setSubject(controller.did)
      .setIssuedAt().setExpirationTime('5m')
      .setProtectedHeader({ alg: 'ES256K', kid: shortKid, jwk: publicJwk })
      .sign(privateKey);
    const thid = randomUUID();
    const search = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: `${tenantBase}/entity/org.schema/Employee/_search`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${searchToken}` },
      body: {
        thid, jti: thid, iss: controller.did, aud: activationPayload.aud, type: 'application/json',
        body: { resourceType: 'Bundle', type: 'batch', entry: [{ request: { method: HttpRequestMethods.Get, url: 'Employee' } }] },
      },
    });
    expect({ status: search.status, error: search.status === 202 ? undefined : search.text })
      .toEqual({ status: 202, error: undefined });
    await queueAdapter.waitForEmptyQueue();
    const searchResult = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: new URL(search.headers.location, 'http://localhost').pathname,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${searchToken}` },
      body: { thid },
    });
    expect({ status: searchResult.status, error: searchResult.status === 200 ? undefined : searchResult.text })
      .toEqual({ status: 200, error: undefined });
    const employeeBundle = JSON.parse(searchResult.text);
    expect(employeeBundle).toMatchObject({ resourceType: 'Bundle', type: 'searchset' });
    expect(employeeBundle.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ response: expect.objectContaining({ status: '200' }) }),
    ]));

    const orderPayload = structuredClone(ORGANIZATION_ORDER_REQUEST) as any;
    orderPayload.thid = 'activation-route-order-thid';
    orderPayload.jti = 'activation-route-order-jti';
    orderPayload.iss = 'did:web:controller.example.com';
    orderPayload.aud = 'did:web:host.example.com';
    orderPayload.body.data[0].resource = orderPayload.body.data[0].resource || {};
    orderPayload.body.data[0].resource.meta = orderPayload.body.data[0].resource.meta || {};
    orderPayload.body.data[0].resource.meta.claims = {
      ...(orderPayload.body.data[0].resource?.meta?.claims || {}),
      [ClaimsOrderSchemaorg.acceptedOfferIdentifier]: offerId,
      [ClaimsOrderSchemaorg.paymentMethod]: 'Stripe',
      [ClaimsOrderSchemaorg.partOfInvoice]: 'in_activation_route_story',
    };
    orderPayload.body.data[0].meta = {};

    const orderSubmit = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: '/host/cds-es/v1/local-network/registry/org.schema/Order/_batch',
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: orderPayload,
    });

    expect(orderSubmit.status).toBe(202);
    expect(orderSubmit.headers.location).toContain('/_batch-response');

    await queueAdapter.waitForEmptyQueue();

    const orderPollPath = new URL(orderSubmit.headers.location, 'http://localhost').pathname;
    const orderPoll = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: orderPollPath,
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: { thid: orderPayload.thid },
    });

    expect(orderPoll.status).toBe(200);

    const orderResult = JSON.parse(orderPoll.text) as { data: Array<Record<string, any>> };
    const orderEntry = orderResult.data[0];

    // DEV_SEED already contains this tenant, so legacy re-registration is an
    // idempotent update and the Order reports the existing active resource.
    expect(orderEntry.response.status).toBe('200');
    // Response claims remain inside the canonical resource envelope.
    expect((orderEntry.resource as any)?.meta?.claims?.[ClaimsOrderSchemaorg.acceptedOfferIdentifier]).toBe(offerId);
  });

  /**
   * Route contract for ICA-owned legal identity.
   *
   * `_activate` must not require callers to duplicate the legal name or legal
   * address already present in the verified ICA OrganizationCredential.
   */
  it('projects legal identity from the ICA OrganizationCredential when activation claims omit it', async () => {
    const activationPayload = buildActivationPayload() as any;
    const uniqueTaxId = 'VATES-B00997766';
    const credentialSubject = activationPayload.body.organizationCredential.credentialSubject;
    credentialSubject.taxID = uniqueTaxId;
    credentialSubject.legalName = 'ICA VERIFIED ORGANIZATION SL';
    credentialSubject.address = { addressCountry: 'ES' };
    activationPayload.body.representativeCredential.credentialSubject.memberOf.taxID = uniqueTaxId;

    const claims = activationPayload.body.data[0].resource.meta.claims;
    claims[ClaimsOrganizationSchemaorg.identifierValue] = uniqueTaxId;
    claims[ClaimsOrganizationSchemaorg.taxId] = uniqueTaxId;
    claims[ClaimsOrganizationSchemaorg.alternateName] = uniqueTaxId;
    delete claims[ClaimsOrganizationSchemaorg.legalName];
    delete claims[ClaimsOrganizationSchemaorg.addressCountry];

    const activationSubmit = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: '/host/cds-es/v1/local-network/registry/org.schema/Organization/_activate',
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: activationPayload,
    });

    expect(activationSubmit.status).toBe(202);
    await queueAdapter.waitForEmptyQueue();

    const activationPollPath = new URL(activationSubmit.headers.location, 'http://localhost').pathname;
    const activationPoll = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: activationPollPath,
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: { thid: activationPayload.thid },
    });
    const activationResult = JSON.parse(activationPoll.text) as { data: Array<Record<string, any>> };
    const resultClaims = activationResult.data[0]?.resource?.meta?.claims;

    expect(activationPoll.status).toBe(200);
    expect(activationResult.data[0]?.response?.status).toBe('201');
    expect(resultClaims?.[ClaimsOrganizationSchemaorg.legalName]).toBe('ICA VERIFIED ORGANIZATION SL');
    expect(resultClaims?.[ClaimsOrganizationSchemaorg.addressCountry]).toBe('ES');
  });

  /**
   * Consumer contract guard for host registry path construction.
   *
   * Host onboarding routes use the host registry network selector in the path
   * (`test`, `local-network`, `test-network`, `network`), not the tenant business sector
   * (`health-care`, etc.). A caller that reuses the Offer business sector in
   * the host Order URL must fail with 404 so the mismatch is explicit.
   */
  it('rejects a tenant business sector where the host network kind is required', async () => {
    const activationPayload = buildActivationPayload() as any;
    const uniqueTaxId = 'VATES-B00998877';
    const uniqueAlternateName = 'acme-wrong-sector';
    activationPayload.body.organizationCredential.credentialSubject.taxID = uniqueTaxId;
    activationPayload.body.representativeCredential.credentialSubject.memberOf.taxID = uniqueTaxId;
    activationPayload.body.data[0].resource.meta.claims[ClaimsOrganizationSchemaorg.identifierValue] = uniqueTaxId;
    activationPayload.body.data[0].resource.meta.claims[ClaimsOrganizationSchemaorg.taxId] = uniqueTaxId;
    activationPayload.body.data[0].resource.meta.claims[ClaimsOrganizationSchemaorg.alternateName] = uniqueAlternateName;

    const activationSubmit = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: '/host/cds-es/v1/local-network/registry/org.schema/Organization/_activate',
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: activationPayload,
    });

    expect(activationSubmit.status).toBe(202);
    await queueAdapter.waitForEmptyQueue();

    const activationPollPath = new URL(activationSubmit.headers.location, 'http://localhost').pathname;
    const activationPoll = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: activationPollPath,
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: { thid: activationPayload.thid },
    });

    expect(activationPoll.status).toBe(200);

    const activationResult = JSON.parse(activationPoll.text) as { data: Array<Record<string, any>> };
    const offerId = String(
      activationResult.data[0]?.resource?.meta?.claims?.[ClaimsOfferSchemaorg.identifier] || '',
    );
    expect(offerId).toContain(':Offer:');

    const orderPayload = structuredClone(ORGANIZATION_ORDER_REQUEST) as any;
    orderPayload.thid = 'activation-route-wrong-sector-order-thid';
    orderPayload.jti = 'activation-route-wrong-sector-order-jti';
    orderPayload.body.data[0].resource = {
      meta: {
        claims: {
          [ClaimsOrderSchemaorg.acceptedOfferIdentifier]: offerId,
          [ClaimsOrderSchemaorg.paymentMethod]: 'Stripe',
          [ClaimsOrderSchemaorg.partOfInvoice]: 'in_activation_wrong_sector_story',
        },
      },
    };
    orderPayload.body.data[0].meta = {};

    const wrongPathSubmit = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: '/host/cds-es/v1/health-care/registry/org.schema/Order/_batch',
      headers: { 'content-type': 'application/json', authorization: 'Bearer isolated-route-test' },
      body: orderPayload,
    });

    expect(wrongPathSubmit.status).toBe(404);
  });
});
