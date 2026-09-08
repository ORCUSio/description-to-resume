// popup.js — Extension popup UI + pipeline orchestration
//
// NOTE: All cross-origin fetch calls (Gemini, 0x0.st, latexonline.cc, texlive.net,
//       UploadThing) live in background.js (service worker), which bypasses CORS.
//       This file only does DOM operations and chrome.runtime.sendMessage calls.

// ─── Storage helpers ──────────────────────────────────────────────────────────

async function loadSettings() {
  return new Promise((resolve) =>
    chrome.storage.local.get(['geminiKey', 'uploadThingKey', 'uploadThingRegion'], resolve)
  );
}

async function saveSettings(data) {
  return new Promise((resolve) => chrome.storage.local.set(data, resolve));
}

// ─── HTML → Markdown (runs in popup, uses DOMParser) ─────────────────────────

function htmlToMd(html) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  ['script', 'style', 'noscript', 'nav', 'header', 'footer', 'aside',
    '[aria-hidden="true"]'].forEach((sel) => {
    doc.querySelectorAll(sel).forEach((el) => el.remove());
  });

  function tableToMd(table) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const toRow = (tr) =>
      '| ' + Array.from(tr.querySelectorAll('td,th'))
        .map((c) => (c.textContent || '').replace(/\s+/g, ' ').trim()).join(' | ') + ' |';
    const header = toRow(rows[0]);
    const sep = header.replace(/[^|]/g, '-').replace(/-\|/g, ' |');
    return '\n' + header + '\n' + sep + '\n' + rows.slice(1).map(toRow).join('\n') + '\n';
  }

  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent || '').replace(/\s+/g, ' ');
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node;
    const tag = el.tagName.toLowerCase();
    const ch = () => Array.from(el.childNodes).map(walk).join('');

    switch (tag) {
      case 'h1': return '\n# ' + ch().trim() + '\n';
      case 'h2': return '\n## ' + ch().trim() + '\n';
      case 'h3': return '\n### ' + ch().trim() + '\n';
      case 'h4': return '\n#### ' + ch().trim() + '\n';
      case 'h5': case 'h6': return '\n##### ' + ch().trim() + '\n';
      case 'p': return '\n' + ch().trim() + '\n';
      case 'br': return '\n';
      case 'strong': case 'b': return '**' + ch() + '**';
      case 'em': case 'i': return '_' + ch() + '_';
      case 'code': return '`' + ch() + '`';
      case 'pre': return '\n```\n' + (el.textContent || '') + '\n```\n';
      case 'a': return '[' + ch() + '](' + (el.getAttribute('href') || '#') + ')';
      case 'ul': return '\n' + Array.from(el.querySelectorAll(':scope > li'))
        .map((li) => '- ' + walk(li).trim()).join('\n') + '\n';
      case 'ol': return '\n' + Array.from(el.querySelectorAll(':scope > li'))
        .map((li, i) => (i + 1) + '. ' + walk(li).trim()).join('\n') + '\n';
      case 'li': return ch();
      case 'hr': return '\n---\n';
      case 'blockquote': return '\n> ' + ch().trim() + '\n';
      case 'table': return tableToMd(el);
      default: return ch();
    }
  }

  return walk(doc.body).replace(/\n{3,}/g, '\n\n').trim();
}

// ─── Background message bridge ────────────────────────────────────────────────

async function bg(msg) {
  const result = await chrome.runtime.sendMessage(msg);
  if (!result.ok) throw new Error(result.error);
  return result;
}

function base64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// ─── UI helpers ───────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const STEPS = [
  { id: 's0', ico: 'si0', det: 'sd0' },
  { id: 's1', ico: 'si1', det: 'sd1' },
  { id: 's2', ico: 'si2', det: 'sd2' },
  { id: 's3', ico: 'si3', det: 'sd3' },
];

function resetSteps() {
  STEPS.forEach(({ id, ico, det }, i) => {
    $(id).className = 'step';
    $(ico).textContent = String(i + 1);
    $(det).classList.remove('on');
  });
}

function setStep(i, status, detail) {
  const { id, ico, det } = STEPS[i];
  $(id).className = 'step ' + (status === 'err' ? 'err' : status);
  if (status === 'active') $(ico).innerHTML = '<span class="spin">◌</span>';
  else if (status === 'done') $(ico).textContent = '✓';
  else if (status === 'err') $(ico).textContent = '✕';
  if (detail !== undefined) $(det).textContent = detail;
  $(det).classList.add('on');
}

function showError(msg) {
  $('err-card').textContent = '❌ ' + msg;
  $('err-card').classList.add('on');
  $('btn-gen').disabled = false;
  $('btn-ico').textContent = '⚡';
  $('btn-txt').textContent = 'Generate Tailored Resume';
}

function clearError() {
  $('err-card').textContent = '';
  $('err-card').classList.remove('on');
}

// ─── Main pipeline ────────────────────────────────────────────────────────────

async function generate() {
  clearError();
  $('res-card').classList.remove('on');
  $('cloud-row').style.display = 'none';
  $('btn-gen').disabled = true;
  $('btn-ico').textContent = '⏳';
  $('btn-txt').textContent = 'Generating…';
  $('steps').classList.add('on');
  resetSteps();

  const cfg = await loadSettings();
  if (!cfg.geminiKey) {
    showError('Gemini API key not set. Open Settings below.');
    return;
  }

  try {
    // ── Step 0: extract page HTML ──────────────────────────────────────────────
    setStep(0, 'active');
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [{ result: html }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => document.documentElement.outerHTML,
    });
    const markdown = htmlToMd(html);
    setStep(0, 'done', `Extracted ~${markdown.split(/\s+/).length} words`);

    // ── Step 1: load template + Gemini tailoring (background) ─────────────────
    setStep(1, 'active');
    const templateRes = await fetch(chrome.runtime.getURL('template.tex'));
    if (!templateRes.ok) throw new Error('Could not load template.tex from extension bundle.');
    const templateTex = await templateRes.text();

    const { latex } = await bg({
      type: 'GEMINI',
      jobDescMd: markdown,
      templateTex,
      geminiKey: cfg.geminiKey,
    });
    setStep(1, 'done', 'LaTeX document generated');

    // ── Step 2: compile LaTeX → PDF (background) ──────────────────────────────
    setStep(2, 'active');
    const { pdfBase64, size } = await bg({ type: 'COMPILE', latexSource: latex });
    const pdfBlob = base64ToBlob(pdfBase64, 'application/pdf');
    setStep(2, 'done', `PDF compiled (${(size / 1024).toFixed(0)} KB)`);

    // ── Step 3: local download + optional cloud upload (background) ───────────
    setStep(3, 'active');
    $('btn-dl').href = URL.createObjectURL(pdfBlob);

    let cloudUrl = null;
    if (cfg.uploadThingKey) {
      try {
        const r = await bg({ type: 'UPLOAD_UT', pdfBase64, apiKey: cfg.uploadThingKey });
        cloudUrl = r.url;
      } catch (e) {
        console.warn('UploadThing (non-fatal):', e.message);
      }
    }

    setStep(3, 'done', cloudUrl ? 'Uploaded to cloud ✓' : 'Local download ready');
    $('res-card').classList.add('on');
    if (cloudUrl) { $('cloud-inp').value = cloudUrl; $('cloud-row').style.display = 'flex'; }
    $('btn-gen').disabled = false;
    $('btn-ico').textContent = '✓';
    $('btn-txt').textContent = 'Generate Again';

  } catch (err) {
    STEPS.forEach(({ id }, i) => {
      if ($(id).classList.contains('active')) setStep(i, 'err', err.message);
    });
    showError(err.message);
  }
}

// ─── Settings panel ───────────────────────────────────────────────────────────

function toggleSettings() {
  const panel = $('stg');
  const tog = $('stg-tog');
  const open = panel.classList.toggle('on');
  tog.classList.toggle('open', open);
}

async function saveSettingsUI() {
  const data = {
    geminiKey: $('i-gem').value.trim(),
    uploadThingKey: $('i-utk').value.trim(),
    uploadThingRegion: $('i-utr').value.trim(),
  };
  await saveSettings(data);
  $('save-msg').style.display = 'block';
  setTimeout(() => { $('save-msg').style.display = 'none'; }, 2000);
  if (data.geminiKey) $('warn').classList.remove('on');
  else $('warn').classList.add('on');
}

// ─── Init ─────────────────────────────────────────────────────────────────────

async function init() {
  const cfg = await loadSettings();

  if (cfg.geminiKey) $('i-gem').value = cfg.geminiKey;
  if (cfg.uploadThingKey) $('i-utk').value = cfg.uploadThingKey;
  if (cfg.uploadThingRegion) $('i-utr').value = cfg.uploadThingRegion;

  if (!cfg.geminiKey) {
    $('warn').classList.add('on');
    $('stg').classList.add('on');
    $('stg-tog').classList.add('open');
  }

  $('btn-gen').addEventListener('click', generate);
  $('stg-tog').addEventListener('click', toggleSettings);
  $('btn-save').addEventListener('click', saveSettingsUI);
  $('btn-cpy').addEventListener('click', () => {
    navigator.clipboard.writeText($('cloud-inp').value);
    $('btn-cpy').textContent = 'Copied!';
    setTimeout(() => { $('btn-cpy').textContent = 'Copy'; }, 1500);
  });
}

document.addEventListener('DOMContentLoaded', init);
