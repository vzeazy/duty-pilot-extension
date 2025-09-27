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

  // Download sample CSV handler
  downloadSampleBtn.addEventListener('click', () => {
    // Define the CSV content
    const csvContent = [
      "description_for_zonos,country_of_origin,item_value_usd",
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
  chrome.storage.local.get(['savedCsvData'], (result) => {
    if (result.savedCsvData) {
      csvDataText.value = result.savedCsvData;
    }
  });

  // Save data whenever the user types in the textarea
  csvDataText.addEventListener('input', () => {
    chrome.storage.local.set({ savedCsvData: csvDataText.value });
  });

  startButton.addEventListener('click', () => {
    const csvData = csvDataText.value;
    if (!csvData.trim()) {
      statusDiv.textContent = 'Error: CSV data cannot be empty.';
      return;
    }

    startButton.disabled = true;
    startButton.dataset.originalText = startButton.textContent;
    startButton.innerHTML = '<span class="loading"></span>Processing...';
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
    chrome.runtime.sendMessage({ action: 'startProcessing', data: csvData, destinationCountry: destinationCountry
    }, (response) => {
      if (chrome.runtime.lastError) {
        statusDiv.textContent = `❌ Error: ${chrome.runtime.lastError.message}`;
        if (banner) banner.style.display = 'none';
      } else if (response.status === 'success') {
        statusDiv.textContent = '✅ Success! File has been downloaded.';
        displayResultsPreview(response.data); // Call our new function
        downloadCsvBtn.style.display = 'block'; // Show the CSV button
        // Hide banner when complete
        if (banner) banner.style.display = 'none';
      } else {
        statusDiv.textContent = `❌ Error: ${response.message}`;
        if (banner) banner.style.display = 'none';
      }
      startButton.disabled = false;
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
  if (!data || !data.entries || data.entries.length === 0) {
    previewDiv.innerHTML = '';
    return;
  }
  // keep the data for CSV export
  window.__lastResultsData = data;

  let tableHTML = '<h3 style="margin-bottom: 10px; color: #2c3e50; font-size: 16px;">Results Preview</h3>';
  tableHTML += '<table style="width: 100%; border-collapse: collapse; font-size: 12px; background-color: white; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">';
  tableHTML += '<thead><tr style="background-color: #667eea; color: white;"><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">Description</th><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">HS Code</th><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">Status</th></tr></thead>';
  tableHTML += '<tbody>';

  for (const entry of data.entries) {
    const hasError = entry.error;
    const rowStyle = hasError ? 'background-color: #fff5f5;' : 'background-color: #f8f9fa;';
    tableHTML += `<tr style="${rowStyle}">`;
    tableHTML += `<td style="border: 1px solid #ddd; padding: 8px; max-width: 150px; overflow: hidden; text-overflow: ellipsis;">${entry.description || 'N/A'}</td>`;
    tableHTML += `<td style="border: 1px solid #ddd; padding: 8px;">${entry.hs_code || 'Error'}</td>`;
    tableHTML += `<td style="border: 1px solid #ddd; padding: 8px;">${hasError ? '❌ Failed' : '✅ Success'}</td>`;
    tableHTML += '</tr>';
  }

  tableHTML += '</tbody></table>';
  previewDiv.innerHTML = tableHTML;
}

// Lightweight CSV converter mirroring backend order
function convertJsonToCsv(jsonData) {
  if (!jsonData || !jsonData.entries || jsonData.entries.length === 0) return '';
  const entries = jsonData.entries;
  const fixedHeaders = ['hs_code', 'zonos_customs_description', 'confidence_score', 'error'];
  const passThroughHeaders = new Set();
  const rateKeys = new Set();

  entries.forEach(entry => {
    Object.keys(entry).forEach(key => {
      if (!fixedHeaders.includes(key) && key !== 'commercial' && key !== 'postal') {
        passThroughHeaders.add(key);
      }
    });
    if (entry.commercial?.rates) Object.keys(entry.commercial.rates).forEach(k => rateKeys.add(`commercial_${k}`));
    if (entry.postal?.rates) Object.keys(entry.postal.rates).forEach(k => rateKeys.add(`postal_${k}`));
  });

  const headers = [...Array.from(passThroughHeaders).sort(), ...fixedHeaders, ...Array.from(rateKeys).sort()];
  const escape = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = entries.map(entry => {
    const row = {};
    headers.forEach(h => row[h] = '');
    Object.entries(entry).forEach(([k,v]) => {
      if (headers.includes(k)) row[k] = v;
    });
    if (entry.commercial?.rates) Object.entries(entry.commercial.rates).forEach(([k,v]) => row[`commercial_${k}`] = v);
    if (entry.postal?.rates) Object.entries(entry.postal.rates).forEach(([k,v]) => row[`postal_${k}`] = v);
    return headers.map(h => escape(row[h])).join(',');
  });
  return [headers.join(','), ...rows].join('\n');
}