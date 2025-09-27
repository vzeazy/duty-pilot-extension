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
  // --- SCRIPT CONFIGURATION ---
  const ZONOS_HEADERS = { "accept": "*/*", "content-type": "application/json" };
  const API_URL = "https://dashboard.zonos.com/api/graphql/internal/";
  const DESTINATION_COUNTRY = destinationCountry || "US";
  const BASE_DELAY_MS = 1000; const JITTER_MS = 500;

  // --- HELPER FUNCTIONS ---

  // ★★★ REFACTORED CSV PARSER - Simpler and More Reliable ★★★
  function parseCsv(text) {
    if (!text || !text.trim()) return [];
    const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
    if (lines.length < 2) {
      throw new Error("CSV data must have a header row and at least one data row.");
    }

    const headerLine = lines.shift();
    // Clean up headers: lowercase, trim, replace spaces/special chars with underscores.
    const headers = headerLine.split(',').map(h => h.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''));

    // Map the cleaned headers to our canonical keys.
    const headerMap = {};
    const synonyms = {
      description_for_zonos: ['description', 'product_description'],
      country_of_origin: ['origin', 'country'],
      item_value_usd: ['value', 'price', 'declared_value'],
      ship_to_country: ['ship_to', 'destination', 'destination_country']
    };

    headers.forEach((header, index) => {
      if (header === 'description_for_zonos' || synonyms.description_for_zonos.includes(header)) {
        headerMap.description_for_zonos = index;
      } else if (header === 'country_of_origin' || synonyms.country_of_origin.includes(header)) {
        headerMap.country_of_origin = index;
      } else if (header === 'item_value_usd' || synonyms.item_value_usd.includes(header)) {
        headerMap.item_value_usd = index;
      } else if (header === 'ship_to_country' || synonyms.ship_to_country.includes(header)) {
        headerMap.ship_to_country = index;
      }
    });

    if (headerMap.description_for_zonos === undefined || headerMap.country_of_origin === undefined || headerMap.item_value_usd === undefined) {
      throw new Error("CSV headers must include columns for description, country_of_origin, and item_value_usd.");
    }

    return lines.map(line => {
      // Basic CSV value extraction that handles quotes
      const values = (line.match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g) || []).map(v => v.replace(/^"|"$/g, '').trim());
      return {
        description_for_zonos: values[headerMap.description_for_zonos] || '',
        country_of_origin: values[headerMap.country_of_origin] || '',
        item_value_usd: values[headerMap.item_value_usd] || '',
        ship_to_country: values[headerMap.ship_to_country] || '',
      };
    });
  }

  function downloadJson(data, filename) {
    const jsonStr = JSON.stringify(data, null, 2);
    const dataUrl = `data: application / json; charset = utf - 8, ${encodeURIComponent(jsonStr)} `;
    chrome.downloads.download({ url: dataUrl, filename: filename });
  }

  function convertJsonToCsv(jsonData) {
    if (!jsonData || !jsonData.entries || jsonData.entries.length === 0) return "";

    const entries = jsonData.entries;
    const rateKeys = new Set();
    
    // First pass: collect all unique rate keys (e.g., general_rate, section_301_duties)
    entries.forEach(entry => {
      if (entry.commercial && entry.commercial.rates) {
        Object.keys(entry.commercial.rates).forEach(key => rateKeys.add(`commercial_${key}`));
      }
      if (entry.postal && entry.postal.rates) {
        Object.keys(entry.postal.rates).forEach(key => rateKeys.add(`postal_${key}`));
      }
    });

    const sortedRateKeys = Array.from(rateKeys).sort();
    const headers = [
      "input_description", "origin_country", "hs_code", "zonos_description", "confidence_score", "error_message",
      ...sortedRateKeys
    ];

    // Function to safely wrap values in quotes if they contain commas
    const escapeCsvCell = (cell) => {
      const cellStr = String(cell === null || cell === undefined ? '' : cell);
      return `"${cellStr.replace(/"/g, '""')}"`;
    };

    const headerRow = headers.join(',');
    const dataRows = entries.map(entry => {
      const row = {
        input_description: entry.description,
        origin_country: entry.origin,
        hs_code: entry.hs_code || '',
        zonos_description: entry.zonos_customs_description || '',
        confidence_score: entry.confidence_score || '',
        error_message: entry.error || ''
      };

      // Populate the dynamic rate columns
      sortedRateKeys.forEach(key => {
        const [type, ...rateNameParts] = key.split('_'); // e.g., 'commercial', 'general', 'rate'
        const rateName = rateNameParts.join('_');
        row[key] = entry[type]?.rates?.[rateName] || 0;
      });

      return headers.map(header => escapeCsvCell(row[header])).join(',');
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
      finalEntries.push({ description: description_for_zonos || 'N/A', origin: country_of_origin || 'N/A', error: errorMessage });
      chrome.runtime.sendMessage({ action: 'logError', message: errorMessage });
      continue;
    }
    try {
      chrome.runtime.sendMessage({
        action: 'updateProgress',
        current: finalEntries.length + 1,
        total: products.length
      });

      // Determine the destination for this specific row.
      const rowDestination = (ship_to_country || DESTINATION_COUNTRY).toUpperCase();

      const { hsCode, confidenceScore, zonosDescription } = await getClassificationDetails(description_for_zonos, rowDestination);
      const commercialResponse = await getDutyRates(hsCode, country_of_origin, item_value_usd, 'calculateClassifyDuties', rowDestination);
      const commercialRates = parseDutyRates(commercialResponse, item_value_usd);
      const postalResponse = await getDutyRates(hsCode, country_of_origin, item_value_usd, 'calculateClassifyPostalDuties', rowDestination);
      const postalRates = parseDutyRates(postalResponse, item_value_usd);

      finalEntries.push({
        description: description_for_zonos, origin: country_of_origin, hs_code: hsCode,
        zonos_customs_description: zonosDescription, confidence_score: confidenceScore,
        postal: { rates: postalRates }, commercial: { rates: commercialRates }
      });
    } catch (error) {
      const errorMessage = `Failed on "${description_for_zonos}|${country_of_origin}": ${error.message} `;
      finalEntries.push({ description: description_for_zonos || 'N/A', origin: country_of_origin || 'N/A', error: error.message });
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