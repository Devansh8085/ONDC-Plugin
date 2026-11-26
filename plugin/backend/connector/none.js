/**
 * The connector used until the website is connected (no ondc.mapping.json, and ONDC_CONNECTOR is not 'native').
 *
 * It never reads or writes a website table: the catalogue is empty, and an order is refused with a clear
 * reason, so the plugin can be installed and set up on any site without touching its data.
 */
class NotConnected extends Error {
  constructor() {
    super('This website is not connected to the ONDC plugin yet. Open ONDC → Setup and save the data mapping first.');
    this.code = 'ONDC_NOT_CONNECTED';
  }
}

const refuse = async () => { throw new NotConnected(); };
const nothing = async () => null;
const none = async () => [];

module.exports = {
  name: 'none',
  NotConnected,
  listCatalog: async () => ({ products: [], variants: [], images: [] }),
  quoteVariants: none,
  createOrder: refuse,
  getOrder: nothing,
  getOrderBrief: nothing,
  setOrderStatus: refuse,
  addStatusHistory: refuse,
  restockOrder: async () => ({ stock: 0, ledger: 0 }),
  getShipment: nothing,
  getPickup: nothing,
  getShipmentEvents: none,
  productBySku: nothing,
  productById: nothing,
  variantProductsBySku: none,
  productsByIds: none,
  productImages: none,
  categoriesByIds: none,
  variantSummaryBySku: nothing,
  productDomain: nothing,
  setProductOndcEnabled: refuse,
  setProductOndcMetadata: refuse,
  setProductsOndcEnabled: refuse,
};
