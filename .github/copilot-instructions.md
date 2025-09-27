# DutyPilot Extension - AI Coding Guidelines

## Project Overview
DutyPilot is a Chrome Manifest V3 extension that automates HS code classification and duty rate calculation using the Zonos dashboard API. It processes CSV product data to generate comprehensive duty reports with both commercial and postal rates.

## Architecture Patterns

### Extension Structure
- **`manifest.json`**: Defines permissions, host access, and service worker
- **`background.js`**: Service worker handling all API interactions and business logic
- **`popup.html/js`**: User interface for CSV input and progress monitoring

### Communication Flow
```javascript
// Popup → Background messaging pattern
chrome.runtime.sendMessage({
  action: 'startProcessing',
  data: csvData,
  destinationCountry: countryCode
}, (response) => {
  // Handle success/error
});

// Background → Popup progress updates
chrome.runtime.sendMessage({
  action: 'updateProgress',
  message: progressText
});
```

### Key Implementation Patterns

#### API Authentication
```javascript
// Always include credentials for Zonos API calls
const response = await fetch(API_URL, {
  method: 'POST',
  headers: ZONOS_HEADERS,
  body: JSON.stringify(body),
  credentials: 'include'  // Critical for authentication
});
```

#### CSV Processing
```javascript
// Regex-based CSV parsing for quoted fields
function parseCsv(text) {
  const lines = text.trim().split('\n');
  const header = lines.shift().split(',').map(h => h.trim());
  const rows = lines.map(line => {
    const values = line.match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g)
      .map(v => v.replace(/"/g, '').trim());
    return header.reduce((obj, key, index) => {
      obj[key] = values[index];
      return obj;
    }, {});
  });
  return rows;
}
```

#### Error Handling & Retry Logic
```javascript
async function fetchWithRetry(url, options, retries = 3, delay = 1000) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await fetch(url, options);
      if (response.ok || (response.status >= 400 && response.status < 500)) {
        return response; // Success or client error, don't retry
      }
      // Server errors get retried
    } catch (error) {
      // Network errors get retried
    }
    if (i < retries - 1) {
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw new Error(`API request failed after ${retries} attempts.`);
}
```

#### Rate Limiting & Delays
```javascript
// Sequential processing with jittered delays
const BASE_DELAY_MS = 1000;
const JITTER_MS = 500;
const delay = BASE_DELAY_MS + Math.random() * JITTER_MS;
await new Promise(resolve => setTimeout(resolve, delay));
```

## Data Structures

### Input CSV Format
```
description_for_zonos,country_of_origin,item_value_usd
"Cotton T-Shirt","CN","25.99"
"Leather Jacket","IT","299.00"
```

### Output JSON Structure
```json
{
  "destinationCountry": "US",
  "source": "zonos",
  "version": 1,
  "lastUpdated": "2024-01-01T12:00:00.000Z",
  "entries": [{
    "description": "Cotton T-Shirt",
    "origin": "CN",
    "hs_code": "610910",
    "zonos_customs_description": "T-shirts, singlets and other vests, knitted or crocheted",
    "confidence_score": 0.95,
    "postal": {"rates": {"duty": 0.0}},
    "commercial": {"rates": {"duty": 0.1667}}
  }]
}
```

## Development Workflow

### Extension Loading
1. Open Chrome → Extensions → Developer mode
2. Click "Load unpacked" → Select `duty-pilot-extension/` directory
3. Extension appears in toolbar with DutyPilot icon

### Testing Process
1. Ensure logged into Zonos dashboard in same browser profile
2. Click extension icon → Upload CSV or paste data
3. Monitor progress in popup UI
4. JSON file downloads automatically on completion

### Debugging
- Use Chrome DevTools → Application → Service Workers
- Console logs appear in background page console
- Popup errors logged via `chrome.runtime.sendMessage({action: 'logError'})`

## Code Conventions

### Naming Patterns
- Functions: `camelCase` (e.g., `parseCsv`, `getClassificationDetails`)
- Variables: `camelCase` with descriptive names
- Constants: `UPPER_SNAKE_CASE` (e.g., `API_URL`, `BASE_DELAY_MS`)
- Object keys: `snake_case` for data structures, `camelCase` for code

### Error Messages
- User-facing: Clear, actionable messages
- Console logs: Include context and 🔄/✅/❌ emojis for visibility
- API errors: Include status codes and retry attempt counts

### File Organization
- Single-purpose functions in background.js
- UI logic separated from business logic
- Inline styles in popup.html (no external CSS)
- No build process - vanilla JavaScript only

## Critical Integration Points

### Zonos API Endpoints
- Classification: `classificationsCalculate` mutation
- Duty calculation: `calculateClassifyDuties` and `calculateClassifyPostalDuties` mutations
- All endpoints: `https://dashboard.zonos.com/api/graphql/internal/`

### Required Permissions
```json
{
  "permissions": ["cookies", "downloads", "storage"],
  "host_permissions": ["*://dashboard.zonos.com/*"]
}
```

### Cookie Dependency
- Extension relies on user's Zonos dashboard session cookies
- No explicit login - uses existing browser authentication
- `credentials: 'include'` mandatory for all API calls

## Common Pitfalls

### Authentication Issues
- Always test with active Zonos dashboard session
- Cookie expiration causes silent failures
- Check network tab for 401/403 responses

### CSV Parsing Edge Cases
- Handle quoted fields with commas: `"Leather, Synthetic"`
- Trim whitespace from all fields
- Validate required columns exist before processing

### Rate Limiting
- Zonos API has undocumented limits
- Sequential processing with delays prevents blocking
- Monitor for 429 responses and increase delays if needed

### Manifest V3 Constraints
- No synchronous XHR in service workers
- Use `chrome.downloads.download()` instead of data URLs for large files
- Background scripts are service workers, not persistent pages</content>
<parameter name="filePath">/home/vas/sites/extensions/zonos-puller/duty-pilot-extension/.github/copilot-instructions.md