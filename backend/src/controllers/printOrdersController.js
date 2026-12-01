'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const pool = require('../config/db');
const { ok, fail } = require('../utils/response');

let storageSchemaPromise = null;

async function ensurePrintOrderStorageSchema() {
  if (!storageSchemaPromise) {
    storageSchemaPromise = (async () => {
      try {
        const [cols] = await pool.query('SHOW COLUMNS FROM print_orders');
        const colNames = new Set(cols.map((c) => c.Field));
        if (!colNames.has('file_mime')) {
          await pool.query('ALTER TABLE print_orders ADD COLUMN file_mime VARCHAR(150) NULL AFTER file_name');
        }
        if (!colNames.has('file_data')) {
          await pool.query('ALTER TABLE print_orders ADD COLUMN file_data LONGBLOB NULL AFTER file_size');
        }
        return true;
      } catch (err) {
        if (err && err.code === 'ER_DUP_FIELDNAME') {
          return true;
        }
        console.warn('[printOrders] Could not ensure file storage columns:', err.message);
        storageSchemaPromise = null;
        return false;
      }
    })();
  }
  return storageSchemaPromise;
}

function getWritableUploadDir() {
  const isReadOnlyRuntime = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || __dirname.startsWith('/var/task'));
  const uploadDir = isReadOnlyRuntime
    ? path.join(os.tmpdir(), 'cybercafe-printouts')
    : path.join(__dirname, '../../uploads/printouts');
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  return uploadDir;
}

function saveBufferToFallbackDisk(file) {
  const uploadDir = getWritableUploadDir();
  const ext = path.extname(file.originalname || '');
  const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
  const fullPath = path.join(uploadDir, unique);
  fs.writeFileSync(fullPath, file.buffer);
  return fullPath;
}

function estimatePdfPagesFromBuffer(buffer) {
  if (!buffer || buffer.length === 0) return null;
  try {
    const text = buffer.toString('latin1');
    const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g);
    if (pageMatches && pageMatches.length > 0) {
      return pageMatches.length;
    }
    const countMatches = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => parseInt(m[1], 10)).filter((n) => n > 0);
    if (countMatches.length > 0) {
      return Math.max(...countMatches);
    }
  } catch {
    // ignore heuristic parse failure
  }
  return null;
}

function toUtcIso(dt) {
  if (!dt) return dt;
  if (dt instanceof Date) return dt.toISOString();
  const s = String(dt).trim();
  if (/Z$|[+-]\d{2}:\d{2}$/.test(s)) return s;
  return s.replace(' ', 'T') + 'Z';
}

async function createPrintOrder(req, res, next) {
  let fallbackSavedPath = null;
  try {
    if (!req.file) {
      return fail(res, 'File is required for print orders', 400);
    }

    const {
      customer_id,
      customer_name,
      customer_phone,
      color_mode = 'bw',
      duplex_mode = 'single',
      copies = 1,
      page_count,
      notes,
    } = req.body;

    const parsedCopies = Math.max(1, parseInt(copies, 10) || 1);
    let parsedPages = parseInt(page_count, 10);
    if (!Number.isFinite(parsedPages) || parsedPages < 1) {
      const isPdf = path.extname(req.file.originalname || '').toLowerCase() === '.pdf';
      parsedPages = (isPdf && req.file.buffer ? estimatePdfPagesFromBuffer(req.file.buffer) : null) || 1;
    }
    const color = color_mode === 'color' ? 'color' : 'bw';
    const duplex = duplex_mode === 'double' ? 'double' : 'single';

    // Resolve customer ID
    let finalCustomerId = customer_id;
    if (!finalCustomerId) {
      if (!customer_name || !customer_phone) {
        if (req.file.path) fs.unlink(req.file.path, () => {});
        return fail(res, 'customer_id OR customer_name and customer_phone are required', 400);
      }

      const [existingCust] = await pool.query('SELECT id FROM customers WHERE phone = ?', [customer_phone]);
      if (existingCust.length > 0) {
        finalCustomerId = existingCust[0].id;
      } else {
        const [newCust] = await pool.query(
          "INSERT INTO customers (name, phone, email, id_proof_type, id_proof_no) VALUES (?, ?, '', 'Online', 'PRINT-ORDER')",
          [customer_name, customer_phone]
        );
        finalCustomerId = newCust.insertId;
      }
    }

    // Determine unit price based on active service or default rates
    let unitRate = color === 'color' ? 10.0 : 3.0;
    const serviceKeyword = color === 'color' ? '%Print Color%' : '%Print B/W%';
    const [serviceMatch] = await pool.query(
      'SELECT price FROM services WHERE name LIKE ? AND is_active = 1 LIMIT 1',
      [serviceKeyword]
    );
    if (serviceMatch.length > 0) {
      unitRate = parseFloat(serviceMatch[0].price);
    }

    const estimatedCost = Math.round(parsedPages * parsedCopies * unitRate * 100) / 100;

    // Generate unique collision-free order number: PR-####
    let orderNo;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = `PR-${Math.floor(1000 + Math.random() * 9000)}`;
      const [existing] = await pool.query('SELECT id FROM print_orders WHERE order_no = ?', [candidate]);
      if (existing.length === 0) {
        orderNo = candidate;
        break;
      }
    }
    if (!orderNo) {
      orderNo = `PR-${Date.now().toString().slice(-4)}`;
    }

    const fileBuffer = req.file.buffer || (req.file.path ? fs.readFileSync(req.file.path) : null);
    const hasDbStorage = fileBuffer ? await ensurePrintOrderStorageSchema() : false;

    let result;
    if (hasDbStorage && fileBuffer) {
      try {
        const [insertRes] = await pool.query(
          `INSERT INTO print_orders (
            order_no, customer_id, file_name, file_mime, file_path, file_size, file_data,
            color_mode, duplex_mode, copies, page_count, notes,
            estimated_cost, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            orderNo,
            finalCustomerId,
            req.file.originalname,
            req.file.mimetype || null,
            `db://print_orders/${orderNo}`,
            req.file.size,
            fileBuffer,
            color,
            duplex,
            parsedCopies,
            parsedPages,
            notes || null,
            estimatedCost,
          ]
        );
        result = insertRes;
      } catch (dbFileErr) {
        // Fallback to writable disk (/tmp on serverless, uploads/printouts locally) if packet exceeds DB limit
        if (
          dbFileErr.code === 'ER_NET_PACKET_TOO_LARGE' ||
          dbFileErr.code === 'ER_BAD_FIELD_ERROR' ||
          dbFileErr.code === 'WARN_DATA_TRUNCATED'
        ) {
          fallbackSavedPath = req.file.path || saveBufferToFallbackDisk(req.file);
        } else {
          throw dbFileErr;
        }
      }
    } else {
      fallbackSavedPath = req.file.path || saveBufferToFallbackDisk(req.file);
    }

    if (!result) {
      const [insertRes] = await pool.query(
        `INSERT INTO print_orders (
          order_no, customer_id, file_name, file_path, file_size,
          color_mode, duplex_mode, copies, page_count, notes,
          estimated_cost, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [
          orderNo,
          finalCustomerId,
          req.file.originalname,
          fallbackSavedPath,
          req.file.size,
          color,
          duplex,
          parsedCopies,
          parsedPages,
          notes || null,
          estimatedCost,
        ]
      );
      result = insertRes;
    }

    const [created] = await pool.query(
      `SELECT po.id, po.order_no, po.customer_id, po.file_name, po.file_path, po.file_size,
              po.color_mode, po.duplex_mode, po.copies, po.page_count, po.notes,
              po.estimated_cost, po.status, po.bill_id, po.created_at,
              c.name as customer_name, c.phone as customer_phone
       FROM print_orders po
       JOIN customers c ON c.id = po.customer_id
       WHERE po.id = ?`,
      [result.insertId]
    );

    const row = created[0];
    return ok(
      res,
      {
        ...row,
        estimated_cost: parseFloat(row.estimated_cost),
        created_at: toUtcIso(row.created_at),
      },
      201
    );
  } catch (err) {
    if (req.file?.path) fs.unlink(req.file.path, () => {});
    if (fallbackSavedPath && fallbackSavedPath !== req.file?.path) fs.unlink(fallbackSavedPath, () => {});
    next(err);
  }
}

async function listPrintOrders(req, res, next) {
  try {
    const { status, date } = req.query;
    const conditions = [];
    const params = [];

    if (status) {
      conditions.push('po.status = ?');
      params.push(status);
    }
    if (date) {
      conditions.push('DATE(po.created_at) = ?');
      params.push(date);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows] = await pool.query(
      `SELECT po.id, po.order_no, po.customer_id, po.file_name, po.file_size,
              po.color_mode, po.duplex_mode, po.copies, po.page_count, po.notes,
              po.estimated_cost, po.status, po.bill_id, po.created_at,
              c.name as customer_name, c.phone as customer_phone
       FROM print_orders po
       JOIN customers c ON c.id = po.customer_id
       ${where}
       ORDER BY po.created_at DESC`,
      params
    );

    const result = rows.map((r) => ({
      ...r,
      estimated_cost: parseFloat(r.estimated_cost),
      created_at: toUtcIso(r.created_at),
    }));

    return ok(res, result);
  } catch (err) {
    next(err);
  }
}

async function downloadPrintOrderFile(req, res, next) {
  try {
    const { id } = req.params;
    const hasDbStorage = await ensurePrintOrderStorageSchema();
    const selectCols = hasDbStorage
      ? 'file_name, file_path, file_data, file_mime'
      : 'file_name, file_path';

    const [rows] = await pool.query(`SELECT ${selectCols} FROM print_orders WHERE id = ? OR order_no = ?`, [
      id,
      id,
    ]);

    if (rows.length === 0) return fail(res, 'Print order not found', 404);
    const { file_name, file_path, file_data, file_mime } = rows[0];

    if (file_data && Buffer.isBuffer(file_data) && file_data.length > 0) {
      const safeName = String(file_name || 'document').replace(/["\r\n]/g, '_');
      res.setHeader('Content-Type', file_mime || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(file_name || 'document')}`
      );
      res.setHeader('Content-Length', file_data.length);
      return res.send(file_data);
    }

    if (file_path && fs.existsSync(file_path)) {
      return res.download(file_path, file_name);
    }

    return fail(res, 'File no longer exists on server storage', 404);
  } catch (err) {
    next(err);
  }
}

async function updatePrintOrderStatus(req, res, next) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ['pending', 'printing', 'ready', 'completed', 'cancelled'];
    if (!validStatuses.includes(status)) {
      await conn.rollback();
      return fail(res, `Invalid status. Valid values: ${validStatuses.join(', ')}`, 400);
    }

    const [rows] = await conn.query('SELECT * FROM print_orders WHERE id = ? FOR UPDATE', [id]);
    if (rows.length === 0) {
      await conn.rollback();
      return fail(res, 'Print order not found', 404);
    }

    const order = rows[0];
    let billId = order.bill_id;

    // If marking as completed and not yet billed, create counter bill automatically
    if (status === 'completed' && !billId) {
      // Find service ID for print
      const serviceName = order.color_mode === 'color' ? 'Print Color' : 'Print B/W';
      const [services] = await conn.query('SELECT id, price FROM services WHERE name LIKE ? LIMIT 1', [`%${serviceName}%`]);
      const serviceId = services.length > 0 ? services[0].id : 1;
      const unitPrice = services.length > 0 ? parseFloat(services[0].price) : (order.color_mode === 'color' ? 10.0 : 3.0);
      const totalQty = order.copies * order.page_count;
      const totalCost = parseFloat(order.estimated_cost);

      const dateStr = new Date().toISOString().slice(2, 10).replace(/-/g, '');
      let billNo;
      for (let attempt = 0; attempt < 5; attempt++) {
        const rand = Math.floor(1000 + Math.random() * 9000);
        const candidate = `BILL-${dateStr}-${rand}`;
        const [existing] = await conn.query('SELECT id FROM bills WHERE bill_no = ?', [candidate]);
        if (existing.length === 0) {
          billNo = candidate;
          break;
        }
      }
      if (!billNo) {
        billNo = `BILL-${dateStr}-${Date.now().toString().slice(-4)}`;
      }

      const [billRes] = await conn.query(
        `INSERT INTO bills (bill_no, order_type, session_id, customer_id, time_charge, service_charge, discount, total, status)
         VALUES (?, 'remote_print', NULL, ?, 0.00, ?, 0.00, ?, 'unpaid')`,
        [billNo, order.customer_id, totalCost, totalCost]
      );
      billId = billRes.insertId;

      await conn.query(
        'INSERT INTO bill_items (bill_id, service_id, quantity, unit_price) VALUES (?, ?, ?, ?)',
        [billId, serviceId, totalQty, unitPrice]
      );
    }

    await conn.query('UPDATE print_orders SET status = ?, bill_id = ? WHERE id = ?', [status, billId, id]);
    await conn.commit();

    return ok(res, { message: `Order status updated to ${status}`, bill_id: billId });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
}

function maskPhone(phone) {
  if (!phone) return '';
  const s = String(phone).trim();
  if (s.length <= 4) return s;
  return s.slice(0, 2) + '*'.repeat(Math.max(0, s.length - 4)) + s.slice(-2);
}

function maskName(name) {
  if (!name) return 'Customer';
  const parts = String(name).trim().split(' ');
  if (parts.length === 1) return parts[0][0] + '***';
  return `${parts[0]} ${parts[1][0]}.`;
}

async function trackPrintOrder(req, res, next) {
  try {
    const { tracking_query } = req.query;
    if (!tracking_query) return fail(res, 'tracking_query (order_no or phone) is required', 400);

    const q = tracking_query.trim().replace(/^#/, '');
    let normalizedPr = q.toUpperCase();
    if (normalizedPr.startsWith('PR') && !normalizedPr.startsWith('PR-')) {
      normalizedPr = 'PR-' + normalizedPr.slice(2).trim();
    }
    const prVariant = normalizedPr.startsWith('PR-') ? normalizedPr : `PR-${normalizedPr}`;
    const digitsOnly = q.replace(/\D/g, '');

    const [rows] = await pool.query(
      `SELECT po.id, po.order_no, po.file_name, po.color_mode, po.duplex_mode,
              po.copies, po.page_count, po.estimated_cost, po.status, po.created_at,
              c.name as customer_name, c.phone as customer_phone
       FROM print_orders po
       JOIN customers c ON c.id = po.customer_id
       WHERE po.order_no = ? 
          OR po.order_no = ? 
          OR c.phone = ? 
          OR (LENGTH(?) >= 10 AND c.phone LIKE ?)
       ORDER BY po.created_at DESC`,
      [normalizedPr, prVariant, q, digitsOnly, `%${digitsOnly.slice(-10)}`]
    );

    const result = rows.map((r) => ({
      ...r,
      customer_name: req.user ? r.customer_name : maskName(r.customer_name),
      customer_phone: req.user ? r.customer_phone : maskPhone(r.customer_phone),
      estimated_cost: parseFloat(r.estimated_cost),
      created_at: toUtcIso(r.created_at),
    }));

    return ok(res, result);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createPrintOrder,
  listPrintOrders,
  downloadPrintOrderFile,
  updatePrintOrderStatus,
  trackPrintOrder,
};

