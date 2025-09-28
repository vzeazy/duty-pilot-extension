'use strict';

chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId });
});

const ZONOS_API_URL = 'https://dashboard.zonos.com/api/graphql/internal/';
const STALLION_API_URL = 'https://ship.stallionexpress.ca/api/duty-calculator/calculate';
const STALLION_BASE_URL = 'https://ship.stallionexpress.ca/';
const BASE_DELAY_MS = 1000;
const JITTER_MS = 500;

let lastSuccessfulResult = null;
let isProcessingCancelled = false;
let lastActiveZonosTabId = null;

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'startProcessing') {
    isProcessingCancelled = false; // Reset cancel flag
    const source = request.source === 'stallion' ? 'stallion' : 'zonos';
    const automationFunction = source === 'stallion' ? runStallionAutomation : runZonosAutomation;

    if (request.source === 'zonos' && typeof request.tabId === 'number') {
      lastActiveZonosTabId = request.tabId;
    }

    automationFunction(request.data, request.destinationCountry || 'US', request.tabId)
      .then((finalData) => sendResponse({ status: 'success', data: finalData }))
      .catch((err) => sendResponse({ status: 'error', message: err.message }));

    return true; // asynchronous response
  } else if (request.action === 'cancelProcessing') {
    isProcessingCancelled = true;
    sendResponse({ status: 'success', message: 'Processing cancelled' });
    return false;
  }
});

async function runZonosAutomation(csvData, destinationCountry, tabId) {
  const parsedCsv = parseCsv(csvData);
  const { rows: products, normalizedHeaders } = parsedCsv;

  if (!products.length) {
    throw new Error('No valid data rows found in CSV.');
  }

  if (!hasColumn(normalizedHeaders, ['description_for_zonos', 'description'])) {
    throw new Error('CSV is missing the required column: description_for_zonos');
  }
  if (!hasColumn(normalizedHeaders, ['country_of_origin', 'origin', 'country'])) {
    throw new Error('CSV is missing the required column: country_of_origin');
  }
  if (!hasColumn(normalizedHeaders, ['item_value_usd', 'item_value', 'value', 'price', 'declared_value'])) {
    throw new Error('CSV is missing the required column: item_value_usd');
  }

  const defaultDestination = safeUpper(destinationCountry || 'US');
  const cache = new Map();
  const duties = [];

  for (let index = 0; index < products.length; index++) {
    if (isProcessingCancelled) {
      throw new Error('Processing was cancelled by user');
    }
    
    const product = products[index];
    const description = getFirstAvailable(product, ['description_for_zonos', 'description']);
    const originCountry = safeUpper(getFirstAvailable(product, ['country_of_origin', 'origin', 'country']));
    const itemValueRaw = getFirstAvailable(product, ['item_value_usd', 'item_value', 'value', 'price', 'declared_value']);
    const rowDestination = safeUpper(getFirstAvailable(product, ['destination_country', 'ship_to_country'])) || defaultDestination;

    if (!description || !originCountry || !itemValueRaw) {
      const message = 'Skipped row due to missing essential data.';
      duties.push({
        hsCode: '',
        originCountry,
        destinationCountry: rowDestination,
        description: description || '',
        tariffs: [],
        error: message,
        ...product,
      });
      reportError(message);
      sendProgressUpdate(index + 1, products.length);
      continue;
    }

    const cacheKey = `${description}|${originCountry}|${rowDestination}`;
    let entry;

    if (cache.has(cacheKey)) {
      entry = deepClone(cache.get(cacheKey));
      sendProgressUpdate(index + 1, products.length);
    } else {
      try {
        sendProgressUpdate(index + 1, products.length);

        const itemValue = parseFloat(String(itemValueRaw).replace(/[^0-9.\-]/g, ''));
        if (Number.isNaN(itemValue) || itemValue <= 0) {
          throw new Error('Item value must be a positive number.');
        }

  const { hsCode, confidenceScore, zonosDescription } = await getClassificationDetails(description, rowDestination, tabId);
  const commercialResponse = await getDutyRates(hsCode, originCountry, itemValue, 'calculateClassifyDuties', rowDestination, tabId);
        const commercialRates = parseDutyRates(commercialResponse, itemValue);
  const postalResponse = await getDutyRates(hsCode, originCountry, itemValue, 'calculateClassifyPostalDuties', rowDestination, tabId);
        const postalRates = parseDutyRates(postalResponse, itemValue);

        entry = {
          hsCode,
          originCountry,
          destinationCountry: rowDestination,
          description,
          confidenceScore,
          zonosCustomsDescription: zonosDescription,
          tariffs: transformZonosRatesToTariffs(commercialRates),
          postalRates,
          ...product,
        };

        if (!entry.tariffs.length) {
          entry.tariffs.push({
            code: 'GENERAL_DUTY',
            description: 'General Duty',
            rate: 0,
            type: 'MFN',
          });
        }

        cache.set(cacheKey, deepClone(entry));
      } catch (error) {
        const message = `Failed on "${description}|${originCountry}": ${error.message}`;
        reportError(message);
        entry = {
          hsCode: '',
          originCountry,
          destinationCountry: rowDestination,
          description,
          tariffs: [],
          error: error.message,
          ...product,
        };
      }
    }

    duties.push(entry);

    const delay = BASE_DELAY_MS + Math.random() * JITTER_MS;
    await wait(delay);
  }

  return finalizeAndDownload('zonos', duties);
}

async function runStallionAutomation(csvData, destinationCountry, tabId) {
  const parsedCsv = parseCsv(csvData);
  const { rows: items, normalizedHeaders } = parsedCsv;

  if (!items.length) {
    throw new Error('No valid data rows found in CSV.');
  }

  if (!hasColumn(normalizedHeaders, ['hts_code', 'hs_code'])) {
    throw new Error('CSV is missing the required column: hts_code');
  }
  if (!hasColumn(normalizedHeaders, ['country_of_origin', 'origin', 'country'])) {
    throw new Error('CSV is missing the required column: country_of_origin');
  }

  if (typeof tabId !== 'number') {
    throw new Error('Unable to locate the Stallion Express tab. Please open the Stallion page and try again.');
  }

  const xsrfToken = await getCookie('XSRF-TOKEN', STALLION_BASE_URL);
  if (!xsrfToken) {
    throw new Error('Could not authenticate with Stallion Express. Please ensure you are logged in.');
  }

  const defaultDestination = safeUpper(destinationCountry || 'US');
  const cache = new Map();
  const duties = [];

  for (let index = 0; index < items.length; index++) {
    if (isProcessingCancelled) {
      throw new Error('Processing was cancelled by user');
    }
    
    const item = items[index];
    const htsCodeRaw = getFirstAvailable(item, ['hts_code', 'hs_code']);
    const originCountry = safeUpper(getFirstAvailable(item, ['country_of_origin', 'origin', 'country']));
    const destination = safeUpper(getFirstAvailable(item, ['destination_country', 'ship_to_country'])) || defaultDestination;

    if (!htsCodeRaw || !originCountry) {
      const message = 'Skipped row due to missing HTS code or country_of_origin.';
      duties.push({
        hsCode: '',
        originCountry,
        destinationCountry: destination,
        description: '',
        tariffs: [],
        error: message,
        ...item,
      });
      reportError(message);
      sendProgressUpdate(index + 1, items.length);
      continue;
    }

    const htsCode = String(htsCodeRaw).trim();
    const cacheKey = `${htsCode}|${originCountry}|${destination}`;
    let entry;

    if (cache.has(cacheKey)) {
      entry = deepClone(cache.get(cacheKey));
      sendProgressUpdate(index + 1, items.length);
    } else {
      try {
        sendProgressUpdate(index + 1, items.length);

        const payload = {
          hts_code: htsCode,
          country_of_origin: originCountry,
          destination_country: destination,
          shipment_value: 100,
          shipment_currency: 'USD',
          apply_spi_codes: true,
        };

        const rawData = await callStallionApiWithRetry(tabId, xsrfToken, payload);
        const displayData = rawData?.data?.display;

        if (displayData && Array.isArray(displayData.lines)) {
          const lines = displayData.lines;
          const firstLine = lines[0] || { rows: [] };
          const description = rawData?.data?.base?.full_description || `Duty data for HTS ${htsCode}`;
          entry = {
            hsCode: htsCode,
            originCountry,
            destinationCountry: destination,
            description,
            tariffs: mapStallionRowsToTariffs(firstLine.rows, htsCode),
            ...item,
          };
        } else if (rawData && typeof rawData.duty_rate !== 'undefined') {
          entry = {
            hsCode: htsCode,
            originCountry,
            destinationCountry: destination,
            description: rawData.description || `Duty/Tax data for HTS ${htsCode}`,
            tariffs: buildCanadianTariffs(rawData),
            ...item,
          };
        } else {
          throw new Error('Unrecognized Stallion API response structure.');
        }

        if (!entry.tariffs.length) {
          entry.tariffs.push({
            code: htsCode,
            description: 'General Duty',
            rate: 0,
            type: 'MFN',
          });
        }

        cache.set(cacheKey, deepClone(entry));
      } catch (error) {
        const message = `Failed on "${htsCode}|${originCountry}": ${error.message}`;
        reportError(message);
        entry = {
          hsCode: htsCode,
          originCountry,
          destinationCountry: destination,
          description: '',
          tariffs: [],
          error: error.message,
          ...item,
        };
      }
    }

    duties.push(entry);

    const delay = BASE_DELAY_MS + Math.random() * JITTER_MS;
    await wait(delay);
  }

  return finalizeAndDownload('stallion', duties);
}

function finalizeAndDownload(source, duties) {
  const output = {
    source,
    generatedAt: new Date().toISOString(),
    duties,
  };

  lastSuccessfulResult = deepClone(output);

  const filename = buildFilename(source);
  downloadJson(output, filename);
  return output;
}

function buildFilename(source) {
  const iso = new Date().toISOString();
  const datePart = iso.slice(0, 10);
  return `DutyPilot_Export_${source}_${datePart}.json`;
}

function downloadJson(data, filename) {
  const jsonStr = JSON.stringify(data, null, 2);
  const safeName = /\.json$/i.test(filename) ? filename : `${filename}.json`;
  const dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(jsonStr);
  chrome.downloads.download({ url: dataUrl, filename: safeName });
}

async function callStallionApiWithRetry(tabId, xsrfToken, payload, retries = 3) {
  let attempt = 1;
  let lastError = null;

  while (attempt <= retries) {
    try {
      return await callStallionApiOnce(tabId, xsrfToken, payload, attempt);
    } catch (error) {
      lastError = error;
      const retryable = error?.retryable ?? false;
      if (!retryable || attempt === retries) {
        throw error;
      }
      const backoff = 500 * attempt;
      await wait(backoff);
      attempt += 1;
    }
  }

  throw lastError || new Error('Stallion API request failed.');
}

async function callStallionApiOnce(tabId, xsrfToken, payload, attempt) {
  const response = await sendMessageToTab(tabId, {
    action: 'stallionApiFetch',
    url: STALLION_API_URL,
    payload,
    xsrfToken,
    attempt,
  });

  if (!response) {
    const error = new Error('No response from Stallion content script.');
    error.retryable = false;
    throw error;
  }

  if (response.error) {
    const error = new Error(response.error);
    error.status = response.status || 0;
    error.retryable = true;
    throw error;
  }

  if (!response.ok) {
    const status = response.status || 0;
    let message;
    if (status === 401) {
      message = 'Stallion API returned 401 (unauthorized). Please ensure you are logged in to Stallion Express in this tab and retry.';
    } else {
      const summary = `Stallion API failed: ${status} ${response.statusText || ''}`.trim();
      const details = response.bodyText ? ` ${response.bodyText}` : '';
      message = `${summary}${details}`;
    }
    const error = new Error(message);
    error.status = status;
    error.retryable = status === 0 || status === 429 || status >= 500;
    throw error;
  }

  if (!response.jsonBody) {
    const error = new Error('Stallion API returned an empty response.');
    error.retryable = false;
    throw error;
  }

  return response.jsonBody;
}

function sendProgressUpdate(current, total) {
  try {
    chrome.runtime.sendMessage({ action: 'updateProgress', current, total });
  } catch (error) {
    // ignore when popup is not open
  }
}

function reportError(message) {
  try {
    chrome.runtime.sendMessage({ action: 'logError', message });
  } catch (error) {
    // ignore when popup is not open
  }
}

function deepClone(value) {
  return value ? JSON.parse(JSON.stringify(value)) : value;
}

function wait(duration) {
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function normalizeHeader(header) {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function splitCsvRow(line) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  result.push(current);
  return result.map((value) => value.trim());
}

function parseCsv(text) {
  if (!text || !text.trim()) {
    return { headers: [], normalizedHeaders: [], rows: [] };
  }

  const lines = text.trim().split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) {
    throw new Error('CSV must have a header and at least one data row.');
  }

  const rawHeaders = splitCsvRow(lines.shift());
  const headers = rawHeaders.map((original) => ({
    original,
    normalized: normalizeHeader(original),
  }));
  const normalizedHeaders = headers.map((header) => header.normalized);

  const rows = lines.map((line) => {
    const values = splitCsvRow(line);
    const row = {};
    headers.forEach((header, index) => {
      const value = (values[index] ?? '').replace(/^"|"$/g, '').trim();
      row[header.normalized] = value;
    });
    return row;
  });

  return { headers, normalizedHeaders, rows };
}

function hasColumn(normalizedHeaders, candidates) {
  return candidates.some((candidate) => normalizedHeaders.includes(candidate));
}

function getFirstAvailable(row, candidates) {
  for (const candidate of candidates) {
    if (typeof row[candidate] !== 'undefined' && row[candidate] !== '') {
      return row[candidate];
    }
  }
  return '';
}

function safeUpper(value) {
  return value ? String(value).trim().toUpperCase() : '';
}

function normalizeRate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const percentMatch = trimmed.match(/-?\d+(\.\d+)?/);
    if (percentMatch) {
      const numeric = parseFloat(percentMatch[0]);
      return trimmed.includes('%') ? numeric / 100 : numeric;
    }
  }
  return 0;
}

function transformZonosRatesToTariffs(zonosRates) {
  if (!zonosRates || typeof zonosRates !== 'object') {
    return [];
  }

  return Object.entries(zonosRates).map(([key, rate]) => {
    const uppercaseKey = key.toUpperCase();
    let type = 'MFN';
    if (uppercaseKey.includes('SECTION_301')) {
      type = 'PUNITIVE_301';
    } else if (uppercaseKey.includes('SECTION_232')) {
      type = 'PUNITIVE_232';
    }

    const description = key
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (char) => char.toUpperCase());

    return {
      code: uppercaseKey,
      description,
      rate: typeof rate === 'number' ? rate : parseFloat(rate) || 0,
      type,
    };
  });
}

function mapStallionRowsToTariffs(rows, fallbackCode) {
  if (!Array.isArray(rows)) {
    return [];
  }

  return rows.map((row, index) => {
    const code = row?.code || row?.hts_code || fallbackCode || `ROW_${index + 1}`;
    const description = row?.description || row?.label || `Tariff ${index + 1}`;
    const rate = normalizeRate(row?.rate ?? row?.duty_rate ?? row?.percentage ?? row?.value);
    const type = (row?.type || row?.category || 'MFN').toString().toUpperCase().replace(/\s+/g, '_');

    return {
      code,
      description,
      rate: Number.isFinite(rate) ? rate : 0,
      type,
    };
  });
}

function buildCanadianTariffs(rawData) {
  const tariffs = [];
  const dutyRate = normalizeRate(rawData.duty_rate);
  const taxRate = normalizeRate(rawData.tax_rate);

  tariffs.push({
    code: 'DUTY',
    description: 'General Duty',
    rate: Number.isFinite(dutyRate) ? dutyRate : 0,
    type: 'MFN',
  });

  tariffs.push({
    code: 'TAX',
    description: 'Goods and Services Tax',
    rate: Number.isFinite(taxRate) ? taxRate : 0,
    type: 'TAX',
  });

  return tariffs;
}

async function fetchWithRetry(url, options, retries = 3, delay = 1000) {
  let attempt = 0;
  while (attempt < retries) {
    try {
      const response = await fetch(url, options);
      if (response.ok || (response.status >= 400 && response.status < 500)) {
        return response;
      }
      console.warn(`Attempt ${attempt + 1} failed with status ${response.status}. Retrying...`);
    } catch (error) {
      console.warn(`Attempt ${attempt + 1} failed with a network error. Retrying...`, error);
    }

    attempt += 1;
    if (attempt < retries) {
      await wait(delay);
    }
  }
  throw new Error(`API request failed after ${retries} attempts.`);
}

function parseDutyRates(dutyResponse, itemValue) {
  const rates = {};
  const duties = dutyResponse?.data?.landedCostCalculateWorkflow?.[0]?.duties;
  if (!duties) {
    console.warn('Could not find duties array.', dutyResponse);
    return rates;
  }
  if (duties.length === 0) {
    rates.general_duty = 0;
    return rates;
  }

  for (const duty of duties) {
    let rate = 0;
    const formula = duty.formula || '';
    const rateMatch = formula.match(/(\d+(\.\d+)?)\s*%/);
    if (rateMatch && rateMatch[1]) {
      rate = parseFloat(rateMatch[1]) / 100;
    } else if (duty.amount > 0 && parseFloat(itemValue) > 0) {
      rate = parseFloat(duty.amount) / parseFloat(itemValue);
    }

    let key = (duty.note || 'general_duty')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]/g, '');

    rates[key] = (rates[key] || 0) + rate;
  }

  for (const key in rates) {
    rates[key] = parseFloat(rates[key].toFixed(6));
  }

  return rates;
}

async function getClassificationDetails(description, destinationCountry, tabId) {
  const query = `mutation classificationsCalculate($inputs: [ClassificationCalculateInput!]!) { classificationsCalculate(input: $inputs) { ...ClassificationResultFieldsWithAlternates } } fragment ClassificationResultFieldsWithAlternates on Classification { ...ClassificationResultFieldsBase } fragment ClassificationResultFieldsBase on Classification { id confidenceScore customsDescription hsCode { code } } `;
  const body = {
    operationName: 'classificationsCalculate',
    variables: {
      inputs: [
        {
          categories: [],
          configuration: {
            hsCodeProvided: '',
            hsCodeProvidedTreatment: 'IGNORE',
            shipToCountries: [destinationCountry],
          },
          description: '',
          imageUrl: '',
          material: '',
          name: description,
        },
      ],
    },
    query,
  };

  const result = await zonosApiWithRetry('classificationsCalculate', body, tabId);
  const classificationResult = result?.data?.classificationsCalculate?.[0];
  const hsCode = classificationResult?.hsCode?.code;
  if (!hsCode) {
    throw new Error('Could not extract HS Code.');
  }

  return {
    hsCode,
    confidenceScore: classificationResult?.confidenceScore ?? null,
    zonosDescription: classificationResult?.customsDescription || 'N/A',
  };
}

async function getDutyRates(hsCode, originCountry, itemValue, apiEndpoint, destinationCountry, tabId) {
  const query = `mutation calculateClassifyDuties($originParty: PartyCreateWorkflowInput!, $destinationParty: PartyCreateWorkflowInput!, $payorParty: PartyCreateWorkflowInput!, $items: [ItemCreateWorkflowInput!]!, $landedCostCalculation: LandedCostWorkFlowInput!) { landedCostCalculateWorkflow(input: $landedCostCalculation) { ...LandedCostFragment } } fragment LandedCostFragment on LandedCost { id duties { amount currencyCode formula note } } `;
  const body = {
    operationName: 'calculateClassifyDuties',
    variables: {
      destinationParty: { location: { countryCode: destinationCountry }, type: 'DESTINATION' },
      items: [
        {
          amount: itemValue,
          countryOfOrigin: originCountry,
          currencyCode: 'USD',
          hsCode,
          quantity: 1,
        },
      ],
      landedCostCalculation: {
        currencyCode: 'USD',
        endUse: 'NOT_FOR_RESALE',
        quoteType: 'PREPAY_INVOICE',
        tariffRate: 'ZONOS_PREFERRED',
      },
      originParty: { location: { countryCode: originCountry }, type: 'ORIGIN' },
      payorParty: { location: { countryCode: originCountry }, type: 'PAYOR' },
    },
    query,
  };

  return await zonosApiWithRetry(apiEndpoint, body, tabId);
}

async function getCookie(name, url) {
  const cookie = await chrome.cookies.get({ url, name });
  return cookie ? decodeURIComponent(cookie.value) : null;
}

function sendMessageToTab(tabId, message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) {
          const error = new Error(chrome.runtime.lastError.message);
          error.retryable = false;
          reject(error);
          return;
        }
        resolve(response);
      });
    } catch (error) {
      error.retryable = false;
      reject(error);
    }
  });
}

async function zonosApiWithRetry(endpoint, body, tabId, retries = 3) {
  let attempt = 1;
  let lastError = null;
  const targetTabId = typeof tabId === 'number' ? tabId : lastActiveZonosTabId;

  while (attempt <= retries) {
    try {
      let response = null;
      if (typeof targetTabId === 'number') {
        // Try content script first
        response = await sendMessageToTab(targetTabId, {
          action: 'zonosApiFetch',
          endpoint,
          body,
          attempt,
        });
      }

      // If no response (e.g., content script missing), fall back to direct fetch from background
      if (!response) {
        return await zonosApiDirectFetch(endpoint, body);
      }

      if (!response) {
        const err = new Error('No response from Zonos content script.');
        err.retryable = false;
        // Fallback to direct fetch on this condition as well
        return await zonosApiDirectFetch(endpoint, body);
      }

      if (!response.ok) {
        const status = response.status || 0;
        const statusText = response.statusText || '';
        const bodyText = response.bodyText || '';
        const summary = `${endpoint} failed: ${status} ${statusText}`.trim();
        const details = bodyText ? ` ${bodyText.slice(0, 500)}` : '';
        const err = new Error(`${summary}${details}`);
        err.status = status;
        err.retryable = status === 0 || status === 429 || status >= 500;
        throw err;
      }

      const json = response.jsonBody;
      if (!json) {
        const err = new Error('Zonos API returned an empty response.');
        err.retryable = false;
        throw err;
      }
      return json;
    } catch (e) {
      lastError = e;
      // If the error is due to content script not connected, try direct fetch immediately once
      if (String(e?.message || '').includes('Receiving end does not exist') || String(e?.message || '').includes('No response from Zonos content script')) {
        try {
          return await zonosApiDirectFetch(endpoint, body);
        } catch (fallbackErr) {
          lastError = fallbackErr;
        }
      }
      if (!e.retryable || attempt === retries) break;
      await wait(500 * attempt);
      attempt += 1;
    }
  }

  throw lastError || new Error('Zonos API request failed.');
}

async function getZonosHeadersFromStorage() {
  const defaults = { accept: '*/*', 'content-type': 'application/json' };
  try {
    const stored = await new Promise((resolve) => {
      try {
        chrome.storage.local.get(['zonosOrgId', 'zonosCredentialToken'], (res) => resolve(res || {}));
      } catch (e) {
        resolve({});
      }
    });
    if (stored?.zonosOrgId) defaults['x-organization-id'] = stored.zonosOrgId;
    if (stored?.zonosCredentialToken) defaults['credentialtoken'] = stored.zonosCredentialToken;
  } catch {}
  return defaults;
}

async function zonosApiDirectFetch(endpoint, body) {
  const headers = await getZonosHeadersFromStorage();
  const response = await fetchWithRetry(ZONOS_API_URL + endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    credentials: 'include',
  });

  if (!response.ok) {
    const status = response.status;
    const statusText = response.statusText || '';
    let text = '';
    try { text = await response.text(); } catch {}
    const summary = `${endpoint} failed: ${status} ${statusText}`.trim();
    const details = text ? ` ${text.slice(0, 500)}` : '';
    throw new Error(`${summary}${details}`);
  }

  try {
    return await response.json();
  } catch (e) {
    throw new Error('Zonos API returned invalid JSON.');
  }
}