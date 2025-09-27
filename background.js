// This script runs as a background service worker.

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'startProcessing') {
    runZonosAutomation(request.data, request.destinationCountry)
      .then(() => sendResponse({ status: 'success' }))
      .catch(err => sendResponse({ status: 'error', message: err.message }));
    return true; // Indicates that the response is sent asynchronously
  }
});

async function runZonosAutomation(csvData, destinationCountry) {
  // --- SCRIPT CONFIGURATION ---
  // Headers are now minimal, as the critical tokens will be sent via cookies.
  const ZONOS_HEADERS = {
    "accept": "*/*",
    "content-type": "application/json",
  };
  const API_URL = "https://dashboard.zonos.com/api/graphql/internal/";
  const DESTINATION_COUNTRY = destinationCountry || "US"; // Fallback to US if undefined
  const BASE_DELAY_MS = 1000; const JITTER_MS = 500;

  // --- HELPER FUNCTIONS ---
  function parseCsv(text) { const lines = text.trim().split('\n'); if (lines.length < 2) return []; const header = lines.shift().split(',').map(h => h.trim()); const rows = lines.map(line => { const values = line.match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g).map(v => v.replace(/"/g, '').trim()); return header.reduce((obj, key, index) => { obj[key] = values[index]; return obj; }, {}); }); return rows; }
  function downloadJson(data, filename) {
    const jsonStr = JSON.stringify(data, null, 2);
    // Use a data URL because MV3 service workers don't expose URL.createObjectURL
    const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(jsonStr)}`;
    chrome.downloads.download({ url: dataUrl, filename: filename });
  }
  function parseDutyRates(dutyResponse, itemValue) { const rates = {}; const duties = dutyResponse?.data?.landedCostCalculateWorkflow?.[0]?.duties; if (!duties) { console.warn("Could not find duties array.", dutyResponse); return rates; } if (duties.length === 0) { rates['duty'] = 0.0; return rates; } for (const duty of duties) { let rate = 0.0; const formula = duty.formula || ""; const rateMatch = formula.match(/(\d+(\.\d+)?)\s*%/); if (rateMatch && rateMatch[1]) { rate = parseFloat(rateMatch[1]) / 100.0; } else if (duty.amount > 0 && parseFloat(itemValue) > 0) { rate = parseFloat(duty.amount) / parseFloat(itemValue); } let key = (duty.note || 'general_duty').toLowerCase().trim().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''); rates[key] = (rates[key] || 0) + rate; } for (const key in rates) { rates[key] = parseFloat(rates[key].toFixed(6)); } return rates; }

  // --- API CALL FUNCTIONS ---
  async function getClassificationDetails(description) {
    const query = `mutation classificationsCalculate($inputs: [ClassificationCalculateInput!]!) { classificationsCalculate(input: $inputs) { ...ClassificationResultFieldsWithAlternates } } fragment ClassificationResultFieldsWithAlternates on Classification { ...ClassificationResultFieldsBase } fragment ClassificationResultFieldsBase on Classification { id confidenceScore customsDescription hsCode { code } }`;
    const body = {
      operationName: "classificationsCalculate",
      variables: { inputs: [{ categories: [], configuration: { hsCodeProvided: "", hsCodeProvidedTreatment: "IGNORE", shipToCountries: [DESTINATION_COUNTRY] }, description: "", imageUrl: "", material: "", name: description }] },
      query: query
    };

    // ★★★ THE FIX ★★★
    // We add `credentials: 'include'` to tell fetch to send the user's Zonos cookies.
    const response = await fetch(API_URL + 'classificationsCalculate', {
      method: 'POST',
      headers: ZONOS_HEADERS,
      body: JSON.stringify(body),
      credentials: 'include'
    });

    if (!response.ok) throw new Error(`HS Code API failed: ${response.status} ${response.statusText}`);
    const result = await response.json();
    const classificationResult = result?.data?.classificationsCalculate[0];
    const hsCode = classificationResult?.hsCode?.code;
    if (!hsCode) { console.error("Could not find HS Code:", result); throw new Error("Could not extract HS Code."); }
    return {
      hsCode: hsCode,
      confidenceScore: classificationResult?.confidenceScore || null,
      zonosDescription: classificationResult?.customsDescription || 'N/A'
    };
  }

  async function getDutyRates(hsCode, originCountry, itemValue, apiEndpoint) {
    const query = `mutation calculateClassifyDuties($originParty: PartyCreateWorkflowInput!, $destinationParty: PartyCreateWorkflowInput!, $payorParty: PartyCreateWorkflowInput!, $items: [ItemCreateWorkflowInput!]!, $landedCostCalculation: LandedCostWorkFlowInput!) { landedCostCalculateWorkflow(input: $landedCostCalculation) { ...LandedCostFragment } } fragment LandedCostFragment on LandedCost { id duties { amount currencyCode formula note } }`;
    const body = {
      operationName: "calculateClassifyDuties",
      variables: {
        destinationParty: { location: { countryCode: DESTINATION_COUNTRY }, type: "DESTINATION" },
        items: [{ amount: parseFloat(itemValue), countryOfOrigin: originCountry, currencyCode: "USD", hsCode: hsCode, quantity: 1 }],
        landedCostCalculation: { currencyCode: "USD", endUse: "NOT_FOR_RESALE", quoteType: "PREPAY_INVOICE", tariffRate: "ZONOS_PREFERRED" },
        originParty: { location: { countryCode: originCountry }, type: "ORIGIN" },
        payorParty: { location: { countryCode: originCountry }, type: "PAYOR" }
      },
      query: query
    };

    // ★★★ THE FIX ★★★
    // We add `credentials: 'include'` here as well.
    const response = await fetch(API_URL + apiEndpoint, {
      method: 'POST',
      headers: ZONOS_HEADERS,
      body: JSON.stringify(body),
      credentials: 'include'
    });

    if (!response.ok) throw new Error(`Duty Calc API failed: ${response.status} ${response.statusText}`);
    return await response.json();
  }

  // --- MAIN EXECUTION ---
  // (No changes needed in this part)
  console.log("🚀 Starting DutyPilot automation process...");
  const products = parseCsv(csvData);
  if (products.length === 0) { throw new Error("No product data found in CSV."); }
  const finalEntries = [];
  for (const product of products) {
    const { description_for_zonos, country_of_origin, item_value_usd } = product;
    if (!description_for_zonos || !country_of_origin || !item_value_usd) {
      console.warn(`⚠️ Skipping row due to missing data:`, product); continue;
    }
    try {
      console.log(`🔄 Processing: "${description_for_zonos}|${country_of_origin}"`);
      const progress = `Processing item ${finalEntries.length + 1} of ${products.length}...`;
      chrome.runtime.sendMessage({ action: 'updateProgress', message: progress });
      const { hsCode, confidenceScore, zonosDescription } = await getClassificationDetails(description_for_zonos);
      const commercialResponse = await getDutyRates(hsCode, country_of_origin, item_value_usd, 'calculateClassifyDuties');
      const commercialRates = parseDutyRates(commercialResponse, item_value_usd);
      const postalResponse = await getDutyRates(hsCode, country_of_origin, item_value_usd, 'calculateClassifyPostalDuties');
      const postalRates = parseDutyRates(postalResponse, item_value_usd);
      finalEntries.push({
        description: description_for_zonos, origin: country_of_origin, hs_code: hsCode,
        zonos_customs_description: zonosDescription, confidence_score: confidenceScore,
        postal: { rates: postalRates }, commercial: { rates: commercialRates }
      });
    } catch (error) {
      finalEntries.push({ description: description_for_zonos, origin: country_of_origin, error: error.message });
      console.error(`❌ Failed to process "${description_for_zonos}|${country_of_origin}":`, error.message);
      const errorMessage = `Failed on "${description_for_zonos}|${country_of_origin}": ${error.message}`;
      chrome.runtime.sendMessage({ action: 'logError', message: errorMessage });
    }
    const delay = BASE_DELAY_MS + Math.random() * JITTER_MS;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  const finalJsonOutput = {
    destinationCountry: DESTINATION_COUNTRY, source: "zonos", version: 1,
    lastUpdated: new Date().toISOString(), entries: finalEntries
  };
  console.log("✅ All products processed. Triggering download...");
  downloadJson(finalJsonOutput, "zonos_duty_rates.json");
}
