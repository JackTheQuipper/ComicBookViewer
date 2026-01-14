import * as pdfjsLib from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/+esm';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';

const pdfInput = document.getElementById('pdfInput');
const welcome = document.getElementById('welcome');
const reader = document.getElementById('reader');
const stageEl = document.querySelector('.stage');
const bookEl = document.getElementById('book');
const errorEl = document.getElementById('error');
const progressWrap = document.getElementById('progressWrap');
const progressFill = document.getElementById('progressFill');
const progressLabel = document.getElementById('progressLabel');
const progressHint = document.getElementById('progressHint');
const collectionEl = document.getElementById('collection');
const collectionListEl = document.getElementById('collectionList');
const effectModalEl = document.getElementById('effectModal');
const effectSelectEl = document.getElementById('effectSelect');
const effectCancelEl = document.getElementById('effectCancel');
const effectContinueEl = document.getElementById('effectContinue');
const backBtn = document.getElementById('backBtn');
const readerTitle = document.getElementById('readerTitle');
const fullscreenBtn = document.getElementById('fullscreenBtn');

function ensureEl(el, name) {
  if (!el) {
    throw new Error(`UI is missing required element: ${name}`);
  }
  return el;
}

try {
  ensureEl(pdfInput, 'pdfInput');
  ensureEl(welcome, 'welcome');
  ensureEl(reader, 'reader');
  ensureEl(stageEl, 'stage');
  ensureEl(bookEl, 'book');
  ensureEl(errorEl, 'error');
  ensureEl(progressWrap, 'progressWrap');
  ensureEl(collectionEl, 'collection');
  ensureEl(collectionListEl, 'collectionList');
  ensureEl(effectModalEl, 'effectModal');
  ensureEl(effectSelectEl, 'effectSelect');
  ensureEl(effectCancelEl, 'effectCancel');
  ensureEl(effectContinueEl, 'effectContinue');
  ensureEl(backBtn, 'backBtn');
  ensureEl(fullscreenBtn, 'fullscreenBtn');
} catch (e) {
  // If anything is missing, show a visible error and stop.
  const msg = String(e?.message || e);
  if (errorEl) {
    errorEl.textContent = msg;
    errorEl.hidden = false;
  }
  throw e;
}

let pageFlip = null;
let currentFileName = null;
let currentPageImages = null;
let currentEffectMode = 'low';
let resizeObserver = null;
let bookClickHandler = null;
let bookPointerDownHandler = null;
let bookPointerMoveHandler = null;
let bookPointerUpHandler = null;

const sessionCollection = [];
let sessionCollectionBytes = 0;

let pendingOpen = null;

function initUiState() {
  // Always start on home screen.
  welcome.hidden = false;
  reader.hidden = true;
  effectModalEl.hidden = true;
  setProgress(false);
  clearError();
  updateFullscreenButton();
}

function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = false;
}

function clearError() {
  errorEl.hidden = true;
  errorEl.textContent = '';
}

function setProgress(visible, pct = 0, label = 'Preparing…', hint = '') {
  progressWrap.hidden = !visible;
  progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  progressLabel.textContent = label;
  if (hint) progressHint.textContent = hint;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v));
}

function findFirstRenderablePage(pageImages) {
  for (const p of pageImages) {
    if (p && p.url && p.width && p.height) return p;
  }
  return pageImages[0];
}

function applyHalftoneEffect(canvas, effectMode) {
  if (effectMode === 'none') return canvas;

  // A fast, comic-like halftone approximation:
  // - downsample into a dot grid
  // - compute luminance
  // - draw CMY-ish dots back onto a new canvas
  // This is intentionally lightweight and runs client-side.

  const w = canvas.width;
  const h = canvas.height;

  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const octx = out.getContext('2d', { willReadFrequently: true });

  // Base paper + slight warm tone
  octx.fillStyle = '#f3efe6';
  octx.fillRect(0, 0, w, h);

  // Draw original
  octx.globalAlpha = 1;
  octx.drawImage(canvas, 0, 0);

  // Fetch pixels
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;

  // IMPORTANT: effect mapping
  // - low  => original stronger halftone
  // - high => newer crisper halftone
  const preset = effectMode === 'low'
    ? {
        gridDiv: 140,
        gridMin: 5,
        gridMax: 9,
        maxRMult: 0.82,
        dotAlpha: 0.75,
        tintMult: 0.45,
        grainAlpha: 0.12,
        grainCount: 1200,
      }
    : {
        gridDiv: 220,
        gridMin: 3,
        gridMax: 7,
        maxRMult: 0.68,
        dotAlpha: 0.42,
        tintMult: 0.36,
        grainAlpha: 0.07,
        grainCount: 700,
      };

  // Tunables
  const grid = clamp(Math.round(Math.min(w, h) / preset.gridDiv), preset.gridMin, preset.gridMax);
  const maxR = grid * preset.maxRMult;

  // Overlay dots on top with multiply-ish look
  octx.globalCompositeOperation = 'multiply';
  octx.globalAlpha = preset.dotAlpha;

  for (let y = 0; y < h; y += grid) {
    for (let x = 0; x < w; x += grid) {
      const ix = (y * w + x) * 4;
      const r = data[ix];
      const g = data[ix + 1];
      const b = data[ix + 2];

      // perceived luminance
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      const inv = 1 - lum;
      const radius = inv * maxR;

      if (radius <= 0.25) continue;

      // CMY-ish dot color based on channels
      // (This gives a more print-like feel than pure black dots.)
      const c = 255 - r;
      const m = 255 - g;
      const yel = 255 - b;

      // Normalize dot tint to avoid oversaturation
      const tintR = clamp((m + yel) * preset.tintMult, 0, 255);
      const tintG = clamp((c + yel) * preset.tintMult, 0, 255);
      const tintB = clamp((c + m) * preset.tintMult, 0, 255);

      octx.fillStyle = `rgb(${tintR | 0}, ${tintG | 0}, ${tintB | 0})`;
      octx.beginPath();
      octx.ellipse(x + grid * 0.5, y + grid * 0.5, radius, radius, 0, 0, Math.PI * 2);
      octx.fill();
    }
  }

  // Subtle print grain
  octx.globalCompositeOperation = 'overlay';
  octx.globalAlpha = preset.grainAlpha;
  octx.fillStyle = '#000';
  for (let i = 0; i < preset.grainCount; i++) {
    const gx = (Math.random() * w) | 0;
    const gy = (Math.random() * h) | 0;
    const s = Math.random() < 0.75 ? 1 : 2;
    octx.fillRect(gx, gy, s, s);
  }

  // Restore
  octx.globalCompositeOperation = 'source-over';
  octx.globalAlpha = 1;

  return out;
}

async function renderPdfToPageImagesFromBytes(bytes, effectMode) {
  const u8 = bytesToUint8(bytes);
  if (!u8 || u8.byteLength === 0) {
    throw new Error('Cannot access PDF (empty file). Please re-upload the file and try again.');
  }

  const loadingTask = pdfjsLib.getDocument({ data: u8 });
  const pdf = await loadingTask.promise;

  const numPages = pdf.numPages;

  // Performance knob: scale balances quality and processing time.
  // 1.4–1.8 is a good sweet spot for most screens.
  const targetScale = 1.6;

  const pageImages = [];

  for (let i = 1; i <= numPages; i++) {
    setProgress(true, (i - 1) / numPages * 100, `Rendering page ${i} of ${numPages}…`);

    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: targetScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);

    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    await page.render({ canvasContext: ctx, viewport }).promise;

    // Apply halftone after render
    if (effectMode === 'none') {
      setProgress(true, (i - 1) / numPages * 100, `Preparing page ${i} of ${numPages}…`);
    } else {
      setProgress(true, (i - 1) / numPages * 100, `Applying print effect ${i} of ${numPages}…`);
    }

    const processed = applyHalftoneEffect(canvas, effectMode);

    // Convert to blob URL (more memory-friendly than base64 for large images)
    const blob = await new Promise((resolve) => processed.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) {
      throw new Error('PDF rendered but image conversion failed.');
    }
    const url = URL.createObjectURL(blob);

    pageImages.push({ url, width: processed.width, height: processed.height, index: i });

    // Yield to keep UI responsive
    await sleep(0);
  }

  setProgress(true, 100, 'Finalizing reader…');

  return { pageImages, numPages };
}

async function renderPdfToPageImagesWithRetry(bytes, effectMode) {
  try {
    const result = await renderPdfToPageImagesFromBytes(bytes, effectMode);
    if (!result.pageImages || result.pageImages.length === 0) {
      throw new Error('PDF rendered no pages.');
    }
    return result;
  } catch (err) {
    // One retry for transient rendering issues
    try {
      const result2 = await renderPdfToPageImagesFromBytes(bytes, effectMode);
      if (!result2.pageImages || result2.pageImages.length === 0) {
        throw err;
      }
      return result2;
    } catch (_) {
      throw err;
    }
  }
}

function destroyPageFlip() {
  if (pageFlip) {
    try {
      pageFlip.destroy();
    } catch (_) {
      // ignore
    }
    pageFlip = null;
  }

  if (resizeObserver) {
    try {
      resizeObserver.disconnect();
    } catch (_) {
      // ignore
    }
    resizeObserver = null;
  }

  if (bookClickHandler) {
    try {
      // Must match capture phase used when adding.
      bookEl.removeEventListener('click', bookClickHandler, true);
    } catch (_) {
      // ignore
    }
    bookClickHandler = null;
  }

  if (bookPointerDownHandler) {
    try {
      bookEl.removeEventListener('pointerdown', bookPointerDownHandler, true);
    } catch (_) {
      // ignore
    }
    bookPointerDownHandler = null;
  }

  if (bookPointerMoveHandler) {
    try {
      bookEl.removeEventListener('pointermove', bookPointerMoveHandler, true);
    } catch (_) {
      // ignore
    }
    bookPointerMoveHandler = null;
  }

  if (bookPointerUpHandler) {
    try {
      bookEl.removeEventListener('pointerup', bookPointerUpHandler, true);
      bookEl.removeEventListener('pointercancel', bookPointerUpHandler, true);
    } catch (_) {
      // ignore
    }
    bookPointerUpHandler = null;
  }

  // Remove pages and revoke blobs
  const imgs = Array.from(bookEl.querySelectorAll('img[data-blob-url]'));
  for (const img of imgs) {
    const url = img.getAttribute('data-blob-url');
    if (url) URL.revokeObjectURL(url);
  }
  bookEl.innerHTML = '';
  currentPageImages = null;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function bytesToUint8(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function renderCollection() {
  // Collection is always visible by default; show empty state if no comics yet.
  collectionListEl.innerHTML = '';

  if (sessionCollection.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'collectionMeta';
    empty.textContent = 'No comics yet. Upload a PDF to start your collection.';
    collectionListEl.appendChild(empty);
    return;
  }

  for (const item of sessionCollection) {
    const card = document.createElement('div');
    card.className = 'collectionItem';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;

    const name = document.createElement('div');
    name.className = 'collectionName';
    name.textContent = item.name;

    const meta = document.createElement('div');
    meta.className = 'collectionMeta';
    meta.textContent = `${formatBytes(item.sizeBytes)} • ${item.numPages ? `${item.numPages} pages` : 'PDF'}`;

    card.appendChild(name);
    card.appendChild(meta);

    const open = () => promptEffectAndOpen(item);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') open();
    });

collectionListEl.appendChild(card);
}
}

function addToCollection(file, name, numPages = null) {
// Deprecated: collection now stores bytes, not File objects.
// Kept for backward compatibility in case something still calls it.
void file;
void name;
void numPages;
}

async function addBytesToCollection({ name, bytes, sizeBytes, numPages = null }) {
  const maxBytes = 250 * 1024 * 1024;
  if (sessionCollectionBytes + sizeBytes > maxBytes) {
    showError(`That PDF is too large to cache in this session. Current cached total is ${formatBytes(sessionCollectionBytes)}. Please exit/refresh and try again.`);
    return null;
  }

  const existing = sessionCollection.find((x) => x.name === name && x.sizeBytes === sizeBytes);
  if (existing) {
    // Always refresh bytes if provided (user may re-upload the same comic)
    if (bytes) existing.bytes = bytes;
    if (numPages && !existing.numPages) existing.numPages = numPages;
    renderCollection();
    return existing;
  }

  const item = { id: crypto.randomUUID(), name, bytes, sizeBytes, numPages };
  sessionCollection.push(item);
  sessionCollectionBytes += sizeBytes;
  renderCollection();
  return item;
}

function createPageEl(pageImage, opts = {}) {
  const page = document.createElement('div');
  page.className = opts.className ? `page ${opts.className}` : 'page';

  const inner = document.createElement('div');
  inner.className = 'pageInner';

  const img = document.createElement('img');
  img.alt = `Page ${pageImage.index}`;
  img.src = pageImage.url;
  img.setAttribute('data-blob-url', pageImage.url);

  inner.appendChild(img);
  page.appendChild(inner);
  return page;
}

function createBlankPageEl() {
  const page = document.createElement('div');
  page.className = 'page';

  const inner = document.createElement('div');
  inner.className = 'pageInner';
  page.appendChild(inner);

  return page;
}

function computeBookLayout(pageImages) {
  const first = findFirstRenderablePage(pageImages);
  const aspect = first.width / first.height;

  const stageRect = stageEl.getBoundingClientRect();
  let maxW = stageRect.width;
  let maxH = stageRect.height;

  // If the reader is currently hidden, stage can measure as 0x0. Fall back to viewport.
  if (maxW < 50 || maxH < 50) {
    maxW = window.innerWidth;
    // Reserve some space for the reader top/help rows.
    maxH = Math.max(200, window.innerHeight - 140);
  }

  // We always render as a spread (showCover: false). Spread aspect is ~2 * single-page aspect.
  const spreadAspect = aspect * 2;

  // Fit spread into available stage
  let spreadW = maxW;
  let spreadH = spreadW / spreadAspect;
  if (spreadH > maxH) {
    spreadH = maxH;
    spreadW = spreadH * spreadAspect;
  }

  const pageW = Math.floor(spreadW / 2);
  const pageH = Math.floor(spreadH);

  return {
    pageWidth: pageW,
    pageHeight: pageH,
    spreadWidth: Math.floor(spreadW),
    spreadHeight: Math.floor(spreadH),
  };
}

function applyBookLayout(pageImages) {
  const layout = computeBookLayout(pageImages);
  stageEl.style.setProperty('--book-w', `${layout.spreadWidth}px`);
  stageEl.style.setProperty('--book-h', `${layout.spreadHeight}px`);
  return layout;
}

function initReader(pageImages) {
  destroyPageFlip();
  currentPageImages = pageImages;

  // Suppress click-to-flip immediately after a drag release to prevent double flips.
  // (Mouseup after dragging can still produce a click.)
  let suppressClickUntil = 0;
  let pointerDown = false;
  let didDrag = false;
  let downX = 0;
  let downY = 0;

  // Create DOM pages
  for (let i = 0; i < pageImages.length; i++) {
    const p = pageImages[i];
    const isCover = i === 1;
    if (!p.url) {
      bookEl.appendChild(createBlankPageEl());
    } else {
      bookEl.appendChild(createPageEl(p, isCover ? { className: 'page--cover' } : {}));
    }
  }

  // Compute and apply layout so the viewer matches the uploaded page size/aspect.
  const { pageWidth, pageHeight } = applyBookLayout(pageImages);

  // eslint-disable-next-line no-undef
  pageFlip = new St.PageFlip(bookEl, {
    width: pageWidth,
    height: pageHeight,
    size: 'stretch',
    showCover: false,
    showPageCorners: false,
    mobileScrollSupport: false,
    maxShadowOpacity: 0.55,
    drawShadow: true,
    flippingTime: 650,
    useMouseEvents: true,
    swipeDistance: 22,
    clickEventForward: false,
    disableFlipByClick: true,
  });

  pageFlip.loadFromHTML(bookEl.querySelectorAll('.page'));

  // Improve "edge click" feel: only flip if click is near edges.
  // (st-pageflip already behaves well, but this makes it more like a book.)
  bookClickHandler = (e) => {
    if (!pageFlip) return;
    if (performance.now() < suppressClickUntil) return;
    const rect = bookEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const edge = rect.width * 0.18;
    // Only flip when clicking near edges; ignore clicks in the middle.
    if (x < edge) {
      e.preventDefault();
      e.stopPropagation();
      pageFlip.flipPrev();
    } else if (x > rect.width - edge) {
      e.preventDefault();
      e.stopPropagation();
      pageFlip.flipNext();
    }
  };
  // Capture phase so we can stop propagation before the library sees the click.
  bookEl.addEventListener('click', bookClickHandler, true);

  bookPointerDownHandler = (e) => {
    pointerDown = true;
    didDrag = false;
    downX = e.clientX;
    downY = e.clientY;
  };
  bookPointerMoveHandler = (e) => {
    if (!pointerDown) return;
    const dx = e.clientX - downX;
    const dy = e.clientY - downY;
    if ((dx * dx + dy * dy) > 36) didDrag = true; // >6px
  };
  bookPointerUpHandler = () => {
    if (pointerDown && didDrag) {
      suppressClickUntil = performance.now() + 350;
    }
    pointerDown = false;
  };
  // Pointer events cover mouse + touch.
  bookEl.addEventListener('pointerdown', bookPointerDownHandler, true);
  bookEl.addEventListener('pointermove', bookPointerMoveHandler, true);
  bookEl.addEventListener('pointerup', bookPointerUpHandler, true);
  bookEl.addEventListener('pointercancel', bookPointerUpHandler, true);

  // Keep size responsive
  resizeObserver = new ResizeObserver(() => {
    if (!pageFlip) return;
    const { pageWidth: w, pageHeight: h } = applyBookLayout(pageImages);
    pageFlip.updateFromHtml(bookEl.querySelectorAll('.page'));
    pageFlip.getSettings().width = w;
    pageFlip.getSettings().height = h;
    pageFlip.update();
  });
  resizeObserver.observe(stageEl);

  // Title
  readerTitle.textContent = currentFileName ? currentFileName : 'Reader';
}

async function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) {
      await reader.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  } catch (err) {
    showError(String(err?.message || err));
  }
}

function updateFullscreenButton() {
  fullscreenBtn.textContent = document.fullscreenElement ? 'Exit Fullscreen' : 'Fullscreen';
}

async function openComicFromFile(file, displayName, opts = {}) {
  clearError();

  if (!file) return;
  if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
    showError('Please upload a PDF file.');
    return;
  }

  const addToCollectionFlag = opts.addToCollection !== false;
  currentFileName = displayName || file.name;
  currentEffectMode = opts.effectMode || 'low';

  setProgress(true, 0, 'Loading PDF…', 'Rendering pages in your browser. Large PDFs can take a moment.');

  // Keep reader hidden during PDF rendering.
  reader.hidden = true;
  reader.style.visibility = '';

  let bytes;
  try {
    bytes = await file.arrayBuffer();
  } catch (_) {
    setProgress(false);
    showError('Cannot access PDF. Please re-upload the file and try again.');
    welcome.hidden = false;
    reader.hidden = true;
    reader.style.visibility = '';
    return;
  }

  if (!bytes || bytes.byteLength === 0) {
    setProgress(false);
    showError('Cannot access PDF (empty file). Please re-upload the file and try again.');
    welcome.hidden = false;
    reader.hidden = true;
    reader.style.visibility = '';
    return;
  }

  try {
    const { pageImages, numPages } = await renderPdfToPageImagesWithRetry(bytes, currentEffectMode);

    // To avoid cover-open re-centering jitter, we render as a consistent spread from the start.
    // We prepend a blank left page so the first real page (cover) sits on the right.
    pageImages.unshift({ url: null, width: pageImages[0].width, height: pageImages[0].height, index: 0 });

    // Ensure an even page count for spreads.
    if (pageImages.length % 2 === 1) {
      pageImages.push({ url: null, width: pageImages[0].width, height: pageImages[0].height, index: numPages + 1 });
    }

    if (addToCollectionFlag) {
      await addBytesToCollection({ name: currentFileName, bytes, sizeBytes: bytes.byteLength, numPages });
    }

    // We need the reader to be measurable before initializing PageFlip.
    // Temporarily unhide it but keep it invisible, then wait a frame.
    reader.hidden = false;
    reader.style.visibility = 'hidden';
    await new Promise((r) => requestAnimationFrame(() => r()));

    initReader(pageImages);

    // Reveal and switch views only after initReader succeeds
    reader.style.visibility = '';

    // Switch views only after initReader succeeds
    welcome.hidden = true;
    reader.hidden = false;

    setProgress(false);
  } catch (err) {
    console.error(err);
    setProgress(false);
    showError(String(err?.message || err));
    welcome.hidden = false;
    reader.hidden = true;
    reader.style.visibility = '';
  }
}

async function onUpload(file) {
  clearError();
  if (!file) return;
  if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
    showError('Please upload a PDF file.');
    return;
  }

  let bytes;
  try {
    bytes = await file.arrayBuffer();
  } catch (_) {
    showError('Cannot access PDF. Please re-upload the file and try again.');
    return;
  }

  if (!bytes || bytes.byteLength === 0) {
    showError('Cannot access PDF (empty file). Please re-upload the file and try again.');
    return;
  }

  // Add to collection immediately (bytes cached); user chooses print effect when they open it.
  await addBytesToCollection({ name: file.name, bytes, sizeBytes: bytes.byteLength, numPages: null });
  pdfInput.value = '';
}

function showEffectModal() {
  effectModalEl.hidden = false;
}

function hideEffectModal() {
  effectModalEl.hidden = true;
  pendingOpen = null;
}

function promptEffectAndOpen(item) {
  pendingOpen = item;
  // Default to Low (current)
  effectSelectEl.value = 'low';
  showEffectModal();
}

async function openComicFromCollectionItem(item, effectMode) {
  clearError();
  if (!item) {
    showError('Cannot access PDF. Please re-upload the file and try again.');
    return;
  }

  // Backward compatibility: if an older session item stored `file` instead of bytes, convert it once.
  if ((!item.bytes || item.bytes.byteLength === 0) && item.file) {
    try {
      item.bytes = await item.file.arrayBuffer();
      item.sizeBytes = item.sizeBytes || item.bytes.byteLength || item.file.size;
      renderCollection();
    } catch (_) {
      // ignore; handled below
    }
  }

  if (!item.bytes || item.bytes.byteLength === 0) {
    showError('Cannot access PDF. Please re-upload the file and try again.');
    return;
  }

  currentFileName = item.name;
  currentEffectMode = effectMode || 'low';
  setProgress(true, 0, 'Loading PDF…', 'Rendering pages in your browser. Large PDFs can take a moment.');

  // Keep reader hidden during PDF rendering.
  reader.hidden = true;
  reader.style.visibility = '';

  try {
    const { pageImages, numPages } = await renderPdfToPageImagesWithRetry(item.bytes, currentEffectMode);

    // Update metadata once we know pages
    if (numPages && !item.numPages) {
      item.numPages = numPages;
      renderCollection();
    }

    pageImages.unshift({ url: null, width: pageImages[0].width, height: pageImages[0].height, index: 0 });
    if (pageImages.length % 2 === 1) {
      pageImages.push({ url: null, width: pageImages[0].width, height: pageImages[0].height, index: numPages + 1 });
    }

    // Make reader measurable
    reader.hidden = false;
    reader.style.visibility = 'hidden';
    await new Promise((r) => requestAnimationFrame(() => r()));

    initReader(pageImages);

    reader.style.visibility = '';
    welcome.hidden = true;
    reader.hidden = false;
    setProgress(false);
  } catch (err) {
    console.error(err);
    setProgress(false);
    showError(String(err?.message || err));
    welcome.hidden = false;
    reader.hidden = true;
    reader.style.visibility = '';
  }
}

function exitReader() {
  if (document.fullscreenElement) {
    try {
      document.exitFullscreen();
    } catch (_) {
      // ignore
    }
  }

  destroyPageFlip();
  reader.hidden = true;
  welcome.hidden = false;
  setProgress(false);
  clearError();
  pdfInput.value = '';
  updateFullscreenButton();
  renderCollection();
}

pdfInput.addEventListener('change', () => {
  const file = pdfInput.files && pdfInput.files[0];
  onUpload(file);
});

backBtn.addEventListener('click', () => {
  exitReader();
});

fullscreenBtn.addEventListener('click', () => {
  toggleFullscreen();
});

document.addEventListener('fullscreenchange', () => {
  updateFullscreenButton();
  if (!pageFlip) return;
  try {
    if (currentPageImages) {
      const { pageWidth: w, pageHeight: h } = applyBookLayout(currentPageImages);
      pageFlip.getSettings().width = w;
      pageFlip.getSettings().height = h;
    }
    pageFlip.update();
  } catch (_) {
    // ignore
  }
});

updateFullscreenButton();
renderCollection();
initUiState();

effectModalEl.addEventListener('click', (e) => {
  const t = e.target;
  if (t && t.dataset && t.dataset.close === 'true') hideEffectModal();
});

effectCancelEl.addEventListener('click', () => {
  hideEffectModal();
});

effectContinueEl.addEventListener('click', async () => {
  if (!pendingOpen) {
    hideEffectModal();
    return;
  }
  const mode = effectSelectEl.value;
  const item = pendingOpen;
  hideEffectModal();
  await openComicFromCollectionItem(item, mode);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !effectModalEl.hidden) {
    hideEffectModal();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft' && !reader.hidden && pageFlip) {
    e.preventDefault();
    pageFlip.flipPrev();
  }
  if (e.key === 'ArrowRight' && !reader.hidden && pageFlip) {
    e.preventDefault();
    pageFlip.flipNext();
  }
});
