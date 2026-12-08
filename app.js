(() => {
  'use strict';

  /* ==========================================================================
     1. INDEXEDDB PERSISTENCE (Light metadata + separate JPEG variant blobs)
     ========================================================================== */

  const DB_NAME = 'ScanLotesDB';
  const DB_VERSION = 1;
  const STORE_PAGES = 'pages';
  const STORE_BLOBS = 'pageBlobs';
  const PROFILE_KEYS = ['alto', 'basico', 'baixo'];

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_PAGES)) {
          const pageStore = db.createObjectStore(STORE_PAGES, { keyPath: 'id' });
          pageStore.createIndex('order', 'order', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        dbPromise = null;
        reject(request.error || new Error('Falha ao abrir IndexedDB'));
      };
    });

    return dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Erro na transação IndexedDB'));
      tx.onabort = () => reject(tx.error || new Error('Transação IndexedDB abortada'));
    });
  }

  function reqPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function dbGetAllPages() {
    const db = await openDB();
    const tx = db.transaction(STORE_PAGES, 'readonly');
    const pages = await reqPromise(tx.objectStore(STORE_PAGES).getAll());
    pages.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return pages;
  }

  async function dbSavePage(pageMeta, variants) {
    const db = await openDB();
    const tx = db.transaction([STORE_PAGES, STORE_BLOBS], 'readwrite');
    const pageStore = tx.objectStore(STORE_PAGES);
    const blobStore = tx.objectStore(STORE_BLOBS);

    pageStore.put(pageMeta);
    for (const profile of PROFILE_KEYS) {
      if (variants[profile]) {
        blobStore.put({
          key: `${pageMeta.id}_${profile}`,
          pageId: pageMeta.id,
          profile,
          bytes: variants[profile]
        });
      }
    }

    await txDone(tx);
    return pageMeta;
  }

  async function dbGetPageVariantBytes(pageId, profile) {
    const db = await openDB();
    const tx = db.transaction(STORE_BLOBS, 'readonly');
    const rec = await reqPromise(tx.objectStore(STORE_BLOBS).get(`${pageId}_${profile}`));
    return rec ? rec.bytes : null;
  }

  async function dbUpdatePageRotation(pageId, rotation) {
    const db = await openDB();
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    const store = tx.objectStore(STORE_PAGES);
    const page = await reqPromise(store.get(pageId));
    if (page) {
      page.rotation = rotation;
      store.put(page);
    }
    await txDone(tx);
  }

  async function dbUpdatePagesOrder(orderedIds) {
    const db = await openDB();
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    const store = tx.objectStore(STORE_PAGES);

    for (let i = 0; i < orderedIds.length; i++) {
      const page = await reqPromise(store.get(orderedIds[i]));
      if (page) {
        page.order = i;
        store.put(page);
      }
    }

    await txDone(tx);
  }

  async function dbDeletePage(pageId) {
    const db = await openDB();
    const tx = db.transaction([STORE_PAGES, STORE_BLOBS], 'readwrite');
    const pageStore = tx.objectStore(STORE_PAGES);
    const blobStore = tx.objectStore(STORE_BLOBS);

    pageStore.delete(pageId);
    for (const profile of PROFILE_KEYS) {
      blobStore.delete(`${pageId}_${profile}`);
    }

    await txDone(tx);
  }

  async function dbClearAllPages() {
    const db = await openDB();
    const tx = db.transaction([STORE_PAGES, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_PAGES).clear();
    tx.objectStore(STORE_BLOBS).clear();
    await txDone(tx);
  }

  /* ==========================================================================
     2. CANVAS IMAGE PROCESSOR (3 Compression Profiles + Memory Cleanup)
     ========================================================================== */

  const COMPRESSION_PROFILES = {
    alto: {
      id: 'alto',
      label: 'Alto',
      maxSide: 1500,
      grayscale: true,
      contrast: 1.18,
      brightnessOffset: 4,
      quality: 0.62
    },
    basico: {
      id: 'basico',
      label: 'Básico',
      maxSide: 1800,
      grayscale: false,
      quality: 0.72
    },
    baixo: {
      id: 'baixo',
      label: 'Baixo',
      maxSide: 2200,
      grayscale: false,
      quality: 0.82
    }
  };

  const THUMB_MAX_SIDE = 360;
  const THUMB_QUALITY = 0.72;

  function releaseCanvas(canvas, ctx) {
    try {
      if (ctx && canvas.width > 0 && canvas.height > 0) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      canvas.width = 1;
      canvas.height = 1;
      canvas.width = 0;
      canvas.height = 0;
    } catch {
      // Ignore cleanup errors
    }
  }

  function fitDimensions(srcW, srcH, maxSide) {
    const longest = Math.max(srcW, srcH);
    if (longest <= maxSide) {
      return { width: Math.round(srcW), height: Math.round(srcH) };
    }
    const ratio = maxSide / longest;
    return {
      width: Math.max(1, Math.round(srcW * ratio)),
      height: Math.max(1, Math.round(srcH * ratio))
    };
  }

  function applyGrayscaleContrast(ctx, width, height, contrast, brightnessOffset) {
    const imageData = ctx.getImageData(0, 0, width, height);
    const data = imageData.data;
    const len = data.length;

    for (let i = 0; i < len; i += 4) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      let val = (lum - 128) * contrast + 128 + brightnessOffset;
      if (val < 0) val = 0;
      else if (val > 255) val = 255;
      const rounded = val | 0;
      data[i] = rounded;
      data[i + 1] = rounded;
      data[i + 2] = rounded;
    }

    ctx.putImageData(imageData, 0, 0);
  }

  function canvasToJpegUint8(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        async (blob) => {
          if (!blob) {
            reject(new Error('Falha ao codificar imagem JPEG'));
            return;
          }
          try {
            const buffer = await blob.arrayBuffer();
            resolve(new Uint8Array(buffer));
          } catch (err) {
            reject(err);
          }
        },
        'image/jpeg',
        quality
      );
    });
  }

  async function renderVariant(source, srcW, srcH, options) {
    const { width, height } = fitDimensions(srcW, srcH, options.maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d', {
      alpha: false,
      willReadFrequently: Boolean(options.grayscale)
    });

    if (!ctx) {
      releaseCanvas(canvas, null);
      throw new Error('Contexto Canvas 2D indisponível');
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);

    if (options.grayscale) {
      applyGrayscaleContrast(ctx, width, height, options.contrast, options.brightnessOffset);
    }

    try {
      const bytes = await canvasToJpegUint8(canvas, options.quality);
      return { bytes, width, height };
    } finally {
      releaseCanvas(canvas, ctx);
    }
  }

  async function decodeImageFile(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => bitmap.close()
        };
      } catch {
        // Fallback to HTMLImageElement below
      }
    }

    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Não foi possível ler a imagem selecionada'));
        el.src = objectUrl;
      });

      return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => URL.revokeObjectURL(objectUrl)
      };
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      throw err;
    }
  }

  async function processDrawable(source, srcW, srcH) {
    if (!srcW || !srcH) {
      throw new Error('Dimensões da imagem inválidas');
    }

    const masterDims = fitDimensions(srcW, srcH, COMPRESSION_PROFILES.baixo.maxSide);
    const masterCanvas = document.createElement('canvas');
    masterCanvas.width = masterDims.width;
    masterCanvas.height = masterDims.height;

    const masterCtx = masterCanvas.getContext('2d', { alpha: false });
    if (!masterCtx) {
      releaseCanvas(masterCanvas, null);
      throw new Error('Contexto Canvas 2D indisponível');
    }

    masterCtx.fillStyle = '#FFFFFF';
    masterCtx.fillRect(0, 0, masterDims.width, masterDims.height);
    masterCtx.imageSmoothingEnabled = true;
    masterCtx.imageSmoothingQuality = 'high';
    masterCtx.drawImage(source, 0, 0, masterDims.width, masterDims.height);

    try {
      const baixoBytes = await canvasToJpegUint8(masterCanvas, COMPRESSION_PROFILES.baixo.quality);
      const basicoRes = await renderVariant(masterCanvas, masterDims.width, masterDims.height, COMPRESSION_PROFILES.basico);
      const altoRes = await renderVariant(masterCanvas, masterDims.width, masterDims.height, COMPRESSION_PROFILES.alto);
      const thumbRes = await renderVariant(masterCanvas, masterDims.width, masterDims.height, {
        maxSide: THUMB_MAX_SIDE,
        grayscale: false,
        quality: THUMB_QUALITY
      });

      return {
        width: masterDims.width,
        height: masterDims.height,
        thumbBytes: thumbRes.bytes,
        variants: {
          alto: altoRes.bytes,
          basico: basicoRes.bytes,
          baixo: baixoBytes
        },
        sizes: {
          alto: altoRes.bytes.byteLength,
          basico: basicoRes.bytes.byteLength,
          baixo: baixoBytes.byteLength
        }
      };
    } finally {
      releaseCanvas(masterCanvas, masterCtx);
    }
  }

  function snapshotVideoFrame(videoEl) {
    const srcW = videoEl.videoWidth;
    const srcH = videoEl.videoHeight;
    if (!srcW || !srcH) {
      throw new Error('Câmera ainda inicializando');
    }

    const dims = fitDimensions(srcW, srcH, COMPRESSION_PROFILES.baixo.maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      releaseCanvas(canvas, null);
      throw new Error('Contexto Canvas 2D indisponível');
    }

    ctx.drawImage(videoEl, 0, 0, dims.width, dims.height);
    return { canvas, ctx, width: dims.width, height: dims.height };
  }

  async function processCapturedSnapshot(snapshot) {
    try {
      return await processDrawable(snapshot.canvas, snapshot.width, snapshot.height);
    } finally {
      releaseCanvas(snapshot.canvas, snapshot.ctx);
    }
  }

  async function processImageFile(file) {
    const decoded = await decodeImageFile(file);
    try {
      return await processDrawable(decoded.source, decoded.width, decoded.height);
    } finally {
      decoded.cleanup();
    }
  }

  function estimatePdfBytes(pages, profile) {
    if (!pages || pages.length === 0) return 0;
    let total = 4096;
    for (const page of pages) {
      const imgSize = page.sizes?.[profile] ?? 0;
      total += imgSize + 1350;
    }
    return total;
  }

  function formatMB(bytes) {
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(2).replace('.', ',')} MB`;
  }

  /* ==========================================================================
     3. PDF GENERATION (100% Local pdf-lib) & WEB SHARE API EXPORT
     ========================================================================== */

  const A4_LONG_EDGE_PT = 841.89;

  function getLocalDateStamp(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function sanitizeBatchFilename(name) {
    const cleaned = String(name || 'Lote_01')
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return cleaned || 'Lote_01';
  }

  function buildPdfFilename(batchName, date = new Date()) {
    return `${sanitizeBatchFilename(batchName)}_${getLocalDateStamp(date)}.pdf`;
  }

  async function generateBatchPdf({ pages, profile, batchName, onProgress }) {
    if (!window.PDFLib || !window.PDFLib.PDFDocument) {
      throw new Error('Biblioteca pdf-lib não carregada. Verifique sua conexão na primeira abertura.');
    }
    if (!pages || pages.length === 0) {
      throw new Error('Adicione ao menos uma página antes de gerar o PDF.');
    }

    const { PDFDocument, degrees } = window.PDFLib;
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle(batchName);
    pdfDoc.setCreator('ScanLotes PWA');
    pdfDoc.setProducer('pdf-lib');

    for (let i = 0; i < pages.length; i++) {
      const pageMeta = pages[i];
      if (typeof onProgress === 'function') {
        onProgress(i + 1, pages.length);
      }

      const jpgBytes = await dbGetPageVariantBytes(pageMeta.id, profile);
      if (!jpgBytes) {
        throw new Error(`Dados da página ${i + 1} não encontrados no armazenamento local.`);
      }

      const embeddedImg = await pdfDoc.embedJpg(jpgBytes);
      const imgW = embeddedImg.width;
      const imgH = embeddedImg.height;
      const rot = ((pageMeta.rotation || 0) % 360 + 360) % 360;

      const scale = A4_LONG_EDGE_PT / Math.max(imgW, imgH);
      const w = imgW * scale;
      const h = imgH * scale;

      if (rot === 90) {
        const pdfPage = pdfDoc.addPage([h, w]);
        pdfPage.drawImage(embeddedImg, {
          x: 0,
          y: w,
          width: w,
          height: h,
          rotate: degrees(-90)
        });
      } else if (rot === 180) {
        const pdfPage = pdfDoc.addPage([w, h]);
        pdfPage.drawImage(embeddedImg, {
          x: w,
          y: h,
          width: w,
          height: h,
          rotate: degrees(180)
        });
      } else if (rot === 270) {
        const pdfPage = pdfDoc.addPage([h, w]);
        pdfPage.drawImage(embeddedImg, {
          x: h,
          y: 0,
          width: w,
          height: h,
          rotate: degrees(90)
        });
      } else {
        const pdfPage = pdfDoc.addPage([w, h]);
        pdfPage.drawImage(embeddedImg, {
          x: 0,
          y: 0,
          width: w,
          height: h
        });
      }
    }

    const pdfBytes = await pdfDoc.save({ useObjectStreams: true });
    const filename = buildPdfFilename(batchName);
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const file = new File([blob], filename, { type: 'application/pdf' });

    return {
      file,
      blob,
      filename,
      sizeBytes: pdfBytes.byteLength
    };
  }

  function canUseNativeFileShare(file) {
    try {
      return (
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [file] })
      );
    } catch {
      return false;
    }
  }

  function triggerDirectDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  async function shareOrDownloadPdf({ file, blob, filename }) {
    if (canUseNativeFileShare(file)) {
      try {
        await navigator.share({
          files: [file],
          title: filename
        });
        return { status: 'shared' };
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { status: 'cancelled' };
        }
        if (err && err.name === 'NotAllowedError') {
          return { status: 'needs-gesture' };
        }
      }
    }

    triggerDirectDownload(blob, filename);
    return { status: 'downloaded' };
  }

  /* ==========================================================================
     4. CONTINUOUS CAMERA CONTROLLER (getUserMedia, Rear, 1920x1080, Torch)
     ========================================================================== */

  class ContinuousCamera {
    constructor(elements, callbacks) {
      this.el = elements;
      this.cb = callbacks;
      this.stream = null;
      this.videoTrack = null;
      this.torchSupported = false;
      this.torchOn = false;
      this.isOpen = false;
      this.isStarting = false;
      this._bindEvents();
    }

    _bindEvents() {
      this.el.closeBtn.addEventListener('click', () => this.close());
      this.el.doneBtn.addEventListener('click', () => this.close());
      this.el.shutterBtn.addEventListener('click', () => this.capture());
      this.el.torchBtn.addEventListener('click', () => this.toggleTorch());
      this.el.retryBtn.addEventListener('click', () => this._startStream());
      this.el.fallbackGalleryBtn.addEventListener('click', () => {
        this.close();
        this.cb.onFallbackGallery?.();
      });

      document.addEventListener('visibilitychange', () => {
        if (document.hidden && this.isOpen) {
          this._stopStream();
        } else if (!document.hidden && this.isOpen && !this.stream) {
          this._startStream();
        }
      });

      window.addEventListener('pagehide', () => {
        if (this.stream) this._stopStream();
      });
    }

    async open({ batchName, pageCount, lastThumbUrl }) {
      if (this.isOpen) return;
      this.isOpen = true;
      document.body.classList.add('no-scroll');
      this.el.overlay.hidden = false;
      this.el.errorBox.hidden = true;
      this.el.torchBtn.hidden = true;
      this.el.torchBtn.classList.remove('is-active');
      this.el.torchBtn.setAttribute('aria-pressed', 'false');

      this.updateHud({ batchName, pageCount, lastThumbUrl, animate: false });
      await this._startStream();
    }

    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      this._stopStream();
      this.el.overlay.hidden = true;
      document.body.classList.remove('no-scroll');
      this.cb.onClose?.();
    }

    updateHud({ batchName, pageCount, lastThumbUrl, animate = true }) {
      if (batchName !== undefined) {
        this.el.batchTag.textContent = batchName;
      }
      if (pageCount !== undefined) {
        this.el.pageCount.textContent = pageCount === 1 ? '1 página' : `${pageCount} páginas`;
        this.el.lastThumbNum.textContent = String(pageCount);
        if (animate) {
          this.el.counterPill.classList.remove('is-bump');
          void this.el.counterPill.offsetWidth;
          this.el.counterPill.classList.add('is-bump');
        }
      }
      if (lastThumbUrl) {
        this.el.lastThumbImg.src = lastThumbUrl;
        this.el.lastThumbWrap.hidden = false;
      } else if (pageCount === 0) {
        this.el.lastThumbWrap.hidden = true;
        this.el.lastThumbImg.removeAttribute('src');
      }
    }

    async _startStream() {
      if (this.isStarting) return;
      this.isStarting = true;
      this._stopStream();
      this.el.errorBox.hidden = true;
      this.el.shutterBtn.disabled = true;

      const video = this.el.video;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.setAttribute('muted', '');
      video.playsInline = true;
      video.muted = true;
      video.autoplay = true;

      try {
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
          throw new Error(
            window.isSecureContext
              ? 'Este navegador não suporta acesso direto à câmera.'
              : 'A câmera requer conexão segura (HTTPS) no iOS/Safari.'
          );
        }

        const stream = await this._requestRearCamera();
        if (!this.isOpen) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        this.stream = stream;
        this.videoTrack = stream.getVideoTracks()[0] || null;
        video.srcObject = stream;

        await video.play().catch(() => {});
        this._detectTorchSupport();
        this.el.shutterBtn.disabled = false;
      } catch (err) {
        this._showError(this._formatCameraError(err));
      } finally {
        this.isStarting = false;
      }
    }

    async _requestRearCamera() {
      const attempts = [
        {
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          }
        },
        {
          audio: false,
          video: { facingMode: 'environment' }
        },
        {
          audio: false,
          video: true
        }
      ];

      let lastError = null;
      for (const constraints of attempts) {
        try {
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (err) {
          lastError = err;
          if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
            throw err;
          }
        }
      }
      throw lastError || new Error('Câmera indisponível');
    }

    _detectTorchSupport() {
      this.torchSupported = false;
      this.torchOn = false;

      if (this.videoTrack && typeof this.videoTrack.getCapabilities === 'function') {
        try {
          const capabilities = this.videoTrack.getCapabilities();
          if (capabilities && capabilities.torch) {
            this.torchSupported = true;
          }
        } catch {
          this.torchSupported = false;
        }
      }

      this.el.torchBtn.hidden = !this.torchSupported;
      this.el.torchBtn.classList.remove('is-active');
      this.el.torchBtn.setAttribute('aria-pressed', 'false');
    }

    async toggleTorch() {
      if (!this.torchSupported || !this.videoTrack) return;
      const nextState = !this.torchOn;
      try {
        await this.videoTrack.applyConstraints({
          advanced: [{ torch: nextState }]
        });
        this.torchOn = nextState;
        this.el.torchBtn.classList.toggle('is-active', this.torchOn);
        this.el.torchBtn.setAttribute('aria-pressed', String(this.torchOn));
      } catch {
        this.cb.onError?.('Lanterna indisponível neste dispositivo.');
      }
    }

    capture() {
      if (!this.isOpen || !this.stream) return;
      const video = this.el.video;
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return;
      }

      this.el.shutterFlash.classList.remove('is-flashing');
      void this.el.shutterFlash.offsetWidth;
      this.el.shutterFlash.classList.add('is-flashing');

      if (typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(12);
        } catch {
          // Ignore on iOS Safari
        }
      }

      try {
        const snapshot = snapshotVideoFrame(video);
        this.cb.onCapture?.(snapshot);
      } catch (err) {
        this.cb.onError?.(err?.message || 'Não foi possível capturar o quadro.');
      }
    }

    _stopStream() {
      if (this.torchOn && this.videoTrack) {
        this.videoTrack.applyConstraints({ advanced: [{ torch: false }] }).catch(() => {});
      }
      this.torchOn = false;
      this.torchSupported = false;

      if (this.stream) {
        this.stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // Ignore stop errors
          }
        });
        this.stream = null;
      }
      this.videoTrack = null;

      if (this.el.video) {
        this.el.video.pause();
        this.el.video.srcObject = null;
      }
    }

    _showError(message) {
      this.el.errorMessage.textContent = message;
      this.el.errorBox.hidden = false;
      this.el.shutterBtn.disabled = true;
    }

    _formatCameraError(err) {
      if (!err) return 'Não foi possível iniciar a câmera.';
      switch (err.name) {
        case 'NotAllowedError':
        case 'PermissionDeniedError':
          return 'Permissão da câmera negada. Libere o acesso nas configurações do Safari ou importe fotos da galeria.';
        case 'NotFoundError':
        case 'DevicesNotFoundError':
          return 'Nenhuma câmera encontrada neste dispositivo. Use a opção Importar da Galeria.';
        case 'NotReadableError':
        case 'TrackStartError':
          return 'A câmera está sendo usada por outro aplicativo no momento.';
        default:
          return err.message || 'Não foi possível acessar a câmera traseira.';
      }
    }
  }

  /* ==========================================================================
     5. TOUCH & MOUSE DRAG-TO-REORDER FOR GRID
     ========================================================================== */

  function enableGridDragReorder(gridEl, { onReorder }) {
    let dragState = null;
    let autoScrollRaf = null;

    function clearHoldTimer() {
      if (dragState?.holdTimer) {
        clearTimeout(dragState.holdTimer);
        dragState.holdTimer = null;
      }
    }

    function stopAutoScroll() {
      if (autoScrollRaf) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
    }

    function runAutoScroll() {
      if (!dragState || !dragState.dragging) {
        stopAutoScroll();
        return;
      }
      const edge = 96;
      const vh = window.innerHeight;
      let delta = 0;

      if (dragState.clientY < edge) {
        delta = -Math.ceil(((edge - dragState.clientY) / edge) * 14);
      } else if (dragState.clientY > vh - edge - 140) {
        const dist = dragState.clientY - (vh - edge - 140);
        delta = Math.ceil(Math.min(1, dist / edge) * 14);
      }

      if (delta !== 0) {
        window.scrollBy(0, delta);
        updateTargetSlot(dragState.clientX, dragState.clientY);
      }
      autoScrollRaf = requestAnimationFrame(runAutoScroll);
    }

    function startDragging() {
      if (!dragState || dragState.dragging) return;
      const card = dragState.card;
      const rect = card.getBoundingClientRect();

      dragState.dragging = true;
      dragState.offsetX = dragState.clientX - rect.left;
      dragState.offsetY = dragState.clientY - rect.top;

      const ghost = card.cloneNode(true);
      ghost.classList.add('is-drag-ghost');
      ghost.style.width = `${rect.width}px`;
      ghost.style.height = `${rect.height}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      document.body.appendChild(ghost);
      dragState.ghost = ghost;

      card.classList.add('is-drag-placeholder');
      document.body.classList.add('no-scroll');

      if (typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(10);
        } catch {
          // Ignore on iOS
        }
      }

      runAutoScroll();
    }

    function updateTargetSlot(x, y) {
      if (!dragState || !dragState.dragging) return;
      const cards = Array.from(gridEl.querySelectorAll('.page-card'));
      let hovered = null;

      for (const c of cards) {
        if (c === dragState.card) continue;
        const r = c.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          hovered = { el: c, rect: r };
          break;
        }
      }

      if (!hovered) return;

      const allCards = Array.from(gridEl.children);
      const dragIdx = allCards.indexOf(dragState.card);
      const targetIdx = allCards.indexOf(hovered.el);
      if (dragIdx === -1 || targetIdx === -1 || dragIdx === targetIdx) return;

      if (dragIdx < targetIdx) {
        gridEl.insertBefore(dragState.card, hovered.el.nextSibling);
      } else {
        gridEl.insertBefore(dragState.card, hovered.el);
      }

      Array.from(gridEl.querySelectorAll('.page-card')).forEach((cardEl, index) => {
        const badge = cardEl.querySelector('.page-num-badge');
        if (badge) badge.textContent = String(index + 1);
      });
    }

    function finishDragging(cancelled = false) {
      if (!dragState) return;
      clearHoldTimer();
      stopAutoScroll();

      const wasDragging = dragState.dragging;
      const card = dragState.card;
      const initialOrder = dragState.initialOrder;

      if (dragState.ghost) {
        dragState.ghost.remove();
      }
      if (card) {
        card.classList.remove('is-drag-placeholder');
      }
      document.body.classList.remove('no-scroll');

      if (wasDragging) {
        gridEl.dataset.justDragged = '1';
        setTimeout(() => {
          delete gridEl.dataset.justDragged;
        }, 120);

        const newOrder = Array.from(gridEl.querySelectorAll('.page-card')).map(
          (el) => el.dataset.pageId
        );
        const changed =
          !cancelled &&
          newOrder.length === initialOrder.length &&
          newOrder.some((id, idx) => id !== initialOrder[idx]);

        if (changed) {
          onReorder?.(newOrder);
        }
      }

      dragState = null;
    }

    function onPointerDown(e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target.closest('.card-action-btn')) return;

      const card = e.target.closest('.page-card');
      if (!card || !gridEl.contains(card)) return;

      const isHandle = Boolean(e.target.closest('.page-drag-handle'));
      const initialOrder = Array.from(gridEl.querySelectorAll('.page-card')).map(
        (el) => el.dataset.pageId
      );

      if (initialOrder.length < 2) return;

      dragState = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        card,
        isHandle,
        startX: e.clientX,
        startY: e.clientY,
        clientX: e.clientX,
        clientY: e.clientY,
        offsetX: 0,
        offsetY: 0,
        dragging: false,
        ghost: null,
        holdTimer: null,
        initialOrder
      };

      if (isHandle) {
        e.preventDefault();
        startDragging();
      } else if (e.pointerType !== 'mouse') {
        dragState.holdTimer = setTimeout(() => {
          startDragging();
        }, 220);
      }
    }

    function onPointerMove(e) {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      dragState.clientX = e.clientX;
      dragState.clientY = e.clientY;

      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      const dist = Math.hypot(dx, dy);

      if (!dragState.dragging) {
        if (dragState.pointerType === 'mouse' && dist > 6) {
          startDragging();
        } else if (dragState.pointerType !== 'mouse' && dist > 8) {
          finishDragging(true);
          return;
        }
      }

      if (dragState && dragState.dragging) {
        e.preventDefault();
        if (dragState.ghost) {
          dragState.ghost.style.left = `${e.clientX - dragState.offsetX}px`;
          dragState.ghost.style.top = `${e.clientY - dragState.offsetY}px`;
        }
        updateTargetSlot(e.clientX, e.clientY);
      }
    }

    function onPointerUp(e) {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      finishDragging(false);
    }

    function onPointerCancel(e) {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      finishDragging(true);
    }

    function onTouchMoveGuard(e) {
      if (dragState && dragState.dragging) {
        e.preventDefault();
      }
    }

    gridEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onTouchMoveGuard, { passive: false });
  }

  /* ==========================================================================
     6. MAIN APPLICATION CONTROLLER
     ========================================================================== */

  const STORAGE_KEYS = {
    counter: 'scanlotes_batch_counter',
    batchName: 'scanlotes_current_batch_name',
    profile: 'scanlotes_compression_profile',
    history: 'scanlotes_daily_history'
  };

  const state = {
    batchCounter: 1,
    batchName: 'Lote_01',
    profile: 'basico',
    pages: [],
    history: [],
    thumbUrls: new Map(),
    queueCount: 0,
    queueTotal: 0,
    queuePromise: Promise.resolve(),
    isGeneratingPdf: false,
    lastExportedPdf: null,
    previewPageId: null,
    previewObjectUrl: null,
    resetConfirmArmed: false,
    resetConfirmTimer: null
  };

  const els = {
    batchNameInput: document.getElementById('batchNameInput'),
    historyBtn: document.getElementById('historyBtn'),
    historyCountBadge: document.getElementById('historyCountBadge'),

    emptyState: document.getElementById('emptyState'),
    gridSection: document.getElementById('gridSection'),
    pagesGrid: document.getElementById('pagesGrid'),

    heroCameraBtn: document.getElementById('heroCameraBtn'),
    heroGalleryBtn: document.getElementById('heroGalleryBtn'),
    quickCameraBtn: document.getElementById('quickCameraBtn'),
    quickGalleryBtn: document.getElementById('quickGalleryBtn'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    galleryInput: document.getElementById('galleryInput'),

    pageCountText: document.getElementById('pageCountText'),
    processingPill: document.getElementById('processingPill'),
    processingPillText: document.getElementById('processingPillText'),
    compressionCards: Array.from(document.querySelectorAll('.compression-card')),
    sizeLabels: {
      alto: document.querySelector('[data-size-for="alto"]'),
      basico: document.querySelector('[data-size-for="basico"]'),
      baixo: document.querySelector('[data-size-for="baixo"]')
    },
    generatePdfBtn: document.getElementById('generatePdfBtn'),
    generateBtnIcon: document.getElementById('generateBtnIcon'),
    generateBtnSpinner: document.getElementById('generateBtnSpinner'),
    generateBtnLabel: document.getElementById('generateBtnLabel'),

    clearBatchModal: document.getElementById('clearBatchModal'),
    clearBatchSummary: document.getElementById('clearBatchSummary'),
    clearAndNextBatchBtn: document.getElementById('clearAndNextBatchBtn'),
    clearAndNextBatchLabel: document.getElementById('clearAndNextBatchLabel'),
    clearPagesOnlyBtn: document.getElementById('clearPagesOnlyBtn'),
    cancelClearBatchBtn: document.getElementById('cancelClearBatchBtn'),

    postExportModal: document.getElementById('postExportModal'),
    postExportSummary: document.getElementById('postExportSummary'),
    startNextBatchBtn: document.getElementById('startNextBatchBtn'),
    keepCurrentBatchBtn: document.getElementById('keepCurrentBatchBtn'),

    shareReadyModal: document.getElementById('shareReadyModal'),
    shareReadySummary: document.getElementById('shareReadySummary'),
    shareReadyNativeBtn: document.getElementById('shareReadyNativeBtn'),
    shareReadyDownloadBtn: document.getElementById('shareReadyDownloadBtn'),
    shareReadyCancelBtn: document.getElementById('shareReadyCancelBtn'),

    historyModal: document.getElementById('historyModal'),
    historyDateSubtitle: document.getElementById('historyDateSubtitle'),
    historyList: document.getElementById('historyList'),
    closeHistoryBtn: document.getElementById('closeHistoryBtn'),
    counterNextPreview: document.getElementById('counterNextPreview'),
    resetCounterBtn: document.getElementById('resetCounterBtn'),

    previewModal: document.getElementById('previewModal'),
    previewTitle: document.getElementById('previewTitle'),
    previewImg: document.getElementById('previewImg'),
    previewCloseBtn: document.getElementById('previewCloseBtn'),
    previewRotateBtn: document.getElementById('previewRotateBtn'),
    previewDeleteBtn: document.getElementById('previewDeleteBtn'),

    toast: document.getElementById('toast')
  };

  const camera = new ContinuousCamera(
    {
      overlay: document.getElementById('cameraOverlay'),
      video: document.getElementById('cameraVideo'),
      shutterFlash: document.getElementById('shutterFlash'),
      closeBtn: document.getElementById('cameraCloseBtn'),
      doneBtn: document.getElementById('cameraDoneBtn'),
      shutterBtn: document.getElementById('shutterBtn'),
      torchBtn: document.getElementById('cameraTorchBtn'),
      counterPill: document.getElementById('cameraCounterPill'),
      batchTag: document.getElementById('cameraBatchTag'),
      pageCount: document.getElementById('cameraPageCount'),
      lastThumbWrap: document.getElementById('cameraLastThumbWrap'),
      lastThumbImg: document.getElementById('cameraLastThumbImg'),
      lastThumbNum: document.getElementById('cameraLastThumbNum'),
      errorBox: document.getElementById('cameraErrorBox'),
      errorMessage: document.getElementById('cameraErrorMessage'),
      retryBtn: document.getElementById('cameraRetryBtn'),
      fallbackGalleryBtn: document.getElementById('cameraFallbackGalleryBtn')
    },
    {
      onCapture: (snapshot) => handleCameraSnapshot(snapshot),
      onError: (msg) => showToast(msg),
      onFallbackGallery: () => openGalleryPicker(),
      onClose: () => {}
    }
  );

  let toastTimer = null;

  function formatBatchName(counter) {
    return `Lote_${String(Math.max(1, counter)).padStart(2, '0')}`;
  }

  function generateId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `pg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function formatTimeHHMM(date = new Date()) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function showToast(message, durationMs = 2400) {
    if (toastTimer) clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, durationMs);
  }

  function loadLocalSettings() {
    try {
      const savedCounter = parseInt(localStorage.getItem(STORAGE_KEYS.counter) || '1', 10);
      state.batchCounter = Number.isFinite(savedCounter) && savedCounter >= 1 ? savedCounter : 1;

      const savedName = localStorage.getItem(STORAGE_KEYS.batchName);
      state.batchName = savedName && savedName.trim() ? savedName.trim() : formatBatchName(state.batchCounter);

      const savedProfile = localStorage.getItem(STORAGE_KEYS.profile);
      if (savedProfile && COMPRESSION_PROFILES[savedProfile]) {
        state.profile = savedProfile;
      }

      const rawHistory = localStorage.getItem(STORAGE_KEYS.history);
      if (rawHistory) {
        const parsed = JSON.parse(rawHistory);
        if (Array.isArray(parsed)) {
          state.history = parsed;
        }
      }
    } catch {
      // Clean defaults
    }
  }

  function persistBatchMeta() {
    try {
      localStorage.setItem(STORAGE_KEYS.counter, String(state.batchCounter));
      localStorage.setItem(STORAGE_KEYS.batchName, state.batchName);
    } catch {
      // Ignore
    }
  }

  function persistProfile() {
    try {
      localStorage.setItem(STORAGE_KEYS.profile, state.profile);
    } catch {
      // Ignore
    }
  }

  function persistHistory() {
    try {
      state.history = state.history.slice(0, 150);
      localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.history));
    } catch {
      // Ignore
    }
  }

  function getTodayHistory() {
    const today = getLocalDateStamp();
    return state.history.filter((entry) => entry.date === today);
  }

  function getOrCreateThumbUrl(page) {
    if (state.thumbUrls.has(page.id)) {
      return state.thumbUrls.get(page.id);
    }
    const blob = new Blob([page.thumbBytes], { type: 'image/jpeg' });
    const url = URL.createObjectURL(blob);
    state.thumbUrls.set(page.id, url);
    return url;
  }

  function revokeThumbUrl(pageId) {
    const url = state.thumbUrls.get(pageId);
    if (url) {
      URL.revokeObjectURL(url);
      state.thumbUrls.delete(pageId);
    }
  }

  function revokeAllThumbUrls() {
    for (const url of state.thumbUrls.values()) {
      URL.revokeObjectURL(url);
    }
    state.thumbUrls.clear();
  }

  function renderBatchHeader() {
    if (document.activeElement !== els.batchNameInput) {
      els.batchNameInput.value = state.batchName;
    }
    const todayCount = getTodayHistory().length;
    els.historyCountBadge.textContent = String(todayCount);
    els.historyCountBadge.hidden = todayCount === 0;
  }

  function renderCompressionCards() {
    for (const card of els.compressionCards) {
      const profileId = card.dataset.profile;
      const selected = profileId === state.profile;
      card.classList.toggle('is-selected', selected);
      card.setAttribute('aria-checked', String(selected));
    }

    for (const profileId of PROFILE_KEYS) {
      const estBytes = estimatePdfBytes(state.pages, profileId);
      const labelEl = els.sizeLabels[profileId];
      if (labelEl) {
        labelEl.textContent = formatMB(estBytes);
      }
    }

    els.pagesGrid.classList.toggle('is-grayscale-preview', state.profile === 'alto');
  }

  function renderDockStatus() {
    const count = state.pages.length;
    els.pageCountText.textContent = count === 1 ? '1 página' : `${count} páginas`;

    if (state.queueCount > 0) {
      const done = Math.max(0, state.queueTotal - state.queueCount);
      els.processingPill.hidden = false;
      els.processingPillText.textContent =
        state.queueTotal > 1 ? `Processando ${done + 1}/${state.queueTotal}…` : 'Processando…';
    } else {
      els.processingPill.hidden = true;
    }

    els.generatePdfBtn.disabled = count === 0 || state.queueCount > 0 || state.isGeneratingPdf;
    if (els.clearAllBtn) {
      els.clearAllBtn.disabled = count === 0 || state.queueCount > 0 || state.isGeneratingPdf;
    }
    renderCompressionCards();
  }

  function createPageCardElement(page, index) {
    const num = index + 1;
    const card = document.createElement('article');
    card.className = 'page-card';
    card.dataset.pageId = page.id;
    card.setAttribute('role', 'listitem');

    const thumbUrl = getOrCreateThumbUrl(page);
    const rot = page.rotation || 0;

    card.innerHTML = `
      <div class="page-thumb-frame" data-action="preview" role="button" tabindex="0" aria-label="Visualizar página ${num}">
        <span class="page-num-badge">${num}</span>
        <button class="page-drag-handle" type="button" aria-label="Arrastar página ${num} para reordenar" title="Arrastar para reordenar">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/>
            <circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/>
            <circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>
          </svg>
        </button>
        <img class="page-thumb-img" src="${thumbUrl}" alt="Página ${num}" loading="lazy" decoding="async" data-rot="${rot}" style="transform: rotate(${rot}deg);">
      </div>
      <div class="page-card-actions">
        <button class="card-action-btn" type="button" data-action="rotate" aria-label="Girar página ${num} em 90 graus" title="Girar 90°">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-3-6.7L21 8"/>
            <path d="M21 3v5h-5"/>
          </svg>
          <span>Girar</span>
        </button>
        <button class="card-action-btn is-danger" type="button" data-action="delete" aria-label="Excluir página ${num}" title="Excluir página">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>
            <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
          </svg>
          <span>Excluir</span>
        </button>
      </div>
    `;

    return card;
  }

  function renderWorkspace() {
    const hasPages = state.pages.length > 0;
    els.emptyState.hidden = hasPages;
    els.gridSection.hidden = !hasPages;

    els.pagesGrid.textContent = '';
    if (hasPages) {
      const frag = document.createDocumentFragment();
      state.pages.forEach((page, index) => {
        frag.appendChild(createPageCardElement(page, index));
      });
      els.pagesGrid.appendChild(frag);
    }

    renderDockStatus();
  }

  function appendSingleCardToWorkspace(page) {
    const isFirst = state.pages.length === 1;
    els.emptyState.hidden = true;
    els.gridSection.hidden = false;

    if (isFirst) {
      els.pagesGrid.textContent = '';
    }

    const card = createPageCardElement(page, state.pages.length - 1);
    els.pagesGrid.appendChild(card);
    renderDockStatus();
  }

  function syncCardNumbers() {
    Array.from(els.pagesGrid.querySelectorAll('.page-card')).forEach((card, index) => {
      const num = index + 1;
      const badge = card.querySelector('.page-num-badge');
      if (badge) badge.textContent = String(num);

      const frame = card.querySelector('.page-thumb-frame');
      if (frame) frame.setAttribute('aria-label', `Visualizar página ${num}`);

      const handle = card.querySelector('.page-drag-handle');
      if (handle) handle.setAttribute('aria-label', `Arrastar página ${num} para reordenar`);

      const img = card.querySelector('.page-thumb-img');
      if (img) img.alt = `Página ${num}`;

      const rotateBtn = card.querySelector('[data-action="rotate"]');
      if (rotateBtn) rotateBtn.setAttribute('aria-label', `Girar página ${num} em 90 graus`);

      const deleteBtn = card.querySelector('[data-action="delete"]');
      if (deleteBtn) deleteBtn.setAttribute('aria-label', `Excluir página ${num}`);
    });
  }

  function enqueueProcessingTask(taskFn) {
    if (state.queueCount === 0) {
      state.queueTotal = 0;
    }
    state.queueCount += 1;
    state.queueTotal += 1;
    renderDockStatus();

    state.queuePromise = state.queuePromise.then(async () => {
      try {
        await taskFn();
      } catch (err) {
        console.error('Erro ao processar imagem:', err);
        showToast(err?.message || 'Erro ao processar uma imagem.');
      } finally {
        state.queueCount = Math.max(0, state.queueCount - 1);
        if (state.queueCount === 0) {
          state.queueTotal = 0;
        }
        renderDockStatus();
      }
    });

    return state.queuePromise;
  }

  async function persistProcessedImage(processed) {
    const nextOrder = state.pages.length;
    const pageMeta = {
      id: generateId(),
      order: nextOrder,
      createdAt: Date.now(),
      rotation: 0,
      width: processed.width,
      height: processed.height,
      thumbBytes: processed.thumbBytes,
      sizes: processed.sizes
    };

    await dbSavePage(pageMeta, processed.variants);
    state.pages.push(pageMeta);
    appendSingleCardToWorkspace(pageMeta);

    const thumbUrl = getOrCreateThumbUrl(pageMeta);
    if (camera.isOpen) {
      camera.updateHud({
        pageCount: state.pages.length + Math.max(0, state.queueCount - 1),
        lastThumbUrl: thumbUrl,
        animate: false
      });
    }
  }

  function handleCameraSnapshot(snapshot) {
    const optimisticCount = state.pages.length + state.queueCount + 1;
    camera.updateHud({ pageCount: optimisticCount, animate: true });

    enqueueProcessingTask(async () => {
      const processed = await processCapturedSnapshot(snapshot);
      await persistProcessedImage(processed);
    });
  }

  function openGalleryPicker() {
    els.galleryInput.value = '';
    els.galleryInput.click();
  }

  function handleGalleryFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) =>
      f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(f.name)
    );
    if (files.length === 0) return;

    for (const file of files) {
      enqueueProcessingTask(async () => {
        const processed = await processImageFile(file);
        await persistProcessedImage(processed);
      });
    }
  }

  async function rotatePageById(pageId) {
    const page = state.pages.find((p) => p.id === pageId);
    if (!page) return;

    page.rotation = ((page.rotation || 0) + 90) % 360;
    await dbUpdatePageRotation(pageId, page.rotation);

    const card = els.pagesGrid.querySelector(`.page-card[data-page-id="${CSS.escape(pageId)}"]`);
    if (card) {
      const img = card.querySelector('.page-thumb-img');
      if (img) {
        img.dataset.rot = String(page.rotation);
        img.style.transform = `rotate(${page.rotation}deg)`;
      }
    }

    if (state.previewPageId === pageId) {
      els.previewImg.style.transform = `rotate(${page.rotation}deg)`;
    }
  }

  async function deletePageById(pageId) {
    const idx = state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;

    state.pages.splice(idx, 1);
    revokeThumbUrl(pageId);
    await dbDeletePage(pageId);
    await dbUpdatePagesOrder(state.pages.map((p) => p.id));

    if (state.previewPageId === pageId) {
      closePreviewModal();
    }

    if (state.pages.length === 0) {
      renderWorkspace();
    } else {
      const card = els.pagesGrid.querySelector(`.page-card[data-page-id="${CSS.escape(pageId)}"]`);
      if (card) card.remove();
      syncCardNumbers();
      renderDockStatus();
    }
  }

  async function handleReorder(orderedIds) {
    const byId = new Map(state.pages.map((p) => [p.id, p]));
    const nextPages = [];
    orderedIds.forEach((id, idx) => {
      const p = byId.get(id);
      if (p) {
        p.order = idx;
        nextPages.push(p);
      }
    });
    if (nextPages.length !== state.pages.length) return;

    state.pages = nextPages;
    syncCardNumbers();
    await dbUpdatePagesOrder(orderedIds);
  }

  async function openPreviewModal(pageId) {
    const idx = state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    const page = state.pages[idx];

    closePreviewModal();
    state.previewPageId = pageId;
    els.previewTitle.textContent = `Página ${idx + 1} de ${state.pages.length}`;
    els.previewImg.style.transform = `rotate(${page.rotation || 0}deg)`;

    try {
      const bytes = await dbGetPageVariantBytes(pageId, state.profile);
      const blob = new Blob([bytes || page.thumbBytes], { type: 'image/jpeg' });
      state.previewObjectUrl = URL.createObjectURL(blob);
      els.previewImg.src = state.previewObjectUrl;
    } catch {
      els.previewImg.src = getOrCreateThumbUrl(page);
    }

    els.previewModal.hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closePreviewModal() {
    els.previewModal.hidden = true;
    if (!camera.isOpen) {
      document.body.classList.remove('no-scroll');
    }
    state.previewPageId = null;
    if (state.previewObjectUrl) {
      URL.revokeObjectURL(state.previewObjectUrl);
      state.previewObjectUrl = null;
    }
    els.previewImg.removeAttribute('src');
  }

  function setGeneratingState(busy, label = 'Gerar e Compartilhar PDF') {
    state.isGeneratingPdf = busy;
    els.generateBtnIcon.hidden = busy;
    els.generateBtnSpinner.hidden = !busy;
    els.generateBtnLabel.textContent = label;
    renderDockStatus();
  }

  async function handleGenerateAndSharePdf() {
    if (state.pages.length === 0 || state.queueCount > 0 || state.isGeneratingPdf) return;

    const batchNameSnapshot = state.batchName.trim() || formatBatchName(state.batchCounter);
    const profileSnapshot = state.profile;
    const pageCountSnapshot = state.pages.length;

    setGeneratingState(true, 'Montando PDF…');

    try {
      const result = await generateBatchPdf({
        pages: state.pages,
        profile: profileSnapshot,
        batchName: batchNameSnapshot,
        onProgress: (current, total) => {
          els.generateBtnLabel.textContent = `Montando PDF (${current}/${total})…`;
        }
      });

      state.lastExportedPdf = {
        ...result,
        pageCount: pageCountSnapshot,
        batchName: batchNameSnapshot,
        profile: profileSnapshot
      };

      els.generateBtnLabel.textContent = 'Abrindo compartilhamento…';
      const exportOutcome = await shareOrDownloadPdf(result);

      if (exportOutcome.status === 'shared' || exportOutcome.status === 'downloaded') {
        openPostExportModal(state.lastExportedPdf);
      } else if (exportOutcome.status === 'needs-gesture') {
        openShareReadyModal(state.lastExportedPdf);
      } else if (exportOutcome.status === 'cancelled') {
        showToast('Compartilhamento cancelado.');
      }
    } catch (err) {
      console.error('Erro ao gerar PDF:', err);
      showToast(err?.message || 'Erro ao gerar o PDF.', 3400);
    } finally {
      setGeneratingState(false, 'Gerar e Compartilhar PDF');
    }
  }

  function openClearBatchModal() {
    if (state.pages.length === 0 || state.queueCount > 0 || state.isGeneratingPdf) return;
    const count = state.pages.length;
    const pagesText = count === 1 ? '1 página será removida.' : `${count} páginas serão removidas.`;
    const nextBatchName = formatBatchName(state.batchCounter + 1);
    els.clearBatchSummary.textContent = `${state.batchName} · ${pagesText}`;
    els.clearAndNextBatchLabel.textContent = `Limpar e Iniciar ${nextBatchName}`;
    els.clearBatchModal.hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closeClearBatchModal() {
    els.clearBatchModal.hidden = true;
    document.body.classList.remove('no-scroll');
  }

  async function handleClearPagesOnly() {
    await dbClearAllPages();
    revokeAllThumbUrls();
    state.pages = [];
    state.lastExportedPdf = null;

    closeClearBatchModal();
    renderWorkspace();
    showToast(`Páginas de ${state.batchName} removidas`);
  }

  function openPostExportModal(exportInfo) {
    const pagesText = exportInfo.pageCount === 1 ? '1 página' : `${exportInfo.pageCount} páginas`;
    els.postExportSummary.textContent = `${exportInfo.filename} · ${pagesText} · ${formatMB(exportInfo.sizeBytes)}`;
    els.postExportModal.hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closePostExportModal() {
    els.postExportModal.hidden = true;
    document.body.classList.remove('no-scroll');
  }

  function openShareReadyModal(exportInfo) {
    const pagesText = exportInfo.pageCount === 1 ? '1 página' : `${exportInfo.pageCount} páginas`;
    els.shareReadySummary.textContent = `${exportInfo.filename} (${pagesText}, ${formatMB(exportInfo.sizeBytes)}) está pronto.`;
    els.shareReadyModal.hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closeShareReadyModal() {
    els.shareReadyModal.hidden = true;
    document.body.classList.remove('no-scroll');
  }

  async function handleStartNextBatch() {
    const exported = state.lastExportedPdf;
    const now = new Date();
    const entry = {
      id: generateId(),
      name: exported?.batchName || state.batchName,
      pages: exported?.pageCount || state.pages.length,
      time: formatTimeHHMM(now),
      date: getLocalDateStamp(now),
      sizeMB: exported ? formatMB(exported.sizeBytes) : formatMB(estimatePdfBytes(state.pages, state.profile)),
      profile: exported?.profile || state.profile
    };

    await dbClearAllPages();
    revokeAllThumbUrls();
    state.pages = [];
    state.lastExportedPdf = null;

    state.history.unshift(entry);
    persistHistory();

    state.batchCounter += 1;
    state.batchName = formatBatchName(state.batchCounter);
    persistBatchMeta();

    closePostExportModal();
    closeClearBatchModal();
    renderBatchHeader();
    renderWorkspace();
    showToast(`Iniciado ${state.batchName}`);
  }

  function renderHistoryModal() {
    const now = new Date();
    const formattedDate = now.toLocaleDateString('pt-BR', {
      weekday: 'long',
      day: '2-digit',
      month: 'long'
    });
    els.historyDateSubtitle.textContent =
      formattedDate.charAt(0).toUpperCase() + formattedDate.slice(1);

    els.counterNextPreview.textContent = formatBatchName(state.batchCounter);

    const todayEntries = getTodayHistory();
    els.historyList.textContent = '';

    if (todayEntries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = 'Nenhum lote concluído hoje ainda.';
      els.historyList.appendChild(empty);
      return;
    }

    for (const item of todayEntries) {
      const row = document.createElement('div');
      row.className = 'history-row';

      const main = document.createElement('div');
      main.className = 'history-row-main';

      const nameEl = document.createElement('span');
      nameEl.className = 'history-name';
      nameEl.textContent = item.name;

      const metaEl = document.createElement('span');
      metaEl.className = 'history-meta';
      const pagesLabel = item.pages === 1 ? '1 página' : `${item.pages} páginas`;
      metaEl.textContent = item.sizeMB ? `${pagesLabel} · ${item.sizeMB}` : pagesLabel;

      const timeEl = document.createElement('span');
      timeEl.className = 'history-time';
      timeEl.textContent = item.time;

      main.append(nameEl, metaEl);
      row.append(main, timeEl);
      els.historyList.appendChild(row);
    }
  }

  function disarmResetButton() {
    state.resetConfirmArmed = false;
    if (state.resetConfirmTimer) {
      clearTimeout(state.resetConfirmTimer);
      state.resetConfirmTimer = null;
    }
    const span = els.resetCounterBtn.querySelector('span');
    if (span) span.textContent = 'Zerar contador';
  }

  function handleResetCounterClick() {
    if (!state.resetConfirmArmed) {
      state.resetConfirmArmed = true;
      const span = els.resetCounterBtn.querySelector('span');
      if (span) span.textContent = 'Confirmar?';
      state.resetConfirmTimer = setTimeout(() => {
        disarmResetButton();
      }, 3500);
      return;
    }

    disarmResetButton();
    state.batchCounter = 1;
    state.batchName = formatBatchName(1);
    persistBatchMeta();
    renderBatchHeader();
    renderHistoryModal();
    showToast('Contador zerado para Lote_01');
  }

  function openHistoryModal() {
    disarmResetButton();
    renderHistoryModal();
    els.historyModal.hidden = false;
    document.body.classList.add('no-scroll');
  }

  function closeHistoryModal() {
    disarmResetButton();
    els.historyModal.hidden = true;
    document.body.classList.remove('no-scroll');
  }

  function bindEvents() {
    els.batchNameInput.addEventListener('input', (e) => {
      state.batchName = e.target.value;
      persistBatchMeta();
    });

    els.batchNameInput.addEventListener('blur', () => {
      const cleaned = els.batchNameInput.value.trim();
      state.batchName = cleaned || formatBatchName(state.batchCounter);
      els.batchNameInput.value = state.batchName;
      persistBatchMeta();
    });

    els.batchNameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        els.batchNameInput.blur();
      }
    });

    const openCameraFlow = () => {
      const lastPage = state.pages[state.pages.length - 1];
      camera.open({
        batchName: state.batchName,
        pageCount: state.pages.length,
        lastThumbUrl: lastPage ? getOrCreateThumbUrl(lastPage) : null
      });
    };
    els.heroCameraBtn.addEventListener('click', openCameraFlow);
    els.quickCameraBtn.addEventListener('click', openCameraFlow);

    // Keyboard activation for label[role="button"] gallery controls
    const handleLabelKey = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openGalleryPicker();
      }
    };
    els.heroGalleryBtn.addEventListener('keydown', handleLabelKey);
    els.quickGalleryBtn.addEventListener('keydown', handleLabelKey);

    els.galleryInput.addEventListener('change', (e) => {
      handleGalleryFiles(e.target.files);
      e.target.value = '';
    });

    els.pagesGrid.addEventListener('click', (e) => {
      if (els.pagesGrid.dataset.justDragged) return;

      const actionEl = e.target.closest('[data-action]');
      const card = e.target.closest('.page-card');
      if (!actionEl || !card) return;
      if (e.target.closest('.page-drag-handle')) return;

      const pageId = card.dataset.pageId;
      const action = actionEl.dataset.action;

      if (action === 'rotate') {
        rotatePageById(pageId);
      } else if (action === 'delete') {
        deletePageById(pageId);
      } else if (action === 'preview') {
        openPreviewModal(pageId);
      }
    });

    enableGridDragReorder(els.pagesGrid, {
      onReorder: (orderedIds) => handleReorder(orderedIds)
    });

    for (const card of els.compressionCards) {
      card.addEventListener('click', () => {
        const profile = card.dataset.profile;
        if (!COMPRESSION_PROFILES[profile]) return;
        state.profile = profile;
        persistProfile();
        renderCompressionCards();
      });
    }

    els.generatePdfBtn.addEventListener('click', handleGenerateAndSharePdf);

    els.clearAllBtn.addEventListener('click', openClearBatchModal);
    els.clearAndNextBatchBtn.addEventListener('click', handleStartNextBatch);
    els.clearPagesOnlyBtn.addEventListener('click', handleClearPagesOnly);
    els.cancelClearBatchBtn.addEventListener('click', closeClearBatchModal);
    els.clearBatchModal.addEventListener('click', (e) => {
      if (e.target === els.clearBatchModal) closeClearBatchModal();
    });

    els.startNextBatchBtn.addEventListener('click', handleStartNextBatch);
    els.keepCurrentBatchBtn.addEventListener('click', closePostExportModal);

    els.shareReadyNativeBtn.addEventListener('click', async () => {
      if (!state.lastExportedPdf) return;
      const outcome = await shareOrDownloadPdf(state.lastExportedPdf);
      closeShareReadyModal();
      if (outcome.status === 'shared' || outcome.status === 'downloaded') {
        openPostExportModal(state.lastExportedPdf);
      } else if (outcome.status === 'cancelled') {
        showToast('Compartilhamento cancelado.');
      }
    });

    els.shareReadyDownloadBtn.addEventListener('click', () => {
      if (!state.lastExportedPdf) return;
      triggerDirectDownload(state.lastExportedPdf.blob, state.lastExportedPdf.filename);
      closeShareReadyModal();
      openPostExportModal(state.lastExportedPdf);
    });

    els.shareReadyCancelBtn.addEventListener('click', closeShareReadyModal);

    els.historyBtn.addEventListener('click', openHistoryModal);
    els.closeHistoryBtn.addEventListener('click', closeHistoryModal);
    els.resetCounterBtn.addEventListener('click', handleResetCounterClick);
    els.historyModal.addEventListener('click', (e) => {
      if (e.target === els.historyModal) closeHistoryModal();
    });

    els.previewCloseBtn.addEventListener('click', closePreviewModal);
    els.previewRotateBtn.addEventListener('click', () => {
      if (state.previewPageId) rotatePageById(state.previewPageId);
    });
    els.previewDeleteBtn.addEventListener('click', () => {
      if (state.previewPageId) deletePageById(state.previewPageId);
    });
    els.previewModal.addEventListener('click', (e) => {
      if (e.target === els.previewModal) closePreviewModal();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!els.previewModal.hidden) closePreviewModal();
      else if (!els.historyModal.hidden) closeHistoryModal();
      else if (!els.clearBatchModal.hidden) closeClearBatchModal();
      else if (!els.shareReadyModal.hidden) closeShareReadyModal();
      else if (!els.postExportModal.hidden) closePostExportModal();
      else if (camera.isOpen) camera.close();
    });

    window.addEventListener('beforeunload', () => {
      revokeAllThumbUrls();
    });
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && window.isSecureContext) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      });
    }
  }

  async function init() {
    loadLocalSettings();
    renderBatchHeader();
    bindEvents();

    try {
      state.pages = await dbGetAllPages();
    } catch (err) {
      console.error('Erro ao carregar páginas do IndexedDB:', err);
      showToast('Não foi possível restaurar páginas locais.');
      state.pages = [];
    }

    renderWorkspace();
    registerServiceWorker();
  }

  init();
})();
