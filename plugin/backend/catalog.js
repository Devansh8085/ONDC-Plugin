/**
 * on_search catalogue builder for an ISN (single-seller) node selling RET12
 * (fashion) and RET16 (home decor).
 *
 * Built from the LIVE `products` / `product_variants` / `inventory_stock` rows,
 * not a stored copy: a duplicated catalogue drifts the moment a price or stock
 * level changes, and the network then transacts on numbers the storefront no
 * longer honours.
 *
 * The ONDC item is the VARIANT (item id = `sku`). A product with several active
 * variants publishes them as one variant group: a provider category of type
 * `variant_group` whose id is the product id, referenced by each item's
 * `parent_item_id`, with `attr` tags naming the attributes that vary.
 *
 * Several rules below look arbitrary and are not. Each one, if broken, makes the
 * ONDC workbench reject the WHOLE on_search rather than the offending item:
 *
 *   - `quantity.unitized.measure` must always be present; omitting it fails with
 *     "Cannot convert undefined or null to object".
 *   - `provider.categories` must contain at least one entry, even if no item
 *     references it.
 *   - every distinct `category_id` across the items needs its own
 *     `serviceability` tag, or the response NACKs with 20006.
 *   - an item that is not returnable must advertise `return_window: "P0D"`;
 *     claiming a real window while refusing returns is a contract violation.
 *   - item timestamps come from the rows' `updated_at`, never from build time,
 *     so an unchanged catalogue hashes identically between builds.
 *   - every item carries `rating`, an `attribute` tag and a `back_image` tag.
 *     RET16 rejects items missing brand / colour / colour_name / material;
 *     RET12 rejects items missing gender / colour / size / brand.
 *   - `statutory_reqs_packaged_commodities` includes
 *     `month_year_of_manufacture_packing_import`. An empty packer address fails
 *     the same check.
 *   - `category_id` is an ONDC category NAME ("Home Decor", "Sarees"), never the
 *     internal `categories.id`. Serviceability repeats that same name.
 */
const { settings, placeholdersActive, defaultDomain } = require('./config');
const { catalogIso } = require('./context');
const { json, toPaise, rupees } = require('./db');
const { getConnector } = require('./connector');
const providers = require('./providers');

// Catalogue-level fulfilment modes, read from ONDC_FULFILLMENT_MODES. Ids are
// referenced by each item and must stay stable: a buyer app carries the id it
// saw in on_search all the way through /confirm.
//
// Only the modes we actually operate are published. Advertising Self-Pickup we
// do not staff is worse than offering one mode: a buyer can select it, and ONDC
// holds the seller to the fulfilment they confirmed.
const FULFILLMENT_IDS = { Delivery: 'F1', 'Self-Pickup': 'F2' };

/** The fallback variant group. Stable: a buyer app carries it. */
const VARIANT_GROUP_ID = 'V1';

const PROVIDER_ID = providers.SINGLE_ID;
const LOCATION_ID = providers.locationIdOf(PROVIDER_ID);

/** Declared network participant type: a marketplace of many sellers is MSN, one seller is ISN. */
const npType = () => settings.ONDC_NP_TYPE || (providers.isMulti() ? 'MSN' : 'ISN');

const fulfillmentModes = () => {
  const modesSetting = settings.ONDC_FULFILLMENT_MODES || 'Delivery,Self-Pickup';
  const configured = modesSetting.split(',').map((m) => m.trim()).filter(Boolean);
  const valid = configured.filter((m) => FULFILLMENT_IDS[m]);
  return valid.length ? valid : ['Delivery', 'Self-Pickup'];
};

const bppFulfillments = () => fulfillmentModes().map((m) => ({ id: FULFILLMENT_IDS[m], type: m }));

/**
 * Tax identity and the contractual terms, for the bpp_terms tag group.
 *
 * Each entry is OMITTED while unset rather than sent empty. An empty
 * `tax_number` is a declaration that we have no GST registration, and the
 * liability figures are terms from a signed agreement: a plausible default
 * would commit the seller to something nobody agreed.
 */
const bppTermsEntries = (provider = null) => [
  ['tax_number', settings.ONDC_SELLER_GST],
  ['provider_tax_number', (provider && provider.pan) || settings.ONDC_SELLER_PAN],
  ['max_liability', settings.ONDC_MAX_LIABILITY],
  ['max_liability_cap', settings.ONDC_MAX_LIABILITY_CAP],
  ['delay_interest', settings.ONDC_DELAY_INTEREST],
  ['mandatory_arbitration', settings.ONDC_MANDATORY_ARBITRATION],
  ['court_jurisdiction', settings.ONDC_COURT_JURISDICTION],
].filter(([, value]) => value).map(([code, value]) => ({ code, value }));

/** The whole bpp_terms group, for on_init/on_confirm. */
const bppTermsTag = (provider = null) => ({
  code: 'bpp_terms',
  list: [
    // Single provider = ISN: this platform is the network participant AND the only seller,
    // so it is the seller on record rather than a marketplace intermediary. ONDC
    // cross-checks this: under ISN the PAN inside `tax_number` must equal
    // `provider_tax_number`, which it does because both describe the same body.
    { code: 'np_type', value: npType() },
    { code: 'accept_bap_terms', value: 'Y' },
    ...bppTermsEntries(provider),
  ],
});

/**
 * bpp_terms for on_search (bpp/descriptor.tags). The v1.2.5 discovery contract
 * specifies only np_type and accept_bap_terms here; tax numbers and liability
 * terms are committed at on_init/on_confirm.
 */
const catalogBppTermsTag = () => ({
  code: 'bpp_terms',
  list: [
    { code: 'np_type', value: npType() },
    { code: 'accept_bap_terms', value: 'Y' },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Small value helpers
// ─────────────────────────────────────────────────────────────────────────────

/** First non-blank string. Later arguments are the hardcoded fallback. */
const text = (...values) => {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const s = String(value).trim();
    if (s) return s;
  }
  return '';
};

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Python's "blank" test: null, empty string, or 0. */
const blank = (value) =>
  value === null || value === undefined || (typeof value === 'string' && !value.trim()) || Number(value) === 0;

const meta = (product) => {
  const raw = json(product && product.ondc_metadata, {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
};

const stripHtml = (value) => String(value || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const shortDomain = (domain) => String(domain || '').replace(/^ONDC:/, '');

// ─────────────────────────────────────────────────────────────────────────────
// ONDC categories. `category_id` must be a name from the domain's enumeration.
// The admin form saves the sub-category into products.ondc_category; older rows
// only have categories.ondc_category_code ("Saree", "HomeDecor").
// ─────────────────────────────────────────────────────────────────────────────

const RET12_CATEGORIES = [
  'Clothing', 'Shirts', 'T Shirts', 'Sweatshirts', 'Kurtas & Kurta Sets', 'Jackets & Coats', 'Sweaters',
  'Stoles and Scarves', 'Mufflers', 'Suits', 'Sherwanis', 'Track Shirts', 'Track Suits', 'Unstitched Fabrics',
  'Dresses', 'Tops', 'Trousers', 'Capris', 'Coordinates', 'Playsuits', 'Jumpsuits', 'Shorts & Blouses',
  'Blazers & Waistcoats', 'Tights, Leggings & Jeggings', 'Track Pants', 'Jeans', 'Shorts', 'Joggers',
  'Chinos & Chino Pants', 'Churidar', 'Salwars', 'Dungarees & Jumpsuits', 'Skirts', 'Clothing Sets', 'Sarees',
  'Caps & Hats', 'Scarves', 'Rompers', 'Kurta, Tunics', 'Ethnic Wear', 'Palazzos', 'Saree Materials',
  'Lehenga Cholis', 'Dupattas & Shawls', 'Blouses', 'Blouse Pieces', 'Briefs', 'Boxers', 'Vests', 'Robes',
  'Night Suits', 'Thermal Wear', 'Swim Bottomps', 'Swimwear', 'Bra', 'Shapewear', 'Sleepwear & Loungwear',
  'Camisoles', 'Lingerie Sets & Accessories', 'Bath Robes', 'Nightgown', 'Pyjamas', 'Party Wear',
  'Innerwear & Sleepwear', 'Nightwear & Loungwear', 'Gloves', 'Socks', 'Stockings', 'Laces', 'Tie & Charms',
  'Shoe Racks & Organisers', 'Shoe Care - Accessories', 'Flip-Flops & Flats', 'Sandals & Floaters', 'Backpacks',
  'Trolley, Luggage & Suitcases', 'Formal Shoes', 'Casual Shoes', 'Sports Shoes', 'Outdoor Shoes',
  'Work & Safety Shoes', 'Ethnic Shoes', 'Boots', 'Heels', 'Contact Lenses', 'Eye Glasses', 'Sunglasses',
  'Contact Lens Cases', 'Contact Lens Solutions', 'Contact Lens Tweezers', 'Eyeglasses Pouches & Cases',
  'Microfiber Wipes', 'Eyewear Slings', 'Bracelets', 'Chains', 'Mangalsutra', 'Anklets', 'Bangles & Bracelets',
  'Necklaces', 'Earrings', 'Jewellery Sets', 'Nosepins & Noserings', 'Rings', 'Toe Rings', 'Gold Coins', 'Brooch',
  'Pendant', 'Keychain',
  // names of the current ONDC list that the one above lacks
  'Shrugs & Blouses', 'Dhotis & Dhoti Pants', 'Churidars', 'Belts', 'Kurtis, Tunics', 'Dress Materials', 'Burqas & Hijabs',
  'Swim Bottoms', 'Sleepwear & Loungewear', 'Towels', 'Nightwear & Loungewear', 'Watches', 'Soles & Charms', 'Handbags',
  'Eye Glass Frames', 'Pendants', 'Pouch',
];

const RET16_CATEGORIES = [
  'Home Decor', 'Furniture', 'Home Furnishing - Bedding and Linen', 'Cleaning Supplies', 'Bins and Bathroom',
  'Car and Shoe Care', 'Disposables and Garbage Bags', 'Fresheners and Repellents', 'Mops, Brushes and Scrubs',
  'Party and Festive Needs', 'Flowers', 'Pooja Needs', 'Paint and Wallpapers', 'Hardware, Tools and Home Safety',
  'Electricals', 'Bathroom and Kitchen fixtures', 'Garden & Outdoor', 'Sports and Fitness Equipment', 'Cookware',
  'Serveware', 'Kitchen Storage and Containers', 'Kitchen Tools', 'Closet/Laundry/Shoe Organization',
  'Toys and Games', 'Stationery', 'Books', 'Gift Voucher', 'Home Furnishings', 'Garden and Outdoor Products',
  'Home Improvement', 'Cookware and Dining', 'Storage and Organisation',
];

// Spellings the admin form / legacy category codes store, mapped to the
// enumeration name. Anything not resolvable here is never published.
const CATEGORY_ALIASES = {
  'ONDC:RET12': {
    saree: 'Sarees',
    dupatta: 'Dupattas & Shawls',
    dupattas: 'Dupattas & Shawls',
    kurta: 'Kurtas & Kurta Sets',
    kurtas: 'Kurtas & Kurta Sets',
    stole: 'Stoles and Scarves',
    stoles: 'Stoles and Scarves',
  },
  'ONDC:RET16': {
    homedecor: 'Home Decor',
    clothingsupplies: 'Cleaning Supplies',
    disposableandgarbagebags: 'Disposables and Garbage Bags',
    bathbeddingandkitchenfixtures: 'Bathroom and Kitchen fixtures',
    foodstorageandcontainers: 'Kitchen Storage and Containers',
    kidsvoucher: 'Gift Voucher',
    homeandoutdoorproducts: 'Garden and Outdoor Products',
    crockeryanddining: 'Cookware and Dining',
  },
};

const DOMAIN_DEFAULT_CATEGORY = { 'ONDC:RET12': 'Clothing', 'ONDC:RET16': 'Home Decor' };

const normKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const CATEGORY_INDEX = {};
for (const [domain, labels] of [['ONDC:RET12', RET12_CATEGORIES], ['ONDC:RET16', RET16_CATEGORIES]]) {
  const index = {};
  for (const label of labels) index[normKey(label)] = label;
  Object.assign(index, CATEGORY_ALIASES[domain]);
  CATEGORY_INDEX[domain] = index;
}

/** Every ONDC category name of a domain (what an override or a MetaConsole AI fix may pick from). */
const categoryLabels = (domain) => [...new Set(Object.values(CATEGORY_INDEX[domain] || {}))].sort();

/** The enumeration name for `value` in `domain`, or '' when it is not one. */
const resolveCategory = (value, domain) => (CATEGORY_INDEX[domain] || {})[normKey(value)] || '';

/**
 * ONDC category name from the product's own data, or '' when it has none.
 * Preference: the saved ONDC sub-category, the metadata override, then the shop
 * category's ONDC code or name when that is itself an ONDC category. Internal
 * ids are never published; the workbench NACKs them.
 */
const ondcCategoryLabel = (product) => {
  const domain = product.ondc_domain || defaultDomain();
  const m = meta(product);
  for (const candidate of [product.ondc_category, m.ondcSubCategory, m.category_id,
    product.category_ondc_code, product.category_name]) {
    const label = resolveCategory(candidate, domain);
    if (label) return label;
  }
  return '';
};

/** The placeholder category: ONDC_DEFAULT_CATEGORY_ID when valid for the domain. */
const defaultCategory = (domain) =>
  resolveCategory(settings.ONDC_DEFAULT_CATEGORY_ID, domain) || DOMAIN_DEFAULT_CATEGORY[domain] || 'Home Decor';

// ─────────────────────────────────────────────────────────────────────────────
// Field resolution and readiness (shared with the admin catalogue screen, so
// what the operator is shown is exactly what the network would receive).
// ─────────────────────────────────────────────────────────────────────────────

// Fields a placeholder can stand in for while testing. Deliberately excludes the
// name, the variants and the price: a product with no name or no price is not a
// catalogue gap, it is an unfinished product, and inventing a price on a live
// network is not a test shortcut.
const PLACEHOLDER_FIELDS = new Set([
  'cover_image', 'category_id', 'gst_rate', 'weight_grams', 'time_to_ship', 'dimensions', 'return_window',
]);

const activeVariants = (product) => (product.variants || []).filter((v) => Number(v.is_active) === 1 && text(v.sku));

const timeToShipIso = (product) => {
  const m = meta(product);
  if (text(m.time_to_ship)) return text(m.time_to_ship);
  const n = num(product.time_to_ship);
  if (n) {
    const unit = String(product.time_unit || 'Days').toLowerCase();
    if (unit.startsWith('hour')) return `PT${Math.round(n)}H`;
    if (unit.startsWith('min')) return `PT${Math.round(n)}M`;
    return `P${Math.round(n)}D`;
  }
  const hours = num(product.time_to_ship_hours);
  return hours ? `PT${Math.round(hours)}H` : null;
};

const returnWindowIso = (product) => {
  const m = meta(product);
  if (text(m.return_window)) return text(m.return_window);
  const days = num(product.return_window_days);
  return days ? `P${Math.round(days)}D` : null;
};

/** Product weight in grams: the packed weight, then the bare weight, then the first variant's. */
const weightGrams = (product) => {
  const first = activeVariants(product)[0] || (product.variants || [])[0];
  // the product's own data first; the ONDC override (e.g. a MetaConsole AI fix) only fills a gap
  return num(product.package_weight) || num(product.product_weight) || num(first && first.weight_in_grams)
    || num(meta(product).package_weight_g);
};

/** [l, w, h] in cm, from the package, the product, or the first variant's "LxWxH". */
const dimensionsCm = (product) => {
  const pick = (prefix) => [num(product[`${prefix}_length`]), num(product[`${prefix}_width`]), num(product[`${prefix}_height`])];
  for (const dims of [pick('package'), pick('product')]) if (dims.every(Boolean)) return dims;
  const first = activeVariants(product)[0];
  const parsed = String((first && first.dimensions_cm) || '').split(/[x×*,\s]+/i).map(num).filter(Boolean);
  if (parsed.length >= 3) return parsed.slice(0, 3);
  // the ONDC override (e.g. a MetaConsole AI fix) only fills a gap
  const saved = meta(product).package_dimensions_cm;
  const override = (Array.isArray(saved) ? saved : []).slice(0, 3).map(num);
  return override.length === 3 && override.every(Boolean) ? override : [null, null, null];
};

/**
 * The ONDC-facing values for a product, placeholders applied where allowed.
 * Single source of truth for the catalogue screen and the on_search builder.
 */
const ondcItemFields = (product) => {
  const use = placeholdersActive();
  const domain = product.ondc_domain || defaultDomain();
  const pick = (value, fallback) => (blank(value) ? (use ? fallback : null) : value);
  const [length, width, height] = dimensionsCm(product);
  const variants = activeVariants(product);
  return {
    sku: variants.length ? (variants[0].site_sku || variants[0].sku) : null,
    cover_image: pick((product.images || [])[0], settings.ONDC_DEFAULT_IMAGE_URL),
    category_id: pick(ondcCategoryLabel(product), defaultCategory(domain)),
    gst_rate: pick(product.tax_rate_percent !== undefined && product.tax_rate_percent !== null ? Number(product.tax_rate_percent) : null,
      settings.ONDC_DEFAULT_GST_RATE),
    weight_grams: pick(weightGrams(product), settings.ONDC_DEFAULT_WEIGHT_GRAMS),
    length_cm: pick(length, settings.ONDC_DEFAULT_LENGTH_CM),
    width_cm: pick(width, settings.ONDC_DEFAULT_WIDTH_CM),
    height_cm: pick(height, settings.ONDC_DEFAULT_HEIGHT_CM),
    time_to_ship: pick(timeToShipIso(product), settings.ONDC_DEFAULT_TIME_TO_SHIP),
    return_window: pick(returnWindowIso(product), settings.ONDC_DEFAULT_RETURN_WINDOW),
  };
};

/**
 * { issues, placed }: blocking issues, and fields currently standing on a
 * placeholder. With placeholders active a gap a default can cover moves from the
 * first list to the second: publishable, but visibly standing on a stand-in.
 */
const productIssues = (product, placeholders = placeholdersActive()) => {
  const issues = [...providers.productProblems(product)];
  const placed = [];
  const gap = (field, label) => {
    if (placeholders && PLACEHOLDER_FIELDS.has(field)) placed.push(label);
    else issues.push(`${label} missing`);
  };

  if (blank(product.title)) issues.push('Product name missing');
  if (!activeVariants(product).length) issues.push('Active variant (SKU) missing');
  if (!ondcCategoryLabel(product)) {
    if (text(product.ondc_category) && !placeholders) {
      issues.push(`ONDC category "${text(product.ondc_category)}" is not a ${shortDomain(product.ondc_domain)} category`);
    } else {
      gap('category_id', 'ONDC category');
    }
  }
  if (blank(product.tax_rate_percent)) gap('gst_rate', 'GST rate');
  if (!weightGrams(product)) gap('weight_grams', 'Weight');
  if (!(product.images || []).length) gap('cover_image', 'Cover image');
  if (!timeToShipIso(product)) gap('time_to_ship', 'Time to ship');

  if (!num(product.base_price) && !activeVariants(product).some((v) => num(v.final_price))) {
    issues.push('Selling price missing');
  }
  if (Number(product.is_returnable) === 1 && !returnWindowIso(product)) gap('return_window', 'Return window');
  if (!dimensionsCm(product).every(Boolean)) gap('dimensions', 'Package dimensions');

  return { issues, placed };
};

/** Human-readable blocking gaps for the admin catalogue screen. */
const productMissingFields = (product) => productIssues(product, placeholdersActive()).issues;

// ─────────────────────────────────────────────────────────────────────────────
// Item pieces
// ─────────────────────────────────────────────────────────────────────────────

/**
 * [selling, maximum] in paise for one variant. DB columns hold RUPEES; they are
 * converted to paise here, once. The MRP follows the variant's price modifier so
 * a dearer size never shows a selling price above its own MRP.
 */
const itemPrice = (product, variant) => {
  const base = toPaise(product.base_price);
  const selling = num(variant && variant.final_price) ? toPaise(variant.final_price) : base;
  const compare = num(product.compare_at_price) ? toPaise(product.compare_at_price) : 0;
  const maximum = compare ? compare + (selling - base) : selling;
  if (settings.ONDC_TEST_CATALOG_REJECTION) {
    // Workbench Catalog Rejection Flow: deliberately violate price <= MRP
    // (selling > maximum by Rs 50) so the buyer app rejects the catalogue.
    return [selling + 5000, selling];
  }
  return [selling, Math.max(maximum, selling)];
};

/**
 * [available, maximum] counts for on_search and on_select. Accepts a variant
 * (its summed `stock`) or a product (all its active variants). maximum is "99"
 * while at least one is in stock, "0" otherwise.
 */
const publishedStockCounts = (row) => {
  let raw;
  if (row && Array.isArray(row.variants) && row.stock === undefined) {
    raw = activeVariants(row).reduce((sum, v) => sum + Math.max(0, parseInt(v.stock, 10) || 0), 0);
  } else {
    raw = row ? row.stock : 0;
  }
  let qty = parseInt(raw, 10);
  if (!Number.isFinite(qty) || qty < 0) qty = 0;
  return [String(qty), qty >= 1 ? '99' : '0'];
};

/** Absolute image URL. Relative /uploads/... paths only work on this site. */
const publicImage = (url) => {
  const cleaned = String(url || '').trim();
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  if (cleaned.startsWith('//')) return `https:${cleaned}`;
  return `${settings.ONDC_PUBLIC_ASSET_BASE}${cleaned.startsWith('/') ? '' : '/'}${cleaned}`;
};

const dedupePublic = (urls) => {
  const out = [];
  for (const raw of urls) {
    const url = publicImage(raw);
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
};

const itemRating = (product) => {
  // Zero means nobody has rated it; ONDC still wants a value.
  const n = Number(product.rating_average);
  return Number.isFinite(n) && n > 0 ? String(Math.min(5, Math.round(n * 10) / 10)) : '5';
};

const brand = (product) => text(meta(product).brand, product.provider && product.provider.name, settings.ONDC_SELLER_NAME);

/** Variant colour as a hex; the RET schemas reject a colour name in `colour`. */
const variantColour = (product, variant) => {
  for (const candidate of [variant && variant.color_hex, meta(product).colour]) {
    let hex = text(candidate);
    if (hex && !hex.startsWith('#') && /^[0-9a-f]{6}$/i.test(hex)) hex = `#${hex}`;
    if (/^#[0-9a-f]{6}$/i.test(hex)) return hex.toUpperCase();
  }
  return '#000000';
};

/**
 * Mandatory attribute tag. Real product data wins; the defaults exist only so a
 * row that never had these filled still validates.
 *   RET12 (fashion, v1.2.5): gender, colour, size, brand (+ size_chart, fabric,
 *     material, colour_name when known).
 *   RET16 (home decor): brand, colour, colour_name, material.
 */
const attributeList = (product, variant, domain) => {
  const m = meta(product);
  const colour = variantColour(product, variant);
  const colourName = text(variant && variant.color_name, m.colour_name, 'Black');
  const material = text(m.material, product.material, product.fabric);
  if (domain === 'ONDC:RET12') {
    const list = [
      { code: 'gender', value: text(m.gender, product.gender, 'unisex').toLowerCase() },
      { code: 'colour', value: colour },
      { code: 'colour_name', value: colourName },
      { code: 'size', value: text(variant && variant.size, m.size, 'Free Size') },
      { code: 'brand', value: brand(product) },
    ];
    const sizeChart = text(m.size_chart, product.size_chart_url);
    if (sizeChart) list.push({ code: 'size_chart', value: publicImage(sizeChart) });
    if (text(m.fabric, product.fabric)) list.push({ code: 'fabric', value: text(m.fabric, product.fabric) });
    if (material) list.push({ code: 'material', value: material });
    if (text(m.pattern)) list.push({ code: 'pattern', value: text(m.pattern) });
    return list;
  }
  return [
    { code: 'brand', value: brand(product) },
    { code: 'colour', value: colour },
    { code: 'colour_name', value: colourName },
    { code: 'material', value: material || 'cotton' },
  ];
};

/** "name,email,phone" as RET contracts require. */
const consumerCare = (product) => {
  const raw = text(meta(product).contact_details_consumer_care);
  if (raw) {
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 3) return parts.join(',');
  }
  return [text(settings.ONDC_SELLER_NAME), text(settings.ONDC_SUPPORT_EMAIL), text(settings.ONDC_SUPPORT_PHONE)].join(',');
};

const sellerContact = () => ({ phone: text(settings.ONDC_SUPPORT_PHONE), email: text(settings.ONDC_SUPPORT_EMAIL) });

const sellerLogo = () => text(settings.ONDC_SELLER_LOGO_URL, settings.ONDC_DEFAULT_IMAGE_URL);

/** MM/YYYY of manufacture/packing: the product's date, a metadata override, else when it was listed. */
const packedOn = (product) => {
  const override = text(meta(product).month_year_of_manufacture_packing_import);
  if (override) return override;
  for (const raw of [product.manufacturing_date, product.created_at]) {
    if (!raw) continue;
    const d = raw instanceof Date ? raw : new Date(raw);
    if (!Number.isNaN(d.getTime())) return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  }
  const now = new Date();
  return `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
};

/**
 * When this item last changed, as ISO-8601: the latest of the product row, the
 * variant row and its stock rows. Stock is included because a stock change
 * alters the published count; an incremental pull whose window covers it must
 * report the item.
 */
const itemUpdatedAt = (product, variant = null) => {
  let best = null;
  const stamps = [product && product.updated_at, product && product.created_at,
    variant && variant.updated_at, variant && variant.stock_updated_at];
  for (const raw of stamps) {
    if (!raw) continue;
    let d = raw;
    if (!(raw instanceof Date)) {
      // A naive "YYYY-MM-DD HH:MM:SS" is read as UTC, like the Python node.
      const s = String(raw).trim().replace(' ', 'T');
      d = new Date(/T\d/.test(s) && !/(Z|[+-]\d\d:?\d\d)$/.test(s) ? `${s}Z` : s);
    }
    if (Number.isNaN(d.getTime())) continue;
    if (!best || d > best) best = d;
  }
  return best ? best.toISOString() : '';
};

/**
 * One catalogue item for one variant. `fields` comes from ondcItemFields so
 * placeholder values (pre-production only) are applied consistently.
 *
 * opts: categoryName (shop category, the commodity's generic name), imageUrls,
 * parentItemId, customId, customName, unitValue, sellingPricePaise,
 * maximumPricePaise, domain.
 */
const buildItem = (product, variant, fields, locationId = LOCATION_ID, opts = {}) => {
  const {
    categoryName = '', imageUrls = null, parentItemId = null, customId = null, customName = null,
    unitValue = null, sellingPricePaise = null, maximumPricePaise = null,
  } = opts;
  const domain = opts.domain || product.ondc_domain || defaultDomain();
  const m = meta(product);

  const [selling, maximum] = sellingPricePaise !== null && maximumPricePaise !== null
    ? [sellingPricePaise, maximumPricePaise]
    : itemPrice(product, variant);
  const [availableCount, maximumCount] = publishedStockCounts(variant);
  const returnable = Number(product.is_returnable) === 1;

  let gallery = dedupePublic([...(variant.images || []), ...(imageUrls || product.images || [])]);
  if (!gallery.length) gallery = dedupePublic([fields.cover_image || '']);
  const symbol = gallery[0] || '';
  const back = gallery.find((url) => url !== symbol) || symbol;

  const variantWeight = num(variant.weight_in_grams);
  const weight = num(product.package_weight) || variantWeight || fields.weight_grams;

  const itemId = customId || variant.sku;
  const name = customName || ((product.variants || []).filter((v) => Number(v.is_active) === 1).length > 1
    ? text(variant.variant_name, product.title) : product.title);
  // Code type prefix: 1 = EAN, 5 = other (our SKU).
  const baseCode = text(variant.barcode_ean) ? `1:${text(variant.barcode_ean)}` : `5:${variant.site_sku || variant.sku}`;
  const itemCode = customId && customId.endsWith('_2') ? `${baseCode}_P2` : baseCode;
  const longDesc = stripHtml(text(product.product_description, product.description, product.title));
  const shortDesc = stripHtml(text(product.short_description, longDesc)).slice(0, 200);
  const fulfillmentId = bppFulfillments()[0].id;

  const item = {
    id: itemId,
    time: { label: 'enable', timestamp: catalogIso(itemUpdatedAt(product, variant) || undefined) },
    rating: itemRating(product),
    descriptor: {
      name,
      code: itemCode,
      symbol,
      short_desc: shortDesc,
      long_desc: longDesc,
      images: gallery,
    },
    quantity: {
      // MUST be present. Its absence NACKs the entire on_search.
      unitized: { measure: { unit: text(m.unit_unit, 'unit'), value: unitValue || text(m.unit_value, '1') } },
      available: { count: availableCount },
      maximum: { count: maximumCount },
    },
    price: { currency: 'INR', value: rupees(selling), maximum_value: rupees(maximum) },
    category_id: fields.category_id,
    fulfillment_id: fulfillmentId,
    location_id: locationId,
    '@ondc/org/returnable': returnable,
    // Policy, not a per-row accident: the order's cancellation_terms restate
    // this, and an item advertised cancellable beside terms that refuse
    // cancellation is a contradiction a buyer app will act on.
    '@ondc/org/cancellable': Boolean(settings.ONDC_ITEMS_CANCELLABLE) && Number(product.is_cancellable) === 1,
    // A non-returnable item must not advertise a window.
    '@ondc/org/return_window': returnable ? fields.return_window : 'P0D',
    '@ondc/org/seller_pickup_return': returnable,
    '@ondc/org/time_to_ship': fields.time_to_ship,
    // Payment on ONDC is collected by the buyer app; we do not offer COD here.
    '@ondc/org/available_on_cod': false,
    '@ondc/org/contact_details_consumer_care': consumerCare(product),
    '@ondc/org/statutory_reqs_packaged_commodities': {
      manufacturer_or_packer_name: text(product.packer_name, product.manufacturer_name, settings.ONDC_SELLER_NAME),
      manufacturer_or_packer_address: text(product.packer_address, product.manufacturer_address, settings.ONDC_SELLER_ADDRESS,
        `${settings.ONDC_SELLER_STREET}, ${settings.ONDC_SELLER_CITY_NAME} - ${settings.ONDC_SELLER_PINCODE}`),
      common_or_generic_name_of_commodity: text(categoryName, fields.category_id, product.title),
      month_year_of_manufacture_packing_import: packedOn(product),
      // Packaged-commodity checks still ask for a net quantity beside the month.
      net_quantity_or_measure_of_commodity_in_pkg: `${weight} g`,
    },
    tags: [
      { code: 'origin', list: [{ code: 'country', value: text(product.country_of_origin, 'IND') }] },
      { code: 'image', list: [{ code: 'type', value: 'back_image' }, { code: 'url', value: back }] },
      { code: 'attribute', list: attributeList(product, variant, domain) },
    ],
  };
  if (parentItemId) item.parent_item_id = parentItemId;
  return item;
};

// ─────────────────────────────────────────────────────────────────────────────
// Provider pieces
// ─────────────────────────────────────────────────────────────────────────────

/** The store's UTC offset ("+05:30") in minutes; IST when unreadable. */
const storeOffsetMinutes = () => {
  const raw = String(settings.ONDC_STORE_UTC_OFFSET || '+05:30').trim();
  const match = raw.match(/^([+-])?(\d{1,2})(?::?(\d{2}))?$/);
  if (!match) return 330;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (parseInt(match[2], 10) * 60 + parseInt(match[3] || '0', 10));
};

const hhmm = (value, fallback) => {
  const t = String(value || fallback).trim().replace(':', '');
  const hour = parseInt(t.slice(0, 2), 10);
  const minute = parseInt(t.slice(2, 4), 10);
  if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return [hour, minute];
  return [parseInt(fallback.slice(0, 2), 10), parseInt(fallback.slice(2), 10)];
};

/**
 * Today's opening hours as ISO-8601 UTC. ONDC_STORE_OPEN / _CLOSE are HHMM on
 * the store's own clock; "today" is the store's today, so a store open
 * 00:00-23:59 IST publishes 18:30Z the day before to 18:29Z today.
 */
const storeHoursRange = (now = null, seller = null) => {
  const offsetMs = storeOffsetMinutes() * 60000;
  const local = new Date((now ? new Date(now) : new Date()).getTime() + offsetMs);
  const [y, mo, d] = [local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()];
  const stamp = (value, fallback, seconds) => {
    const [hour, minute] = hhmm(value, fallback);
    return `${new Date(Date.UTC(y, mo, d, hour, minute, seconds) - offsetMs).toISOString().slice(0, 19)}.000Z`;
  };
  return {
    start: stamp((seller && seller.opens) || settings.ONDC_STORE_OPEN, '0000', 0),
    end: stamp((seller && seller.closes) || settings.ONDC_STORE_CLOSE, '2359', 59),
  };
};

const providerLocation = (seller) => ({
  id: seller.location_id,
  gps: seller.gps,
  address: {
    locality: seller.locality,
    street: seller.street,
    city: seller.city,
    area_code: seller.pincode,
    state: seller.state,
  },
  circle: { gps: seller.gps, radius: { unit: 'km', value: settings.ONDC_SELLER_RADIUS_KM } },
  time: {
    label: 'enable',
    timestamp: catalogIso(),
    days: '1,2,3,4,5,6,7',
    schedule: { holidays: [] },
    range: storeHoursRange(null, seller),
  },
});

const variantGroup = (id, name, attrNames) => ({
  id,
  descriptor: { name },
  tags: [
    { code: 'type', list: [{ code: 'type', value: 'variant_group' }] },
    ...attrNames.map((attr, i) => ({
      code: 'attr',
      list: [{ code: 'name', value: attr }, { code: 'seq', value: String(i + 1) }],
    })),
  ],
});

/** The fallback group: provider.categories must never be empty. */
const defaultVariantGroup = () => variantGroup(VARIANT_GROUP_ID, 'Default', ['item.quantity.unitized.measure']);

/** Timing groups plus one serviceability group PER category (missing one = 20006). */
const providerTags = (categoryIds, locationId) => {
  const tags = ['Order', ...fulfillmentModes()].map((kind) => ({
    code: 'timing',
    list: [
      { code: 'type', value: kind },
      { code: 'location', value: locationId },
      { code: 'day_from', value: '1' },
      { code: 'day_to', value: '7' },
      { code: 'time_from', value: '0000' },
      { code: 'time_to', value: '2359' },
    ],
  }));
  for (const categoryId of categoryIds) {
    tags.push({
      code: 'serviceability',
      list: [
        { code: 'location', value: locationId },
        { code: 'category', value: categoryId },
        // 12 = pan-India serviceability.
        { code: 'type', value: '12' },
        { code: 'val', value: 'IND' },
        { code: 'unit', value: 'country' },
      ],
    });
  }
  return tags;
};

const bppDescriptor = (image = '') => {
  const name = settings.ONDC_SELLER_NAME || settings.BPP_SUBSCRIBER_ID;
  return {
    name,
    symbol: image,
    short_desc: name,
    long_desc: name,
    images: image ? [image] : [],
    tags: [catalogBppTermsTag()],
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Loading
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The ONDC candidate pool, as SQL conditions on `products p` (native schema). Kept here for
 * callers that still build their own SQL; the connector owns the real query.
 */
const { storefrontEligibleConditions } = require('./connector/native');

/**
 * Eligible products with `variants` (each with summed `stock` and
 * `stock_updated_at`), `images` (raw URLs, primary first), the shop
 * category's name/ondc code, and `ondc_metadata` parsed.
 */
const loadCatalogProducts = async ({ domain = null, includeDisabled = false, connector = getConnector() } = {}) => {
  const { products, variants, images } = await connector.listCatalog({ domain, includeDisabled });
  if (!products.length) return [];

  const byId = new Map(products.map((p) => [String(p.id), p]));
  for (const p of products) {
    p.ondc_metadata = meta(p);
    p.variants = [];
    p.images = [];
  }
  for (const v of variants) {
    v.stock = Math.max(0, parseInt(v.stock, 10) || 0);
    const p = byId.get(String(v.product_id));
    if (p) p.variants.push(v);
  }
  for (const img of images) {
    const url = text(img.image_url);
    const p = byId.get(String(img.product_id));
    if (p && url) p.images.push(url);
  }
  await providers.attach(products, connector);
  return products;
};

// ─────────────────────────────────────────────────────────────────────────────
// The catalogue
// ─────────────────────────────────────────────────────────────────────────────

/** Variant-group attr paths for the attributes that actually differ between variants. */
const varyingAttrs = (variants) => {
  const attrs = [];
  if (new Set(variants.map((v) => `${text(v.color_hex).toLowerCase()}|${text(v.color_name).toLowerCase()}`)).size > 1) {
    attrs.push('item.tags.attribute.colour');
  }
  if (new Set(variants.map((v) => text(v.size).toLowerCase())).size > 1) attrs.push('item.tags.attribute.size');
  return attrs;
};

/** One provider of the catalogue, with its own products. */
const buildProvider = (seller, products, wanted, state) => {
  const usePlaceholders = placeholdersActive();
  const items = [];
  const categories = [];
  const groups = [];

  for (const product of products) {
    if (productIssues(product, usePlaceholders).issues.length) {
      // Held back locally. A rejection costs a network round trip, arrives as an
      // opaque code, and counts against the participant's score.
      continue;
    }
    const fields = ondcItemFields(product);
    const categoryId = fields.category_id;
    if (categoryId && !categories.includes(categoryId)) categories.push(categoryId);
    const categoryName = text(product.category_name, categoryId);
    const variants = activeVariants(product);
    const common = { categoryName, imageUrls: product.images, domain: wanted };

    if (settings.ONDC_TEST_VARIANT_FLOW && state.first) {
      // Workbench Discovery Flow variant test: the first product's first variant
      // goes out twice under V1 with distinct unitized.measure values (1 vs 2).
      const variant = variants[0];
      const [sellingPaise, maxPaise] = itemPrice(product, variant);
      items.push(buildItem(product, variant, fields, seller.location_id, { ...common, parentItemId: VARIANT_GROUP_ID, unitValue: '1' }));
      items.push(buildItem(product, variant, fields, seller.location_id, {
        ...common,
        parentItemId: VARIANT_GROUP_ID,
        customId: `${variant.sku}_2`,
        customName: `${product.title} (Pack of 2)`,
        unitValue: '2',
        sellingPricePaise: sellingPaise * 2,
        maximumPricePaise: maxPaise * 2,
      }));
    } else if (variants.length > 1) {
      // Several sizes/colours: one variant group per product, keyed by its id.
      const groupId = String(product.id);
      const attrs = varyingAttrs(variants);
      groups.push(variantGroup(groupId, product.title, attrs.length ? attrs : ['item.quantity.unitized.measure']));
      for (const variant of variants) {
        items.push(buildItem(product, variant, fields, seller.location_id, { ...common, parentItemId: groupId }));
      }
    } else {
      // A single variant is a clean standalone item, with no parent_item_id.
      items.push(buildItem(product, variants[0], fields, seller.location_id, common));
    }
    state.first = false;
  }

  const providerCategories = [];
  if (settings.ONDC_TEST_VARIANT_FLOW || !groups.length) providerCategories.push(defaultVariantGroup());
  providerCategories.push(...groups);

  // without a logo of its own, the picture of its first item: the network refuses a seller with no image
  const logo = seller.logo || (items[0] && items[0].descriptor.symbol) || '';
  return {
    id: seller.id,
    time: { label: 'enable', timestamp: catalogIso() },
    rating: '5',
    fulfillments: bppFulfillments().map((f) => ({ ...f, contact: { phone: text(seller.phone), email: text(seller.email) } })),
    descriptor: {
      name: seller.name,
      symbol: logo,
      // The logo is emitted twice on purpose: buyer apps read either key.
      images: logo ? [logo] : [],
      short_desc: seller.description ? seller.description.slice(0, 200) : seller.name,
      long_desc: seller.description || seller.name,
    },
    ttl: 'P1D',
    locations: [providerLocation(seller)],
    categories: providerCategories,
    items,
    tags: providerTags(categories, seller.location_id),
  };
};

/** The full `message.catalog` for on_search, for one domain. */
const buildCatalog = async ({ domain, connector = getConnector() } = {}) => {
  const wanted = domain || defaultDomain();
  const products = await loadCatalogProducts({ domain: wanted, connector });
  const state = { first: true };
  let built;
  if (providers.isMulti(connector)) {
    const bySeller = new Map();
    for (const p of products) {
      if (!providers.usable(p.provider)) continue;
      if (!bySeller.has(p.provider.id)) bySeller.set(p.provider.id, [p.provider, []]);
      bySeller.get(p.provider.id)[1].push(p);
    }
    // a seller with nothing to sell is left out
    built = [...bySeller.values()].sort(([x], [y]) => x.id.localeCompare(y.id)).map(([seller, own]) => buildProvider(seller, own, wanted, state)).filter((p) => p.items.length);
  } else {
    built = [buildProvider(providers.single(), products, wanted, state)];
  }

  return {
    'bpp/descriptor': bppDescriptor(sellerLogo() || (built[0] && built[0].descriptor.symbol) || ''),
    'bpp/fulfillments': bppFulfillments(),
    'bpp/providers': built,
  };
};

/**
 * buildCatalog for /search. The network sends the same search many times over within seconds (one per city and
 * buyer app), so requests that arrive together share one build. Callers must not change what they get.
 */
const SEARCH_CACHE_MS = 5000;
const searchCache = new Map();
const invalidateCatalog = () => searchCache.clear();
const catalogForSearch = (domain) => {
  const wanted = domain || defaultDomain();
  const hit = searchCache.get(wanted);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) return hit.built;
  const entry = { at: Date.now(), built: buildCatalog({ domain: wanted }) };
  // 1.2.5 names a handful of domains; anything past that is noise from the network
  if (searchCache.size > 20) searchCache.clear();
  searchCache.set(wanted, entry);
  entry.built.catch(() => { if (searchCache.get(wanted) === entry) searchCache.delete(wanted); });
  return entry.built;
};

module.exports = {
  catalogForSearch,
  invalidateCatalog,
  VARIANT_GROUP_ID,
  PROVIDER_ID,
  LOCATION_ID,
  fulfillmentModes,
  bppFulfillments,
  bppTermsEntries,
  bppTermsTag,
  catalogBppTermsTag,
  publishedStockCounts,
  buildItem,
  storeHoursRange,
  itemUpdatedAt,
  itemPrice,
  storefrontEligibleConditions,
  loadCatalogProducts,
  productIssues,
  productMissingFields,
  ondcItemFields,
  ondcCategoryLabel,
  resolveCategory,
  categoryLabels,
  buildCatalog,
};
