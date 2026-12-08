// Flow contract: reuse shared test fixtures and canonical types; do not introduce duplicated literals.
// src/__tests__/integration/wellKnownApi.test.ts
// Copyright 2025 Antifraud Services Inc. under the Apache License, Version 2.0.
// Always create JSDoc, do not use strings inline in keys nor values, use types instead, and reuse the data test examples.
import { HttpRequestMethods } from 'gdc-common-utils-ts/constants/http';
import { EXAMPLE_VERIFY_RESPONSE_ORG_PUBLIC_KEY_JWK } from 'gdc-common-utils-ts/examples/ica-verify-response';

import { jest } from '@jest/globals';
import { exampleExternalDataset as dataset, exampleExternalDataService as service } from '../data/public-offering.data';
import { projectExternalDataset, readExternalDatasetSubmission } from '../../shared/external-dcat-catalogue';
import { createHash } from 'node:crypto';
import express from 'express';
import { createDiscoveryRouter } from '../../routes/discovery';
import { createLegacyPublicTenantReader, createLegacyTenantRegistrationReader } from '../../services/legacy-public-tenant-artifacts';
import { DiscoveryService } from '../../services/DiscoveryService';
import type { TenantsCacheManager } from '../../managers/TenantsCacheManager';
import { testClaimsRegisterTenantExpanded, testTenant1AlternateName, testTenant1DidWebHosted, testTenant1IdentifierUrn, testTenant1VaultId } from '../data/organization.data';
import { DidDocument } from '../../gdc-backend-utils-node/models/did';
import { IKmsService } from '../../gdc-backend-utils-node/models/IKmsService';
import type { ConfidentialStorageDoc } from 'gdc-common-utils-ts/models/confidential-storage';
import { parseTenantUrn } from '../../utils/urn';
import { ILogger } from '../../loggers/ILogger';
import type { IVaultRepository } from '../../database/repositories/vault/vault.repository';
import { invokeExpress } from './helpers/invokeExpress';
import { ClaimsOrganizationSchemaorg, ClaimsServiceSchemaorg } from 'gdc-common-utils-ts/constants/schemaorg';
import { HostNetworkTypes } from 'gdc-common-utils-ts/constants/network';
import { DataspaceSectors } from 'gdc-common-utils-ts/constants/sectors';
import { ServiceCapability, serializeServiceCapabilityTokens } from 'gdc-common-utils-ts/constants/service-capabilities';
import {
  buildExampleHostedTenantBaseUrl,
  EXAMPLE_COVERAGE_SCOPE_EU,
  EXAMPLE_GATEWAY_PUBLIC_ORIGIN,
  EXAMPLE_HOSTING_OPERATOR_DID,
  EXAMPLE_HOST_PUBLIC_HOSTNAME,
  EXAMPLE_PROVIDER_LEGAL_NAME,
  EXAMPLE_SECONDARY_PROVIDER_ALTERNATE_NAME,
  EXAMPLE_SECONDARY_PROVIDER_LEGAL_NAME,
  EXAMPLE_SECONDARY_TENANT_SERVICE_DID,
} from 'gdc-common-utils-ts/examples/shared';
import {
  buildGwCatalogArtifactPath,
  buildGwCatalogDatasetPath,
  buildGwDspaceVersionWellKnownPath,
} from 'gdc-common-utils-ts/utils/dataspace-protocol';
import { NativeFhirFormats } from '../../constants/fhir-discovery';
import { SUBJECT_SECTION_DIGITAL_TWIN } from '../../constants/domain';
import { ResourceTypesFhirR4 } from 'gdc-common-utils-ts/constants/fhir-resource-types';
import { Format } from 'gdc-common-utils-ts/models/urlPath';

const mockTenantsCacheManager = {
  getDidDocument: jest.fn(),
  getEmployeeDidDocument: jest.fn(),
  getTenant: jest.fn(),
  isTenantOperational: jest.fn(async () => true),
  getTenantDomainUrl: jest.fn(async () => 'https://host.example.com'),
  getTenantOperationalUrl: jest.fn(async () => 'https://gateway.example/tenant/cds-es/v1/health-care'),
  getDidServiceConfig: jest.fn(),
  getTenantSector: jest.fn(async () => 'health-care'),
  listAutodiscoverableTenants: jest.fn(),
  listRegisteredTenants: jest.fn(),
  getCollectionName: jest.fn(async () => testTenant1VaultId),
} as unknown as jest.Mocked<TenantsCacheManager>;

const mockVaultRepository = {
  getContainersInSection: jest.fn(async () => []),
} as unknown as jest.Mocked<IVaultRepository>;

// Create a fully typed mock of the IKmsService to satisfy the interface
const mockKmsService: jest.Mocked<IKmsService> = {
  init: jest.fn(),
  provisionKeys: jest.fn(),
  getPublicJwks: jest.fn(),
  getPublicVerificationKey: jest.fn(),
  getPublicEncryptionKey: jest.fn(),
  getHostPublicJwkSet: jest.fn(),
  decodeRequest: jest.fn(),
  signWithManagedKey: jest.fn(),
  signWithReconstructedKey: jest.fn(),
  createDetachedJws: jest.fn(),
  createCompactJws: jest.fn(),
  encodeResponse: jest.fn(),
  protectConfidentialData: jest.fn(),
  unprotectConfidentialData: jest.fn(async (doc: ConfidentialStorageDoc) => doc.content as any),
  getHmacBase64Url: jest.fn(),
  protectAttributesNameAndValue: jest.fn(),
};

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
} as jest.Mocked<ILogger>;

const app = express();
const discoveryService = new DiscoveryService(mockTenantsCacheManager);
// Pass the mocked kmsService and logger to the router
const discoveryRouter = createDiscoveryRouter(
  mockTenantsCacheManager,
  discoveryService,
  mockKmsService,
  mockLogger,
  mockVaultRepository,
);
app.use('/', discoveryRouter);

describe('Well-Known DID Discovery API', () => {

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('links the tenant catalogue from the host and exposes only active imported dataset metadata', async () => {
    const scope = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantPath = { tenantId: testTenant1AlternateName, ...scope };
    const tenant = {
      didDocument: { id: testTenant1DidWebHosted },
      claims: {
        [ClaimsOrganizationSchemaorg.alternateName]: testTenant1AlternateName,
        [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_PROVIDER_LEGAL_NAME,
        [ClaimsOrganizationSchemaorg.addressCountry]: scope.jurisdiction,
        [ClaimsServiceSchemaorg.category]: scope.sector,
      },
    } as any;
    mockTenantsCacheManager.getTenant.mockResolvedValue(tenant);
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: EXAMPLE_HOSTING_OPERATOR_DID } as DidDocument);
    mockTenantsCacheManager.listAutodiscoverableTenants.mockResolvedValue([tenant]);
    const projected = projectExternalDataset(readExternalDatasetSubmission({ data: [dataset, service] })[0]!, tenant.didDocument.id);
    const feed = { datasets: [projected.dataset], services: projected.services };
    let published = true;
    const isolated = express();
    isolated.use(createDiscoveryRouter(mockTenantsCacheManager, discoveryService, mockKmsService, mockLogger,
      mockVaultRepository, EXAMPLE_GATEWAY_PUBLIC_ORIGIN, undefined, {
        read: async () => [],
        hasPublications: async () => false,
        hasDatasetPublications: async () => published,
        readDatasets: async () => published ? feed : { datasets: [], services: [] },
      }));
    const tenantCatalog = buildGwCatalogArtifactPath(tenantPath);
    const hostCatalog = buildGwCatalogArtifactPath({
      participantId: 'host', jurisdiction: EXAMPLE_COVERAGE_SCOPE_EU, version: scope.version, hostNetwork: HostNetworkTypes.Test,
    });
    const get = (url: string) => invokeExpress(isolated, { method: HttpRequestMethods.Get, url });
    expect(JSON.parse((await get(hostCatalog)).text)['dcat:catalog']).toEqual([
      { '@id': new URL(tenantCatalog, EXAMPLE_GATEWAY_PUBLIC_ORIGIN).href },
    ]);
    const catalog = JSON.parse((await get(tenantCatalog)).text);
    expect(catalog['dcat:dataset']).toContainEqual(projected.dataset);
    expect(catalog['dcat:service']).toContainEqual(projected.services[0]);
    const record = buildGwCatalogDatasetPath(tenantPath, dataset.id);
    expect(JSON.parse((await get(record)).text)).toEqual(projected.dataset);
    published = false;
    expect((await get(record)).status).toBe(404);
    expect(JSON.parse((await get(hostCatalog)).text)['dcat:catalog']).toBeUndefined();
  });

  it('serves archived public artifacts without admitting the tenant into the runtime registry', async () => {
    const scope = parseTenantUrn(testTenant1IdentifierUrn)!;
    const prefix = `/${testTenant1AlternateName}/cds-${scope.jurisdiction}/${scope.version}/${scope.sector}/.well-known`;
    const did = { id: testTenant1DidWebHosted };
    const credential = { credentialSubject: { id: did.id } };
    const readLegacy = jest.fn(async () => ({ did, credential }));
    const isolated = express();
    isolated.use(createDiscoveryRouter(mockTenantsCacheManager, discoveryService, mockKmsService, mockLogger,
      mockVaultRepository, undefined, undefined, undefined, readLegacy));
    mockTenantsCacheManager.getDidDocument.mockResolvedValue(undefined);
    const request = (artifact: string) => invokeExpress(isolated, { method: 'GET', url: `${prefix}/${artifact}` });
    expect(JSON.parse((await request('did.json')).text)).toEqual(did);
    expect(JSON.parse((await request('legal-participant.vc.json')).text)).toEqual(credential);
    const type = 'EnvelopedVerifiableCredential';
    const id = 'data:application/vc+jwt,header.payload.signature';
    readLegacy.mockResolvedValueOnce({ did, credential: { ...credential, proof: { type, id } } as typeof credential });
    expect(JSON.parse((await request('legal-participant.vc.json')).text)).toEqual({
      '@context': 'https://www.w3.org/ns/credentials/v2', type, id,
    });
    expect((await request('jwks.json')).status).toBe(404);
    expect(readLegacy).toHaveBeenCalledTimes(3);
    expect(mockKmsService.createCompactJws).not.toHaveBeenCalled();
  });

  it('binds legacy publication to a pinned record and the original tenant jurisdiction', async () => {
    const scope = parseTenantUrn(testTenant1IdentifierUrn)!;
    const request = { tenantId: testTenant1AlternateName, sector: scope.sector, jurisdiction: scope.jurisdiction, version: scope.version };
    const did = { id: testTenant1DidWebHosted };
    const ciphertext = Buffer.from(JSON.stringify({
      claims: {
        [ClaimsOrganizationSchemaorg.alternateName]: request.tenantId,
        [ClaimsOrganizationSchemaorg.addressCountry]: request.jurisdiction,
        [ClaimsServiceSchemaorg.category]: request.sector,
      },
      didDocument: did,
    })).toString('base64url');
    const vault = {
      get: jest.fn().mockImplementation(async () => ({
        id: testTenant1VaultId, status: 'active', jwe: { ciphertext, iv: '_iv_', tag: '_tag_' },
      })),
    } as unknown as jest.Mocked<Pick<IVaultRepository, 'get'>>;
    const fingerprint = createHash('sha256').update(ciphertext).digest('hex');
    const pins = JSON.stringify({ [testTenant1VaultId]: fingerprint });
    const read = createLegacyPublicTenantReader(vault, testTenant1VaultId, pins);
    const readRegistration = createLegacyTenantRegistrationReader(pins);
    const archivedRecord = { id: testTenant1VaultId, status: 'active', sequence: 0, jwe: { ciphertext, iv: '_iv_', tag: '_tag_' } };
    expect(readRegistration(archivedRecord)).toMatchObject({ didDocument: did });
    expect(readRegistration({ ...archivedRecord, id: 'host' })).toBeUndefined();
    expect(readRegistration({ ...archivedRecord, jwe: { ...archivedRecord.jwe, ciphertext: ciphertext + 'A' } })).toBeUndefined();
    await expect(read(request)).resolves.toMatchObject({ did });
    await expect(read({ ...request, jurisdiction: EXAMPLE_COVERAGE_SCOPE_EU })).resolves.toBeUndefined();
    const changedRecord = { ...archivedRecord, jwe: { ...archivedRecord.jwe, ciphertext: ciphertext + 'A' } };
    vault.get.mockResolvedValueOnce(changedRecord);
    await expect(read(request)).resolves.toBeUndefined();
  });

  it('should return the correct DID Document for a hosted tenant via the cds-style path', async () => {
    // --- Arrange ---
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantId = testTenant1AlternateName;

    // Construct the exact URL the gateway is expected to handle for a hosted DID.
    const expectedUrl = `/${tenantId}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/did.json`;
    
    const expectedDidDoc: DidDocument = {
      '@context': 'https://www.w3.org/ns/did/v1',
      id: testTenant1IdentifierUrn,
      alsoKnownAs: [testTenant1DidWebHosted],
      service: [{ // This is the new assertion
        id: '#legal-participant-credential',
        type: 'gx:LegalParticipant',
        serviceEndpoint: `${testTenant1DidWebHosted}/.well-known/legal-participant.vc.json`
      }]
    };

    // Configure the mock: The `resolveTenant` middleware will call `getDidDocument` to find the tenant.
    // The final route handler will then call it again via the discoveryService to get the document.
    mockTenantsCacheManager.getDidDocument.mockResolvedValue(expectedDidDoc);

    // --- Act ---
    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });

    // --- Assert ---
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(response.text)).toEqual(expectedDidDoc);
    
    // Verify the middleware and the service handler used the correctly constructed vaultId to find the tenant.
    expect(mockTenantsCacheManager.getDidDocument).toHaveBeenCalledWith(testTenant1VaultId);
    // It's called twice: once in the middleware to check existence, once in the handler to get the data.
    expect(mockTenantsCacheManager.getDidDocument).toHaveBeenCalledTimes(2);
  });

  it('resolves a lowercase hosted VAT DID path against the canonical tenant', async () => {
    const canonicalTenantId = 'VATES-B00000000';
    const sector = DataspaceSectors.HealthResearch;
    const canonicalVaultId = `${sector}_${canonicalTenantId}`;
    const expectedDidDoc = {
      id: `did:web:gateway.example:${canonicalTenantId}:cds-ES:v1:${sector}`,
    } as DidDocument;
    mockTenantsCacheManager.getDidDocument.mockImplementation(async (vaultId: string) => (
      vaultId === canonicalVaultId ? expectedDidDoc : undefined
    ));

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/vates-b00000000/cds-es/v1/${sector}/.well-known/did.json`,
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(expectedDidDoc);
    expect(mockTenantsCacheManager.getDidDocument).toHaveBeenCalledWith(canonicalVaultId);
  });

  it('publishes safe tenant status separately from the DID document', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantDid = `did:web:gateway.example:${testTenant1AlternateName}:cds-${urnParts.jurisdiction}:${urnParts.version}:${urnParts.sector}`;
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: tenantDid } as DidDocument);
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      status: 'active',
      didDocument: { id: tenantDid, controller: null },
    } as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/tenant-status.json`,
    });

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(response.text)).toEqual(expect.objectContaining({
      resourceType: 'OrganizationTenantStatus',
      tenant: expect.objectContaining({ controllerBindingStatus: 'required' }),
      controllers: [],
    }));
  });

  it('resolves the public multikey controller did:web document separately from the tenant DID', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantDid = `did:web:gateway.example:${testTenant1AlternateName}:cds-${urnParts.jurisdiction}:${urnParts.version}:${urnParts.sector}`;
    const memberId = 'zControllerEmailHash';
    const role = 'RESPRSN';
    const controllerDid = `${tenantDid}:employee:${memberId}:${role}`;
    const controllerDidDocument: DidDocument = {
      '@context': 'https://www.w3.org/ns/did/v1',
      id: controllerDid,
      verificationMethod: [
        { id: `${controllerDid}#es384`, type: 'JsonWebKey2020', controller: controllerDid, publicKeyJwk: { kid: 'es384', kty: 'EC', crv: 'P-384', x: 'x', y: 'y', alg: 'ES384' } },
        { id: `${controllerDid}#pontus`, type: 'JsonWebKey2020', controller: controllerDid, publicKeyJwk: { kid: 'pontus', kty: 'EC', crv: 'secp256k1', x: 'x', y: 'y', alg: 'ES256K' } },
        { id: `${controllerDid}#pqc`, type: 'JsonWebKey2020', controller: controllerDid, publicKeyJwk: { kid: 'pqc', kty: 'AKP', alg: 'ML-DSA-65', pub: 'public' } },
      ],
    };
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: tenantDid, controller: [controllerDid] },
    } as any);
    mockVaultRepository.getContainersInSection.mockResolvedValueOnce([{
      id: 'historical-controller-record',
      content: { id: controllerDid, didDocument: controllerDidDocument },
    }] as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/employee/${memberId}/${role}/did.json`,
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(controllerDidDocument);
    expect(mockVaultRepository.getContainersInSection).toHaveBeenCalled();
  });

  it('returns tenant-specific FHIR metadata that instantiates the UNID profile', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1DidWebHosted } as any);
    mockTenantsCacheManager.getTenantOperationalUrl.mockResolvedValue(
      `https://gateway.example/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}`,
    );
    mockTenantsCacheManager.getDidServiceConfig.mockResolvedValue([{
      selector: { section: SUBJECT_SECTION_DIGITAL_TWIN, format: NativeFhirFormats.R4 },
      serviceEndpoint: ResourceTypesFhirR4.ResearchSubject,
      actions: ['_search'],
    }] as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/${SUBJECT_SECTION_DIGITAL_TWIN}/${NativeFhirFormats.R4}/metadata`,
    });
    const statement = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(statement.kind).toBe('instance');
    expect(statement.implementation.url).toBe(
      `https://gateway.example/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/${SUBJECT_SECTION_DIGITAL_TWIN}/${NativeFhirFormats.R4}`,
    );
    expect(statement.fhirVersion).toBe('4.0.1');
    expect(statement.rest[0].resource.map((resource: any) => resource.type)).toEqual([
      ResourceTypesFhirR4.ResearchSubject,
    ]);
    expect(statement.instantiates).toContain(
      'https://unid.online/standards/fhir/CapabilityStatement/gw-core|1.0.0',
    );
  });

  it('publishes SMART configuration relative to the same tenant FHIR server base', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const operationalUrl = `https://gateway.example/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}`;
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1DidWebHosted } as any);
    mockTenantsCacheManager.getTenantOperationalUrl.mockResolvedValue(operationalUrl);
    mockTenantsCacheManager.getDidServiceConfig.mockResolvedValue([{
      selector: { section: SUBJECT_SECTION_DIGITAL_TWIN, format: NativeFhirFormats.R4 },
      serviceEndpoint: ResourceTypesFhirR4.ResearchSubject,
      actions: ['_search'],
    }] as any);

    const fhirBase = `/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/${SUBJECT_SECTION_DIGITAL_TWIN}/${NativeFhirFormats.R4}`;
    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `${fhirBase}/.well-known/smart-configuration`,
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(expect.objectContaining({
      issuer: 'https://host.example.com',
      token_endpoint: `${operationalUrl}/identity/openid/smart/token`,
      introspection_endpoint: `${operationalUrl}/identity/openid/smart/token/_verify`,
      introspection_endpoint_auth_methods_supported: ['private_key_jwt'],
    }));
  });

  it('does not expose native FHIR metadata for the flat-claims API format', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1DidWebHosted } as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/${SUBJECT_SECTION_DIGITAL_TWIN}/${Format.FhirApi}/metadata`,
    });

    expect(response.status).toBe(404);
  });
});

describe('Well-Known JWKS Discovery API', () => {

  it('returns the host JWK Set at the exact URL advertised by the root host DID', async () => {
    const expectedJwks = { keys: [EXAMPLE_VERIFY_RESPONSE_ORG_PUBLIC_KEY_JWK] };
    mockKmsService.getPublicJwks.mockResolvedValue(expectedJwks as any);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: '/jwks.json' });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(expectedJwks);
    expect(mockKmsService.getPublicJwks).toHaveBeenCalledWith('host');
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return the JWKSet for the host', async () => {
    // --- Arrange ---
    const expectedJwks = { keys: [{ kid: 'host-key-1', kty: 'AKP' }] };
    const expectedUrl = `/host/cds-${EXAMPLE_COVERAGE_SCOPE_EU}/v1/${HostNetworkTypes.Test}/.well-known/jwks.json`;

    // Mock the KMS service directly
    mockKmsService.getPublicJwks.mockResolvedValue(expectedJwks);
    
    // The middleware still needs to resolve the host.
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: 'did:web:host' } as any);

    // --- Act ---
    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });

    // --- Assert ---
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(response.text)).toEqual(expectedJwks);
    expect(mockKmsService.getPublicJwks).toHaveBeenCalledWith('host');
  });

  it('should return the JWKSet for a hosted tenant', async () => {
    // --- Arrange ---
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantId = testTenant1AlternateName;
    const expectedUrl = `/${tenantId}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/jwks.json`;
    const expectedJwks = { keys: [{ kid: 'tenant-key-1', kty: 'AKP' }] };

    mockKmsService.getPublicJwks.mockResolvedValue(expectedJwks);
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1IdentifierUrn } as any);

    // --- Act ---
    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });

    // --- Assert ---
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(expectedJwks);
    expect(mockKmsService.getPublicJwks).toHaveBeenCalledWith(testTenant1VaultId);
  });

  it('does not expose private KMS purpose labels in the public JWK Set', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const expectedUrl = `/${testTenant1AlternateName}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/jwks.json`;
    mockKmsService.getPublicJwks.mockResolvedValue({
      keys: [
        { kid: 'comm-ml', kty: 'AKP', alg: 'ML-DSA-44', use: 'sig', purpose: 'comm_sig' },
        { kid: 'vc-ml', kty: 'AKP', alg: 'ML-DSA-44', use: 'sig', purpose: 'vc_sign' },
      ],
    } as any);
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1IdentifierUrn } as any);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });
    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(parsed.keys).toEqual([
      { kid: 'comm-ml', kty: 'AKP', alg: 'ML-DSA-44', use: 'sig' },
      { kid: 'vc-ml', kty: 'AKP', alg: 'ML-DSA-44', use: 'sig' },
    ]);
  });
});

describe('Well-Known Ping API', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return the host ping response via the host-scoped CDS path', async () => {
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: 'did:web:host' } as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/host/cds-eu/v1/${HostNetworkTypes.Test}/.well-known/ping`,
    });
    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(parsed.type).toBe('batch-response');
    expect(parsed.data?.[0]?.issue?.[0]?.diagnostics).toBe('Ping successful');
    expect(mockTenantsCacheManager.getDidDocument).toHaveBeenCalledWith('host');
  });
});

describe('Well-Known Tenant Artifacts API', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('publishes the same participant-signed Gaia-X statement in JSON and in a JWT container', async () => {
    const urn = parseTenantUrn(testTenant1IdentifierUrn)!;
    const base = `/${testTenant1AlternateName}/cds-${urn.jurisdiction}/${urn.version}/${urn.sector}/.well-known`;
    const did = testTenant1DidWebHosted;
    const statement = {
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      type: ['VerifiableCredential', 'LegalPerson'],
      issuer: did,
      credentialSubject: { id: did, type: 'gx:LegalPerson' },
    };
    const signed = { ...statement, proof: { verificationMethod: `${did}#test-key`, jws: 'header..signature' } };
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: did } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({ didDocument: { id: did }, selfDescriptionVc: signed } as any);
    mockKmsService.getPublicJwks.mockResolvedValue({ keys: [{ kid: 'tenant-vc-sign', use: 'sig', purpose: 'vc_sign' }] } as any);
    mockKmsService.createCompactJws.mockResolvedValue('header.payload.signature');

    const json = await invokeExpress(app, { method: HttpRequestMethods.Get, url: base + '/vc.json' });
    expect(JSON.parse(json.text)).toEqual(signed);
    const jwt = await invokeExpress(app, { method: HttpRequestMethods.Get, url: base + '/legal-participant.vc.json' });
    expect(JSON.parse(jwt.text)).toEqual({
      '@context': 'https://www.w3.org/ns/credentials/v2',
      type: 'EnvelopedVerifiableCredential',
      id: 'data:application/vc+jwt,header.payload.signature',
    });
    expect(mockKmsService.createCompactJws).toHaveBeenCalledWith(
      { ...statement, '@context': [...statement['@context'], 'https://w3id.org/gaia-x/development#'] },
      'tenant-vc-sign', testTenant1VaultId, 'vc_sign', expect.any(Object),
    );
  });

  it('serves only the original ICA organization credential at organization.json', async () => {
    const urn = parseTenantUrn(testTenant1IdentifierUrn)!;
    const base = `/${testTenant1AlternateName}/cds-${urn.jurisdiction}/${urn.version}/${urn.sector}/.well-known`;
    const organization = {
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://schema.org'],
      type: ['VerifiableCredential', 'OrganizationCredential'],
      issuer: testTenant1IdentifierUrn,
      credentialSubject: { id: testTenant1DidWebHosted, '@type': 'Organization' },
      proof: { verificationMethod: `${testTenant1IdentifierUrn}#test-key`, jws: 'header..signature' },
    };
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1DidWebHosted } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({ governanceVc: organization } as any);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: base + '/organization.json' });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(organization);
    expect(mockKmsService.createCompactJws).not.toHaveBeenCalled();
    expect(mockKmsService.createDetachedJws).not.toHaveBeenCalled();

    const hostBase = `/host/cds-${EXAMPLE_COVERAGE_SCOPE_EU}/v1/${HostNetworkTypes.Test}/.well-known`;
    const hostDid = testTenant1DidWebHosted;
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: hostDid } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: hostDid },
      organizationCredential: organization,
      governanceVc: { issuer: hostDid, type: ['VerifiableCredential', 'LegalPerson'], credentialSubject: { id: hostDid, type: 'gx:LegalPerson' } },
    } as any);
    const host = await invokeExpress(app, { method: HttpRequestMethods.Get, url: hostBase + '/organization.json' });
    expect(host.status).toBe(200);
    expect(JSON.parse(host.text)).toEqual(organization);
    const legacy = await invokeExpress(app, { method: HttpRequestMethods.Get, url: hostBase + '/vc.json' });
    expect(JSON.parse(legacy.text).type).toContain('LegalPerson');

    mockTenantsCacheManager.getTenant.mockResolvedValue({ governanceVc: { ...organization, issuer: hostDid } } as any);
    const missing = await invokeExpress(app, { method: HttpRequestMethods.Get, url: hostBase + '/organization.json' });
    expect(missing.status).toBe(404);
  });

  it('returns the admitted host organization credential with its entire proof set', async () => {
    const did = testTenant1DidWebHosted;
    const base = `/host/cds-${EXAMPLE_COVERAGE_SCOPE_EU}/v1/${HostNetworkTypes.Test}/.well-known`;
    const organization = {
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://schema.org'],
      type: ['VerifiableCredential', 'OrganizationCredential'],
      issuer: did,
      credentialSubject: { id: did, '@type': 'Organization' },
      proof: [
        { verificationMethod: `${did}#test-key`, jws: 'header..signature' },
        { verificationMethod: `${did}#test-companion-key`, proofValue: 'zCompanion' },
      ],
    };
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: did } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: did }, organizationCredential: organization, claims: testClaimsRegisterTenantExpanded,
    } as any);
    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: base + '/organization.json' });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(organization);
    expect(mockKmsService.createDetachedJws).not.toHaveBeenCalled();
  });

  it('publishes a provisional host organization statement without issuing one for tenants', async () => {
    const urn = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantBase = `/${testTenant1AlternateName}/cds-${urn.jurisdiction}/${urn.version}/${urn.sector}/.well-known`;
    const hostBase = `/host/cds-${EXAMPLE_COVERAGE_SCOPE_EU}/v1/${HostNetworkTypes.Test}/.well-known`;
    const did = testTenant1DidWebHosted;
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: did } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: did }, claims: testClaimsRegisterTenantExpanded,
    } as any);
    mockKmsService.getPublicJwks.mockResolvedValue({ keys: [{ kid: 'test-key', use: 'sig', purpose: 'vc_sign' }] } as any);
    mockKmsService.createDetachedJws.mockResolvedValue('header..signature');
    const host = await invokeExpress(app, { method: HttpRequestMethods.Get, url: `${hostBase}/organization.json` });
    expect(host.status).toBe(200);
    const { proof, ...statement } = JSON.parse(host.text);
    expect(statement.issuer).toBe(did);
    expect(statement.type).toContain('OrganizationCredential');
    expect(statement.credentialSubject).toMatchObject({ id: did, '@type': 'Organization', taxID: testTenant1AlternateName });
    expect(statement.evidence).toBeUndefined();
    expect(proof[0].verificationMethod).toBe(`${did}#test-key`);
    expect(mockKmsService.createDetachedJws).toHaveBeenCalledWith(statement, 'test-key', 'host', 'vc_sign');
    const tenant = await invokeExpress(app, { method: HttpRequestMethods.Get, url: `${tenantBase}/organization.json` });
    expect(tenant.status).toBe(404);
  });

  it('should return the stored self-description (self-description.json) for a hosted tenant', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantId = testTenant1AlternateName;
    const expectedUrl = `/${tenantId}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/self-description.json`;

    const expectedSelfDesc = { type: ['VerifiableCredential'], credentialSubject: { id: testTenant1IdentifierUrn } };
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1IdentifierUrn } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({ selfDescriptionVc: expectedSelfDesc } as any);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual(expectedSelfDesc);
    expect(mockTenantsCacheManager.getTenant).toHaveBeenCalledWith(testTenant1VaultId);
  });

  it('should return the index service offering artifact for a hosted tenant when indexing is enabled', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantId = testTenant1AlternateName;
    const expectedUrl = `/${tenantId}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/service-offering-index.json`;

    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1IdentifierUrn } as any);
    mockKmsService.getPublicJwks.mockResolvedValue({ keys: [{ kid: 'tenant-vc-sign', use: 'sig', purpose: 'vc_sign' }] } as any);
    mockKmsService.createCompactJws.mockResolvedValue('header.payload.signature');
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: testTenant1IdentifierUrn },
      claims: {
        [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_PROVIDER_LEGAL_NAME,
        [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
        [ClaimsServiceSchemaorg.category]: urnParts.sector,
        [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
          alternateName: tenantId,
          jurisdiction: urnParts.jurisdiction,
          version: urnParts.version,
          sector: urnParts.sector,
        }),
        [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
          ServiceCapability.IndexProvider,
          ServiceCapability.IndexReader,
        ]),
        [ClaimsServiceSchemaorg.termsOfService]: 'https://provider.example/terms',
        [`${ClaimsServiceSchemaorg.termsOfService}#hash`]: 'a'.repeat(64),
      },
    } as any);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });
    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(parsed.type).toEqual(['VerifiableCredential', 'ServiceOffering']);
    expect(parsed.credentialSubject.type).toBe('gx:ServiceOffering');
    expect(parsed.credentialSubject['gx:endpoint']).toEqual([{ 'gx:endpointURL': buildExampleHostedTenantBaseUrl({
      alternateName: tenantId,
      jurisdiction: urnParts.jurisdiction,
      version: urnParts.version,
      sector: urnParts.sector,
    }) }]);
    expect(parsed.proof).toEqual({
      type: 'EnvelopedVerifiableCredential',
      id: 'data:application/vc+jwt,header.payload.signature',
    });
    expect(mockKmsService.createCompactJws).toHaveBeenCalledWith(
      expect.objectContaining({ type: ['VerifiableCredential', 'ServiceOffering'] }),
      'tenant-vc-sign',
      testTenant1VaultId,
      'vc_sign',
      { typ: 'vc+ld+json+jwt', cty: 'vc+ld+json' },
    );
  });

  it('should return 404 for the research service offering artifact when digital twin is not enabled', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantId = testTenant1AlternateName;
    const expectedUrl = `/${tenantId}/cds-${urnParts.jurisdiction}/${urnParts.version}/${urnParts.sector}/.well-known/service-offering-research.json`;

    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1IdentifierUrn } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: testTenant1IdentifierUrn },
      claims: {
        [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_PROVIDER_LEGAL_NAME,
        [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
        [ClaimsServiceSchemaorg.category]: urnParts.sector,
        [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
          alternateName: tenantId,
          jurisdiction: urnParts.jurisdiction,
          version: urnParts.version,
          sector: urnParts.sector,
        }),
        [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
          ServiceCapability.IndexProvider,
          ServiceCapability.IndexReader,
        ]),
      },
    } as any);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });

    expect(response.status).toBe(404);
  });

  it('should hide tenant dataspace publication endpoints when the tenant is disabled', async () => {
    const urnParts = parseTenantUrn(testTenant1IdentifierUrn)!;
    const tenantId = testTenant1AlternateName;
    const expectedUrl = buildGwDspaceVersionWellKnownPath({
      tenantId,
      jurisdiction: urnParts.jurisdiction,
      version: urnParts.version,
      sector: urnParts.sector,
    });

    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: testTenant1IdentifierUrn } as any);
    mockTenantsCacheManager.isTenantOperational.mockResolvedValue(false);

    const response = await invokeExpress(app, { method: HttpRequestMethods.Get, url: expectedUrl });
    expect(response.status).toBe(404);
  });
});

describe('Well-Known Legal Participant VC API', () => {

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return the stored Legal Participant VC for the host', async () => {
    const hostDidDoc = { id: 'did:web:host' };
    const hostEntityConfig = {
      didDocument: hostDidDoc,
      governanceVc: { id: 'urn:uuid:host-legal-participant', issuer: hostDidDoc.id, credentialSubject: { id: hostDidDoc.id, type: 'gx:LegalPerson' } },
    };

    mockTenantsCacheManager.getTenant.mockResolvedValue(hostEntityConfig);
    mockTenantsCacheManager.getDidDocument.mockResolvedValue(hostDidDoc as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: `/host/cds-${EXAMPLE_COVERAGE_SCOPE_EU}/v1/${HostNetworkTypes.Test}/.well-known/legal-participant.vc.json`,
    });

    expect(response.status).toBe(200);
    const parsed = JSON.parse(response.text);
    expect(parsed).toEqual({
      '@context': 'https://www.w3.org/ns/credentials/v2',
      type: 'EnvelopedVerifiableCredential',
      id: 'data:application/vc+jwt,header.payload.signature',
    });
    expect(mockTenantsCacheManager.getTenant).toHaveBeenCalledWith('host');
  });
});

describe('DSP Discovery API', () => {
  beforeEach(() => {
    mockTenantsCacheManager.isTenantOperational.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should return host DSP version metadata for a sector-scoped host catalog', async () => {
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: 'did:web:host' } as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: buildGwDspaceVersionWellKnownPath({
        participantId: 'host',
        jurisdiction: 'eu',
        version: 'v1',
        hostNetwork: HostNetworkTypes.Test,
      }),
      headers: { host: EXAMPLE_HOST_PUBLIC_HOSTNAME },
    });
    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(parsed.protocolVersions).toEqual([
      {
        version: '2025-1',
        path: `/host/cds-eu/v1/${HostNetworkTypes.Test}/dsp`,
      },
    ]);
  });

  it('should return a sector-scoped host catalog artifact with dcat:service entries derived from serviceType capabilities', async () => {
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: 'did:web:host' } as any);
    mockTenantsCacheManager.listAutodiscoverableTenants.mockResolvedValue([
      {
        didDocument: { id: testTenant1DidWebHosted },
        claims: {
          [ClaimsOrganizationSchemaorg.alternateName]: testTenant1AlternateName,
          [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_PROVIDER_LEGAL_NAME,
          [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
          [ClaimsServiceSchemaorg.category]: DataspaceSectors.HealthResearch,
          [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
            alternateName: testTenant1AlternateName,
            jurisdiction: 'ES',
            version: 'v1',
            sector: DataspaceSectors.HealthResearch,
          }),
          [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
            ServiceCapability.IndexProvider,
            ServiceCapability.DigitalTwinProvider,
          ]),
        },
      },
      {
        didDocument: { id: EXAMPLE_SECONDARY_TENANT_SERVICE_DID },
        claims: {
          [ClaimsOrganizationSchemaorg.alternateName]: EXAMPLE_SECONDARY_PROVIDER_ALTERNATE_NAME,
          [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_SECONDARY_PROVIDER_LEGAL_NAME,
          [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
          [ClaimsServiceSchemaorg.category]: DataspaceSectors.HealthResearch,
          [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
            alternateName: EXAMPLE_SECONDARY_PROVIDER_ALTERNATE_NAME,
            jurisdiction: 'ES',
            version: 'v1',
            sector: DataspaceSectors.HealthResearch,
          }),
          [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
            ServiceCapability.IndexReader,
            ServiceCapability.DigitalTwinReader,
          ]),
        },
      },
    ] as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: buildGwCatalogArtifactPath({
        participantId: 'host',
        jurisdiction: 'eu',
        version: 'v1',
        hostNetwork: HostNetworkTypes.Test,
      }),
      headers: { host: EXAMPLE_HOST_PUBLIC_HOSTNAME },
    });
    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(parsed['@type']).toBe('dcat:Catalog');
    expect(Array.isArray(parsed['dcat:service'])).toBe(true);
    expect(parsed['dcat:service']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          '@id': `http://${EXAMPLE_HOST_PUBLIC_HOSTNAME}/${testTenant1AlternateName}/cds-es/v1/${DataspaceSectors.HealthResearch}/.well-known/service-offering-index.json`,
          '@type': 'dcat:DataService',
        }),
        expect.objectContaining({
          '@id': `http://${EXAMPLE_HOST_PUBLIC_HOSTNAME}/${testTenant1AlternateName}/cds-es/v1/${DataspaceSectors.HealthResearch}/.well-known/service-offering-research.json`,
          '@type': 'dcat:DataService',
        }),
      ]),
    );
    expect(parsed['dcat:dataset'][0]['dcat:service']).toEqual(
      expect.arrayContaining([
        { '@id': `http://${EXAMPLE_HOST_PUBLIC_HOSTNAME}/${testTenant1AlternateName}/cds-es/v1/${DataspaceSectors.HealthResearch}/.well-known/service-offering-index.json` },
        { '@id': `http://${EXAMPLE_HOST_PUBLIC_HOSTNAME}/${testTenant1AlternateName}/cds-es/v1/${DataspaceSectors.HealthResearch}/.well-known/service-offering-research.json` },
      ]),
    );
    expect(parsed['dcat:dataset'][0]['dcat:distribution'][0]['dcat:accessURL']).toBe(
      `https://${EXAMPLE_HOST_PUBLIC_HOSTNAME}/.well-known/did.json`,
    );
    expect(parsed['dcat:dataset']).toHaveLength(1);
    expect(mockTenantsCacheManager.listAutodiscoverableTenants).toHaveBeenCalledTimes(1);
  });

  it('should publish provider datasets when service claims are stored under provider.service', async () => {
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: 'did:web:host' } as any);
    mockTenantsCacheManager.listAutodiscoverableTenants.mockResolvedValue([
      {
        didDocument: { id: testTenant1DidWebHosted },
        claims: {
          [ClaimsOrganizationSchemaorg.alternateName]: testTenant1AlternateName,
          [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_PROVIDER_LEGAL_NAME,
          [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
        },
        provider: {
          service: {
            [ClaimsServiceSchemaorg.category]: DataspaceSectors.HealthResearch,
            [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
              alternateName: testTenant1AlternateName,
              jurisdiction: 'ES',
              version: 'v1',
              sector: DataspaceSectors.HealthResearch,
            }),
            [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
              ServiceCapability.IndexProvider,
            ]),
          },
        },
      },
    ] as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Get,
      url: buildGwCatalogArtifactPath({
        participantId: 'host',
        jurisdiction: 'eu',
        version: 'v1',
        hostNetwork: HostNetworkTypes.Test,
      }),
      headers: { host: EXAMPLE_HOST_PUBLIC_HOSTNAME },
    });
    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(parsed['dcat:dataset']).toHaveLength(1);
    expect(parsed['dcat:service']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          '@type': 'dcat:DataService',
          'dcat:keyword': [ServiceCapability.IndexProvider],
        }),
      ]),
    );
  });

  it('should return normalized published-provider discovery DTOs for backend consumers', async () => {
    mockTenantsCacheManager.getDidDocument.mockResolvedValue({ id: EXAMPLE_HOSTING_OPERATOR_DID } as any);
    mockTenantsCacheManager.getTenant.mockResolvedValue({
      didDocument: { id: EXAMPLE_HOSTING_OPERATOR_DID },
      claims: {
        [ClaimsOrganizationSchemaorg.legalName]: 'Host Operator Example',
        [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
        [ClaimsServiceSchemaorg.category]: DataspaceSectors.HealthResearch,
        [ClaimsServiceSchemaorg.areaServed]: `ES,${EXAMPLE_COVERAGE_SCOPE_EU}`,
      },
    } as any);
    mockTenantsCacheManager.listAutodiscoverableTenants.mockResolvedValue([
      {
        didDocument: { id: testTenant1DidWebHosted },
        claims: {
          [ClaimsOrganizationSchemaorg.alternateName]: testTenant1AlternateName,
          [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_PROVIDER_LEGAL_NAME,
          [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
          [ClaimsServiceSchemaorg.category]: DataspaceSectors.HealthResearch,
          [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
            alternateName: testTenant1AlternateName,
            jurisdiction: 'ES',
            version: 'v1',
            sector: DataspaceSectors.HealthResearch,
          }),
          [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
            ServiceCapability.IndexProvider,
            ServiceCapability.DigitalTwinProvider,
          ]),
        },
      },
      {
        didDocument: { id: EXAMPLE_SECONDARY_TENANT_SERVICE_DID },
        claims: {
          [ClaimsOrganizationSchemaorg.alternateName]: EXAMPLE_SECONDARY_PROVIDER_ALTERNATE_NAME,
          [ClaimsOrganizationSchemaorg.legalName]: EXAMPLE_SECONDARY_PROVIDER_LEGAL_NAME,
          [ClaimsOrganizationSchemaorg.addressCountry]: 'ES',
          [ClaimsServiceSchemaorg.category]: DataspaceSectors.HealthResearch,
          [ClaimsServiceSchemaorg.url]: buildExampleHostedTenantBaseUrl({
            alternateName: EXAMPLE_SECONDARY_PROVIDER_ALTERNATE_NAME,
            jurisdiction: 'ES',
            version: 'v1',
            sector: DataspaceSectors.HealthResearch,
          }),
          [ClaimsServiceSchemaorg.serviceType]: serializeServiceCapabilityTokens([
            ServiceCapability.IndexReader,
            ServiceCapability.DigitalTwinReader,
          ]),
        },
      },
    ] as any);

    const response = await invokeExpress(app, {
      method: HttpRequestMethods.Post,
      url: '/api/dataspace-discovery/providers',
      headers: { host: EXAMPLE_HOST_PUBLIC_HOSTNAME, 'content-type': 'application/json' },
      body: {
        sector: DataspaceSectors.HealthResearch,
        providerCapability: ServiceCapability.IndexProvider,
        jurisdiction: 'ES',
        coverageScope: EXAMPLE_COVERAGE_SCOPE_EU,
      },
    });

    const parsed = JSON.parse(response.text);

    expect(response.status).toBe(200);
    expect(Array.isArray(parsed.providers)).toBe(true);
    expect(parsed.providers).toHaveLength(1);
    expect(parsed.providers[0]).toEqual(
      expect.objectContaining({
        providerDid: testTenant1DidWebHosted,
        hostingOperatorDid: EXAMPLE_HOSTING_OPERATOR_DID,
        title: EXAMPLE_PROVIDER_LEGAL_NAME,
      }),
    );
    expect(parsed.providers[0].record).toEqual(
      expect.objectContaining({
        providerDid: testTenant1DidWebHosted,
        serviceType: ServiceCapability.IndexProvider,
        category: DataspaceSectors.HealthResearch,
        areaServed: 'ES',
      }),
    );
    expect(parsed.hostingOperators).toEqual([
      expect.objectContaining({
        operatorDid: EXAMPLE_HOSTING_OPERATOR_DID,
        matchedCapabilities: [ServiceCapability.IndexProvider],
      }),
    ]);
    expect(parsed.hostingOperators[0].record).toEqual(
      expect.objectContaining({
        subjectId: EXAMPLE_HOSTING_OPERATOR_DID,
        coverageScope: EXAMPLE_COVERAGE_SCOPE_EU,
      }),
    );
  });
});
