'use strict';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action !== 'stallionApiFetch') {
    return;
  }

  const { url, payload, xsrfToken, attempt } = message;
  let headerToken = xsrfToken || '';
  try { headerToken = decodeURIComponent(headerToken); } catch (_) { /* keep original */ }

  fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
  'X-XSRF-TOKEN': headerToken,
    },
    credentials: 'include',
    body: JSON.stringify(payload),
    cache: 'no-store',
  })
    .then(async (response) => {
      const status = response.status;
      const statusText = response.statusText;
      const ok = response.ok;
      let bodyText = '';
      let jsonBody = null;

      try {
        bodyText = await response.text();
        jsonBody = bodyText ? JSON.parse(bodyText) : null;
      } catch (error) {
        // If parsing fails, keep the raw text for debugging
      }

      sendResponse({
        ok,
        status,
        statusText,
        bodyText,
        jsonBody,
        attempt,
      });
    })
    .catch((error) => {
      sendResponse({
        ok: false,
        status: 0,
        statusText: 'NETWORK_ERROR',
        error: error?.message || 'Unknown error',
        attempt,
      });
    });

  return true;
});
