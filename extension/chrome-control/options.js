// SPDX-License-Identifier: GPL-3.0-only
const tokenInput = document.getElementById('token');
const status = document.getElementById('status');
const connection = document.getElementById('connection');

function renderStatus(value) {
  const state = value?.state || 'unknown';
  const detail = value?.detail || 'Waiting for the extension service worker.';
  connection.dataset.state = state;
  connection.textContent = state.replaceAll('-', ' ').toUpperCase();
  status.textContent = detail;
}
chrome.storage.local.get(['bridgeToken', 'bridgeStatus']).then(({ bridgeToken, bridgeStatus }) => {
  if (typeof bridgeToken === 'string' && bridgeToken) tokenInput.placeholder = 'A token is already saved';
  renderStatus(bridgeStatus);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.bridgeToken) tokenInput.placeholder = changes.bridgeToken.newValue ? 'A token is already saved' : '';
  if (changes.bridgeStatus) renderStatus(changes.bridgeStatus.newValue);
});
document.getElementById('form').addEventListener('submit', async event => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) { status.textContent = 'Invalid token format (expected 64 hexadecimal characters).'; return; }
  await chrome.storage.local.set({ bridgeToken: token });
  tokenInput.value = '';
  status.textContent = 'Token saved. Waiting for bridge connection…';
});
document.getElementById('clear').addEventListener('click', async () => {
  await chrome.storage.local.remove('bridgeToken');
  tokenInput.value = '';
  status.textContent = 'Saved token cleared.';
});
