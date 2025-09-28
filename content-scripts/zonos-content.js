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

  // Heuristic scan of localStorage for org id and credential token
  try {
    const orgRegex = /organization_[a-z0-9]+/i;
    const credRegex = /credential_live[\w\-]+/i; // matches credential_live_...
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || '';
      if (!headers['x-organization-id']) {
        const m = (k && k.match(orgRegex)) || v.match(orgRegex);
        if (m) headers['x-organization-id'] = m[0];
      }
      if (!headers['credentialtoken']) {
        const m2 = (k && k.match(credRegex)) || v.match(credRegex);
        if (m2) headers['credentialtoken'] = m2[0];
      }
      if (headers['x-organization-id'] && headers['credentialtoken']) break;
    }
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

  // If we found only one of the two auth headers, drop both to prefer cookie-based auth
  const hasOrg = !!headers['x-organization-id'];
  const hasCred = !!headers['credentialtoken'];
  if (!(hasOrg && hasCred)) {
    delete headers['x-organization-id'];
    delete headers['credentialtoken'];
  }

  return headers;
}

async function zonosFetch(endpoint, body, attempt) {
  const base = 'https://dashboard.zonos.com/api/graphql/internal/';
  const headers = await discoverZonosHeaders();
  try {
    const dbg = {
      authMode: headers['x-organization-id'] && headers['credentialtoken'] ? 'headers' : 'cookies',
      hasOrg: !!headers['x-organization-id'],
      hasCred: !!headers['credentialtoken'],
      endpoint,
      attempt,
    };
    console.debug('[DutyPilot][Zonos] Using page-context fetch', dbg);
  } catch {}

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
