import { Router } from 'express';
import multer from 'multer';
import xlsx from 'xlsx';
import axios from 'axios';
import { requireAuth } from './auth.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });

const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '10', 10);
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-10';

function getStoreUrl() {
  return process.env.SHOPIFY_STORE_URL;
}

function getAdminToken() {
  return process.env.SHOPIFY_ADMIN_TOKEN;
}

function toBooleanEnv(value) {
  if (value == null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'y';
}

function isTestMode() {
  return toBooleanEnv(process.env.TEST_MODE);
}

function parseExcel(buffer) {
  const workbook = xlsx.read(buffer, { type: 'buffer' });
  const firstSheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[firstSheetName];
  const rows = xlsx.utils.sheet_to_json(sheet, { defval: '' });
  const records = [];
  for (const row of rows) {
    const sku = (row.sku || '').toString().trim();
    const visualizationId = (row.id || '').toString().trim();
    if (sku && visualizationId) {
      records.push({ sku, visualizationId });
    }
  }
  return records;
}

async function shopifyGraphQLRequest(query, variables = {}) {
  const url = `https://${getStoreUrl()}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const res = await axios.post(
    url,
    { query, variables },
    {
      headers: {
        'X-Shopify-Access-Token': getAdminToken(),
        'Content-Type': 'application/json',
      },
    }
  );
  if (res.data.errors) {
    throw new Error(JSON.stringify(res.data.errors));
  }
  return res.data.data;
}

/**
 * Find product variant by SKU (GraphQL)
 */
async function findVariantBySku(sku) {
  const query = `
    query getVariantBySku($sku: String!) {
      productVariants(first: 1, query: $sku) {
        edges {
          node {
            id
            sku
            title
            product {
              id
              title
            }
          }
        }
      }
    }
  `;
  const data = await shopifyGraphQLRequest(query, { sku: `sku:${sku}` });
  const edges = data?.productVariants?.edges || [];
  return edges.length > 0 ? edges[0].node : null;
}

/**
 * Upsert (create or update) variant metafield (GraphQL)
 */
async function upsertVariantMetafield(variantId, value) {
  // Use the `metafieldsSet` mutation (handles create/update automatically)
  const mutation = `
    mutation upsertMetafield($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields {
          id
          namespace
          key
          value
          type
        }
        userErrors {
          field
          message
        }
      }
    }
  `;
  const variables = {
    metafields: [
      {
        ownerId: variantId,
        namespace: "tilesview",
        key: "visualization_id",
        type: "single_line_text_field",
        value: String(value),
      },
    ],
  };
  const data = await shopifyGraphQLRequest(mutation, variables);
  const result = data.metafieldsSet;
  if (result.userErrors?.length) {
    throw new Error(result.userErrors.map(e => e.message).join(', '));
  }
  return result.metafields[0];
}

async function processBatch(records) {
  const results = [];
  for (const record of records) {
    const { sku, visualizationId } = record;
    try {
      const variant = await findVariantBySku(sku);

      if (!variant) {
        results.push({ sku, visualizationId, status: 'not_found' });
        continue;
      }

      console.log(`Found variant ${variant.id} for SKU ${sku}`);

      const metafield = await upsertVariantMetafield(variant.id, visualizationId);
      console.info(
        `[Metafield Updated] SKU ${sku} | Variant ${variant.id} | Metafield ${metafield?.id} => ${visualizationId}`
      );
      results.push({
        sku,
        visualizationId,
        variantId: variant.id,
        metafieldId: metafield.id,
        status: 'updated',
      });
    } catch (err) {
      console.error('Error updating SKU', sku, err?.message || err);
      results.push({
        sku,
        visualizationId,
        status: 'error',
        error: err.message,
      });
    }
  }
  return results;
}

router.post('/upload', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const records = parseExcel(req.file.buffer);
    if (records.length === 0)
      return res.status(400).json({ error: 'No valid rows found (need SKU and Visualization ID)' });

    if (!isTestMode() && (!getStoreUrl() || !getAdminToken())) {
      return res.status(500).json({ error: 'Shopify environment variables are not configured.' });
    }

    const batches = [];
    for (let i = 0; i < records.length; i += BATCH_SIZE) {
      batches.push(records.slice(i, i + BATCH_SIZE));
    }

    const allResults = [];
    for (const batch of batches) {
      const batchResult = await processBatch(batch);
      allResults.push(...batchResult);
    }

    const summary = {
      updated: allResults.filter(r => r.status === 'updated').length,
      not_found: allResults.filter(r => r.status === 'not_found').length,
      error: allResults.filter(r => r.status === 'error').length,
    };

    console.log('\n========== Upload Summary ==========');
    console.log(`Total Rows Processed: ${records.length}`);
    console.log(`Updated: ${summary.updated}`);
    console.log(`Not Found: ${summary.not_found}`);
    console.log(`Errors: ${summary.error}`);
    console.log(`Mode: ${isTestMode() ? 'TEST MODE (no API calls)' : 'LIVE MODE'}`);
    console.log('====================================\n');

    res.json({ total: records.length, summary, results: allResults, testMode: isTestMode() });
  } catch (error) {
    console.error('Upload processing error:', error?.response?.data || error);
    res.status(500).json({
      error: 'Failed to process file',
      details: error?.response?.data || error.message,
    });
  }
});

export default router;
