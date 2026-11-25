/*
 * The ONDC plugin's bridge to the website it is installed in.
 *
 * This is the ONLY file in the plugin that knows where the host keeps things. Every screen in
 * the plugin imports host pieces from here, never from '../../...'. To install the plugin on
 * another website, copy the folder and fix the paths below if that site keeps them elsewhere.
 * (The console's look — cards, tables, buttons — lives in the plugin itself: components/ondcUi.jsx.)
 *
 * What the host must provide:
 *   api                  axios instance with the base URL and the admin's auth token already set
 *   notify               toast helper: notify({ type: 'success' | 'error', title, text })
 *   InvoicePreviewModal  invoice preview used on the ONDC order screen
 */
export { default as api } from '../../services/api';
export { notify } from '../../utils/alerts';
export { InvoicePreviewModal } from '../../components/admin/InvoicePreviewModal';
