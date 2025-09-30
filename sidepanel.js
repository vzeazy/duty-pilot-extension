// Add this listener to handle incoming messages from the background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'updateProgress') {
    const progressDiv = document.getElementById('progress');
    const progressBar = document.getElementById('progressBar');
    const banner = document.getElementById('progressBanner');
    const counts = document.getElementById('progressCounts');
    const fill = document.getElementById('progressFill');
    if (progressDiv && progressBar) {
      progressBar.style.display = 'block';
      progressBar.max = request.total;
      progressBar.value = request.current;
      progressDiv.textContent = `Processing item ${request.current} of ${request.total}...`;
    }
    if (banner && counts && fill) {
      banner.style.display = 'block';
      counts.textContent = `${request.current} / ${request.total}`;
      const pct = Math.max(0, Math.min(100, Math.round((request.current / request.total) * 100)));
      fill.style.width = `${pct}%`;
    }
  } else if (request.action === 'logError') {
    const errorsDiv = document.getElementById('errors');
    if (errorsDiv) {
      // Create a new element for the error message to preserve line breaks
      const errorElement = document.createElement('div');
      errorElement.textContent = request.message;
      errorsDiv.appendChild(errorElement);
    }
  }
});

document.addEventListener('DOMContentLoaded', () => {
  const startButton = document.getElementById('startButton');
  const csvDataText = document.getElementById('csvData');
  const statusDiv = document.getElementById('status');
  const fileUpload = document.getElementById('fileUpload');
  const downloadSampleBtn = document.getElementById('downloadSampleBtn');
  const downloadCsvBtn = document.getElementById('downloadCsvBtn');
  const banner = document.getElementById('progressBanner');
  const counts = document.getElementById('progressCounts');
  const fill = document.getElementById('progressFill');
  const csvFormatInfo = document.getElementById('csvFormatInfo');
  const siteIndicator = document.getElementById('siteIndicator');
  const cancelButton = document.getElementById('cancelButton');
  const zonosOrgIdInput = document.getElementById('zonosOrgId');
  const zonosCredentialTokenInput = document.getElementById('zonosCredentialToken');
  const zonosSaveStatus = document.getElementById('zonosSaveStatus');
  const zonosHeadersHint = document.getElementById('zonosHeadersHint');

  let activeSource = 'zonos';

  // Theme management
  const initTheme = async () => {
    try {
      const result = await chrome.storage.local.get(['theme']);
      const theme = result.theme || 'light';
      document.documentElement.setAttribute('data-theme', theme);
      updateThemeToggle(theme);
    } catch (error) {
      console.error('Error loading theme:', error);
      document.documentElement.setAttribute('data-theme', 'light');
    }
  };

  const toggleTheme = async () => {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    
    document.documentElement.setAttribute('data-theme', newTheme);
    updateThemeToggle(newTheme);
    
    try {
      await chrome.storage.local.set({ theme: newTheme });
    } catch (error) {
      console.error('Error saving theme:', error);
    }
  };

  const updateThemeToggle = (theme) => {
    const themeToggle = document.getElementById('themeToggle');
    if (themeToggle) {
      themeToggle.textContent = theme === 'dark' ? '☀️' : '🌙';
      themeToggle.title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    }
  };

  // Initialize theme
  initTheme();
  let activeTabId = null;
  let isProcessing = false;

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const url = tabs?.[0]?.url || '';
    activeTabId = tabs?.[0]?.id ?? null;
    
    if (url.includes('ship.stallionexpress.ca')) {
      activeSource = 'stallion';
      siteIndicator.textContent = '✅ Stallion Express (Supported)';
      siteIndicator.className = 'site-indicator supported';
      if (csvFormatInfo) {
        csvFormatInfo.textContent = 'Required headers: hts_code, country_of_origin, destination_country (optional). First row must be headers.';
      }
      csvDataText.placeholder = 'hts_code,country_of_origin,destination_country\n8205.59.55.10,CA,US\n9503.00.00.73,CN';
    } else if (url.includes('dashboard.zonos.com')) {
      activeSource = 'zonos';
      siteIndicator.textContent = '✅ Zonos Dashboard (Supported)';
      siteIndicator.className = 'site-indicator supported';
      if (csvFormatInfo) {
        csvFormatInfo.textContent = 'Required headers: description_for_zonos, country_of_origin, item_value_usd. First row must be headers.';
      }
      csvDataText.placeholder = 'description_for_zonos,country_of_origin,item_value_usd\n"Cotton T-Shirt",CN,25.99\n"Leather Jacket",IT,299.00';
    } else {
      activeSource = 'zonos'; // Default fallback
      siteIndicator.textContent = '⚠️ Unknown Site (Limited Support)';
      siteIndicator.className = 'site-indicator unsupported';
      if (csvFormatInfo) {
        csvFormatInfo.textContent = 'Required headers: description_for_zonos, country_of_origin, item_value_usd. First row must be headers.';
      }
      csvDataText.placeholder = 'description_for_zonos,country_of_origin,item_value_usd\n"Cotton T-Shirt",CN,25.99\n"Leather Jacket",IT,299.00';
    }
    
    startButton.dataset.source = activeSource;
    if (activeTabId !== null) {
      startButton.dataset.tabId = String(activeTabId);
    }
  });

  // Theme toggle event listener
  const themeToggle = document.getElementById('themeToggle');
  if (themeToggle) {
    themeToggle.addEventListener('click', toggleTheme);
  }

  // Download sample CSV handler
  downloadSampleBtn.addEventListener('click', () => {
    const csvContent = activeSource === 'stallion'
      ? [
          'hts_code,country_of_origin,destination_country',
          '8205.59.55.10,CA,US',
          '9503.00.00.73,CN,CA'
        ].join('\n')
      : [
          'description_for_zonos,country_of_origin,item_value_usd',
          '"Cotton T-Shirt",CN,25.99',
          '"Leather Jacket",IT,299.00',
          '"Running Shoes (pair)",VN,89.50'
        ].join('\n');

    // Create a Blob and trigger a download
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", "DutyPilot_Sample.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  });

  // File upload handler
  fileUpload.addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) {
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      csvDataText.value = e.target.result;
      // Save the loaded data
      chrome.storage.local.set({ savedCsvData: csvDataText.value });
      // Update the file upload label to show the filename
      const label = document.querySelector('label[for="fileUpload"]');
      label.textContent = `✅ ${file.name} loaded`;
      
      // Reset after 2 seconds
      setTimeout(() => {
        label.textContent = '📄 Upload CSV File';
      }, 2000);
    };
    reader.readAsText(file);
  });

  // Load saved data when the popup opens
  chrome.storage.local.get(['savedCsvData', 'zonosOrgId', 'zonosCredentialToken'], (result) => {
    if (result.savedCsvData) {
      csvDataText.value = result.savedCsvData;
    }
    if (zonosOrgIdInput && result.zonosOrgId) zonosOrgIdInput.value = result.zonosOrgId;
    if (zonosCredentialTokenInput && result.zonosCredentialToken) zonosCredentialTokenInput.value = result.zonosCredentialToken;
    maybeShowZonosHint();
  });

  // Save data whenever the user types in the textarea
  csvDataText.addEventListener('input', () => {
    chrome.storage.local.set({ savedCsvData: csvDataText.value });
  });

  // Save Zonos advanced headers
  function saveZonosHeaders() {
    const zonosOrgId = zonosOrgIdInput?.value?.trim() || '';
    const zonosCredentialToken = zonosCredentialTokenInput?.value?.trim() || '';
    chrome.storage.local.set({ zonosOrgId, zonosCredentialToken }, () => {
      if (zonosSaveStatus) {
        zonosSaveStatus.style.display = 'block';
        zonosSaveStatus.textContent = 'Saved.';
        setTimeout(() => (zonosSaveStatus.style.display = 'none'), 1500);
      }
      maybeShowZonosHint();
    });
  }

  zonosOrgIdInput?.addEventListener('change', saveZonosHeaders);
  zonosCredentialTokenInput?.addEventListener('change', saveZonosHeaders);

  function maybeShowZonosHint() {
    const onZonos = (startButton.dataset.source || activeSource) === 'zonos';
    const hasOrg = !!(zonosOrgIdInput?.value?.trim());
    const hasCred = !!(zonosCredentialTokenInput?.value?.trim());
    if (zonosHeadersHint) {
      zonosHeadersHint.style.display = onZonos && !(hasOrg && hasCred) ? 'block' : 'none';
    }
  }

  startButton.addEventListener('click', () => {
    const csvData = csvDataText.value;
    if (!csvData.trim()) {
      statusDiv.textContent = 'Error: CSV data cannot be empty.';
      return;
    }

    startButton.disabled = true;
    isProcessing = true;
    startButton.dataset.originalText = startButton.textContent;
    startButton.innerHTML = '<span class="loading"></span>Processing...';
    startButton.style.display = 'none';
    cancelButton.style.display = 'block';
    document.getElementById('progress').textContent = '';
    document.getElementById('progressBar').style.display = 'none';
    document.getElementById('errors').innerHTML = '';
    document.getElementById('resultsPreview').innerHTML = '';
    statusDiv.innerHTML = '<span class="loading"></span>Processing... Please wait.';
    if (banner && counts && fill) {
      banner.style.display = 'block';
      counts.textContent = '0 / 0';
      fill.style.width = '0%';
    }

    const destinationCountry = document.getElementById('destinationCountry').value;

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      activeTabId = tabs?.[0]?.id ?? activeTabId;
      if (activeTabId !== null) {
        startButton.dataset.tabId = String(activeTabId);
      }

      chrome.runtime.sendMessage({
        action: 'startProcessing',
        data: csvData,
        destinationCountry,
        source: startButton.dataset.source || activeSource || 'zonos',
        tabId: activeTabId,
      }, (response) => {
        if (chrome.runtime.lastError) {
          statusDiv.textContent = `❌ Error: ${chrome.runtime.lastError.message}`;
          if (banner) banner.style.display = 'none';
        } else if (response?.status === 'success') {
          const resultSource = response.data?.source ? response.data.source.toUpperCase() : 'RESULTS';
          statusDiv.textContent = `✅ Success! ${resultSource} data downloaded.`;
          displayResultsPreview(response.data);
          downloadCsvBtn.style.display = 'block';
          if (banner) banner.style.display = 'none';
        } else if (response) {
          statusDiv.textContent = `❌ Error: ${response.message}`;
          if (banner) banner.style.display = 'none';
        } else {
          statusDiv.textContent = '❌ Error: No response from background script.';
          if (banner) banner.style.display = 'none';
        }
        startButton.disabled = false;
        isProcessing = false;
        startButton.style.display = 'block';
        cancelButton.style.display = 'none';
        startButton.textContent = startButton.dataset.originalText || 'Start Processing';
      });
    });
  });

  // Cancel button handler
  cancelButton.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'cancelProcessing' }, (response) => {
      statusDiv.textContent = '⚠️ Processing cancelled by user.';
      if (banner) banner.style.display = 'none';
      
      startButton.disabled = false;
      isProcessing = false;
      startButton.style.display = 'block';
      cancelButton.style.display = 'none';
      startButton.textContent = startButton.dataset.originalText || 'Start Processing';
    });
  });

  // CSV download wiring (export preview data)
  downloadCsvBtn.addEventListener('click', () => {
    try {
      const previewData = window.__lastResultsData;
      if (!previewData) {
        statusDiv.textContent = 'No results to export yet.';
        return;
      }
      const csv = convertJsonToCsv(previewData);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const ts = new Date().toISOString().slice(0,19).replace('T','_').replace(/:/g,'-');
      a.download = `DutyPilot_Results_${ts}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) {
      statusDiv.textContent = `❌ CSV export failed: ${e.message}`;
    }
  });
});

function displayResultsPreview(data) {
  const previewDiv = document.getElementById('resultsPreview');
  const duties = data?.duties;
  if (!Array.isArray(duties) || duties.length === 0) {
    previewDiv.innerHTML = '';
    return;
  }

  window.__lastResultsData = data;

  const sourceLabel = data?.source ? data.source.toUpperCase() : 'UNKNOWN';
  const generatedAt = data?.generatedAt ? new Date(data.generatedAt).toLocaleString() : 'N/A';

  let tableHTML = '<div class="results-header">';
  tableHTML += `<strong>Source:</strong> ${sourceLabel} &nbsp;•&nbsp; <strong>Generated:</strong> ${generatedAt}`;
  tableHTML += '</div>';
  tableHTML += '<table class="results-table">';
  tableHTML += '<thead><tr><th>Description</th><th>HS Code</th><th>Tariffs</th><th>Status</th></tr></thead>';
  tableHTML += '<tbody>';

  for (const entry of duties) {
    const hasError = Boolean(entry.error);
    const rowClass = hasError ? 'error-row' : '';
    const tariffsPreview = Array.isArray(entry.tariffs) && entry.tariffs.length > 0
      ? entry.tariffs
          .slice(0, 3)
          .map((tariff) => `${tariff.code || 'N/A'} (${((tariff.rate ?? 0) * 100).toFixed(2)}%)`)
          .join(', ')
      : 'None';

    tableHTML += `<tr class="${rowClass}">`;
    tableHTML += `<td class="description-cell">${entry.description || 'N/A'}</td>`;
    tableHTML += `<td>${entry.hsCode || 'N/A'}</td>`;
    tableHTML += `<td>${tariffsPreview}</td>`;
    tableHTML += `<td>${hasError ? '❌ Failed' : '✅ Success'}</td>`;
    tableHTML += '</tr>';
  }

  tableHTML += '</tbody></table>';
  previewDiv.innerHTML = tableHTML;
}

function flattenValue(value) {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (error) {
      return String(value);
    }
  }
  return String(value);
}

function convertJsonToCsv(jsonData) {
  const duties = jsonData?.duties;
  if (!Array.isArray(duties) || duties.length === 0) {
    return '';
  }

  const baseHeaders = ['hsCode', 'originCountry', 'destinationCountry', 'description', 'error'];
  const extraFields = new Set();
  let maxTariffs = 0;

  duties.forEach((entry) => {
    Object.keys(entry || {}).forEach((key) => {
      if (!['hsCode', 'originCountry', 'destinationCountry', 'description', 'tariffs', 'error'].includes(key)) {
        extraFields.add(key);
      }
    });
    if (Array.isArray(entry?.tariffs)) {
      maxTariffs = Math.max(maxTariffs, entry.tariffs.length);
    }
  });

  const sortedExtras = Array.from(extraFields).sort();
  const tariffHeaders = [];
  for (let i = 0; i < maxTariffs; i++) {
    const index = i + 1;
    tariffHeaders.push(
      `tariff_${index}_code`,
      `tariff_${index}_description`,
      `tariff_${index}_rate`,
      `tariff_${index}_type`
    );
  }

  const headers = [...baseHeaders, ...sortedExtras, ...tariffHeaders];
  const escapeCell = (cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`;

  const rows = duties.map((entry) => {
    const row = {};
    headers.forEach((header) => {
      row[header] = '';
    });

    row.hsCode = entry.hsCode || '';
    row.originCountry = entry.originCountry || '';
    row.destinationCountry = entry.destinationCountry || '';
    row.description = entry.description || '';
    row.error = entry.error || '';

    sortedExtras.forEach((field) => {
      if (field in entry) {
        row[field] = flattenValue(entry[field]);
      }
    });

    const tariffs = Array.isArray(entry.tariffs) ? entry.tariffs : [];
    for (let i = 0; i < maxTariffs; i++) {
      const index = i + 1;
      const tariff = tariffs[i];
      row[`tariff_${index}_code`] = tariff?.code ?? '';
      row[`tariff_${index}_description`] = tariff?.description ?? '';
      row[`tariff_${index}_rate`] = tariff?.rate ?? '';
      row[`tariff_${index}_type`] = tariff?.type ?? '';
    }

    return headers.map((header) => escapeCell(row[header])).join(',');
  });

  return [headers.join(','), ...rows].join('\n');
}