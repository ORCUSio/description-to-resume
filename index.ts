// ─── Types ────────────────────────────────────────────────────────────────────

interface Config {
  /** Google Gemini API key — free tier available at https://aistudio.google.com/apikey */
  geminiKey: string;
  /** UploadThing API key */
  uploadThingKey: string;
  /** LaTeX.Online base URL — free, no auth needed */
  latexOnlineUrl: string;
  /** UploadThing region alias, e.g. "sea1" */
  uploadThingRegion: string;
}

interface PipelineResult {
  /** Markdown extracted from the HTML job description */
  markdown: string;
  /** Filled-in LaTeX content (based on template.tex) */
  latex: string;
  /** Compiled PDF as a Blob */
  pdfBlob: Blob;
  /** Public URL returned by UploadThing */
  pdfUrl: string;
}

// ─── Step 1 : HTML → Markdown ─────────────────────────────────────────────────

/**
 * Converts raw HTML (e.g. a job-description page) to a clean Markdown string.
 * Uses the browser-native DOMParser — no external libraries needed.
 *
 * @param html - Raw HTML string (e.g. from document.documentElement.outerHTML)
 * @returns Clean Markdown representation of the meaningful page content
 */
function htmlToMd(html: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  // Remove noise: scripts, styles, nav, footer, ads
  const NOISE_SELECTORS = [
    "script", "style", "noscript",
    "nav", "header", "footer", "aside",
    "[aria-hidden='true']", ".ad", ".advertisement",
  ];
  NOISE_SELECTORS.forEach((sel) => {
    doc.querySelectorAll(sel).forEach((el) => el.remove());
  });

  // Walk the DOM tree and convert nodes to Markdown text
  function nodeToMd(node: Node, depth = 0): string {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? "").replace(/\s+/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const children = () =>
      Array.from(el.childNodes).map((c) => nodeToMd(c, depth)).join("");

    switch (tag) {
      case "h1": return `\n# ${children().trim()}\n`;
      case "h2": return `\n## ${children().trim()}\n`;
      case "h3": return `\n### ${children().trim()}\n`;
      case "h4": return `\n#### ${children().trim()}\n`;
      case "h5": return `\n##### ${children().trim()}\n`;
      case "h6": return `\n###### ${children().trim()}\n`;
      case "p":  return `\n${children().trim()}\n`;
      case "br": return "\n";
      case "strong":
      case "b":  return `**${children()}**`;
      case "em":
      case "i":  return `_${children()}_`;
      case "code": return `\`${children()}\``;
      case "pre":  return `\n\`\`\`\n${el.textContent ?? ""}\n\`\`\`\n`;
      case "a": {
        const href = el.getAttribute("href") ?? "#";
        return `[${children()}](${href})`;
      }
      case "ul": {
        return (
          "\n" +
          Array.from(el.querySelectorAll(":scope > li"))
            .map((li) => `- ${nodeToMd(li, depth + 1).trim()}`)
            .join("\n") +
          "\n"
        );
      }
      case "ol": {
        return (
          "\n" +
          Array.from(el.querySelectorAll(":scope > li"))
            .map((li, i) => `${i + 1}. ${nodeToMd(li, depth + 1).trim()}`)
            .join("\n") +
          "\n"
        );
      }
      case "li":   return children();
      case "hr":   return "\n---\n";
      case "blockquote": return `\n> ${children().trim()}\n`;
      case "table": return convertTableToMd(el);
      // Skip purely decorative / layout elements but still recurse their content
      case "div":
      case "section":
      case "article":
      case "main":
      case "span":
      default:
        return children();
    }
  }

  function convertTableToMd(table: Element): string {
    const rows = Array.from(table.querySelectorAll("tr"));
    if (rows.length === 0) return "";

    const toRow = (tr: Element) =>
      "| " +
      Array.from(tr.querySelectorAll("td, th"))
        .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .join(" | ") +
      " |";

    const header = toRow(rows[0]);
    const separator = header.replace(/[^|]/g, "-").replace(/-\|/g, " |");
    const body = rows.slice(1).map(toRow).join("\n");

    return `\n${header}\n${separator}\n${body}\n`;
  }

  const raw = nodeToMd(doc.body);

  // Collapse 3+ consecutive newlines to 2
  return raw.replace(/\n{3,}/g, "\n\n").trim();
}

// ─── Step 2 : Markdown + template.tex → filled LaTeX ─────────────────────────

/**
 * Sends the job-description markdown and the base template to Google Gemini
 * (gemini-2.0-flash — free tier) which returns a filled-in LaTeX document
 * tailored for the position described.
 *
 * The template is kept structurally intact; only the *content* changes to
 * highlight the most relevant experience for this specific job.
 *
 * Free tier limits (as of 2025): 15 RPM, 1 M tokens/day — plenty for personal use.
 * Get your key at: https://aistudio.google.com/apikey
 *
 * @param jobDescMd   - Markdown version of the job description
 * @param templateTex - Contents of template.tex (the base resume)
 * @param geminiKey   - Google Gemini API key
 * @returns           - A complete LaTeX string ready to compile
 */
async function mdToLatex(
  jobDescMd: string,
  templateTex: string,
  geminiKey: string
): Promise<string> {
  const GEMINI_MODEL = "gemini-2.0-flash";
  const GEMINI_URL =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${geminiKey}`;

  const prompt = `You are a professional resume writer and LaTeX expert.
Your task:
1. Read the job description markdown provided below.
2. You are given a base LaTeX resume (the candidate's real experience).
3. Return ONLY a valid, compilable LaTeX document. Do NOT wrap it in markdown code fences or any other text.
4. Keep the LaTeX preamble (\\documentclass, \\usepackage, etc.) exactly as-is.
5. Tailor the resume content (skills ordering, bullet-point emphasis, project selection/ordering) to best match the job description.
6. You may rephrase or reorder bullets but must NOT invent experience that isn't in the template.
7. Keep all LaTeX special character escaping correct (& → \\&, % → \\%, etc.).

--- JOB DESCRIPTION (Markdown) ---
${jobDescMd}

--- BASE RESUME TEMPLATE (LaTeX) ---
${templateTex}`;

  const response = await fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        // Enough tokens for a full LaTeX document
        maxOutputTokens: 4096,
      },
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Gemini API error ${response.status}: ${err}`);
  }

  const data = await response.json();
  let latex: string =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";

  // Gemini sometimes wraps output in ```latex ... ``` — strip it
  latex = latex
    .replace(/^```(?:latex)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  if (!latex.includes("\\begin{document}")) {
    throw new Error("Gemini response does not appear to be valid LaTeX.");
  }

  return latex;
}

// ─── Step 3a : LaTeX → PDF (via LaTeX.Online) ─────────────────────────────────

/**
 * Compiles a LaTeX string to a PDF binary using the LaTeX.Online free API.
 * Sends the .tex file as a multipart/form-data upload.
 *
 * Endpoint: POST https://latexonline.cc/compile
 * Docs: https://github.com/aslushnikov/latex-online#compile-text
 *
 * @param latexSource - Complete LaTeX document string
 * @param baseUrl     - LaTeX.Online base URL (default: https://latexonline.cc)
 * @returns           - PDF as a Blob
 */
async function compileLaTeXToPdf(
  latexSource: string,
  baseUrl = "https://latexonline.cc"
): Promise<Blob> {
  // LaTeX.Online accepts either ?text=<url-encoded> GET or a file upload POST
  // We use the POST multipart approach to handle large documents reliably.
  const formData = new FormData();
  const texBlob = new Blob([latexSource], { type: "application/x-tex" });
  formData.append("file", texBlob, "resume.tex");

  const url = `${baseUrl}/compile?command=pdflatex&force=true`;

  const response = await fetch(url, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    const log = await response.text();
    throw new Error(
      `LaTeX compilation failed (HTTP ${response.status}):\n${log}`
    );
  }

  const pdfBlob = await response.blob();

  if (pdfBlob.type !== "application/pdf" && pdfBlob.size < 1000) {
    const text = await pdfBlob.text();
    throw new Error(`LaTeX.Online did not return a PDF:\n${text}`);
  }

  return pdfBlob;
}

// ─── Step 3b : Upload PDF to UploadThing ──────────────────────────────────────

/**
 * Uploads a PDF Blob to UploadThing using the direct upload API.
 *
 * Flow (UploadThing server-side SDK is NOT used here — pure fetch):
 *  1. Request a presigned upload URL from UploadThing's ingest endpoint.
 *  2. PUT the PDF binary to the presigned URL.
 *  3. Confirm the upload and get the public file URL.
 *
 * @param pdfBlob      - The compiled PDF Blob
 * @param apiKey       - UploadThing API key
 * @param regionAlias  - UploadThing region alias (e.g. "sea1")
 * @returns            - Public URL of the uploaded PDF
 */
async function uploadPdfToUploadThing(
  pdfBlob: Blob,
  apiKey: string,
  regionAlias: string
): Promise<string> {
  const INGEST_BASE = `https://${regionAlias}.ingest.uploadthing.com`;

  // ── 1. Request a presigned URL ──────────────────────────────────────────────
  const presignRes = await fetch(`${INGEST_BASE}/route-metadata`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-uploadthing-api-key": apiKey,
    },
    body: JSON.stringify({
      files: [{ name: "resume.pdf", size: pdfBlob.size, type: "application/pdf" }],
      metadata: { uploadedBy: "jobDescToResume-extension" },
      callbackUrl: "",   // not needed for client-only flow
      callbackSlug: "pdfUploader",
      awaitServerData: false,
      isDev: false,
    }),
  });

  if (!presignRes.ok) {
    const err = await presignRes.text();
    throw new Error(`UploadThing presign failed (${presignRes.status}): ${err}`);
  }

  const presignData = await presignRes.json();

  // UploadThing returns an array of { url, key, fields? } for each file
  const { url: uploadUrl, key: fileKey } = presignData[0] as {
    url: string;
    key: string;
  };

  // ── 2. PUT the PDF to the presigned URL ────────────────────────────────────
  const putRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/pdf" },
    body: pdfBlob,
  });

  if (!putRes.ok) {
    throw new Error(`UploadThing PUT failed (${putRes.status})`);
  }

  // ── 3. Derive the public URL ───────────────────────────────────────────────
  // UploadThing public URLs follow: https://utfs.io/f/<key>
  const publicUrl = `https://utfs.io/f/${fileKey}`;
  return publicUrl;
}

// ─── Orchestrator ─────────────────────────────────────────────────────────────

/**
 * Main pipeline: HTML job description → tailored resume PDF → uploaded URL.
 *
 * Usage in a Chrome extension background script or content script:
 *
 *   const result = await runPipeline(
 *     document.documentElement.outerHTML,
 *     TEMPLATE_TEX_STRING,
 *     { geminiKey: "AIza...", uploadThingKey: "sk_live_...",
 *       latexOnlineUrl: "https://latexonline.cc", uploadThingRegion: "sea1" }
 *   );
 *   console.log("PDF URL:", result.pdfUrl);
 *
 * @param html        - Raw HTML of the job-description page
 * @param templateTex - Contents of template.tex (baked in at build time or fetched from storage)
 * @param config      - API keys and service URLs
 */
async function runPipeline(
  html: string,
  templateTex: string,
  config: Config
): Promise<PipelineResult> {
  console.log("[1/4] Extracting text from HTML...");
  const markdown = htmlToMd(html);

  console.log("[2/4] Generating tailored LaTeX via Gemini...");
  const latex = await mdToLatex(markdown, templateTex, config.geminiKey);

  console.log("[3/4] Compiling LaTeX to PDF...");
  const pdfBlob = await compileLaTeXToPdf(latex, config.latexOnlineUrl);

  console.log("[4/4] Uploading PDF to UploadThing...");
  const pdfUrl = await uploadPdfToUploadThing(
    pdfBlob,
    config.uploadThingKey,
    config.uploadThingRegion
  );

  console.log("✅ Pipeline complete. PDF URL:", pdfUrl);

  return { markdown, latex, pdfBlob, pdfUrl };
}

// ─── Exports (for use from extension popup / content script) ──────────────────
export {
  htmlToMd,
  mdToLatex,
  compileLaTeXToPdf,
  uploadPdfToUploadThing,
  runPipeline,
};
export type { Config, PipelineResult };