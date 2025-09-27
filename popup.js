// Add this listener to handle incoming messages from the background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'updateProgress') {
    const progressDiv = document.getElementById('progress');
    if (progressDiv) {
      progressDiv.textContent = request.message;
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

  startButton.addEventListener('click', () => {
    const csvData = csvDataText.value;
    if (!csvData.trim()) {
      statusDiv.textContent = 'Error: CSV data cannot be empty.';
      return;
    }

    startButton.disabled = true;
    document.getElementById('progress').textContent = '';
    document.getElementById('errors').innerHTML = '';
    statusDiv.innerHTML = '<span class="loading"></span>Processing... Please wait.';

    const destinationCountry = document.getElementById('destinationCountry').value;
    chrome.runtime.sendMessage({ action: 'startProcessing', data: csvData, destinationCountry: destinationCountry
    }, (response) => {
      if (chrome.runtime.lastError) {
        statusDiv.textContent = `❌ Error: ${chrome.runtime.lastError.message}`;
      } else if (response.status === 'success') {
        statusDiv.textContent = '✅ Success! File has been downloaded.';
      } else {
        statusDiv.textContent = `❌ Error: ${response.message}`;
      }
      startButton.disabled = false;
    });
  });
});