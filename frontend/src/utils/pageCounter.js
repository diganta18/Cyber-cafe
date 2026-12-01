function getExtension(fileName = '') {
  const idx = fileName.lastIndexOf('.')
  return idx >= 0 ? fileName.slice(idx + 1).toLowerCase() : ''
}

function fallbackPdfPageCount(bytes) {
  try {
    const text = new TextDecoder('latin1').decode(bytes)
    const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g)
    if (pageMatches && pageMatches.length > 0) {
      return pageMatches.length
    }
    const counts = [...text.matchAll(/\/Count\s+(\d+)/g)]
      .map((m) => parseInt(m[1], 10))
      .filter((n) => n > 0)
    if (counts.length > 0) {
      return Math.max(...counts)
    }
  } catch {
    // ignore fallback parse error
  }
  return null
}

/**
 * Automatically detects the page count of a selected document in the browser.
 * Returns `{ pages, status, message }` where `pages` is a positive integer or null if manual entry is needed.
 */
export async function detectDocumentPageCount(file) {
  if (!file) {
    return { pages: 1, status: 'idle', message: '' }
  }

  const ext = getExtension(file.name)
  const mime = (file.type || '').toLowerCase()

  // Images are always 1 page
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) {
    return {
      pages: 1,
      status: 'detected',
      message: 'Image detected: 1 page (editable)',
    }
  }

  // PDF documents
  if (ext === 'pdf' || mime === 'application/pdf') {
    const buffer = await file.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    try {
      const { PDFDocument } = await import('pdf-lib')
      const pdfDoc = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      })
      const count = pdfDoc.getPageCount()
      if (count > 0) {
        return {
          pages: count,
          status: 'detected',
          message: `Auto-detected ${count} page${count === 1 ? '' : 's'} from PDF (editable)`,
        }
      }
    } catch {
      const fallbackCount = fallbackPdfPageCount(bytes)
      if (fallbackCount && fallbackCount > 0) {
        return {
          pages: fallbackCount,
          status: 'detected',
          message: `Auto-detected ${fallbackCount} page${fallbackCount === 1 ? '' : 's'} from PDF (editable)`,
        }
      }
    }
    return {
      pages: null,
      status: 'manual',
      message: 'Could not auto-detect PDF pages — please enter total pages',
    }
  }

  // Modern Office XML formats (ZIP-based)
  if (['docx', 'pptx', 'xlsx'].includes(ext)) {
    try {
      const { default: JSZip } = await import('jszip')
      const zip = await JSZip.loadAsync(await file.arrayBuffer())

      if (ext === 'docx') {
        const appXml = await zip.file('docProps/app.xml')?.async('string')
        const pagesMatch = appXml?.match(/<Pages>(\d+)<\/Pages>/i)
        if (pagesMatch) {
          const count = parseInt(pagesMatch[1], 10)
          if (count > 0) {
            return {
              pages: count,
              status: 'detected',
              message: `Auto-detected ${count} page${count === 1 ? '' : 's'} from DOCX (editable)`,
            }
          }
        }
        const docXml = await zip.file('word/document.xml')?.async('string')
        if (docXml) {
          const renderedBreaks = (docXml.match(/<w:lastRenderedPageBreak\b/g) || []).length
          const explicitBreaks = (docXml.match(/<w:br\b[^>]*w:type="page"/g) || []).length
          const est = Math.max(1, renderedBreaks + explicitBreaks + 1)
          return {
            pages: est,
            status: 'estimated',
            message: `Estimated ${est} page${est === 1 ? '' : 's'} from DOCX — please verify`,
          }
        }
      }

      if (ext === 'pptx') {
        const slideFiles = Object.keys(zip.files).filter((name) =>
          /^ppt\/slides\/slide\d+\.xml$/i.test(name)
        )
        if (slideFiles.length > 0) {
          return {
            pages: slideFiles.length,
            status: 'detected',
            message: `Auto-detected ${slideFiles.length} slide${slideFiles.length === 1 ? '' : 's'} from PPTX (editable)`,
          }
        }
      }

      if (ext === 'xlsx') {
        const sheetFiles = Object.keys(zip.files).filter((name) =>
          /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
        )
        if (sheetFiles.length > 0) {
          return {
            pages: sheetFiles.length,
            status: 'estimated',
            message: `Detected ${sheetFiles.length} sheet${sheetFiles.length === 1 ? '' : 's'} in XLSX — adjust if multi-page`,
          }
        }
      }
    } catch {
      // fall through to manual prompt
    }
    return {
      pages: null,
      status: 'manual',
      message: `Could not auto-detect ${ext.toUpperCase()} pages — please enter total pages`,
    }
  }

  // Plain text files (~50 lines per printed page)
  if (ext === 'txt' || mime === 'text/plain') {
    try {
      const text = await file.text()
      const lineCount = text.split(/\r?\n/).length
      const est = Math.max(1, Math.ceil(lineCount / 50))
      return {
        pages: est,
        status: 'estimated',
        message: `Estimated ${est} page${est === 1 ? '' : 's'} from text file (editable)`,
      }
    } catch {
      return {
        pages: null,
        status: 'manual',
        message: 'Could not read text file — please enter total pages',
      }
    }
  }

  return {
    pages: null,
    status: 'manual',
    message: `Auto-count is unavailable for .${ext || 'this'} files — please enter total pages`,
  }
}
