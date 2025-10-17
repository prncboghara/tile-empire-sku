import { Router } from 'express';
import axios from 'axios';
import { requireAuth } from './auth.js';

const router = Router();

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-10';
// const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '10', 10);
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '10', 10);
const BATCH_DELAY_MS = 400;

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

async function shopifyRestRequest(method, endpoint, data = null) {
  const url = `https://${getStoreUrl()}/admin/api/${SHOPIFY_API_VERSION}${endpoint}`;
  const config = {
    method,
    url,
    headers: {
      'X-Shopify-Access-Token': getAdminToken(),
      'Content-Type': 'application/json',
    },
  };
  if (data) {
    config.data = data;
  }
  const response = await axios(config);
  return response.data;
}

async function getAllVariants() {
  const allVariants = [];
  let pageInfo = null;
  let page = 1;

  while (true) {
    console.log(`Fetching variants page ${page}...`);
    
    let endpoint = '/variants.json?limit=250';
    if (pageInfo) {
      endpoint += `&page_info=${pageInfo}`;
    }

    const data = await shopifyRestRequest('GET', endpoint);
    const variants = data.variants || [];
    
    allVariants.push(...variants);
    console.log(`Page ${page}: Found ${variants.length} variants (Total: ${allVariants.length})`);

    // Check for pagination link
    const linkHeader = data.link || '';
    const nextPageMatch = linkHeader.match(/<[^>]*page_info=([^>]+)>;\s*rel="next"/);
    
    if (nextPageMatch) {
      pageInfo = nextPageMatch[1];
      page++;
      // Small delay between pages
      await new Promise(r => setTimeout(r, 100));
    } else {
      break;
    }
  }

  return allVariants;
}

async function getVariantMetafields(variantId) {
  const endpoint = `/variants/${variantId}/metafields.json`;
  const data = await shopifyRestRequest('GET', endpoint);
  return data.metafields || [];
}

async function deleteMetafield(metafieldId) {
  const endpoint = `/metafields/${metafieldId}.json`;
  await shopifyRestRequest('DELETE', endpoint);
}

async function processVariant(variant) {
  const result = {
    variantId: variant.id,
    sku: variant.sku,
    status: 'not_found',
  };

  try {
    if (isTestMode()) {
      // Mock simulation
      const hasMetafield = Math.random() > 0.3; // 70% chance of having metafield
      if (hasMetafield) {
        result.status = 'mock_deleted';
        result.metafieldId = `mock-meta-${variant.id}`;
      }
      return result;
    }

    // Get metafields for this variant
    const metafields = await getVariantMetafields(variant.id);
    
    // Find the tilesview.visualization_id metafield
    const targetMetafield = metafields.find(
      meta => meta.namespace === 'tilesview' && meta.key === 'visualization_id'
    );

    if (targetMetafield) {
      await deleteMetafield(targetMetafield.id);
      result.status = 'deleted';
      result.metafieldId = targetMetafield.id;
    }

  } catch (error) {
    result.status = 'error';
    result.error = error.response?.data?.errors || error.message;
  }

  return result;
}

async function processBatch(variants) {
  const results = [];
  
  for (const variant of variants) {
    const result = await processVariant(variant);
    results.push(result);
    
    // Small delay between individual variant processing
    await new Promise(r => setTimeout(r, 50));
  }
  
  return results;
}

router.post('/remove-visualizations', requireAuth, async (req, res) => {
  try {
    const { dryRun = false } = req.query;
    
    if (!getStoreUrl() || !getAdminToken()) {
      return res.status(500).json({ 
        error: 'Shopify environment variables are not configured.' 
      });
    }

    console.log('Starting visualization cleanup...');
    console.log(`Mode: ${isTestMode() ? 'TEST MODE' : 'LIVE MODE'}`);
    console.log(`Dry run: ${dryRun}`);

    // Fetch all variants
    const variants = await getAllVariants();
    console.log(`Total variants to process: ${variants.length}`);

    if (variants.length === 0) {
      return res.json({
        totalVariantsProcessed: 0,
        deletedCount: 0,
        notFoundCount: 0,
        errorCount: 0,
        results: [],
        message: 'No variants found'
      });
    }

    // Process in batches
    const allResults = [];
    const totalBatches = Math.ceil(variants.length / BATCH_SIZE);
    
    for (let i = 0; i < variants.length; i += BATCH_SIZE) {
      const batch = variants.slice(i, i + BATCH_SIZE);
      const batchNumber = Math.floor(i / BATCH_SIZE) + 1;
      
      console.log(`Processing batch ${batchNumber}/${totalBatches} (${batch.length} variants)`);
      
      const batchResults = await processBatch(batch);
      allResults.push(...batchResults);
      
      // Delay between batches
      if (i + BATCH_SIZE < variants.length) {
        await new Promise(r => setTimeout(r, BATCH_DELAY_MS));
      }
    }

    // Calculate summary
    const summary = {
      totalVariantsProcessed: allResults.length,
      deletedCount: allResults.filter(r => r.status === 'deleted' || r.status === 'mock_deleted').length,
      notFoundCount: allResults.filter(r => r.status === 'not_found').length,
      errorCount: allResults.filter(r => r.status === 'error').length,
    };

    // Console summary
    console.log('\n========== Visualization Cleanup Summary ==========');
    console.log(`🧩 Total Variants Processed: ${summary.totalVariantsProcessed}`);
    console.log(`✅ Deleted: ${summary.deletedCount}`);
    console.log(`⚠️  Not Found: ${summary.notFoundCount}`);
    console.log(`❌ Errors: ${summary.errorCount}`);
    console.log(`Mode: ${isTestMode() ? 'TEST MODE' : 'LIVE MODE'}`);
    console.log('====================================================\n');

    return res.json({
      ...summary,
      results: allResults,
      dryRun: dryRun === 'true',
      testMode: isTestMode()
    });

  } catch (error) {
    console.error('Remove visualizations error:', error);
    return res.status(500).json({ 
      error: 'Failed to remove visualizations', 
      details: error.message 
    });
  }
});

// Optional status endpoint
router.get('/remove-visualizations/status', requireAuth, (req, res) => {
  res.json({
    status: 'ready',
    message: 'Endpoint is available for visualization cleanup',
    testMode: isTestMode(),
    batchSize: BATCH_SIZE
  });
});

export default router;
