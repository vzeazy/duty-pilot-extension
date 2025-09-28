'use strict';

// Content script for Zonos to make API calls from the dashboard origin so
// cookies and any org/credential headers are properly sent, avoiding CORS.

function getMeta(name) {
  const el = document.querySelector(`meta[name="${name}"]`);
  return el ? el.getAttribute('content') : null;
}

async function discoverZonosHeaders() {
  // Best-effort discovery. Some apps expose org or tokens via meta or globals.
  const headers = {
    accept: '*/*',
    'content-type': 'application/json',
  };

  // Try to infer x-organization-id from Clerk or app globals
  // Note: This is heuristic and may not always succeed. If not found, server may still accept via cookie session.
  try {
    const clerkOrg = window?.__clerk_nav_state?.organization?.id || window?.Clerk?.organization?.id;
    if (clerkOrg) headers['x-organization-id'] = clerkOrg;
  } catch {}

  // Try meta tags
  try {
    const orgMeta = getMeta('x-organization-id') || getMeta('organization-id');
    if (orgMeta) headers['x-organization-id'] = orgMeta;
  } catch {}

  // Try to pick up a credential token from meta or global
  try {
    const credMeta = getMeta('credentialtoken') || getMeta('credential-token');
    if (credMeta) headers['credentialtoken'] = credMeta;
  } catch {}

  // Merge optional user-provided overrides from storage
  try {
    const extra = await new Promise((resolve) => {
      try {
        chrome.storage.local.get(['zonosOrgId', 'zonosCredentialToken'], (res) => resolve(res || {}));
      } catch {
        resolve({});
      }
    });
    if (extra?.zonosOrgId) headers['x-organization-id'] = extra.zonosOrgId;
    if (extra?.zonosCredentialToken) headers['credentialtoken'] = extra.zonosCredentialToken;
  } catch {}

  return headers;
}

async function zonosFetch(endpoint, body, attempt) {
  const base = 'https://dashboard.zonos.com/api/graphql/internal/';
  const headers = await discoverZonosHeaders();

  const response = await fetch(base + endpoint, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(body),
    cache: 'no-store',
  });

  const status = response.status;
  const statusText = response.statusText;
  const ok = response.ok;
  let bodyText = '';
  let jsonBody = null;
  try {
    bodyText = await response.text();
    jsonBody = bodyText ? JSON.parse(bodyText) : null;
  } catch (e) {
    // fallback to raw text
  }

  return { ok, status, statusText, bodyText, jsonBody, attempt };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action !== 'zonosApiFetch') return;
  const { endpoint, body, attempt } = message;
  zonosFetch(endpoint, body, attempt)
    .then((res) => sendResponse(res))
    .catch((err) => {
      sendResponse({ ok: false, status: 0, statusText: 'NETWORK_ERROR', error: err?.message || 'Unknown error', attempt });
    });
  return true;
});
