// background.js — Chrome Extension Service Worker (MV3)
//
// All cross-origin fetch calls MUST live here.
// Service workers bypass CORS for hosts listed in host_permissions.
// Popup pages are treated like regular web pages and face CORS restrictions.

// ─── Helpers ──────────────────────────────────────────────────────────────────

function extractLatex(raw) {
  const fence = raw.match(/```(?:latex|tex)?\s*\n?([\s\S]*?)\n?```/i);
  if (fence) return fence[1].trim();
  const idx = raw.indexOf('\\documentclass');
  if (idx !== -1) return raw.slice(idx).trim();
  return raw.trim();
}

async function blobToBase64(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// ─── Gemini: Markdown + template → LaTeX ─────────────────────────────────────

async function callGemini(jobDescMd, templateTex, geminiKey) {
  const MODEL = 'gemini-2.5-flash';
  const URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${geminiKey}`;

  const prompt =
    `You are a professional resume writer and LaTeX expert.\n` +
    `Your task:\n` +
    `1. Read the job description markdown provided below.\n` +
    `2. You are given a base LaTeX resume (the candidate's real experience).\n` +
    `3. Return ONLY a valid, compilable LaTeX document. Do NOT wrap it in markdown code fences or any surrounding text.\n` +
    `4. Keep the LaTeX preamble (\\documentclass, \\usepackage, etc.) exactly as-is.\n` +
    `5. Tailor the resume content (skills ordering, bullet-point emphasis, project selection/ordering) to best match the job description.\n` +
    `6. You may rephrase or reorder bullets but must NOT invent experience that isn't in the template.\n` +
    `7. Keep all LaTeX special character escaping correct (& → \\&, % → \\%, etc.).\n\n` +
    `--- JOB DESCRIPTION (Markdown) ---\n${jobDescMd}\n\n` +
    `--- BASE RESUME TEMPLATE (LaTeX) ---\n${templateTex}`;

  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingBudget: 0 },
      },
    }),
  });

  if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  const rawText = [...parts].reverse().find((p) => typeof p.text === 'string')?.text ?? '';

  const latex = extractLatex(rawText);
  if (!latex.includes('\\begin{document}')) {
    const preview = rawText.slice(0, 300).replace(/\n/g, ' ');
    throw new Error(`Gemini did not return valid LaTeX.\n\nPreview: "${preview}"`);
  }
  return latex;
}

// ─── LaTeX → PDF ──────────────────────────────────────────────────────────────

async function compileLaTeX(latexSource) {
  try { return await compileVia0x0Bridge(latexSource); }
  catch (e) { console.error('[bg] 0x0.st bridge failed:', e.message, e); }
  return await compileViaTexlive(latexSource);
}

async function compileVia0x0Bridge(latexSource) {
  const form = new FormData();
  form.append('file', new Blob([latexSource], { type: 'text/plain' }), 'resume.tex');

  const up = await fetch('https://0x0.st', { method: 'POST', body: form });
  if (!up.ok) throw new Error(`0x0.st upload failed (${up.status})`);

  const texUrl = (await up.text()).trim();
  if (!texUrl.startsWith('http')) throw new Error(`0x0.st bad response: ${texUrl.slice(0, 80)}`);

  console.log('[bg] 0x0.st URL:', texUrl);

  const cr = await fetch(
    'https://latexonline.cc/compile?command=pdflatex&force=true&url=' + encodeURIComponent(texUrl)
  );
  if (!cr.ok) throw new Error(`latexonline.cc ${cr.status}: ${(await cr.text()).slice(0, 300)}`);

  const blob = await cr.blob();
  if (blob.size < 500) throw new Error(`latexonline.cc no PDF: ${(await blob.text()).slice(0, 200)}`);
  return blob;
}

async function compileViaTexlive(latexSource) {
  // Official API spec: https://davidcarlisle.github.io/latexcgi
  // Rules:
  //   - filename[] MUST contain exactly "document.tex"
  //   - filecontents[] must be a plain TEXT field (not a Blob/file upload)
  //   - No unexpected fields allowed or whole submission is rejected
  const form = new FormData();
  form.append('filecontents[]', latexSource);   // plain string, NOT a Blob
  form.append('filename[]', 'document.tex');    // MUST be "document.tex"
  form.append('engine', 'pdflatex');
  form.append('return', 'pdf');

  const res = await fetch('https://texlive.net/cgi-bin/latexcgi', { method: 'POST', body: form });
  if (!res.ok) throw new Error(`texlive.net ${res.status}: ${(await res.text()).slice(0, 300)}`);

  const blob = await res.blob();
  if (blob.size < 500 || blob.type.includes('html') || blob.type.includes('text')) {
    const txt = await blob.text();
    throw new Error(`texlive.net no PDF:\n${txt.slice(0, 400)}`);
  }
  return blob;
}


// ─── UploadThing (optional) ───────────────────────────────────────────────────

async function uploadToUT(pdfBlob, apiKey) {
  const pr = await fetch('https://api.uploadthing.com/v6/uploadFiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-uploadthing-api-key': apiKey },
    body: JSON.stringify({
      files: [{ name: 'resume.pdf', size: pdfBlob.size, type: 'application/pdf' }],
      acl: 'public-read',
      contentDisposition: 'inline',
    }),
  });
  if (!pr.ok) throw new Error(`UploadThing presign ${pr.status}`);

  const pd = await pr.json();
  const { url: uploadUrl, key: fileKey } = pd?.data?.[0] || pd?.[0] || {};
  if (!uploadUrl) throw new Error('UploadThing: no presigned URL');

  const put = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: pdfBlob,
  });
  if (!put.ok) throw new Error(`UploadThing PUT ${put.status}`);

  return `https://utfs.io/f/${fileKey}`;
}

// ─── Message handler ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg)
    .then((r) => sendResponse({ ok: true, ...r }))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true; // keep port open for async response
});

async function handle(msg) {
  switch (msg.type) {

    case 'GEMINI': {
      const latex = await callGemini(msg.jobDescMd, msg.templateTex, msg.geminiKey);
      return { latex };
    }

    case 'COMPILE': {
      const blob = await compileLaTeX(msg.latexSource);
      const pdfBase64 = await blobToBase64(blob);
      return { pdfBase64, size: blob.size };
    }

    case 'UPLOAD_UT': {
      const blob = base64ToBlob(msg.pdfBase64, 'application/pdf');
      const url = await uploadToUT(blob, msg.apiKey);
      return { url };
    }

    default:
      throw new Error(`Unknown message type: ${msg.type}`);
  }
}
