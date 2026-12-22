'use strict';

/* Reads the amount from a payment screenshot, inside the browser. The picture is never uploaded.

   A general page scan misses or misreads the amount: payment apps print it very large, and the
   text reader does not know the rupee sign (it turns it into a 2 or a 7). So this
   1. splits the picture into lines of text,
   2. finds rupee signs by their shape and blanks them out,
   3. reads only the likeliest lines, and takes the number next to the rupee sign. */

const TESSERACT = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const TESSERACT_HASH = 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F';
let tesseractLoad;

function loadTesseract() {
  tesseractLoad ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    Object.assign(script, { src: TESSERACT, integrity: TESSERACT_HASH, crossOrigin: 'anonymous', onload: resolve });
    script.onerror = () => { tesseractLoad = null; script.remove(); reject(new Error('offline')); };
    document.head.append(script);
  });
  return tesseractLoad;
}

// Start and end of each stretch where test(i) is true.
function runs(length, test) {
  const found = [];
  let start = -1;
  for (let i = 0; i <= length; i++) {
    const on = i < length && test(i);
    if (on && start < 0) start = i;
    if (!on && start >= 0) { found.push([start, i]); start = -1; }
  }
  return found;
}

// How far each pixel is from its row's background colour, so dark and light screens look the same.
function contrastMap(canvas) {
  const { width: w, height: h } = canvas;
  const px = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const diff = new Uint8Array(w * h);
  const grey = new Uint8Array(w);
  for (let y = 0; y < h; y++) {
    const count = new Uint16Array(32);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      grey[x] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
      count[grey[x] >> 3]++;
    }
    const back = count.indexOf(Math.max(...count)) * 8 + 4;
    for (let x = 0; x < w; x++) diff[y * w + x] = Math.min(255, Math.max(0, Math.abs(grey[x] - back) - 8) * 1.6);
  }
  // Long vertical edges, such as card borders, would join separate lines together.
  for (let x = 0; x < w; x++) {
    let ink = 0;
    for (let y = 0; y < h; y++) if (diff[y * w + x] > 80) ink++;
    if (ink > h * 0.4) for (let y = 0; y < h; y++) diff[y * w + x] = 0;
  }
  return { diff, w, h };
}

// A rupee sign has two separate bars across its top part. No digit or capital letter does.
function isRupee({ diff, w }, x0, x1, top, bottom) {
  const ink = (x, y) => diff[y * w + x] > 80;
  const rows = runs(bottom - top, (r) => { for (let x = x0; x < x1; x++) if (ink(x, top + r)) return true; return false; });
  if (!rows.length) return false;
  const y0 = top + rows[0][0];
  const height = top + rows.at(-1)[1] - y0;
  const width = x1 - x0;
  if (height < 10 || width < height * 0.35 || width > height * 1.1) return false;
  const bars = runs(height, (r) => { let n = 0; for (let x = x0; x < x1; x++) if (ink(x, y0 + r)) n++; return n >= width * 0.72; });
  return bars.filter(([a, b]) => (a + b) / 2 < height * 0.42 && b - a < height * 0.2).length === 2;
}

function findLines(map) {
  const { diff, w, h } = map;
  const rowHasInk = (y) => { let n = 0; for (let x = 0; x < w; x++) if (diff[y * w + x] > 80 && ++n > 1) return true; return false; };
  return runs(h, rowHasInk).filter(([a, b]) => b - a >= 10 && b - a <= h * 0.15).map(([top, bottom]) => {
    const glyphs = runs(w, (x) => { for (let y = top; y < bottom; y++) if (diff[y * w + x] > 80) return true; return false; });
    // A rupee sign starts a word, so there is a gap before it. This rules out digits inside a number.
    const rupees = glyphs.filter(([a, b], i) => (i === 0 || a - glyphs[i - 1][1] > (bottom - top) * 0.2) && isRupee(map, a, b, top, bottom));
    return { top, bottom, height: bottom - top, left: glyphs[0]?.[0] ?? 0, right: glyphs.at(-1)?.[1] ?? 0, rupees };
  });
}

// One line as clean dark text on white, without its rupee signs.
function lineCanvas({ diff, w }, line) {
  const pad = Math.ceil(line.height * 0.5);
  const raw = document.createElement('canvas');
  raw.width = line.right - line.left + pad * 2;
  raw.height = line.height + pad * 2;
  const ctx = raw.getContext('2d');
  const image = ctx.createImageData(raw.width, raw.height);
  image.data.fill(255);
  for (let y = 0; y < line.height; y++) {
    for (let x = line.left; x < line.right; x++) {
      if (line.rupees.some(([a, b]) => x >= a - 1 && x <= b)) continue;
      const i = ((y + pad) * raw.width + x - line.left + pad) * 4;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = 255 - diff[(line.top + y) * w + x];
    }
  }
  ctx.putImageData(image, 0, 0);
  const scale = 44 / line.height;
  const out = document.createElement('canvas');
  out.width = Math.round(raw.width * scale);
  out.height = Math.round(raw.height * scale);
  const outCtx = out.getContext('2d');
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(raw, 0, 0, out.width, out.height);
  return { canvas: out, toPage: (x) => x / scale - pad + line.left };
}

// The text of an amount such as "1,500", or null for dates, times and long reference numbers.
function amountText(word) {
  const match = word.match(/^(?:rs\.?|inr)?(\d[\d,]*(?:\.\d{1,2})?)(?:\/-)?[.,]?$/i);
  if (!match) return null;
  const number = match[1].replace(/,+$/, '');
  if (number.replace(/\D/g, '').length > 8) return null;
  if (number.includes(',') && !/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(number)) return null;
  return number;
}

function amountInLine(words, line, toPage, usualHeight) {
  const list = words.map((w, i) => ({
    number: amountText(w.text), x: toPage(w.bbox.x0),
    marked: /^(rs\.?|inr)\d/i.test(w.text) || /^(rs\.?|inr)$/i.test(words[i - 1]?.text || '')
  })).filter((w) => w.number);
  for (const [, end] of line.rupees) {
    const next = list.find((w) => w.x > end - line.height * 0.3 && w.x < end + line.height * 1.2);
    if (next) return next.number;
  }
  const marked = list.find((w) => w.marked);
  if (marked) return marked.number;
  // No currency sign: only trust a number that stands alone in clearly larger print.
  return words.length === 1 && list.length === 1 && line.height > usualHeight * 1.6 ? list[0].number : null;
}

// Returns the amount as text, or null if none was found.
async function readAmount(canvas) {
  await loadTesseract();
  const map = contrastMap(canvas);
  const lines = findLines(map);
  const heights = lines.map((l) => l.height).sort((a, b) => a - b);
  const usualHeight = heights[heights.length >> 1] || 0;
  lines.sort((a, b) => !!b.rupees.length - !!a.rupees.length || b.height - a.height);

  const worker = await Tesseract.createWorker('eng');
  try {
    await worker.setParameters({ tessedit_pageseg_mode: '7' }); // one line of text
    for (const line of lines.slice(0, 12)) {
      const { canvas: picture, toPage } = lineCanvas(map, line);
      const { data } = await worker.recognize(picture);
      const number = amountInLine(data.words, line, toPage, usualHeight);
      if (number) return number;
    }
    return null;
  } finally { worker.terminate(); }
}
