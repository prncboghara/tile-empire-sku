import { Router } from 'express';
import axios from 'axios';
import fs from 'fs/promises';
import path from 'path';
import { requireAuth } from './auth.js';

const router = Router();

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-10';
const STATE_FILE = path.join(process.cwd(), 'sku-state.json');
const BATCH_SIZE = 250; // Max variants per bulk operation
const UPDATE_THROTTLE_MS = 300;

function getStoreUrl() {
  return process.env.SHOPIFY_STORE_URL;
}

function getAdminToken() {
  return process.env.SHOPIFY_ADMIN_TOKEN;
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
  if (res.data.errors) throw new Error(JSON.stringify(res.data.errors));
  return res.data.data;
}

function formatSku(prefix, num) {
  return `${prefix}${String(num).padStart(3, '0')}`;
}

async function readState() {
  try {
    const content = await fs.readFile(STATE_FILE, 'utf-8');
    const json = JSON.parse(content);
    return { lastNumber: Number(json.lastNumber) || 0 };
  } catch {
    return { lastNumber: 0 };
  }
}

async function writeState(lastNumber) {
  await fs.writeFile(STATE_FILE, JSON.stringify({ lastNumber }, null, 2), 'utf-8');
}

// Fetch all active products if no productIds provided
async function getAllActiveProductIds() {
  let allProductIds = [];
  let hasNextPage = true;
  let afterCursor = null;

  while (hasNextPage) {
    const query = `
      query getProducts($first: Int!, $after: String) {
        products(first: $first, after: $after, query: "status:active") {
          edges {
            node {
              id
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const variables = { first: 100, after: afterCursor };
    const data = await shopifyGraphQLRequest(query, variables);
    
    const productEdges = data.products?.edges || [];
    productEdges.forEach(edge => {
      allProductIds.push(edge.node.id);
    });

    hasNextPage = data.products?.pageInfo?.hasNextPage || false;
    afterCursor = data.products?.pageInfo?.endCursor;
    
    // Throttle between pages
    if (hasNextPage) {
      await new Promise(r => setTimeout(r, UPDATE_THROTTLE_MS));
    }
  }

  return allProductIds;
}

// Fetch variants for given product IDs
async function listProductsAndVariants({ productIds }) {
  const allVariants = [];
  
  // If no productIds provided, get all active products
  if (!productIds?.length) {
    productIds = await getAllActiveProductIds();
  }

  const gids = productIds.map(id =>
    String(id).startsWith('gid://') ? String(id) : `gid://shopify/Product/${id}`
  );

  // Process in batches to avoid too many nodes in one query
  for (let i = 0; i < gids.length; i += 50) {
    const batch = gids.slice(i, i + 50);
    
    const query = `
      query getProducts($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Product {
            id
            title
            variants(first: 250) {
              edges {
                node {
                  id
                  sku
                  inventoryItem {
                    id
                    sku
                  }
                }
              }
            }
          }
        }
      }
    `;
    
    const data = await shopifyGraphQLRequest(query, { ids: batch });
    for (const node of data.nodes || []) {
      if (!node?.variants) continue;
      for (const edge of node.variants.edges) {
        allVariants.push({
          id: edge.node.id,
          sku: edge.node.sku,
          inventoryItemId: edge.node.inventoryItem?.id,
          productId: node.id,
          productTitle: node.title
        });
      }
    }

    // Throttle between batches
    if (i + 50 < gids.length) {
      await new Promise(r => setTimeout(r, UPDATE_THROTTLE_MS));
    }
  }
  
  return allVariants;
}

// Bulk update variants SKU for a specific product
async function bulkUpdateVariantsSku(productId, variantsWithNewSku) {
  const mutation = `
    mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        product {
          id
          title
        }
        productVariants {
          id
          sku
          inventoryItem {
            sku
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const variables = {
    productId: productId,
    variants: variantsWithNewSku.map(variant => ({
      id: variant.id,
      inventoryItem: {
        sku: variant.newSku
      }
    }))
  };

  const data = await shopifyGraphQLRequest(mutation, variables);
  
  // Log errors but don't throw - continue with other batches
  if (data.productVariantsBulkUpdate.userErrors?.length) {
    console.error(`Bulk update errors for product ${productId}:`, data.productVariantsBulkUpdate.userErrors);
  }
  
  return {
    product: data.productVariantsBulkUpdate.product,
    updatedCount: data.productVariantsBulkUpdate.productVariants?.length || 0,
    errors: data.productVariantsBulkUpdate.userErrors || []
  };
}

// Main route
router.post('/generate-sku', requireAuth, async (req, res) => {
  try {
    const { productIds, prefix } = req.body || {};
    const skuPrefix = (prefix || 'TE-').toString();
    
    console.log(`Starting SKU generation for ${productIds?.length ? productIds.length + ' products' : 'all active products'} with prefix: ${skuPrefix}`);

    const state = await readState();
    let counter = state.lastNumber;

    // Get all variants for the specified products
    const variants = await listProductsAndVariants({ productIds });
    
    if (variants.length === 0) {
      return res.status(404).json({ 
        success: false, 
        error: 'No variants found for the specified products' 
      });
    }

    console.log(`Found ${variants.length} variants across ${new Set(variants.map(v => v.productId)).size} products`);

    // Generate new SKUs for all variants and group by product
    const variantsByProduct = {};
    variants.forEach(variant => {
      counter += 1;
      const variantWithSku = {
        id: variant.id,
        newSku: formatSku(skuPrefix, counter),
        originalSku: variant.sku
      };
      
      if (!variantsByProduct[variant.productId]) {
        variantsByProduct[variant.productId] = [];
      }
      variantsByProduct[variant.productId].push(variantWithSku);
    });

    let totalUpdated = 0;
    let totalErrors = 0;
    const productResults = [];

    // Process each product's variants
    for (const [productId, productVariants] of Object.entries(variantsByProduct)) {
      console.log(`Processing product ${productId} with ${productVariants.length} variants`);
      
      // Process variants for this product in batches of BATCH_SIZE
      for (let i = 0; i < productVariants.length; i += BATCH_SIZE) {
        const batch = productVariants.slice(i, i + BATCH_SIZE);
        
        console.log(`Processing batch ${Math.floor(i/BATCH_SIZE) + 1} for product, variants ${i + 1} to ${Math.min(i + BATCH_SIZE, productVariants.length)}`);
        
        const result = await bulkUpdateVariantsSku(productId, batch);
        totalUpdated += result.updatedCount;
        totalErrors += result.errors.length;
        
        productResults.push({
          productId,
          updated: result.updatedCount,
          errors: result.errors.length
        });
        
        // Throttle between batches
        if (i + BATCH_SIZE < productVariants.length) {
          await new Promise(r => setTimeout(r, UPDATE_THROTTLE_MS));
        }
      }
    }

    // Update state only if we processed all variants
    await writeState(counter);
    
    console.log(`SKU generation completed. Updated: ${totalUpdated}, Errors: ${totalErrors}`);

    return res.json({ 
      success: true, 
      updatedVariants: totalUpdated,
      errors: totalErrors,
      nextSku: formatSku(skuPrefix, counter + 1),
      totalProcessed: variants.length,
      productResults: productResults
    });
    
  } catch (err) {
    console.error('generate-sku error:', err);
    return res.status(500).json({ 
      success: false, 
      error: err.message || 'Failed to generate SKUs' 
    });
  }
});

export default router;