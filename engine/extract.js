/**
 * Reading a PDF: the text layer first, OCR only when there isn't one.
 *
 * Both libraries are vendored into this repo, so the page has no third-party
 * dependency at run time and works offline. Nothing about the document leaves
 * the browser: there is no server to send it to.
 */

const PDF_MODULE = new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url).href;
const PDF_WORKER = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const TESSERACT_LIB = new URL('../vendor/tesseract/tesseract.min.js', import.meta.url).href;
const TESSERACT_WORKER = new URL('../vendor/tesseract/worker.min.js', import.meta.url).href;
const TESSERACT_CORE = new URL('../vendor/tesseract/', import.meta.url).href;
const TESSERACT_LANG = new URL('../vendor/tesseract/lang', import.meta.url).href;

const MIN_TEXT_CHARS = 40;

let pdfjsPromise = null;
let tesseractPromise = null;
let ocrWorkerPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDF_MODULE).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = PDF_WORKER;
      return lib;
    });
  }
  return pdfjsPromise;
}

function loadTesseract() {
  if (!tesseractPromise) {
    tesseractPromise = new Promise((resolve, reject) => {
      const existing = window.Tesseract;
      if (existing) {
        resolve(existing);
        return;
      }
      const script = document.createElement('script');
      script.src = TESSERACT_LIB;
      script.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error('Tesseract loaded but not exposed')));
      script.onerror = () => reject(new Error('could not load the OCR library'));
      document.head.appendChild(script);
    });
  }
  return tesseractPromise;
}

async function getOcrWorker(onProgress) {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = loadTesseract().then((Tesseract) =>
      Tesseract.createWorker('eng', 1, {
        workerPath: TESSERACT_WORKER,
        corePath: TESSERACT_CORE,
        langPath: TESSERACT_LANG,
        logger: (message) => {
          if (onProgress && message.status === 'recognizing text') onProgress(message.progress);
        },
      }),
    );
  }
  return ocrWorkerPromise;
}

export async function disposeOcr() {
  if (ocrWorkerPromise) {
    const worker = await ocrWorkerPromise.catch(() => null);
    if (worker) await worker.terminate().catch(() => {});
    ocrWorkerPromise = null;
  }
}

/**
 * Rebuild lines from positioned text runs: group runs that share a baseline,
 * order them left to right. This is what makes "CGST @ 9%   11,160.00" one line
 * again, which is the shape the parser works on.
 */
function linesFromItems(items) {
  const rows = [];
  for (const item of items) {
    const value = (item.str || '').trim();
    if (!value) continue;
    const x = item.transform[4];
    const y = item.transform[5];
    const height = Math.abs(item.transform[3]) || item.height || 10;
    let row = rows.find((candidate) => Math.abs(candidate.y - y) < Math.max(1.5, height * 0.35));
    if (!row) {
      row = { y, cells: [], height };
      rows.push(row);
    }
    row.cells.push({ x, value });
    row.height = Math.max(row.height, height);
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map((row) => {
    row.cells.sort((a, b) => a.x - b.x);
    return {
      text: row.cells.map((cell) => cell.value).join(' ').replace(/\s+/g, ' ').trim(),
      height: row.height,
      y: row.y,
    };
  });
}

function headlineOf(rows, pageHeight) {
  const top = rows.filter((row) => row.y > pageHeight * 0.6);
  const pool = top.length ? top : rows;
  let best = null;
  for (const row of pool.slice(0, 6)) {
    if (!best || row.height > best.height) best = row;
  }
  return best ? best.text : '';
}

async function renderPage(page, scale) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport }).promise;
  return canvas;
}

/**
 * @returns {Promise<{pageCount:number, lines:string[], text:string, headline:string,
 *   ocr:{used:boolean, confidence:number}, thumb:string, chars:number}>}
 */
export async function extractDocument(bytes, { onProgress = () => {} } = {}) {
  const pdfjs = await loadPdfjs();
  const document = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, useSystemFonts: true }).promise;

  const pages = [];
  let chars = 0;

  for (let index = 1; index <= document.numPages; index += 1) {
    const page = await document.getPage(index);
    const content = await page.getTextContent();
    const rows = linesFromItems(content.items);
    const pageText = rows.map((row) => row.text).join('\n');
    chars += pageText.replace(/\s/g, '').length;
    const viewport = page.getViewport({ scale: 1 });
    pages.push({
      index,
      rows,
      text: pageText,
      headline: headlineOf(rows, viewport.height),
      page,
    });
  }

  let ocr = { used: false, confidence: 100 };
  let thumb = '';

  if (chars < MIN_TEXT_CHARS) {
    ocr = { used: true, confidence: 0 };
    const worker = await getOcrWorker((progress) => onProgress({ phase: 'ocr', progress }));
    let confidenceSum = 0;
    let pagesRead = 0;
    for (const entry of pages) {
      const canvas = await renderPage(entry.page, 2.2);
      const { data } = await worker.recognize(canvas);
      const text = String(data.text || '').replace(/\r/g, '');
      entry.text = text;
      entry.rows = text
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .map((line) => ({ text: line, height: 10 }));
      entry.headline = entry.rows.length ? entry.rows[0].text : '';
      confidenceSum += Number(data.confidence || 0);
      pagesRead += 1;
    }
    ocr.confidence = pagesRead ? confidenceSum / pagesRead : 0;
  }

  // A thumbnail of page 1, so the reviewer sees the document next to the decision.
  const firstPage = pages[0];
  if (firstPage) {
    const canvas = await renderPage(firstPage.page, 1.15);
    thumb = canvas.toDataURL('image/jpeg', 0.72);
  }

  const lines = pages.flatMap((entry) => entry.rows.map((row) => row.text)).filter(Boolean);
  const text = pages.map((entry) => entry.text).join('\n');

  return {
    pageCount: document.numPages,
    lines,
    text,
    headline: firstPage ? firstPage.headline : '',
    ocr,
    thumb,
    chars,
  };
}
