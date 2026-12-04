const isTestEnv = process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;

import { createApp, resolveRequestBodyLimit } from './app';
import * as express from 'express';
import { createServer } from 'node:http';


import { initializeFirebase } from './utils/firebase';

// Initialize Firebase Admin SDK early if configured
if (!isTestEnv && (process.env.DB_PROVIDER === 'firestore' || process.env.STORAGE_PROVIDER === 'gcs')) {
  initializeFirebase();
}

import { Worker } from './worker';
import { createApiRouter } from './routes/api';
import { FederatedSmartVerificationManager } from './managers/FederatedSmartVerificationManager';
import { TenantPresentationVerificationManager } from './managers/TenantPresentationVerificationManager';
import { GaiaXComplianceManager } from './managers/GaiaXComplianceManager';
import { GaiaXComplianceService } from './services/GaiaXComplianceService';
import type { JSONWebKeySet } from 'jose';
import { createDiscoveryRouter } from './routes/discovery';
import { DiscoveryService } from './services/DiscoveryService';
import { IKmsService } from './gdc-backend-utils-node/models/IKmsService';
import { QueueAdapterMem } from './adapters/queue-mem';
import { AsyncResponseStoreMem } from './adapters/async-response-store.mem';
import { IVaultRepository } from './database/repositories/vault/vault.repository';
import { ManagerRegistry } from './managers/registry';
import { HostingManager } from './managers/HostingManager';
import { TenantsCacheManager } from './managers/TenantsCacheManager';
import { EmployeeManager } from './managers/EmployeeManager';
import { IcaManager } from './managers/IcaManager';
import { MessagingManager } from './managers/MessagingManager';
import { IndividualManager } from './managers/IndividualManager';
import { CredentialManager } from './managers/CredentialManager';
import { CompositionManager } from './managers/CompositionManager';
import { BlockchainAdapterMem } from './adapters/BlockchainAdapterMem';
import { CredentialLedgerAdapterMem } from './adapters/CredentialLedgerAdapterMem';
import { createNetworkRouter } from './routes/network';
import { createWebhooksRouter } from './routes/webhooks';
import { IBlockchainAdapter } from './adapters/IBlockchainAdapter';
import { CommunicationManager } from './managers/CommunicationManager';
import { DocumentReferenceManager } from './managers/DocumentReferenceManager';
import { DeviceRegistrationManager } from './managers/DeviceRegistrationManager';
import { IAuthorizationManager } from './managers/auth/IAuthorizationManager';
import { createFhirRouter } from './routes/fhir';
import { createGlobalErrorHandler } from './middlewares/global-error-handler';
import * as path from 'path';
import { resolveHostPhysicalCollectionName, resolveStorageScope } from './config/storage-layout';
import { assertLedgerGenesisVerificationMode } from './blockchain/fabric/v3/fabric-target-policy';
import {
  parseExpectedChannelBindings,
  verifyLedgerChannelGenesis,
  initializeRuntimeAfterLedgerProtection,
} from './services/ledger-channel-binding';
import * as swaggerUi from 'swagger-ui-express';
import { LicenseManager } from './managers/LicenseManager';
import { TokenManager } from './managers/TokenManager';
import { createAuthRouter } from './routes/auth';
import { OpenIdAuthManager } from './managers/OpenIdAuthManager';
import { ClearingHouseService } from './services/ClearingHouseService';
import { IdentityTokenManager } from './managers/IdentityTokenManager';
import { ObservationManager } from './managers/ObservationManager';
import { MedicationStatementManager } from './managers/MedicationStatementManager';
import { RelatedPersonManager } from './managers/RelatedPersonManager';
import { ConsentManager } from './managers/ConsentManager';
import { createApiDocsSetupOptions } from './managers/ApiDocsManager';
import { SmartAuthorizationManager } from './managers/auth/SmartAuthorizationManager';
import { AppAuthorizationManager } from './managers/AppAuthorizationManager';
import { FamilyManager } from './managers/FamilyManager';
import { resolveTokenVerifierFromEnv } from './auth/token-verifier-registry';
import * as fs from 'fs';
import { createCredentialLedgerRouter } from './routes/ledger';
import { ICredentialLedgerAdapter } from './adapters/ICredentialLedgerAdapter';
import { CredentialLedgerAdapterMulti } from './adapters/CredentialLedgerAdapterMulti';
import { CredentialLedgerResolver, parseLedgerProviderMap } from './adapters/credential-ledger-resolver';
import { CredentialLedgerAdapterFabric } from './adapters/CredentialLedgerAdapterFabric';
import { createAuthorityRouter } from './routes/authority';
import { loadAuthorityArtifacts } from './utils/authority-artifacts';
import { generatePkiChainFromEnv } from './utils/pki-chain';
import {
  IReplayProtectionStore,
  ReplayProtectionStoreMem,
  ReplayProtectionStoreRedis,
} from './adapters/replay-protection-store';
import { getConfig, resetServerConfig } from './config/server-config';
import { bootstrapHost } from './bootstrap/host-bootstrap';
import { createLegacyPublicTenantReader, createLegacyTenantRegistrationReader } from './services/legacy-public-tenant-artifacts';
import { resolveKmsProvider } from './services/envelope-adapter-factory';
import { registerCoreRouters } from './bootstrap/register-core-routers';
import { buildInfrastructure } from './bootstrap/build-infrastructure';
import { buildManagers } from './bootstrap/build-managers';

function loadSwaggerSpecFromDisk(): any {
  try {
    const swaggerSpecPath = path.resolve(process.cwd(), 'swagger-spec.json');
    return JSON.parse(fs.readFileSync(swaggerSpecPath, 'utf8'));
  } catch (error) {
    console.warn(`WARN: Could not load swagger-spec.json. Did you run \`npm run build\`? Error: ${error}`);
    return {
      openapi: '3.0.0',
      info: { title: 'Swagger Spec Not Found', version: '0.0.0' },
      paths: {},
    };
  }
}

// Load pre-generated swagger spec once; /swagger-spec.json refreshes from disk on each request.
let swaggerSpec: any = loadSwaggerSpecFromDisk();

const OPENAPI_PROFILE_DOCS = [
  { name: 'CORE', url: '/docs/openapi-profiles/openapi-core.json' },
  { name: 'COMPAT', url: '/docs/openapi-profiles/openapi-compat.json' },
  { name: 'RUNTIME', url: '/swagger-spec.json' },
];



interface StartServerOptions {
  testMiddlewares?: express.RequestHandler[];
  authManager?: IAuthorizationManager;
  /** When false, builds the app without binding a TCP port (sandbox-safe for tests). */
  listen?: boolean;
}

function assertSecurityModeGuardrails(config: ReturnType<typeof getConfig>): void {
  const isProduction = String(config.nodeEnv || '').toLowerCase() === 'production';
  if (isProduction && config.securityMode === 'demo') {
    throw new Error("SECURITY_MODE=demo is not allowed when NODE_ENV=production.");
  }
}

function logSecurityModeCapabilities(config: ReturnType<typeof getConfig>): void {
  const acceptsDidcommEncrypted = true;
  const acceptsDidcommPlain = config.securityMode === 'demo' || config.didcommPlainEnabled;
  const acceptsLegacyJson = config.securityMode === 'demo' || config.jsonLegacy;
  const acceptsLegacyFhir = config.securityMode === 'demo' || config.fhirLegacy;
  const allowsInsecureBearer = config.securityMode === 'demo' && config.demoAllowInsecureBearer;

  console.log(
    `[GW-API] Security mode=${config.securityMode} network-mode=${config.networkMode} capabilities: `
      + `didcomm-encrypted=${acceptsDidcommEncrypted}, `
      + `didcomm-plain=${acceptsDidcommPlain}, `
      + `didcomm-plaintext-legacy=${config.didcommPlaintextLegacyMediaTypeEnabled}, `
      + `json-legacy=${acceptsLegacyJson}, `
      + `fhir-legacy=${acceptsLegacyFhir}, `
      + `insecure-bearer=${allowsInsecureBearer}`,
  );
  if (config.didcommPlaintextLegacyMediaTypeEnabled) {
    console.warn(
      '[GW-API] WARNING: legacy DIDComm media type compatibility enabled: accepting application/didcomm-plaintext+json temporarily while dependent packages are updated. Canonical media type remains application/didcomm-plain+json.',
    );
  }
}

/**
 * Initializes and starts the Express server.
 */
async function startServer(options?: StartServerOptions) {
  const config = getConfig();
  assertSecurityModeGuardrails(config);
  logSecurityModeCapabilities(config);

  // Initialize a baseline Swagger server URL; /swagger-spec.json will refine it per-request.
  if (swaggerSpec.info.title !== 'Swagger Spec Not Found') {
    swaggerSpec.servers = [{
      url: config.apiBaseUrl,
      description: `Server URL for ${config.nodeEnv} environment`,
    }];
  }

  const app = createApp();
  app.use(express.urlencoded({
    extended: true,
    limit: resolveRequestBodyLimit(),
  }));

  if (options?.testMiddlewares) {
    options.testMiddlewares.forEach((mw) => app.use(mw));
  }

  const hostCollectionName = resolveHostPhysicalCollectionName();
  
  // --- DEPENDENCY INJECTION ---
  const storageScope = resolveStorageScope();
  const legacyPublicTenantPins = process.env.LEGACY_PUBLIC_TENANT_REGISTRY_PINS;
  const readLegacyTenant = process.env.DEV_READ_LEGACY_TENANT_REGISTRATIONS === 'true';
  if (readLegacyTenant && (process.env.DEPLOYMENT_ENV !== 'dev' || !legacyPublicTenantPins)) {
    throw new Error('Legacy operational tenant recovery requires a development deployment with pinned records.');
  }
  if (legacyPublicTenantPins && (
    config.nodeEnv !== 'staging' || config.networkMode !== 'test' || config.dbProvider !== 'firestore'
    || storageScope.layout !== 'legacy-v1' || resolveKmsProvider(config) !== 'local'
    || !process.env.HOST_LEGACY_PHYSICAL_COLLECTION
  )) {
    throw new Error('Legacy public tenant recovery requires staging with the original Firestore layout and key custody.');
  }
  let observedLedgerBindings;
  if (storageScope.layout === 'scoped-v2') {
    const verifyGenesis = String(process.env.LEDGER_GENESIS_VERIFICATION || '')
      .trim()
      .toLowerCase() === 'true';
    const deploymentEnv = String(process.env.DEPLOYMENT_ENV || '').trim().toLowerCase();
    const networkMode = String(process.env.NETWORK_MODE || '').trim().toLowerCase();
    assertLedgerGenesisVerificationMode({ deploymentEnv, networkMode, enabled: verifyGenesis });
    if (verifyGenesis) {
      const ledgerMspId = String(process.env.LEDGER_MSP_ID || process.env.HLF_MSP_ID_HOST1 || '').trim();
      if (!ledgerMspId) throw new Error('genesis verification requires LEDGER_MSP_ID.');
      const expected = parseExpectedChannelBindings(process.env.LEDGER_CHANNEL_GENESIS_SHA256);
      observedLedgerBindings = await verifyLedgerChannelGenesis({ mspId: ledgerMspId, expected });
    }
  }

  const {
    vaultRepository,
    storageAdapter,
    cryptographyService,
    logger,
    tenantManager,
    kmsService,
  } = await buildInfrastructure({
    config,
    hostCollectionName,
    initializeKms: false,
    ...(readLegacyTenant && legacyPublicTenantPins
      ? { readLegacyTenant: createLegacyTenantRegistrationReader(legacyPublicTenantPins) }
      : {}),
  });
  const legacyPublicTenantReader = legacyPublicTenantPins
    ? createLegacyPublicTenantReader(vaultRepository, hostCollectionName, legacyPublicTenantPins)
    : undefined;

  if (observedLedgerBindings) {
    await initializeRuntimeAfterLedgerProtection({
      vaultRepository,
      hostCollectionName,
      observed: observedLedgerBindings,
      initializeRuntime: () => kmsService.init(),
    });
  } else {
    if (legacyPublicTenantReader) await kmsService.init({ readOnly: true });
    else await kmsService.init();
  }
  const {
    hostingManager,
    icaManager,
    messagingManager,
    employeeManager,
    blockchainAdapter,
    credentialLedgerAdapter,
    individualManager,
    familyManager,
    compositionManager,
    twinCompositionManager,
    documentReferenceManager,
    communicationManager,
    subscriptionManager,
    deviceRegistrationManager,
    licenseManager,
    appAuthManager,
    tokenManager,
    identityTokenManager,
    openIdAuthManager,
    observationManager,
    medicationStatementManager,
    relatedPersonManager,
    consentManager,
    discoveryService,
    localClearingHouseVerifier,
    clearingHouseService,
    publicOfferingCatalogManager,
  } = buildManagers({
    config,
    vaultRepository,
    kmsService,
    tenantManager,
    hostCollectionName,
    storageAdapter,
    logger,
    cryptographyService,
  });

  /**
   * Resolve the current host registration from the physical host collection.
   *
   * Keep startup behavior aligned with the older stable path used in v1.8.5:
   * - first try to warm the host cache
   * - if the host registration is still absent, bootstrap it
   * - then explicitly load it again
   *
   * This preserves the previous startup sequence while still allowing an
   * opt-in non-fatal fallback for environments where Firestore auth is
   * temporarily broken during rollout/debugging.
   */
  try {
    await tenantManager.loadHost();
    const hostTenant = await tenantManager.getTenant('host');
    if (legacyPublicTenantReader && !hostTenant) throw new Error('Legacy public tenant recovery requires an existing host.');
    if (!hostTenant) {
      console.log('[GW-API] Host tenant not found. Bootstrapping...');
      await bootstrapHost(hostingManager, config);
      // After bootstrapping, explicitly warm the cache again using the legacy
      // full-read path to preserve the previous startup semantics.
      console.log('[GW-API] Warming up host cache after bootstrap...');
      await tenantManager.getTenant('host');
    } else if (!legacyPublicTenantReader) {
      const updated = await hostingManager.reconcilePersistedHostRuntimeConfig();
      if (updated) {
        console.log('[GW-API] Reconciled persisted host runtime service config.');
      }
    }
    if (!legacyPublicTenantReader) {
      const reconciledRepresentativeInventories = await hostingManager.reconcileLegacyRepresentativeSeatInventories();
      if (reconciledRepresentativeInventories > 0) {
        console.log(`[GW-API] Reconciled ${reconciledRepresentativeInventories} historical representative seat inventories.`);
      }
      const reconciledTenantDidKeySets = await hostingManager.reconcileTenantDidKeyMaterial();
      if (reconciledTenantDidKeySets > 0) {
        console.log(`[GW-API] Reconciled DID key material for ${reconciledTenantDidKeySets} tenants.`);
      }
      const reconciledTenantServiceRoutes = await hostingManager.reconcileTenantServiceRoutes();
      if (reconciledTenantServiceRoutes > 0) {
        console.log(`[GW-API] Reconciled split-runtime DID services for ${reconciledTenantServiceRoutes} tenants.`);
      }
    }
  } catch (error) {
    const allowStartupWithoutHostWarmup = !legacyPublicTenantReader
      && String(process.env.STARTUP_SKIP_HOST_CACHE_WARMUP_ON_ERROR || '').trim().toLowerCase() === 'true';
    console.warn(
      '[GW-API] Host startup cache warmup failed.'
      + (allowStartupWithoutHostWarmup ? ' Continuing because STARTUP_SKIP_HOST_CACHE_WARMUP_ON_ERROR=true.' : ''),
      error,
    );
    if (!allowStartupWithoutHostWarmup) {
      throw error;
    }
  }

  const managerRegistry: ManagerRegistry = {
    publicOfferingCatalogManager,
    hostingManager,
    tenantManager,
    icaManager,
    messagingManager,
    identityTokenManager,
    observationManager,
    medicationStatementManager,
    relatedPersonManager,
    familyManager,
    employeeManager,
    individualManager,
    consentManager,
    compositionManager,
    twinCompositionManager,
    documentReferenceManager,
    communicationManager,
    subscriptionManager,
    deviceRegistrationManager,
    licenseManager,
    openIdAuthManager,
  };
  const worker = new Worker(managerRegistry, config.apiBaseUrl, kmsService);
  const asyncResponseStore = new AsyncResponseStoreMem();
  const queueAdapter = new QueueAdapterMem(asyncResponseStore, worker);
  const replayProvider = (process.env.REPLAY_PROTECTION_PROVIDER || 'mem').toLowerCase();
  const replayProtectionStore: IReplayProtectionStore =
    replayProvider === 'mem'
      ? new ReplayProtectionStoreMem()
      : replayProvider === 'redis'
        ? new ReplayProtectionStoreRedis({
            redisUrl: process.env.REDIS_URL,
            keyPrefix: process.env.REPLAY_REDIS_KEY_PREFIX || 'replay:jti',
          })
        : new ReplayProtectionStoreMem();
  
  // This is the FHIR-specific AuthorizationManager, not our AppAuthorizationManager.
  const authManager: IAuthorizationManager = options?.authManager || new SmartAuthorizationManager();

  const discoveryRouter = createDiscoveryRouter(
    tenantManager, discoveryService, kmsService, logger, vaultRepository, config.apiBaseUrl, config.host, publicOfferingCatalogManager,
    legacyPublicTenantReader,
  );

  const authorityArtifacts: Record<string, ReturnType<typeof loadAuthorityArtifacts>> = {};
  const roles = new Set(config.localServiceRoles || []);
  if (roles.has('CA') || roles.has('ICA')) {
    const artifactsRoot = path.join(process.cwd(), 'artifacts');
    const rootDir = process.env.LOCAL_CA_ARTIFACTS_DIR || path.join(artifactsRoot, 'full-pki-chain-root-ca');
    const icaDir = process.env.LOCAL_ICA_ARTIFACTS_DIR || path.join(artifactsRoot, 'full-pki-chain-ica');
    const needsRoot = roles.has('CA') && !fs.existsSync(rootDir);
    const needsIca = roles.has('ICA') && !fs.existsSync(icaDir);

    if (needsRoot || needsIca) {
      const isDemo = config.nodeEnv === 'demo' || process.env.DEV_SEED === 'true';
      if (isDemo) {
        console.log('[GW-API] Missing authority artifacts. Generating demo PKI chain from env...');
        await generatePkiChainFromEnv({ cleanOutput: true });
      } else {
        throw new Error(`[GW-API] Missing authority artifacts. Expected ${rootDir} and ${icaDir}`);
      }
    }

    if (roles.has('CA')) {
      authorityArtifacts.CA = loadAuthorityArtifacts('CA', rootDir);
    }
    if (roles.has('ICA')) {
      const rootDerPath = path.join(rootDir, 'root-cert.der');
      authorityArtifacts.ICA = loadAuthorityArtifacts('ICA', icaDir, rootDerPath);
    }
  }
  const authorityRouter = Object.keys(authorityArtifacts).length
    ? createAuthorityRouter(authorityArtifacts, asyncResponseStore)
    : undefined;
  const federatedSmartVerificationManager = new FederatedSmartVerificationManager({
    kmsService, cryptography: cryptographyService, tenantsManager: tenantManager, vaultRepository, clearingHouseService, replayProtectionStore,
  });
  const gaiaXComplianceService = new GaiaXComplianceService({ cryptography: cryptographyService,
    resolveTrust: async tenantDid => {
      const entries = JSON.parse(process.env.GXDCH_TENANTS_JSON || '{}');
      if (!Object.prototype.hasOwnProperty.call(entries, tenantDid)) throw new Error('Tenant GXDCH trust is not configured.');
      return entries[tenantDid];
    },
    resolveTenantKeys: async (tenantDid, vaultId) => {
      if (!vaultId || (await tenantManager.getDidDocument(vaultId))?.id !== tenantDid) throw new Error('GXDCH tenant vault does not match its registered DID.');
      return await kmsService.getPublicJwks(vaultId) as unknown as JSONWebKeySet;
    },
  });
  const gaiaXComplianceManager = new GaiaXComplianceManager(tenantManager, federatedSmartVerificationManager, gaiaXComplianceService);
  const tenantPresentationVerificationManager = new TenantPresentationVerificationManager({
    tenants: tenantManager, verifier: localClearingHouseVerifier, replay: replayProtectionStore, cryptography: cryptographyService,
    resolveRequester: (recipient, requester) => {
      const entries = JSON.parse(process.env.CLEARING_HOUSE_REQUESTERS_JSON || '{}');
      if (!Object.prototype.hasOwnProperty.call(entries, recipient) || !Object.prototype.hasOwnProperty.call(entries[recipient], requester)) throw new Error('Backend requester is not trusted.');
      return entries[recipient][requester];
    },
    signResult: async (vaultId, payload) => {
      const key = await kmsService.getPublicVerificationKey(vaultId, undefined, 'comm_sig');
      if (!key?.kid) throw new Error('Verifier signing key is unavailable.');
      return kmsService.createCompactJws(payload, key.kid, vaultId, 'comm_sig', { typ: 'JWT' });
    },
  });
  const apiRouter = createApiRouter(
    queueAdapter,
    tenantManager,
    kmsService,
    asyncResponseStore,
    vaultRepository,
    cryptographyService,
    config.apiBaseUrl,
    appAuthManager,
    replayProtectionStore,
    individualManager,
    federatedSmartVerificationManager,
    gaiaXComplianceManager,
    tenantPresentationVerificationManager,
  );
  const networkRouter = createNetworkRouter(queueAdapter, kmsService);
  const fhirRouter = createFhirRouter(queueAdapter, authManager);
  const ledgerRouter = createCredentialLedgerRouter(credentialLedgerAdapter, asyncResponseStore, tenantManager, config.networkMode);
  const webhooksRouter = createWebhooksRouter(queueAdapter);
  const authRouter = createAuthRouter(appAuthManager, tokenManager);
  registerCoreRouters({
    app,
    discoveryRouter,
    authorityRouter,
    ledgerRouter,
    apiRouter,
    networkRouter,
    fhirRouter,
    webhooksRouter,
    authRouter,
  });

  // --- Global Error Handling Middleware (MUST be the LAST middleware) ---
  app.use(createGlobalErrorHandler(logger));

  app.get('/swagger-spec.json', (req: express.Request, res: express.Response) => {
    const runtimeSwaggerSpec = loadSwaggerSpecFromDisk();
    res.setHeader('Cache-Control', 'no-store');
    if (runtimeSwaggerSpec.info.title === 'Swagger Spec Not Found') {
      res.json(runtimeSwaggerSpec);
      return;
    }

    const forwardedProto = req.headers['x-forwarded-proto'];
    const forwardedHost = req.headers['x-forwarded-host'];
    const protocol = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)
      ?.split(',')[0]
      ?.trim() || req.protocol;
    const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || req.get('host');
    const baseUrl = host ? `${protocol}://${host}` : config.apiBaseUrl;

    res.json({
      ...runtimeSwaggerSpec,
      servers: [{
        url: baseUrl,
        description: `Server URL for ${config.nodeEnv} environment`,
      }],
    });
  });

  app.use(
    '/docs/openapi-profiles',
    express.static(path.resolve(process.cwd(), 'docs-v1', 'openapi-profiles'), {
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-store');
      },
    }),
  );

  app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(undefined, createApiDocsSetupOptions('/swagger-spec.json', OPENAPI_PROFILE_DOCS) as any),
  );

  const server =
    options?.listen === false
      ? undefined
      : createServer({ maxHeaderSize: config.maxHeaderSize }, app).listen(config.port, config.apiHostname, () => {
          console.log(`[GW-API] Listening on ${config.apiHostname}:${config.port}`);
        });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        queueAdapter.stop();
        await (queueAdapter as typeof queueAdapter & { close?: () => Promise<void> }).close?.();
        await new Promise<void>((resolve, reject) => {
          if (!server) return resolve();
          server.close((error) => error ? reject(error) : resolve());
        });
      } finally {
        (kmsService as typeof kmsService & { destroy: () => void }).destroy();
      }
    })();
    return shutdownPromise;
  };

  return { app, server, queueAdapter, tenantManager, vaultRepository, cryptographyService, blockchainAdapter, credentialLedgerAdapter, kmsService, shutdown };
}

export { startServer, resetServerConfig };
