// Add this listener to handle incoming messages from the background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'updateProgress') {
    const progressDiv = document.getElementById('progress');
    const progressBar = document.getElementById('progressBar');
    if (progressDiv && progressBar) {
      progressBar.style.display = 'block'; // Make the bar visible
      progressBar.max = request.total;
      progressBar.value = request.current;
      progressDiv.textContent = `Processing item ${request.current} of ${request.total}...`;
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
    document.getElementById('progress').textContent = '';
    document.getElementById('progressBar').style.display = 'none';
    document.getElementById('errors').innerHTML = '';
    document.getElementById('resultsPreview').innerHTML = '';
    statusDiv.innerHTML = '<span class="loading"></span>Processing... Please wait.';

    const destinationCountry = document.getElementById('destinationCountry').value;
    chrome.runtime.sendMessage({ action: 'startProcessing', data: csvData, destinationCountry: destinationCountry
    }, (response) => {
      if (chrome.runtime.lastError) {
        statusDiv.textContent = `❌ Error: ${chrome.runtime.lastError.message}`;
      } else if (response.status === 'success') {
        statusDiv.textContent = '✅ Success! File has been downloaded.';
        displayResultsPreview(response.data); // Call our new function
        downloadCsvBtn.style.display = 'block'; // Show the CSV button
      } else {
        statusDiv.textContent = `❌ Error: ${response.message}`;
      }
      startButton.disabled = false;
    });
  });
});

function displayResultsPreview(data) {
  const previewDiv = document.getElementById('resultsPreview');
  if (!data || !data.entries || data.entries.length === 0) {
    previewDiv.innerHTML = '';
    return;
  }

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