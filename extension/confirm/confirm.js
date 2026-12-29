const params = new URLSearchParams(location.search);
const id = params.get('id');
document.getElementById('origin').textContent = params.get('origin');
document.getElementById('action').textContent = params.get('action');

for (const decision of ['deny', 'session', 'always']) {
  document.getElementById(decision).addEventListener('click', async () => {
    await browser.runtime.sendMessage({ type: 'siteDecision', id, decision });
    window.close();
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.getElementById('deny').click();
});

// Put focus on the safest choice so a stray Enter doesn't grant access.
document.getElementById('deny').focus();
