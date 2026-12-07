// Page chrome for the hosted app: settings pop-up and tabs, account, OBS link, GIF uploads,
// personal API keys and moving settings over from the desktop app.
// Runs after control.js (uses its globals: config, saveConfig, loadGifList, checkWhisperStatus, checkClaudeStatus).
(function () {
  const app = window.VoiceGifApp;
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------- pop-ups ----------
  const settings = $('#settings');
  const auth = $('#authDialog');
  const embedded = document.documentElement.classList.contains('embedded');
  function openDialog(d) {
    if (d === auth && embedded) { window.parent.postMessage({ type: 'voice-gif:sign-in' }, location.origin); return; }
    if (d === auth && app.signInUrl) { location.href = app.signInUrl; return; } // Realm Explorer signs you in
    if (!d.open) d.showModal();
  }
  for (const d of [settings, auth]) {
    d.addEventListener('click', (e) => { if (e.target === d) d.close(); }); // click outside closes
    $$('[data-close]', d).forEach((b) => (b.onclick = () => d.close()));
  }
  function showTab(name) {
    $$('.tabs [role=tab]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
    $$('.pane').forEach((p) => (p.hidden = p.dataset.pane !== name));
    try { localStorage.setItem('voice-gif:tab', name); } catch {}
  }
  $$('.tabs [role=tab]').forEach((t) => (t.onclick = () => showTab(t.dataset.tab)));
  $$('[data-goto]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); showTab(a.dataset.goto); }));
  showTab(localStorage.getItem('voice-gif:tab') || 'general');
  $('#openSettings').onclick = () => openDialog(settings);
  $('#realmStatus').onclick = () => { showTab('realm'); openDialog(settings); };
  $('#realmStatus').style.cursor = 'pointer';

  // Inside Realm Explorer: a way back to the rest of the site.
  if (app.signInUrl && !embedded) {
    const home = Object.assign(document.createElement('a'), { href: '/', className: 'home-link', textContent: '← Realm Archive' });
    $('.brand').append(home);
  }

  // ---------- account ----------
  const accountBtn = $('#accountBtn');
  let menu = null;
  function closeMenu() { menu?.remove(); menu = null; }
  accountBtn.onclick = (e) => {
    const u = app.user();
    if (!u) return openDialog(auth);
    if (menu) return closeMenu();
    e.stopPropagation();
    menu = document.createElement('div');
    menu.className = 'menu';
    menu.innerHTML = `<div class="hint">Signed in as</div><b>${esc(u.email || u.user_metadata?.name || 'you')}</b>
      <button class="ghost" data-act="settings">⚙️ Settings</button><button class="ghost" data-act="out">Sign out</button>`;
    menu.onclick = async (ev) => {
      const act = ev.target.dataset.act;
      if (act === 'settings') { closeMenu(); openDialog(settings); }
      if (act === 'out') { closeMenu(); await app.signOut(); }
    };
    accountBtn.after(menu);
  };
  document.addEventListener('click', (e) => { if (menu && !menu.contains(e.target)) closeMenu(); });

  $$('.oauth [data-provider]').forEach((b) => (b.onclick = async () => {
    $('#authMsg').textContent = '';
    try { await app.signInWith(b.dataset.provider); } catch (err) { $('#authMsg').textContent = err.message; }
  }));
  async function emailAuth(create) {
    const email = $('#authEmail').value.trim(), password = $('#authPassword').value;
    if (!email || password.length < 6) { $('#authMsg').textContent = 'Enter your email and a password of at least 6 characters.'; return; }
    $('#authMsg').textContent = create ? 'Creating your account…' : 'Signing in…';
    try { $('#authMsg').textContent = (await app.signInEmail(email, password, create)) || ''; }
    catch (err) { $('#authMsg').textContent = err.message; }
  }
  $('#emailForm').onsubmit = (e) => { e.preventDefault(); emailAuth(false); };
  $('#signUpBtn').onclick = () => emailAuth(true);

  // ---------- OBS link ----------
  const link = $('#overlayLink');
  let linkVisible = false;
  function renderAccount() {
    const u = app.user();
    accountBtn.textContent = u ? `👤 ${(u.email || u.user_metadata?.name || 'Account').split('@')[0]}` : 'Sign in';
    accountBtn.classList.toggle('primary', !u);
    const url = app.overlayUrl();
    link.value = url || (u ? 'Loading…' : 'Sign in to get your OBS link');
    link.type = url && !linkVisible ? 'password' : 'text';
    $('#copyLink').textContent = u ? 'Copy' : 'Sign in';
    $('#showLink').hidden = $('#resetLink').hidden = !url;
    $('#showLink').textContent = linkVisible ? 'Hide' : 'Show';
    $('#uploadBtn').disabled = !u;
    $('#uploadHint').textContent = u
      ? 'Upload GIFs, PNG, WebP or short videos (up to 15 MB). Then pick them in the table below.'
      : 'Sign in to upload your own GIFs. You can still use built-in GIFs and image links.';
    renderUploads();
    renderKeys();
  }
  $('#copyLink').onclick = async () => {
    if (!app.user()) return openDialog(auth);
    const url = app.overlayUrl();
    if (!url) return;
    try { await navigator.clipboard.writeText(url); flash($('#copyLink'), 'Copied ✓'); }
    catch { link.type = 'text'; link.select(); flash($('#copyLink'), 'Press Ctrl+C'); }
  };
  $('#showLink').onclick = () => { linkVisible = !linkVisible; renderAccount(); };
  $('#resetLink').onclick = async () => {
    if (!confirm('Make a new OBS link? The old link stops working, so you\'ll need to paste the new one into OBS.')) return;
    await app.rotateOverlayKey();
  };
  function flash(btn, text) { const old = btn.textContent; btn.textContent = text; setTimeout(() => (btn.textContent = old), 1600); }

  // ---------- uploads ----------
  async function renderUploads() {
    const root = $('#uploads');
    if (!app.user()) { root.innerHTML = ''; return; }
    const files = await app.listUploads();
    root.innerHTML = files.length ? '' : '<p class="hint">No uploads yet.</p>';
    for (const f of files) {
      const tile = document.createElement('figure');
      tile.className = 'tile';
      const media = /\.(webm|mp4)$/i.test(f.name)
        ? Object.assign(document.createElement('video'), { src: f.url, muted: true, loop: true, autoplay: true, playsInline: true })
        : Object.assign(document.createElement('img'), { src: f.url, alt: f.name, loading: 'lazy' });
      const cap = document.createElement('figcaption');
      cap.textContent = f.name.replace(/^[a-z0-9]+-/, '');
      const copy = Object.assign(document.createElement('button'), { className: 'small', textContent: 'Copy link', title: 'Paste into a GIF box below' });
      copy.onclick = async () => { try { await navigator.clipboard.writeText(f.url); flash(copy, 'Copied ✓'); } catch {} };
      const del = Object.assign(document.createElement('button'), { className: 'small', textContent: '✕', title: 'Delete' });
      del.onclick = async () => {
        if (!confirm(`Delete ${cap.textContent}? Triggers using it will show their emoji instead.`)) return;
        await app.deleteUpload(f.name); renderUploads(); loadGifList();
      };
      const bar = document.createElement('div'); bar.className = 'tile-bar'; bar.append(copy, del);
      tile.append(media, cap, bar);
      root.append(tile);
    }
  }
  $('#uploadBtn').onclick = () => $('#uploadInput').click();
  $('#uploadInput').onchange = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const file of files) {
      $('#uploadHint').textContent = `Uploading ${file.name}…`;
      try { await app.uploadGif(file); }
      catch (err) { $('#uploadHint').textContent = `${file.name}: ${err.message}`; return; }
    }
    $('#uploadHint').textContent = `Uploaded ${files.length} file${files.length > 1 ? 's' : ''}. Pick it in a GIF box below.`;
    renderUploads();
    loadGifList();
  };

  // ---------- personal API keys ----------
  const KEYS = [
    { id: 'groq', label: 'Groq', what: 'Whisper large-v3 in the cloud (more accurate speech)', link: 'https://console.groq.com/keys' },
    { id: 'anthropic', label: 'Claude', what: 'cloud meaning match', link: 'https://platform.claude.com/settings/keys' },
    { id: 'gemini', label: 'Gemini', what: 'cloud meaning match', link: 'https://aistudio.google.com/apikey' },
    { id: 'nvidia', label: 'NVIDIA', what: 'cloud meaning match', link: 'https://build.nvidia.com' },
    { id: 'tenor', label: 'Tenor', what: 'meme pictures (or use GIPHY)', link: 'https://developers.google.com/tenor/guides/quickstart' },
    { id: 'giphy', label: 'GIPHY', what: 'meme pictures (or use Tenor)', link: 'https://developers.giphy.com/dashboard/' },
  ];
  function renderKeys() {
    const root = $('#keys');
    if (!app.user()) { root.innerHTML = '<p class="hint">Sign in to add your own keys.</p>'; return; }
    const saved = app.secrets();
    root.innerHTML = '';
    for (const k of KEYS) {
      const row = document.createElement('div');
      row.className = 'key-row';
      row.innerHTML = `<div class="key-name"><b>${k.label}</b><span class="hint">${k.what} · <a href="${k.link}" target="_blank" rel="noreferrer">get a key</a></span></div>
        <span class="pill ${saved[k.id] ? 'on' : ''}">${saved[k.id] ? `saved ${esc(saved[k.id])}` : 'not set'}</span>
        <input type="password" placeholder="${saved[k.id] ? 'Replace key' : 'Paste key'}" autocomplete="off">
        <button class="small">Save</button>${saved[k.id] ? '<button class="small" data-remove>Remove</button>' : ''}`;
      const input = $('input', row);
      const pill = $('.pill', row);
      const save = async (value) => {
        try { await app.setSecret(k.id, value); afterKeys(); }
        catch (err) { pill.className = 'pill'; pill.textContent = `not saved: ${err.message}`; pill.title = err.message; }
      };
      $('button:not([data-remove])', row).onclick = () => { if (input.value.trim()) save(input.value.trim()); };
      const rm = $('[data-remove]', row);
      if (rm) rm.onclick = () => save('');
      root.append(row);
    }
  }
  function afterKeys() {
    renderKeys();
    if (typeof checkWhisperStatus === 'function') checkWhisperStatus();
    if (typeof checkClaudeStatus === 'function') checkClaudeStatus();
    window.refreshFeatures?.(); // the Memes switch needs a Tenor or GIPHY key
  }

  // ---------- move from the desktop app ----------
  $('#importBtn').onclick = () => $('#importFile').click();
  $('#importFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const imported = JSON.parse(await file.text());
      if (!imported || typeof imported !== 'object' || !Array.isArray(imported.triggers)) throw new Error('That isn\'t a Voice GIF config.json');
      // Desktop GIF paths like "gifs/x.gif" only work if that GIF is built in; upload the rest.
      Object.assign(config, imported, { sttEngine: imported.sttEngine === 'browser' ? 'browser' : 'hybrid', whisperBackend: 'local' });
      await saveConfig();
      $('#importMsg').textContent = 'Imported. Reloading…';
      setTimeout(() => location.reload(), 900);
    } catch (err) { $('#importMsg').textContent = err.message; }
  };
  $('#exportBtn').onclick = () => {
    const a = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' })),
      download: 'voice-gif-settings.json',
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  // ---------- start ----------
  app.onChange(renderAccount);
  app.ready.then(() => {
    renderAccount();
    window.refreshFeatures?.();
    // First visit while signed out: say hello once.
    if (!app.user() && app.hasOnline() && !app.signInUrl && !localStorage.getItem('voice-gif:welcomed')) {
      localStorage.setItem('voice-gif:welcomed', '1');
      openDialog(auth);
    }
  });
  renderAccount();
})();
