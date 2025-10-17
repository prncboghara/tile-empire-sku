# Shopify Metafield Uploader & SKU Tools

Node.js + Express app with EJS UI to:
- Securely login (session-based)
- Upload an Excel file and update variant metafield `tilesview.visualization_id` in Shopify (GraphQL)
- Generate sequential SKUs for variants (GraphQL)
- Remove `tilesview.visualization_id` metafields from all variants (REST)

## Tech Stack
- Express, EJS, express-session
- Multer (file upload), xlsx (Excel parsing)
- Axios, dotenv
- Bootstrap 5 (CDN)

## Project Structure
```
.
├─ server.js
├─ routes/
│  ├─ auth.js
│  ├─ upload.js                # Excel → variant metafield updates (GraphQL)
│  ├─ generateSku.js           # Generate sequential SKUs (GraphQL)
│  └─ removeVisualization.js   # Remove visualization metafield (REST)
├─ views/
│  ├─ login.ejs
│  └─ main.ejs
├─ public/
│  └─ styles.css
├─ package.json
└─ sku-state.json              # Persisted last SKU counter (auto-created)
```

## Prerequisites
- Node 18+
- Shopify Admin access token

## Install & Run
```
npm install
npm run dev   # uses nodemon
```
Visit http://localhost:3000

## Authentication
- Login at `/login` using `LOGIN_USER` / `LOGIN_PASS`.
- Sessions are cookie-based. If you need persistence across server restarts, set `MONGO_URL` to enable a persistent store.

## Features

### 1) Upload Excel → Update Variant Metafield (GraphQL)
Route: `POST /upload`
- UI: `/main` page provides a file input for `.xlsx`.
- Expected columns in first sheet: `sku`, `id` (where `id` is the visualization ID value).
- For each row:
  - Finds variant by SKU using GraphQL `productVariants(query: "sku:...")`.
  - Upserts metafield via `metafieldsSet` with:
    - namespace: `tilesview`
    - key: `visualization_id`
    - type: `single_line_text_field`
- Batching is handled on the server per `BATCH_SIZE`.
- Console logs each successful insert: `[Metafield Updated] SKU ... | Variant ... | Metafield ... => VALUE`.

Response example:
```json
{
  "total": 42,
  "summary": { "updated": 40, "not_found": 1, "error": 1 },
  "results": [...],
  "testMode": false
}
```

### 2) Generate Sequential SKUs (GraphQL)
Route: `POST /generate-sku`
- Input (optional):
```json
{ "productIds": [123456789], "prefix": "TE-" }
```
- Fetches products + variants (all active if not specified) using GraphQL.
- Generates SKUs sequentially (zero-padded to 3 digits) across all variants: `TE-001`, `TE-002`, ...
- Updates with GraphQL `productVariantsBulkUpdate` per product in batches.
- Persists last counter in `sku-state.json` so future runs continue.

Response example:
```json
{
  "success": true,
  "updatedVariants": 27,
  "errors": 0,
  "nextSku": "TE-028",
  "totalProcessed": 27,
  "productResults": []
}
```

### 3) Remove Visualization Metafields (REST)
Routes:
- `POST /remove-visualizations` — removes `tilesview.visualization_id` from all variants
- `GET /remove-visualizations/status` — simple readiness info

Behavior:
- Paginates through all variants (REST `/variants.json?limit=250&page_info=...`).
- For each variant, fetches metafields and deletes any matching `tilesview.visualization_id` (REST delete).
- Processes sequential batches (size `BATCH_SIZE`) with delay to respect rate limits.
- TEST_MODE: simulates and returns `mock_deleted` statuses.

Response example:
```json
{
  "totalVariantsProcessed": 250,
  "deletedCount": 148,
  "notFoundCount": 82,
  "errorCount": 20,
  "results": [...],
  "dryRun": false,
  "testMode": false
}
```

## Rate Limiting Guidance
- Prefer smaller `BATCH_SIZE` (5–10) and add delay between batches (200–600ms).
- If you hit 429 errors, reduce `BATCH_SIZE` and increase delay.

## Notes & Tips
- Environment variables are read at runtime; editing `.env` requires restarting the dev server.
- `SHOPIFY_STORE_URL` must be hostname only (no protocol), e.g., `yourstore.myshopify.com`.
- TEST mode: set `TEST_MODE=true` to bypass real Shopify mutations for upload/remove routes.

## Scripts
- `npm run dev` — start with nodemon
- `npm start` — start without nodemon

## Security
- Keep your `SHOPIFY_ADMIN_TOKEN` safe and out of version control.
- Use HTTPS and secure cookies in production (`NODE_ENV=production`).

## License
MIT


