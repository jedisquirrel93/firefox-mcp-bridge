const params = new URLSearchParams(location.search);
const id = params.get('id');
document.getElementById('origin').textContent = params.get('origin');
document.getElementById('action').textContent = params.get('action');

// The tab list isn't a site, so word that prompt differently.
if (params.get('origin') === 'tabs:') {
  document.getElementById('title').textContent = 'Allow access to your tabs?';
  document.getElementById('on').textContent = '';
  document.getElementById('origin').textContent = 'All open tabs';
  document.getElementById('hint').textContent =
    'It will see the title and address of every open tab, and can switch to or close them. Reading a page still needs permission for its site.';
}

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
