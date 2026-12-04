export const exampleOffering = {
  id: 'tracker', type: 'Product', attributes: {
    category: 'devices', name: 'Example tracker', description: 'A monitoring device',
    manufacturer: { id: 'designer', name: 'Device designer' },
    offers: [{ id: 'offer-es', seller: { id: 'seller', name: 'Retail seller' }, eligibleRegions: [{ country: 'ES', regions: [] }],
      deliveryCountries: ['ES'], operationCountries: [], supportCountries: [], url: 'https://seller.example/product' }],
  },
};


// A single Ocean asset has the same DID before and after catalogue projection.
const externalDatasetDid = 'did:op:external-catalogue-fixture';
export const exampleExternalDataset = {
  id: externalDatasetDid,
  type: 'Dataset',
  attributes: { identifier: externalDatasetDid, title: exampleOffering.attributes.name },
};
export const exampleExternalDataService = {
  id: exampleExternalDataset.id + '#download',
  type: 'DataService',
  attributes: { serviceType: 'access', endpointURL: 'https://catalog.example/access' },
  relationships: { servesDataset: { data: { type: exampleExternalDataset.type, id: exampleExternalDataset.id } } },
};
