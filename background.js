// This script runs as a background service worker.

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'startProcessing') {
    runZonosAutomation(request.data, request.destinationCountry)
      .then((finalData) => sendResponse({ status: 'success', data: finalData }))
      .catch(err => sendResponse({ status: 'error', message: err.message }));
    return true; // Indicates that the response is sent asynchronously
  }
});

async function runZonosAutomation(csvData, destinationCountry) {
  const cache = new Map();
  // --- SCRIPT CONFIGURATION ---
  const ZONOS_HEADERS = { "accept": "*/*", "content-type": "application/json" };
  const API_URL = "https://dashboard.zonos.com/api/graphql/internal/";
  const DESTINATION_COUNTRY = destinationCountry || "US";
  const BASE_DELAY_MS = 1000; const JITTER_MS = 500;

  // --- HELPER FUNCTIONS ---

  // ★★★ REFACTORED CSV PARSER - Greedy version that captures all columns ★★★
  function parseCsv(text) {
    if (!text || !text.trim()) return [];
    const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
    if (lines.length < 2) throw new Error("CSV must have a header and at least one data row.");

    const headers = lines.shift().split(',').map(h => h.trim());
    const requiredHeaders = ['description_for_zonos', 'country_of_origin', 'item_value_usd'];
    
    // Check if at least the required headers are present (using synonyms)
    const lowerCaseHeaders = headers.map(h => h.toLowerCase().replace(/\s+/g, '_'));
    const hasDesc = lowerCaseHeaders.some(h => ['description_for_zonos', 'description'].includes(h));
    const hasOrigin = lowerCaseHeaders.some(h => ['country_of_origin', 'origin', 'country'].includes(h));
    const hasValue = lowerCaseHeaders.some(h => ['item_value_usd', 'value', 'price', 'declared_value'].includes(h));
    
    if (!hasDesc || !hasOrigin || !hasValue) {
      throw new Error("CSV is missing one of the required headers: description_for_zonos, country_of_origin, item_value_usd");
    }

    return lines.map(line => {
      const values = (line.match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g) || []).map(v => v.replace(/^"|"$/g, '').trim());
      const rowObject = {};
      headers.forEach((header, index) => {
        // Use a cleaned-up header as the key
        const key = header.toLowerCase().replace(/\s+/g, '_');
        rowObject[key] = values[index] || '';
        
        // Also map synonyms to canonical keys for backward compatibility
        const lowerKey = key.toLowerCase();
        if (lowerKey === 'description' && !rowObject['description_for_zonos']) {
          rowObject['description_for_zonos'] = values[index] || '';
        } else if (['origin', 'country'].includes(lowerKey) && !rowObject['country_of_origin']) {
          rowObject['country_of_origin'] = values[index] || '';
        } else if (['value', 'price', 'declared_value'].includes(lowerKey) && !rowObject['item_value_usd']) {
          rowObject['item_value_usd'] = values[index] || '';
        } else if (['ship_to', 'destination', 'destination_country'].includes(lowerKey) && !rowObject['ship_to_country']) {
          rowObject['ship_to_country'] = values[index] || '';
        }
      });
      return rowObject;
    });
  }

  function downloadJson(data, filename) {
    const jsonStr = JSON.stringify(data, null, 2);
    // Ensure proper MIME type and file extension
    let safeName = filename || 'DutyPilot_Results.json';
    if (!/\.json$/i.test(safeName)) {
      safeName = safeName.replace(/\.[^./\\]+$/, '');
      safeName += '.json';
    }
    const dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(jsonStr);
    chrome.downloads.download({ url: dataUrl, filename: safeName });
  }

  function convertJsonToCsv(jsonData) {
    if (!jsonData || !jsonData.entries || jsonData.entries.length === 0) return "";

    const entries = jsonData.entries;
    const fixedHeaders = ['hs_code', 'zonos_customs_description', 'confidence_score', 'error'];
    const passThroughHeaders = new Set();
    const rateKeys = new Set();

    // First pass: discover all original and new columns
    entries.forEach(entry => {
      Object.keys(entry).forEach(key => {
        if (!fixedHeaders.includes(key) && key !== 'commercial' && key !== 'postal') {
          passThroughHeaders.add(key);
        }
      });
      if (entry.commercial?.rates) Object.keys(entry.commercial.rates).forEach(k => rateKeys.add(`commercial_${k}`));
      if (entry.postal?.rates) Object.keys(entry.postal.rates).forEach(k => rateKeys.add(`postal_${k}`));
    });

    const sortedPassThrough = Array.from(passThroughHeaders).sort();
    const sortedRates = Array.from(rateKeys).sort();

    // Assemble the final header order
    const headers = [...sortedPassThrough, ...fixedHeaders, ...sortedRates];
    
    const escapeCsvCell = (cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`;
    const headerRow = headers.join(',');

    const dataRows = entries.map(entry => {
      const rowMap = new Map();
      // Populate map with all data for this row
      headers.forEach(header => rowMap.set(header, '')); // Default to blank

      Object.entries(entry).forEach(([key, value]) => {
        if (passThroughHeaders.has(key) || fixedHeaders.includes(key)) {
          rowMap.set(key, value);
        }
      });
      
      if (entry.commercial?.rates) {
        Object.entries(entry.commercial.rates).forEach(([k, v]) => rowMap.set(`commercial_${k}`, v));
      }
      if (entry.postal?.rates) {
        Object.entries(entry.postal.rates).forEach(([k, v]) => rowMap.set(`postal_${k}`, v));
      }
      
      return headers.map(header => escapeCsvCell(rowMap.get(header))).join(',');
    });

    return [headerRow, ...dataRows].join('\n');
  }

  async function fetchWithRetry(url, options, retries = 3, delay = 1000) {
    for (let i = 0; i < retries; i++) {
      try {
        const response = await fetch(url, options);
        if (response.ok || (response.status >= 400 && response.status < 500)) {
          return response;
        }
        console.warn(`Attempt ${i + 1} failed with status ${response.status}. Retrying...`);
      } catch (error) {
        console.warn(`Attempt ${i + 1} failed with a network error.Retrying...`, error);
      }
      if (i < retries - 1) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    throw new Error(`API request failed after ${retries} attempts.`);
  }

  function parseDutyRates(dutyResponse, itemValue) { const rates = {}; const duties = dutyResponse?.data?.landedCostCalculateWorkflow?.[0]?.duties; if (!duties) { console.warn("Could not find duties array.", dutyResponse); return rates; } if (duties.length === 0) { rates['duty'] = 0.0; return rates; } for (const duty of duties) { let rate = 0.0; const formula = duty.formula || ""; const rateMatch = formula.match(/(\d+(\.\d+)?)\s*%/); if (rateMatch && rateMatch[1]) { rate = parseFloat(rateMatch[1]) / 100.0; } else if (duty.amount > 0 && parseFloat(itemValue) > 0) { rate = parseFloat(duty.amount) / parseFloat(itemValue); } let key = (duty.note || 'general_duty').toLowerCase().trim().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''); rates[key] = (rates[key] || 0) + rate; } for (const key in rates) { rates[key] = parseFloat(rates[key].toFixed(6)); } return rates; }

  // --- API CALL FUNCTIONS ---
  async function getClassificationDetails(description, destinationCountry) {
    const query = `mutation classificationsCalculate($inputs: [ClassificationCalculateInput!]!) { classificationsCalculate(input: $inputs) { ...ClassificationResultFieldsWithAlternates } } fragment ClassificationResultFieldsWithAlternates on Classification { ...ClassificationResultFieldsBase } fragment ClassificationResultFieldsBase on Classification { id confidenceScore customsDescription hsCode { code } } `;
    const body = {
      operationName: "classificationsCalculate",
      variables: { inputs: [{ categories: [], configuration: { hsCodeProvided: "", hsCodeProvidedTreatment: "IGNORE", shipToCountries: [destinationCountry] }, description: "", imageUrl: "", material: "", name: description }] },
      query: query
    };
    const response = await fetchWithRetry(API_URL + 'classificationsCalculate', {
      method: 'POST', headers: ZONOS_HEADERS, body: JSON.stringify(body), credentials: 'include'
    });
    if (!response.ok) throw new Error(`HS Code API failed: ${response.status} ${response.statusText} `);
    const result = await response.json();
    const classificationResult = result?.data?.classificationsCalculate[0];
    const hsCode = classificationResult?.hsCode?.code;
    if (!hsCode) { console.error("Could not find HS Code:", result); throw new Error("Could not extract HS Code."); }
    return {
      hsCode: hsCode, confidenceScore: classificationResult?.confidenceScore || null, zonosDescription: classificationResult?.customsDescription || 'N/A'
    };
  }

  async function getDutyRates(hsCode, originCountry, itemValue, apiEndpoint, destinationCountry) {
    const query = `mutation calculateClassifyDuties($originParty: PartyCreateWorkflowInput!, $destinationParty: PartyCreateWorkflowInput!, $payorParty: PartyCreateWorkflowInput!, $items: [ItemCreateWorkflowInput!]!, $landedCostCalculation: LandedCostWorkFlowInput!) { landedCostCalculateWorkflow(input: $landedCostCalculation) { ...LandedCostFragment } } fragment LandedCostFragment on LandedCost { id duties { amount currencyCode formula note } } `;
    const body = {
      operationName: "calculateClassifyDuties",
      variables: {
        destinationParty: { location: { countryCode: destinationCountry }, type: "DESTINATION" },
        items: [{ amount: parseFloat(itemValue.replace(/[^0-9.-]/g, '')), countryOfOrigin: originCountry, currencyCode: "USD", hsCode: hsCode, quantity: 1 }],
        landedCostCalculation: { currencyCode: "USD", endUse: "NOT_FOR_RESALE", quoteType: "PREPAY_INVOICE", tariffRate: "ZONOS_PREFERRED" },
        originParty: { location: { countryCode: originCountry }, type: "ORIGIN" },
        payorParty: { location: { countryCode: originCountry }, type: "PAYOR" }
      },
      query: query
    };
    const response = await fetchWithRetry(API_URL + apiEndpoint, {
      method: 'POST', headers: ZONOS_HEADERS, body: JSON.stringify(body), credentials: 'include'
    });
    if (!response.ok) throw new Error(`Duty Calc API failed: ${response.status} ${response.statusText} `);
    return await response.json();
  }

  // --- MAIN EXECUTION ---
  console.log("🚀 Starting DutyPilot automation process...");
  let products;
  try {
    products = parseCsv(csvData);
  } catch (error) {
    console.error("CSV Parsing Error:", error.message);
    // Throw the error so the popup can display it
    throw error;
  }

  if (products.length === 0) { throw new Error("No valid data rows found in CSV."); }

  const finalEntries = [];
  for (const product of products) {
    // ★★★ SIMPLIFIED DATA ACCESS ★★★
    const { description_for_zonos, country_of_origin, item_value_usd, ship_to_country } = product;

    // The check for missing data is now more direct
    if (!description_for_zonos || !country_of_origin || !item_value_usd) {
      const errorMessage = `Skipped row due to missing essential data.`;
      finalEntries.push({ ...product, error: errorMessage });
      chrome.runtime.sendMessage({ action: 'logError', message: errorMessage });
      continue;
    }
    try {
      // Determine the destination for this specific row.
      const rowDestination = (ship_to_country || DESTINATION_COUNTRY).toUpperCase();
      const cacheKey = `${description_for_zonos}|${country_of_origin}|${rowDestination}`;

      let resultData;

      if (cache.has(cacheKey)) {
        // CACHE HIT: Reuse the previous result
        console.log(`CACHE HIT for key: "${cacheKey}"`);
        resultData = cache.get(cacheKey);
        // We still need to send a progress update
        const progress = `Processing item ${finalEntries.length + 1} of ${products.length}... (Cached)`;
        chrome.runtime.sendMessage({ action: 'updateProgress', current: finalEntries.length + 1, total: products.length });

      } else {
        // CACHE MISS: Do the API calls
        console.log(`CACHE MISS for key: "${cacheKey}". Fetching from API...`);
        chrome.runtime.sendMessage({
          action: 'updateProgress',
          current: finalEntries.length + 1,
          total: products.length
        });

        const { hsCode, confidenceScore, zonosDescription } = await getClassificationDetails(description_for_zonos, rowDestination);
        const commercialResponse = await getDutyRates(hsCode, country_of_origin, item_value_usd, 'calculateClassifyDuties', rowDestination);
        const commercialRates = parseDutyRates(commercialResponse, item_value_usd);
        const postalResponse = await getDutyRates(hsCode, country_of_origin, item_value_usd, 'calculateClassifyPostalDuties', rowDestination);
        const postalRates = parseDutyRates(postalResponse, item_value_usd);
        
        resultData = {
          hs_code: hsCode,
          zonos_customs_description: zonosDescription,
          confidence_score: confidenceScore,
          postal: { rates: postalRates },
          commercial: { rates: commercialRates }
        };
        
        // Save the new result to the cache for next time
        cache.set(cacheKey, resultData);
      }
      
      // This line combines the original product data (like SKU) with the new data from Zonos.
      finalEntries.push({
        ...product, // This carries over all original columns
        ...resultData // This adds the hs_code, rates, etc.
      });

    } catch (error) {
      const errorMessage = `Failed on "${description_for_zonos}|${country_of_origin}": ${error.message} `;
      // Inside the 'catch' block, also carry over the original data.
      finalEntries.push({
        ...product,
        error: error.message
      });
      console.error(`❌ ${errorMessage} `);
      chrome.runtime.sendMessage({ action: 'logError', message: errorMessage });
    }
    const delay = BASE_DELAY_MS + Math.random() * JITTER_MS;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  const finalJsonOutput = {
    destinationCountry: DESTINATION_COUNTRY, source: "zonos", version: 1,
    lastUpdated: new Date().toISOString(), entries: finalEntries
  };
  lastSuccessfulResult = finalJsonOutput;
  console.log("✅ All products processed. Triggering download...");
  const timestamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  const filename = `DutyPilot_Results_${timestamp}.json`;
  downloadJson(finalJsonOutput, filename);
  return finalJsonOutput;
}