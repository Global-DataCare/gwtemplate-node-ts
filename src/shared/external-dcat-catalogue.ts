import { IssueType } from 'gdc-common-utils-ts/models/issue';
import { ManagerError } from 'gdc-common-utils-ts/utils/manager-error';

// The JSON:API boundary accepts the public projection from the portal, with no
// source DDO, download credentials or submitted publisher carried into storage.
type Fields = Record<string, unknown>;
type DatasetClaims = {
  'dcterms:identifier': string;
  'dcterms:title': string;
  'dcterms:description'?: string;
  'dcterms:license'?: string;
  'dcat:landingPage'?: string;
  serviceIds: string[];
  serviceTypes: string[];
  serviceEndpoints: string[];
  serviceTitles: string[];
  serviceDescriptions: string[];
};

function invalid(): never {
  throw new ManagerError('Expected public Dataset entries and their linked DataService entries.', IssueType.Invalid);
}

function object(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Fields;
}

function text(value: unknown, max = 8192): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return invalid();
  return value;
}

function optionalText(value: unknown): string | undefined {
  return value === undefined ? undefined : text(value);
}

function httpsUrl(value: unknown): string {
  const raw = text(value, 2048);
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return invalid();
  return url.href;
}

function datasetId(value: unknown): string {
  const id = text(value, 512);
  if (!/^did:(?:op|ope):[A-Za-z0-9._-]+$/u.test(id)) return invalid();
  return id;
}

function entries(body: unknown): Fields[] {
  const data = object(body).data;
  if (!Array.isArray(data) || data.length === 0 || data.length > 100) return invalid();
  return data.map(object);
}

export function readExternalDatasetReference(body: unknown): string {
  const [entry, extra] = entries(body);
  if (!entry || extra || entry.type !== 'Dataset' || Object.keys(entry).length !== 2) return invalid();
  return datasetId(entry.id);
}

export function readExternalDatasetSubmission(body: unknown): DatasetClaims[] {
  const data = entries(body);
  const datasets = new Map<string, DatasetClaims>();
  const serviceIds = new Set<string>();
  for (const entry of data) {
    if (entry.type === 'DataService') continue;
    if (entry.type !== 'Dataset') return invalid();
    const id = datasetId(entry.id);
    const a = object(entry.attributes);
    if (datasets.has(id) || a.identifier !== id) return invalid();
    datasets.set(id, {
      'dcterms:identifier': id,
      'dcterms:title': text(a.title, 512),
      ...(a.description !== undefined && { 'dcterms:description': text(a.description) }),
      ...(a.license !== undefined && { 'dcterms:license': text(a.license, 512) }),
      ...(a.landingPage !== undefined && { 'dcat:landingPage': httpsUrl(a.landingPage) }),
      serviceIds: [], serviceTypes: [], serviceEndpoints: [], serviceTitles: [], serviceDescriptions: [],
    });
  }
  for (const entry of data.filter(item => item.type === 'DataService')) {
    const link = object(object(object(entry.relationships).servesDataset).data);
    const id = datasetId(link.id);
    const dataset = datasets.get(id);
    const serviceId = text(entry.id, 1024);
    const a = object(entry.attributes);
    if (link.type !== 'Dataset' || !dataset || !serviceId.startsWith(id + '#')
      || serviceId.length <= id.length + 1 || serviceIds.has(serviceId)
      || (a.serviceType !== 'access' && a.serviceType !== 'compute')) return invalid();
    serviceIds.add(serviceId);
    dataset.serviceIds.push(serviceId);
    dataset.serviceTypes.push(a.serviceType);
    dataset.serviceEndpoints.push(httpsUrl(a.endpointURL));
    dataset.serviceTitles.push(optionalText(a.title) ?? '');
    dataset.serviceDescriptions.push(optionalText(a.description) ?? '');
  }
  return [...datasets.values()];
}

export function projectExternalDataset(claims: DatasetClaims, publisherDid: string) {
  const id = claims['dcterms:identifier'];
  const publisher = { '@id': publisherDid };
  const services = claims.serviceIds.map((serviceId, index) => ({
    '@id': serviceId,
    '@type': 'dcat:DataService',
    'dcterms:publisher': publisher,
    'dcat:endpointURL': claims.serviceEndpoints[index],
    'dcat:servesDataset': { '@id': id },
    'dcat:keyword': [claims.serviceTypes[index]],
    ...(claims.serviceTitles[index] && { 'dcterms:title': claims.serviceTitles[index] }),
    ...(claims.serviceDescriptions[index] && { 'dcterms:description': claims.serviceDescriptions[index] }),
  }));
  const landingPage = claims['dcat:landingPage'];
  const license = claims['dcterms:license'];
  const licenseUrl = license && URL.parse(license);
  return {
    dataset: {
      '@id': id,
      '@type': 'dcat:Dataset',
      'dcterms:identifier': id,
      'dcterms:title': claims['dcterms:title'],
      'dcterms:publisher': publisher,
      ...(claims['dcterms:description'] && { 'dcterms:description': claims['dcterms:description'] }),
      ...(licenseUrl && ['https:', 'http:'].includes(licenseUrl.protocol)
        ? { 'dcterms:license': { '@id': licenseUrl.href } }
        : license ? { 'dcterms:rights': license } : {}),
      ...(landingPage && { 'dcat:landingPage': { '@id': landingPage } }),
    },
    services,
  };
}

export type ExternalDatasetClaims = DatasetClaims;
