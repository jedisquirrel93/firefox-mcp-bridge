const params = new URLSearchParams(location.search);
const id = params.get('id');
document.getElementById('origin').textContent = params.get('origin');
// Keep the end of a very long name in view: that's the part that says who owns it.
if (params.get('origin').length > 80) document.getElementById('origin').classList.add('long');
document.getElementById('action').textContent = params.get('action');

// The tab list isn't a site, so word that prompt differently.
if (params.get('origin') === 'tabs:') {
  document.getElementById('title').textContent = 'Allow access to your tabs?';
  document.getElementById('on').textContent = '';
  document.getElementById('origin').textContent = 'All open tabs';
  document.getElementById('hint').textContent =
    'It will see the title and address of every open tab, except in windows you have switched off, and can switch to or close them. Reading a page still needs permission for its site.';
}

for (const decision of ['deny', 'session', 'always']) {
  document.getElementById(decision).addEventListener('click', async () => {
    await browser.runtime.sendMessage({ type: 'siteDecision', id, decision });
    window.close();
  });
}

// The prompt can appear just as the user is clicking something else, so the
// buttons that grant access only start working after a moment.
const GUARD_MS = 1000;
const grants = ['session', 'always'].map((d) => document.getElementById(d));
let guard;
function guardGrants() {
  clearTimeout(guard);
  for (const b of grants) b.disabled = true;
  guard = setTimeout(() => {
    for (const b of grants) b.disabled = false;
  }, GUARD_MS);
}
guardGrants();
window.addEventListener('focus', guardGrants);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.getElementById('deny').click();
});

// Put focus on the safest choice so a stray Enter doesn't grant access.
document.getElementById('deny').focus();
