const DEFAULTS = { email: '', debug: false, method: 'tsm', includeReserve: false };
const $ = (id) => document.getElementById(id);
const flash = (msg) => {
  $('status').textContent = msg;
  setTimeout(() => ($('status').textContent = ''), 1800);
};

chrome.storage.sync.get(DEFAULTS).then((s) => {
  $('email').value = s.email;
  $('debug').checked = s.debug;
  $('includeReserve').checked = s.includeReserve;
  $(s.method === 'gross' ? 'm-gross' : 'm-tsm').checked = true;
});

$('save').addEventListener('click', async () => {
  const email = $('email').value.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return flash('Invalid email');
  await chrome.storage.sync.set({
    email,
    debug: $('debug').checked,
    includeReserve: $('includeReserve').checked,
    method: document.querySelector('input[name=method]:checked')?.value || 'tsm',
  });
  flash('Saved');
});

$('clear').addEventListener('click', () =>
  chrome.runtime.sendMessage({ type: 'clearCache' }, () => flash('Cache cleared'))
);
